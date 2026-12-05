// 远程服务器只读/运维控制（第一阶段）。
//
// 设计口径：
//   · 不要求服务器安装任何 agent，也不额外开放管理端口；全部走系统 OpenSSH。
//   · 只保存「怎么连」和「操作哪个 systemd 服务」，不保存密码、不保存 app.env 内容。
//   · 首次连接记录主机指纹到中枢自己的 known_hosts；之后换 key 会被 OpenSSH 拒绝。
//   · 命令都是短命令，统一超时并限制输出体积；长任务留给后续版本。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { readJson, writeJson } from './config.mjs';
import { killTree } from './process.mjs';

const SERVERS_VERSION = 1;
const MAX_OUTPUT = 512 * 1024;

export function serversFile(dataRoot) {
  return path.join(dataRoot, 'config', 'servers.json');
}

function remoteKnownHosts(dataRoot) {
  return path.join(dataRoot, 'config', 'remote_known_hosts');
}

export function loadRemoteServers(dataRoot) {
  const raw = readJson(serversFile(dataRoot), null);
  return {
    version: SERVERS_VERSION,
    servers: Array.isArray(raw?.servers) ? raw.servers.filter((s) => s && s.id && s.host) : [],
  };
}

export function saveRemoteServers(dataRoot, value) {
  writeJson(serversFile(dataRoot), {
    version: SERVERS_VERSION,
    servers: value.servers || [],
  });
}

export function findRemoteServer(dataRoot, id) {
  return loadRemoteServers(dataRoot).servers.find((s) => s.id === id) || null;
}

/** 系统 OpenSSH 的可执行文件；Windows 打包成 exe 后也照常可用。 */
export function sshExe() {
  const explicit = process.env.AC_SSH_EXE?.trim();
  if (explicit) return explicit;
  if (process.platform === 'win32') {
    const p = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe');
    if (fs.existsSync(p)) return p;
  }
  return 'ssh';
}

function expandHome(p) {
  const s = String(p || '').trim();
  if (s === '~') return os.homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) return path.join(os.homedir(), s.slice(2));
  return path.resolve(s);
}

function hostArg(server) {
  return `${server.user}@${server.host}`;
}

function knownHostsArg(dataRoot) {
  const file = remoteKnownHosts(dataRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!fs.existsSync(file)) fs.writeFileSync(file, '', { mode: 0o600 });
  return file;
}

function baseSshArgs(server, dataRoot) {
  return [
    '-i', expandHome(server.keyPath),
    '-p', String(server.port || 22),
    '-T',
    '-o', 'BatchMode=yes',
    '-o', 'IdentitiesOnly=yes',
    '-o', 'ConnectTimeout=10',
    '-o', 'ServerAliveInterval=5',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', `UserKnownHostsFile=${knownHostsArg(dataRoot)}`,
  ];
}

function runSsh(server, dataRoot, remoteCommand, { timeoutMs = 30000, onData = null, job = null } = {}) {
  return new Promise((resolve) => {
    const exe = sshExe();
    let child;
    try {
      child = spawn(exe, [...baseSshArgs(server, dataRoot), hostArg(server), remoteCommand], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      resolve({ code: -1, stdout: '', stderr: `无法启动 ssh：${e.message}`, timedOut: false, durationMs: 0 });
      return;
    }
    if (job?.registry) job.registry.track(job, child);
    const t0 = Date.now();
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(async () => {
      timedOut = true;
      try {
        await killTree(child);
      } catch {
        try { child.kill(); } catch {}
      }
    }, timeoutMs);
    child.stdout?.on('data', (d) => {
      if (stdout.length < MAX_OUTPUT) stdout += d.toString('utf8');
      onData?.('out', d);
    });
    child.stderr?.on('data', (d) => {
      if (stderr.length < MAX_OUTPUT) stderr += d.toString('utf8');
      onData?.('err', d);
    });
    child.once('error', (e) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: `${stderr}\n${e.message}`.trim(), timedOut, durationMs: Date.now() - t0 });
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code === null ? -1 : code, stdout, stderr, timedOut, durationMs: Date.now() - t0 });
    });
  });
}

function shQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

function commandPrefix(server) {
  return server.useSudo ? 'sudo -n ' : '';
}

function validateName(value, label, re = /^[A-Za-z0-9_.@-]+$/) {
  const s = String(value || '').trim();
  if (!s) throw new Error(`${label}不能为空`);
  if (!re.test(s)) throw new Error(`${label}含有不支持的字符`);
  return s;
}

export function normalizeServer(input, existing = null) {
  const name = String(input.name || '').trim() || String(input.host || '').trim();
  const host = String(input.host || '').trim();
  if (!host) throw new Error('服务器地址不能为空');
  if (!/^[A-Za-z0-9.:_-]+$/.test(host)) throw new Error('服务器地址含有不支持的字符');
  const port = Number(input.port || 22);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('SSH 端口不正确');
  const user = validateName(input.user || 'root', 'SSH 用户名', /^[A-Za-z0-9_.@-]+$/);
  const keyPath = expandHome(input.keyPath);
  if (!input.keyPath) throw new Error('请选择 SSH 私钥文件');
  if (!fs.existsSync(keyPath)) throw new Error(`SSH 私钥不存在：${keyPath}`);
  const service = validateName(input.service || 'agilecampus', 'systemd 服务名');
  const localPort = Number(input.localPort || 3000);
  if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) throw new Error('应用端口不正确');
  const publicUrl = String(input.publicUrl || '').trim() || `http://${host}`;
  let u;
  try {
    u = new URL(publicUrl);
  } catch {
    throw new Error('公网地址不是合法 URL');
  }
  if (!/^https?:$/.test(u.protocol)) throw new Error('公网地址只支持 http/https');

  return {
    ...(existing || {}),
    id: existing?.id || `s_${crypto.randomBytes(5).toString('hex')}`,
    name: name || host,
    host,
    port,
    user,
    keyPath,
    service,
    localPort,
    publicUrl: u.toString().replace(/\/$/, ''),
    appDir: String(input.appDir ?? existing?.appDir ?? '').trim() || null,
    envFile: String(input.envFile ?? existing?.envFile ?? '').trim() || null,
    rootDir: String(input.rootDir ?? existing?.rootDir ?? '/opt/agilecampus').trim() || '/opt/agilecampus',
    sourceDir: String(input.sourceDir ?? existing?.sourceDir ?? '').trim() || null,
    serviceUser: String(input.serviceUser ?? existing?.serviceUser ?? 'agilecampus').trim() || 'agilecampus',
    nodeBin: String(input.nodeBin ?? existing?.nodeBin ?? '/opt/node22/bin').trim() || '/opt/node22/bin',
    useSudo: Boolean(input.useSudo ?? existing?.useSudo ?? false),
    createdAt: existing?.createdAt || Date.now(),
    updatedAt: Date.now(),
  };
}

/** 供界面使用：去掉任何可能误带的本地敏感字段（目前没有，保留白名单）。 */
export function publicServer(s) {
  return {
    id: s.id, name: s.name, host: s.host, port: s.port, user: s.user,
    keyPath: s.keyPath, service: s.service, localPort: s.localPort,
    publicUrl: s.publicUrl, appDir: s.appDir, envFile: s.envFile,
    rootDir: s.rootDir, sourceDir: s.sourceDir, serviceUser: s.serviceUser, nodeBin: s.nodeBin,
    useSudo: s.useSudo, createdAt: s.createdAt, updatedAt: s.updatedAt,
  };
}

function section(text, name) {
  const m = new RegExp(`@@${name}\\n([\\s\\S]*?)(?=\\n@@|$)`).exec(text);
  return (m?.[1] || '').trim();
}

function parseKv(text) {
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const i = line.indexOf('=');
    if (i > 0) out[line.slice(0, i)] = line.slice(i + 1);
  }
  return out;
}

function bytesLabel(n) {
  if (!Number.isFinite(n)) return '—';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = n, i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i += 1; }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${u[i]}`;
}

export function statusLabels(s) {
  if (!s) return null;
  return {
    ...s,
    memLabel: s.mem ? `${bytesLabel(s.mem.used)} / ${bytesLabel(s.mem.total)}` : '—',
    diskLabel: s.disk ? `${bytesLabel(s.disk.used)} / ${bytesLabel(s.disk.total)}（${s.disk.usePct}%）` : '—',
    serviceMemoryLabel: s.service?.memory ? bytesLabel(s.service.memory) : '—',
  };
}

/** 一次 SSH 取回状态；所有字段用标记分隔，避免多次握手。 */
export async function probeServer(server, dataRoot) {
  const svc = server.service;
  const port = server.localPort;
  const prefix = commandPrefix(server);
  const script = `
set +e
echo @@OS
. /etc/os-release 2>/dev/null && echo "$PRETTY_NAME"
uname -m
echo @@UPTIME
uptime -p 2>/dev/null || uptime
echo @@LOAD
cut -d' ' -f1-3 /proc/loadavg 2>/dev/null
echo @@CPU
vmstat 1 2 2>/dev/null | tail -1 | awk '{print 100-$15}'
echo @@MEM
free -b | awk '/^Mem:/{print $2, $3, $7} /^Swap:/{print $2, $3}'
echo @@DISK
df -B1 / | awk 'NR==2{print $2, $3, $4, $5}'
echo @@CORES
nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null
echo @@SERVICE
${prefix}systemctl is-active ${svc} 2>/dev/null
${prefix}systemctl show ${svc} -p ActiveState -p SubState -p MainPID -p MemoryCurrent -p ExecMainStartTimestamp --no-pager 2>/dev/null
echo @@HTTP
curl -sS -o /dev/null -w '%{http_code} %{time_total}' --max-time 5 http://127.0.0.1:${port}/login 2>/dev/null || echo ERR
echo
echo @@NGINX
${prefix}systemctl is-active nginx 2>/dev/null
echo @@PG
${prefix}systemctl is-active postgresql 2>/dev/null
echo @@DB
${prefix}systemctl show postgresql -p ActiveState -p SubState -p MainPID --no-pager 2>/dev/null
ss -ltn 2>/dev/null | grep -qE '(127\.0\.0\.1|0\.0\.0\.0|\[::\]):5432 ' && echo listening || echo not-listening
echo @@BUILD
APP_DIR=${JSON.stringify(server.appDir || '/opt/agilecampus/app')}
if [ -f "$APP_DIR/server.js" ]; then stat -c '%y' "$APP_DIR/server.js"; else echo '—'; fi
if [ -f "$APP_DIR/.next/BUILD_ID" ]; then cat "$APP_DIR/.next/BUILD_ID"; echo; else echo '—'; fi
if [ -f "$APP_DIR/package.json" ]; then grep -m1 '"version"' "$APP_DIR/package.json" | sed 's/.*: *//; s/[,\"]//g'; else echo '—'; fi
`;
  const r = await runSsh(server, dataRoot, script, { timeoutMs: 25000 });
  if (r.code !== 0) {
    return { ok: false, error: (r.stderr || r.stdout || 'SSH 连接失败').trim().slice(0, 500), durationMs: r.durationMs };
  }
  const osText = section(r.stdout, 'OS');
  const lines = osText.split(/\r?\n/).filter(Boolean);
  const memParts = section(r.stdout, 'MEM').split(/\s+/).map(Number);
  const diskParts = section(r.stdout, 'DISK').split(/\s+/);
  const svcActive = section(r.stdout, 'SERVICE').split(/\r?\n/)[0] || 'unknown';
  const kv = parseKv(section(r.stdout, 'SERVICE').split(/\r?\n/).slice(1).join('\n'));
  const httpParts = section(r.stdout, 'HTTP').split(/\s+/);
  const httpStatus = httpParts[0] && httpParts[0] !== 'ERR' ? Number(httpParts[0]) : null;
  const httpMs = httpParts[1] ? Math.round(Number(httpParts[1]) * 1000) : null;
  const memory = Number(kv.MemoryCurrent);
  const dbKv = parseKv(section(r.stdout, 'DB'));
  const dbListen = /listening/i.test(section(r.stdout, 'DB')) && !/not-listening/i.test(section(r.stdout, 'DB'));
  const buildLines = section(r.stdout, 'BUILD').split(/\r?\n/).filter(Boolean);
  return {
    ok: true,
    durationMs: r.durationMs,
    checkedAt: Date.now(),
    os: lines[0] || '—',
    arch: lines[1] || '—',
    uptime: section(r.stdout, 'UPTIME') || '—',
    load: section(r.stdout, 'LOAD') || '—',
    cpuPct: Number(section(r.stdout, 'CPU')) || 0,
    cores: Number(section(r.stdout, 'CORES')) || null,
    mem: {
      total: memParts[0] || null,
      used: memParts[1] || null,
      available: memParts[2] || null,
      swapTotal: memParts[3] || null,
      swapUsed: memParts[4] || null,
    },
    disk: {
      total: Number(diskParts[0]) || null,
      used: Number(diskParts[1]) || null,
      free: Number(diskParts[2]) || null,
      usePct: String(diskParts[3] || '').replace('%', '') || '—',
    },
    service: {
      active: svcActive,
      activeState: kv.ActiveState || svcActive,
      subState: kv.SubState || '—',
      pid: Number(kv.MainPID) || null,
      memory: Number.isFinite(memory) && memory > 0 ? memory : null,
      startedAt: kv.ExecMainStartTimestamp || null,
    },
    http: { status: httpStatus, ms: Number.isFinite(httpMs) ? httpMs : null },
    nginx: section(r.stdout, 'NGINX') || 'unknown',
    postgresql: section(r.stdout, 'PG') || 'unknown',
    db: {
      activeState: dbKv.ActiveState || section(r.stdout, 'PG') || 'unknown',
      subState: dbKv.SubState || '—',
      pid: Number(dbKv.MainPID) || null,
      portListening: dbListen,
    },
    build: {
      modifiedAt: buildLines[0] || '—',
      buildId: buildLines[1] || '—',
      version: buildLines[2] || '—',
      appDir: server.appDir || '/opt/agilecampus/app',
    },
    raw: r.stdout,
  };
}

export async function remoteLogs(server, dataRoot, { source = 'app', lines = 200 } = {}) {
  const n = Math.min(2000, Math.max(20, Number(lines) || 200));
  const prefix = commandPrefix(server);
  const units = { app: server.service, nginx: 'nginx', postgresql: 'postgresql' };
  let cmd;
  if (source === 'system') {
    cmd = `${prefix}journalctl -n ${n} --no-pager -o short-iso`;
  } else {
    const unit = units[source] || server.service;
    cmd = `${prefix}journalctl -u ${unit} -n ${n} --no-pager -o short-iso`;
  }
  const r = await runSsh(server, dataRoot, cmd, { timeoutMs: 25000 });
  return { ok: r.code === 0, source, lines: n, text: (r.stdout + (r.stderr ? `\n${r.stderr}` : '')).trim().slice(0, MAX_OUTPUT), error: r.code === 0 ? null : r.stderr.trim().slice(0, 500) };
}

export async function restartRemote(server, dataRoot) {
  const prefix = commandPrefix(server);
  const svc = server.service;
  const port = server.localPort;
  const script = `
set +e
${prefix}systemctl restart ${svc}
echo "restart_exit=$?"
for i in $(seq 1 25); do
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://127.0.0.1:${port}/login 2>/dev/null)
  if [ "$code" = "200" ]; then echo "ready_after=\${i}s"; break; fi
  sleep 1
done
${prefix}systemctl is-active ${svc}
`;
  const r = await runSsh(server, dataRoot, script, { timeoutMs: 60000 });
  return { ok: r.code === 0, text: (r.stdout + (r.stderr ? `\n${r.stderr}` : '')).trim(), error: r.code === 0 ? null : r.stderr.trim().slice(0, 500) };
}

export async function execRemote(server, dataRoot, command, { timeoutMs = 60000, onData = null, job = null } = {}) {
  const cmd = String(command || '').trim();
  if (!cmd) throw new Error('命令不能为空');
  if (cmd.length > 8000) throw new Error('命令过长（上限 8000 字符）');
  const t = Math.min(1800000, Math.max(5000, Number(timeoutMs) || 60000));
  const r = await runSsh(server, dataRoot, `bash -lc ${shQuote(cmd)}`, { timeoutMs: t, onData, job });
  return {
    ok: r.code === 0,
    code: r.code,
    timedOut: r.timedOut,
    durationMs: r.durationMs,
    stdout: r.stdout,
    stderr: r.stderr,
  };
}

export function scpExe() {
  const explicit = process.env.AC_SCP_EXE?.trim();
  if (explicit) return explicit;
  if (process.platform === 'win32') {
    const p = path.join(process.env.SystemRoot || 'C:\Windows', 'System32', 'OpenSSH', 'scp.exe');
    if (fs.existsSync(p)) return p;
  }
  return 'scp';
}

function scpBaseArgs(server, dataRoot) {
  return [
    '-i', expandHome(server.keyPath),
    '-P', String(server.port || 22),
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=15',
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', `UserKnownHostsFile=${knownHostsArg(dataRoot)}`,
  ];
}

function runScp(args, timeoutMs = 300000) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(scpExe(), args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ code: -1, stdout: '', stderr: `无法启动 scp：${e.message}` });
      return;
    }
    let stdout = '', stderr = '';
    const timer = setTimeout(async () => {
      try { await killTree(child); } catch { try { child.kill(); } catch {} }
    }, timeoutMs);
    child.stdout?.on('data', (d) => { if (stdout.length < 65536) stdout += d.toString('utf8'); });
    child.stderr?.on('data', (d) => { if (stderr.length < 65536) stderr += d.toString('utf8'); });
    child.once('error', (e) => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: e.message }); });
    child.once('close', (code) => { clearTimeout(timer); resolve({ code: code === null ? -1 : code, stdout, stderr }); });
  });
}

export async function scpToRemote(server, dataRoot, localPath, remotePath, { timeoutMs = 30 * 60 * 1000 } = {}) {
  const local = expandHome(localPath);
  if (!fs.existsSync(local)) throw new Error(`本机文件不存在：${local}`);
  const r = await runScp([...scpBaseArgs(server, dataRoot), local, `${hostArg(server)}:${remotePath}`], timeoutMs);
  if (r.code !== 0) throw new Error(`上传失败：${(r.stderr || r.stdout || '').trim().slice(0, 500)}`);
  return { ok: true, bytes: fs.statSync(local).size };
}

export async function scpFromRemote(server, dataRoot, remotePath, localPath, { timeoutMs = 30 * 60 * 1000 } = {}) {
  const local = expandHome(localPath);
  fs.mkdirSync(path.dirname(local), { recursive: true });
  const r = await runScp([...scpBaseArgs(server, dataRoot), `${hostArg(server)}:${remotePath}`, local], timeoutMs);
  if (r.code !== 0) throw new Error(`下载失败：${(r.stderr || r.stdout || '').trim().slice(0, 500)}`);
  return { ok: true, bytes: fs.existsSync(local) ? fs.statSync(local).size : 0, path: local };
}

export async function testConnection(server, dataRoot) {
  const r = await runSsh(server, dataRoot, 'echo connected; uname -s', { timeoutMs: 15000 });
  return { ok: r.code === 0 && r.stdout.includes('connected'), text: (r.stdout + (r.stderr ? `\n${r.stderr}` : '')).trim() };
}
