// 远程部署与运维动作（第二阶段）。
//
// 所有动作都通过 SSH 执行固定脚本；用户输入只进入经过单引号转义的路径/分支/
// 环境变量值。没有远端 agent，也没有额外开放端口。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnInto, detachedJob } from './jobs.mjs';
import { nodeExe, npmCliPath } from './nodebin.mjs';
import { execRemote, scpToRemote, scpFromRemote, probeServer } from './remote.mjs';

const MAX = 30 * 60 * 1000;

function root(server) {
  return String(server.rootDir || '/opt/agilecampus').replace(/\/+$/, '');
}
function appDir(server) {
  return server.appDir || `${root(server)}/app`;
}
function envFile(server) {
  return server.envFile || `${root(server)}/app.env`;
}
function sourceDir(server) {
  return server.sourceDir || `${root(server)}/src`;
}
function backupsDir(server) {
  return `${root(server)}/backups`;
}
function uploadsDir(server) {
  return `${root(server)}/data/uploads`;
}
function serviceUser(server) {
  return server.serviceUser || 'agilecampus';
}
function nodeBin(server) {
  return server.nodeBin || '/opt/node22/bin';
}
function q(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}
function prefix(server) {
  return server.useSudo ? 'sudo -n ' : '';
}
function rootScript(server, body) {
  return `set -e\nROOT=${q(root(server))}\nAPP=${q(appDir(server))}\nENV_FILE=${q(envFile(server))}\n${body}`;
}
function sourceEnv(server) {
  return `set -a; . ${q(envFile(server))}; set +a`;
}

/**
 * 远程长任务的阶段标记。job.phases 由 hub 按操作传入，例如
 * deploy = { prepare:0, build:1, switch:2, start:3 }。
 * 同一阶段重复上报由 Job.step 忽略，只更新说明，不会让进度回退。
 */
function phase(job, name, detail = '') {
  const idx = job?.phases?.[name];
  if (Number.isInteger(idx)) job.step(idx, detail);
  else if (job && detail) job.stepDetail(job.currentStep, detail);
}
function phaseDetail(job, name, detail) {
  const idx = job?.phases?.[name];
  if (Number.isInteger(idx)) job.stepDetail(idx, detail);
  else if (job && detail) job.stepDetail(job.currentStep, detail);
}

/** 部署版本标识：只允许安全字符，写入服务器源码/发布目录的版本标记文件。 */
function safeVersion(version) {
  const v = String(version || '').trim();
  if (!/^[A-Za-z0-9._-]{4,100}$/.test(v)) throw new Error('部署版本标识不合法');
  return v;
}

/** 以源码包内容哈希作为版本标识：同一份源码上传与产物发布共用同一个版本号。 */
export function sourceVersionOfFile(file) {
  const actual = path.resolve(String(file || '').trim());
  if (!actual || !fs.existsSync(actual)) throw new Error('本机源码包不存在');
  return `src-${crypto.createHash('sha256').update(fs.readFileSync(actual)).digest('hex').slice(0, 16)}`;
}

function systemTarExe() {
  if (process.platform === 'win32') {
    const p = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    if (fs.existsSync(p)) return p;
  }
  return 'tar';
}

/**
 * 把本机源码目录打成 tar.gz（排除 node_modules/.next/.git/.env/data 等本地产物）。
 * 每次部署（包括本机构建、Git 本机构建、纯产物）都要把源码送一份到服务器，
 * 这样服务器上的「修复表结构」才是在当前部署版本的 schema 上执行。
 */
export async function createLocalSourceArchive(localRepo, tmpRoot, job = null) {
  const repo = path.resolve(String(localRepo || '').trim());
  if (!repo || !fs.existsSync(path.join(repo, 'package.json'))) {
    throw new Error('本机源码目录不存在或缺少 package.json');
  }
  fs.mkdirSync(tmpRoot, { recursive: true });
  const archive = path.join(tmpRoot, `source-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}.tgz`);
  const excludes = [
    'node_modules', '.next', '.git', 'data', '.security', '.vscode',
    '.env', '.env.*', 'coverage', '.vercel', '.playwright-mcp',
  ];
  const args = ['-czf', archive, '-C', repo];
  for (const name of excludes) args.push('--exclude', name, '--exclude', `./${name}`);
  args.push('.');
  const j = job || detachedJob('source', '打包源码', ['打包源码']);
  const r = await spawnInto(j, systemTarExe(), args, { timeoutMs: 10 * 60 * 1000 });
  if (r.code !== 0) {
    fs.rmSync(archive, { force: true });
    throw new Error('本机源码打包失败，请查看上方输出。');
  }
  return archive;
}

async function writeSourceVersionMarker(server, dataRoot, version, extra = {}, job = null) {
  const ver = safeVersion(version);
  const marker = Buffer.from(JSON.stringify({
    version: ver,
    syncedAt: new Date().toISOString(),
    ...extra,
  }), 'utf8').toString('base64');
  const src = sourceDir(server);
  await run(server, dataRoot, rootScript(server, `
mkdir -p ${q(src)}
printf '%s' ${q(marker)} | base64 -d > ${q(src)}/.ac-source.json
chmod 644 ${q(src)}/.ac-source.json 2>/dev/null || true
`), 30000, job);
  return ver;
}

/** 上传源码包到服务器源码目录（保留 node_modules 供远程 db:push 使用），并写入版本标记。 */
export async function uploadSourceArchiveToRemote(server, dataRoot, localArchive, version, job = null) {
  const local = path.resolve(String(localArchive || '').trim());
  if (!local || !fs.existsSync(local)) throw new Error('配套源码包不存在');
  const ver = safeVersion(version);
  const src = sourceDir(server);
  const remoteTgz = `${root(server)}/tmp/source-sync-${Date.now().toString(36)}.tgz`;
  phaseDetail(job, 'build', '上传源码到服务器…');
  await scpToRemote(server, dataRoot, local, remoteTgz, { timeoutMs: MAX });
  const r = await run(server, dataRoot, rootScript(server, `
SRC=${q(src)}
STAGE="$SRC.new.$$"
rm -rf "$STAGE"; mkdir -p "$STAGE"
tar -xzf ${q(remoteTgz)} -C "$STAGE"
rm -f ${q(remoteTgz)}
if [ -d "$SRC/node_modules" ]; then mv "$SRC/node_modules" "$STAGE/node_modules"; fi
rm -rf "$SRC"
mv "$STAGE" "$SRC"
echo "source-ready"
`), 180000, job);
  if (!String(r.stdout || '').includes('source-ready')) throw new Error('服务器解压源码失败');
  await writeSourceVersionMarker(server, dataRoot, ver, { source: 'archive' }, job);
  return { ok: true, version: ver, path: src };
}

/**
 * 已有部署目录且其源码与服务器源码目录的 schema 一致时，给当前 release 写版本标记。
 * 用于历史部署（旧版启动器部署的、当时还没有版本标记）在重新对齐后修复表结构。
 */
export async function alignCurrentReleaseMarker(server, dataRoot, version, job = null) {
  const ver = safeVersion(version);
  const src = sourceDir(server);
  const marker = Buffer.from(JSON.stringify({
    version: ver,
    alignedAt: new Date().toISOString(),
  }), 'utf8').toString('base64');
  const r = await run(server, dataRoot, rootScript(server, `
SRC=${q(src)}
REL=$(readlink -f "$ROOT/current" 2>/dev/null || true)
[ -n "$REL" ] && [ -d "$REL" ] || { echo "当前没有可对齐的部署版本" >&2; exit 1; }
[ -f "$SRC/src/db/schema.ts" ] || { echo "服务器源码缺少 src/db/schema.ts" >&2; exit 1; }
[ -f "$REL/src/db/schema.ts" ] || { echo "当前部署目录缺少源码文件，请重新部署后再修复表结构" >&2; exit 1; }
if ! cmp -s "$SRC/src/db/schema.ts" "$REL/src/db/schema.ts"; then
  echo "当前部署的 schema 与服务器源码不一致，请重新部署后再修复表结构" >&2
  exit 1
fi
printf '%s' ${q(marker)} | base64 -d > "$REL/.ac-release.json"
chmod 644 "$REL/.ac-release.json" 2>/dev/null || true
echo "release=$(basename "$REL")"
`), 60000, job);
  return { ok: true, version: ver, text: r.stdout };
}

async function run(server, dataRoot, script, timeoutMs = 120000, job = null) {
  const r = await execRemote(server, dataRoot, script, { timeoutMs, job, onData: job ? (stream, chunk) => job.log(stream, chunk) : null });
  if (!r.ok) {
    const detail = (r.stderr || r.stdout || '').trim().slice(-2000);
    const e = new Error(`远程命令失败（退出码 ${r.code}）${detail ? `：\n${detail}` : ''}`);
    e.code = 'REMOTE_COMMAND_FAILED';
    e.result = r;
    throw e;
  }
  return r;
}

async function quiet(server, dataRoot, script, timeoutMs = 60000) {
  return execRemote(server, dataRoot, script, { timeoutMs });
}

/** 把当前项目从「单个 app 目录」迁移到 releases/current，保留旧目录作为初始版本。 */
async function ensureLayout(server, dataRoot) {
  return run(server, dataRoot, rootScript(server, `
mkdir -p "$ROOT/releases" "$ROOT/backups" "$ROOT/data/uploads"
if [ -e "$APP" ] && [ ! -L "$APP" ]; then
  TS=$(date +%Y%m%d-%H%M%S)
  PREV="$ROOT/releases/$TS"
  mv "$APP" "$PREV"
  ln -sfn "releases/$TS" "$ROOT/current"
  ln -sfn current "$APP"
  echo "migrated=$PREV"
fi
if [ ! -e "$APP" ]; then ln -sfn current "$APP"; fi
if [ ! -e "$ROOT/current" ]; then
  LATEST=$(ls -1dt "$ROOT/releases"/* 2>/dev/null | head -1 || true)
  if [ -n "$LATEST" ]; then ln -sfn "releases/$(basename "$LATEST")" "$ROOT/current"; fi
fi
`), 120000);
}

/** 首次接入时补齐 systemd 与 nginx；已经存在的配置不覆盖。 */
async function ensureServiceFiles(server, dataRoot) {
  const svc = server.service;
  const node = `${nodeBin(server)}/node`;
  return run(server, dataRoot, rootScript(server, `
NODE_BIN=${q(node)}
if [ ! -x "$NODE_BIN" ]; then NODE_BIN=$(command -v node || true); fi
if [ -z "$NODE_BIN" ]; then echo "找不到 node 可执行文件" >&2; exit 1; fi
if ! id -u ${q(serviceUser(server))} >/dev/null 2>&1; then
  useradd --system --home ${q(root(server))} --shell /usr/sbin/nologin ${q(serviceUser(server))}
fi
mkdir -p /etc/systemd/system
if [ ! -f "/etc/systemd/system/${svc}.service" ]; then
cat > "/etc/systemd/system/${svc}.service" <<EOF
[Unit]
Description=AgileCampus (${server.name || svc})
After=network.target postgresql.service
Wants=postgresql.service

[Service]
Type=simple
User=${serviceUser(server)}
Group=${serviceUser(server)}
WorkingDirectory=$APP
EnvironmentFile=$ENV_FILE
ExecStart=$NODE_BIN server.js
Restart=on-failure
RestartSec=3
LimitNOFILE=65535
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF
fi
systemctl daemon-reload
systemctl enable ${svc} >/dev/null 2>&1 || true
if command -v nginx >/dev/null 2>&1 && [ ! -f "/etc/nginx/sites-enabled/${svc}" ]; then
cat > "/etc/nginx/sites-available/${svc}" <<EOF
server {
    listen 80 default_server;
    listen [::]:80 default_server;
    server_name ${server.host} _;
    client_max_body_size 1100m;
    proxy_request_buffering off;
    location / {
        proxy_pass http://127.0.0.1:${server.localPort};
        proxy_http_version 1.1;
        proxy_set_header Host \\$host;
        proxy_set_header X-Real-IP \\$remote_addr;
        proxy_set_header X-Forwarded-For \\$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \\$scheme;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
}
EOF
  ln -sfn "/etc/nginx/sites-available/${svc}" "/etc/nginx/sites-enabled/${svc}"
  rm -f /etc/nginx/sites-enabled/default
  nginx -t >/dev/null && systemctl reload nginx
fi
`), 120000);
}

async function waitHttp(server, dataRoot, timeoutSec = 25) {
  const r = await quiet(server, dataRoot, `
for i in $(seq 1 ${timeoutSec}); do
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://127.0.0.1:${server.localPort}/login 2>/dev/null)
  [ "$code" = "200" ] && { echo "ready=\${i}s"; exit 0; }
  sleep 1
done
exit 1
`, (timeoutSec + 5) * 1000);
  return { ok: r.code === 0, text: (r.stdout + (r.stderr || '')).trim() };
}

export async function serviceAction(server, dataRoot, action) {
  if (!['start', 'stop', 'restart'].includes(action)) throw new Error('未知应用操作');
  const cmd = `${prefix(server)}systemctl ${action} ${server.service}`;
  const r = await quiet(server, dataRoot, `${cmd}; echo exit=$?; ${prefix(server)}systemctl is-active ${server.service}`, 60000);
  const text = (r.stdout + (r.stderr || '')).trim();
  const exitOk = text.includes('exit=0');
  let ready = null;
  if (action !== 'stop') ready = await waitHttp(server, dataRoot);
  return { action, ok: exitOk && (action === 'stop' || ready?.ok !== false), text, ready };
}

export async function shutdownRemote(server, dataRoot) {
  const app = await serviceAction(server, dataRoot, 'stop');
  const db = await pgAction(server, dataRoot, 'stop');
  return { ok: app.ok && db.ok, app, db, text: `应用：${app.text}
数据库：${db.text}` };
}

export async function pgAction(server, dataRoot, action) {
  if (!['start', 'stop', 'restart'].includes(action)) throw new Error('未知数据库操作');
  const r = await quiet(server, dataRoot, `${prefix(server)}systemctl ${action} postgresql; echo exit=$?; ${prefix(server)}systemctl is-active postgresql`, 120000);
  const text = (r.stdout + (r.stderr || '')).trim();
  return { action, ok: text.includes('exit=0'), text };
}

export async function listReleases(server, dataRoot) {
  const r = await run(server, dataRoot, rootScript(server, `
ls -1dt "$ROOT/releases"/* 2>/dev/null | sed 's#.*/##' || true
echo "@@CURRENT"
readlink "$ROOT/current" 2>/dev/null | sed 's#.*/##' || true
`));
  const [list, cur] = r.stdout.split('@@CURRENT');
  return {
    releases: list.split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
    current: (cur || '').trim() || null,
  };
}

export async function rollbackRelease(server, dataRoot, release) {
  const name = String(release || '').trim();
  if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new Error('版本名不合法');
  await ensureLayout(server, dataRoot);
  await run(server, dataRoot, rootScript(server, `
[ -d "$ROOT/releases/${name}" ] || { echo "版本不存在" >&2; exit 1; }
ln -sfn "releases/${name}" "$ROOT/current"
`));
  return serviceAction(server, dataRoot, 'restart');
}

/**
 * 在远端后台跑长脚本，日志落到服务器文件，由中枢短连接轮询。
 *
 * Next 构建在 1 核 2GB 上很容易让一条长时间挂着的 SSH 会话被网络/负载打断；
 * SSH 一断，远端构建会收到 SIGHUP，立刻失败（表现为退出码 -1、日志停在半截）。
 * 所以长任务必须脱离 SSH 会话，轮询日志而不是一直占着连接。
 */
async function runDetached(server, dataRoot, script, job, { timeoutMs = MAX } = {}) {
  const id = `remote-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const S = `${root(server)}/tmp/${id}.sh`;
  const L = `${root(server)}/tmp/${id}.log`;
  const ST = `${root(server)}/tmp/${id}.status`;
  const PID = `${root(server)}/tmp/${id}.pid`;
  const b64 = Buffer.from(script, 'utf8').toString('base64');
  await run(server, dataRoot, rootScript(server, `
mkdir -p "$ROOT/tmp"
printf '%s' ${q(b64)} | base64 -d > ${q(S)}
chmod 700 ${q(S)}
rm -f ${q(L)} ${q(ST)} ${q(PID)}
nohup setsid bash -c 'bash "$1"; echo $? > "$2"' _ ${q(S)} ${q(ST)} > ${q(L)} 2>&1 < /dev/null &
echo $! > ${q(PID)}
`), 30000, job);
  let lineCount = 0;
  const started = Date.now();
  let sshFails = 0;
  let lastText = '';
  while (Date.now() - started < timeoutMs) {
    if (job?.status === 'cancelled') {
      await quiet(server, dataRoot, rootScript(server, `
PID=$(cat ${q(PID)} 2>/dev/null || true)
[ -n "$PID" ] && kill -TERM "$PID" 2>/dev/null || true
rm -f ${q(S)} ${q(L)} ${q(ST)} ${q(PID)}
`), 15000).catch(() => {});
      throw new Error('远端任务已取消');
    }
    await new Promise((r) => setTimeout(r, 1500));
    let r;
    try {
      r = await quiet(server, dataRoot, rootScript(server, `
if [ -f ${q(L)} ]; then tail -n +$(( ${lineCount} + 1 )) ${q(L)}; fi
echo "@@STATUS"
[ -f ${q(ST)} ] && cat ${q(ST)} || true
`), 25000);
    } catch (e) {
      sshFails += 1;
      if (sshFails >= 8) throw new Error(`等待远端构建时 SSH 连续失败：${e.message}`);
      continue;
    }
    if (r.code !== 0) {
      sshFails += 1;
      if (sshFails >= 8) throw new Error(`等待远端构建时 SSH 连续失败：${(r.stderr || '').trim()}`);
      continue;
    }
    sshFails = 0;
    const out = r.stdout || '';
    const at = out.indexOf('@@STATUS');
    const chunk = at >= 0 ? out.slice(0, at) : out;
    const status = at >= 0 ? out.slice(at + 8).trim() : '';
    if (chunk) {
      lastText += chunk;
      const lines = chunk.split('\n');
      if (chunk.endsWith('\n')) lines.pop();
      lineCount += lines.length;
      job?.log('out', chunk);
    }
    if (status !== '') {
      const code = Number(status);
      await run(server, dataRoot, rootScript(server, `rm -f ${q(S)} ${q(L)} ${q(ST)} ${q(PID)}`), 20000).catch(() => {});
      if (code !== 0) {
        const e = new Error(`远端脚本失败（退出码 ${code}）\n${lastText.slice(-3000)}`);
        e.code = 'REMOTE_COMMAND_FAILED';
        throw e;
      }
      return { ok: true, text: lastText };
    }
  }
  throw new Error('远端构建超时（30 分钟）。进程可能仍在服务器上运行，请查看 /opt/agilecampus/tmp 下的日志。');
}

async function assembleFromSource(server, dataRoot, version) {
  const ver = safeVersion(version);
  const src = sourceDir(server);
  const marker = Buffer.from(JSON.stringify({
    version: ver,
    builtAt: new Date().toISOString(),
  }), 'utf8').toString('base64');
  const script = rootScript(server, `
${sourceEnv(server)}
unset NODE_ENV
export PATH=${q(nodeBin(server))}:$PATH
export NODE_OPTIONS=--max-old-space-size=2048
export AC_SKIP_TYPECHECK=1
cd ${q(src)}
npm install --prefer-offline --no-audit --no-fund
export NEXT_TELEMETRY_DISABLED=1
npm run build
REL="$ROOT/releases/$(date +%Y%m%d-%H%M%S)"
mkdir -p "$REL/.next"
cp -a .next/standalone/. "$REL/"
cp -a .next/static "$REL/.next/static"
cp -a public "$REL/public"
find "$REL" -maxdepth 1 -name '.env*' -delete
chown -R ${q(serviceUser(server))}:${q(serviceUser(server))} "$REL" 2>/dev/null || true
if [ -n "$(readlink "$ROOT/current" 2>/dev/null)" ]; then
  ln -sfn "releases/$(basename "$(readlink "$ROOT/current")")" "$ROOT/prev-current" 2>/dev/null || true
fi
printf '%s' ${q(marker)} | base64 -d > "$REL/.ac-release.json"
chmod 644 "$REL/.ac-release.json" 2>/dev/null || true
ln -sfn "releases/$(basename "$REL")" "$ROOT/current"
echo "release=$(basename "$REL")"
`);
  return script;
}

export async function deployArtifact(server, dataRoot, localArtifact, job = null, opts = {}) {
  const local = path.resolve(String(localArtifact || '').trim());
  if (!local || !fs.existsSync(local)) throw new Error('本机构建产物不存在，请检查路径');
  let version = opts.version ? safeVersion(opts.version) : null;
  if (!opts.sourceSynced) {
    if (!opts.sourceArchive) {
      throw new Error('使用产物部署时必须同时提供对应源码包（tar.gz），启动器会把源码同步到服务器并做版本对齐。');
    }
    const sourceLocal = path.resolve(String(opts.sourceArchive).trim());
    if (!sourceLocal || !fs.existsSync(sourceLocal)) throw new Error('配套源码包不存在');
    version = version || sourceVersionOfFile(sourceLocal);
    await uploadSourceArchiveToRemote(server, dataRoot, sourceLocal, version, job);
  } else if (!version) {
    throw new Error('缺少源码版本标识，无法部署产物');
  }
  const releaseMarker = Buffer.from(JSON.stringify({
    version,
    builtAt: new Date().toISOString(),
  }), 'utf8').toString('base64');
  await serviceAction(server, dataRoot, 'stop');
  await ensureLayout(server, dataRoot);
  await ensureServiceFiles(server, dataRoot);
  const id = `release-${Date.now().toString(36)}`;
  const hash = crypto.createHash('sha256').update(fs.readFileSync(local)).digest('hex').slice(0, 24);
  const cacheDir = `${root(server)}/tmp/artifacts`;
  const remoteTgz = `${cacheDir}/${hash}.tgz`;
  try {
    await run(server, dataRoot, rootScript(server, `mkdir -p "$ROOT/tmp/artifacts" "$ROOT/releases"`), 120000, job);
    const cached = await quiet(server, dataRoot, rootScript(server, `[ -s ${q(remoteTgz)} ] && echo yes || echo no`), 20000);
    if (cached.stdout.trim() !== 'yes') {
      const tmp = `${root(server)}/tmp/upload-${id}.tgz`;
      await scpToRemote(server, dataRoot, local, tmp, { timeoutMs: MAX });
      await run(server, dataRoot, rootScript(server, `mv ${q(tmp)} ${q(remoteTgz)}; ls -1t "$ROOT/tmp/artifacts"/*.tgz 2>/dev/null | tail -n +4 | xargs -r rm -f`));
    }
    phase(job, 'switch', '切换 release…');
    const r = await run(server, dataRoot, rootScript(server, `
PREV=$(readlink "$ROOT/current" 2>/dev/null || true)
REL="$ROOT/releases/${id}"
rm -rf "$REL"; mkdir -p "$REL"
tar -xzf ${q(remoteTgz)} -C "$REL"
if [ ! -f "$REL/server.js" ]; then echo "产物缺少 server.js" >&2; exit 1; fi
find "$REL" -maxdepth 1 -name '.env*' -delete
chown -R ${q(serviceUser(server))}:${q(serviceUser(server))} "$REL" 2>/dev/null || true
echo "$PREV" > "$ROOT/prev-current"
printf '%s' ${q(releaseMarker)} | base64 -d > "$REL/.ac-release.json"
chmod 644 "$REL/.ac-release.json" 2>/dev/null || true
ln -sfn "releases/${id}" "$ROOT/current"
echo "release=${id}"
echo "prev=$PREV"
`), MAX, job);
    phase(job, 'start', '启动应用…');
    const started = await serviceAction(server, dataRoot, 'restart');
    if (!started.ok) throw new Error('新版本已切换，但应用未在端口上就绪，请查看日志或回滚。');
    return { ok: true, release: id, version, previous: (r.stdout.match(/prev=(.*)/)?.[1] || '').trim(), text: r.stdout, started };
  } catch (e) {
    // 部署失败时尽量切回上一版本，但不要把原始错误吞掉
    await quiet(server, dataRoot, rootScript(server, `
PREV=$(cat "$ROOT/prev-current" 2>/dev/null || true)
PREV=$(basename "$PREV" 2>/dev/null || true)
if [ -n "$PREV" ] && [ -d "$ROOT/releases/$PREV" ]; then ln -sfn "releases/$PREV" "$ROOT/current"; fi
`), 30000).catch(() => {});
    // 失败/取消时旧版本可能已被停掉，尽力把上一版重新拉起来，避免整站一直 502。
    await serviceAction(server, dataRoot, 'start').catch(() => {});
    throw e;
  }
}

/**
 * 本地源码 → 本机构建 → 自动打包上传 → 服务器切换 release。
 * 这是给「不想手工准备 Linux 产物」的场景用的；构建发生在本机，服务器只接收产物。
 */
/**
 * 目标 Linux 时，把 standalone 里与当前 Windows 绑定的原生包替换成目标平台的包。
 * Next 的 JS 产物本身是跨平台的；真正会挑平台的是 sharp（以及它依赖的 libvips）。
 * 目前项目没有使用 next/image，但为了以后不埋雷，仍然按目标架构拉取对应 sharp。
 */
async function adaptNativeForTarget(stage, target, job, tmpRoot) {
  const sharpDir = path.join(stage, 'node_modules', 'sharp');
  if (!fs.existsSync(sharpDir)) return;
  let pkg;
  try { pkg = JSON.parse(fs.readFileSync(path.join(sharpDir, 'package.json'), 'utf8')); } catch { return; }
  const arch = target.arch === 'arm64' ? 'arm64' : 'x64';
  const opt = pkg.optionalDependencies || {};
  const platformPkg = `@img/sharp-linux-${arch}`;
  const vipsPkg = `@img/sharp-libvips-linux-${arch}`;
  if (!opt[platformPkg]) {
    job?.line('warn', `目标平台 ${target.os}：sharp 没有声明 ${platformPkg}，跳过原生模块替换。`);
    return;
  }
  const tar = process.platform === 'win32'
    ? path.join(process.env.SystemRoot || 'C:\Windows', 'System32', 'tar.exe')
    : 'tar';
  const packs = [[platformPkg, opt[platformPkg]], [vipsPkg, opt[vipsPkg]]].filter(([, v]) => v);
  fs.mkdirSync(tmpRoot, { recursive: true });
  const npm = npmCliPath();
  for (const [name, version] of packs) {
    const tmp = path.join(tmpRoot, name.replace(/[\/]/g, '_'));
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp, { recursive: true });
    job?.line('out', `拉取目标平台原生包 ${name}@${version}…`);
    const pack = await spawnInto(job, nodeExe(), [npm, 'pack', `${name}@${version}`, '--pack-destination', tmp], {
      cwd: tmpRoot,
      env: { ...process.env, npm_config_ignore_scripts: 'true' },
      timeoutMs: 5 * 60 * 1000,
    });
    if (pack.code !== 0) throw new Error(`拉取 ${name}@${version} 失败。`);
    const tgz = fs.readdirSync(tmp).find((f) => f.endsWith('.tgz'));
    if (!tgz) throw new Error(`npm pack 没有生成 ${name} 的压缩包。`);
    const extract = path.join(tmp, 'extract');
    fs.mkdirSync(extract, { recursive: true });
    const x = await spawnInto(job, tar, ['-xzf', path.join(tmp, tgz), '-C', extract], { timeoutMs: 120000 });
    if (x.code !== 0) throw new Error(`解压 ${name} 失败。`);
    const dest = path.join(stage, 'node_modules', ...name.split('/'));
    fs.rmSync(dest, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(path.join(extract, 'package'), dest, { recursive: true });
  }
  const imgDir = path.join(stage, 'node_modules', '@img');
  if (fs.existsSync(imgDir)) {
    for (const name of fs.readdirSync(imgDir)) {
      if (/win32/i.test(name)) fs.rmSync(path.join(imgDir, name), { recursive: true, force: true });
    }
  }
  job?.line('out', `已把 sharp 原生模块切换为目标平台 linux-${arch}。`);
}

export async function deployLocalBuild(server, dataRoot, { localRepo, job = null } = {}) {
  const repo = path.resolve(String(localRepo || '').trim());
  if (!repo || !fs.existsSync(path.join(repo, 'package.json'))) throw new Error('本机源码目录不存在或缺少 package.json');
  let target = null;
  try {
    const status = await probeServer(server, dataRoot);
    if (status.ok) target = { os: /linux/i.test(status.os) ? 'linux' : (/win/i.test(status.os) ? 'windows' : status.os), arch: status.arch };
  } catch {}
  if (target) job?.line('out', `目标平台：${target.os} · ${target.arch}；本机平台：${process.platform} · ${process.arch}`);
  if (target?.os === 'linux' && process.platform !== 'linux') {
    job?.line('out', '目标为 Linux，本机不是 Linux：将替换 sharp 等平台原生包后再上传。');
  }
  const id = `local-${Date.now().toString(36)}`;
  const stage = path.join(dataRoot, 'tmp', `local-release-${id}`);
  const artifact = path.join(dataRoot, 'tmp', `${id}.tgz`);
  let sourceArchive = null;
  const env = { ...process.env, AUTH_SECRET: 'local-build-placeholder', AGILECAMPUS_URL: 'http://localhost', AC_SKIP_TYPECHECK: '1', NEXT_TELEMETRY_DISABLED: '1', NODE_OPTIONS: '--max-old-space-size=4096' };
  delete env.NODE_ENV;
  try {
    phaseDetail(job, 'build', '本机安装依赖…');
    const npm = npmCliPath();
    const inst = await spawnInto(job, nodeExe(), [npm, 'install', '--prefer-offline', '--no-audit', '--no-fund'], { cwd: repo, env, timeoutMs: 30 * 60 * 1000 });
    if (inst.code !== 0) throw new Error('本机依赖安装失败，请查看上方日志。');
    phaseDetail(job, 'build', '本机构建 Next.js…');
    const build = await spawnInto(job, nodeExe(), [npm, 'run', 'build'], { cwd: repo, env, timeoutMs: 60 * 60 * 1000 });
    if (build.code !== 0) throw new Error('本机构建失败，请查看上方日志。');
    phaseDetail(job, 'build', '整理 standalone 产物并打包…');
    fs.rmSync(stage, { recursive: true, force: true });
    fs.mkdirSync(path.join(stage, '.next'), { recursive: true });
    const standalone = path.join(repo, '.next', 'standalone');
    if (!fs.existsSync(path.join(standalone, 'server.js'))) {
      throw new Error('本机构建没有生成 .next/standalone/server.js，请确认 next.config 的 output 为 standalone。');
    }
    fs.cpSync(standalone, stage, { recursive: true });
    if (fs.existsSync(path.join(repo, '.next', 'static'))) {
      fs.cpSync(path.join(repo, '.next', 'static'), path.join(stage, '.next', 'static'), { recursive: true });
    }
    if (fs.existsSync(path.join(repo, 'public'))) {
      fs.cpSync(path.join(repo, 'public'), path.join(stage, 'public'), { recursive: true });
    }
    if (target?.os === 'linux' && process.platform !== 'linux') {
      await adaptNativeForTarget(stage, target, job, dataRoot);
    }
    for (const name of fs.readdirSync(stage)) {
      if (name === '.env' || name.startsWith('.env.')) fs.rmSync(path.join(stage, name), { force: true });
    }
    const tar = process.platform === 'win32'
      ? path.join(process.env.SystemRoot || 'C:\Windows', 'System32', 'tar.exe')
      : 'tar';
    const packed = await spawnInto(job, tar, ['-czf', artifact, '-C', stage, '.'], { timeoutMs: 30 * 60 * 1000 });
    if (packed.code !== 0) throw new Error('本地产物打包失败。');
    phaseDetail(job, 'build', '上传源码…');
    sourceArchive = await createLocalSourceArchive(repo, path.join(dataRoot, 'tmp'), job);
    const version = sourceVersionOfFile(sourceArchive);
    try {
      await uploadSourceArchiveToRemote(server, dataRoot, sourceArchive, version, job);
    } finally {
      fs.rmSync(sourceArchive, { force: true });
      sourceArchive = null;
    }
    phaseDetail(job, 'build', '上传产物…');
    const result = await deployArtifact(server, dataRoot, artifact, job, { version, sourceSynced: true });
    return { ...result, mode: 'local-build' };
  } finally {
    if (sourceArchive) fs.rmSync(sourceArchive, { force: true });
    fs.rmSync(stage, { recursive: true, force: true });
    fs.rmSync(artifact, { force: true });
  }
}

/**
 * 远程 Git 分支 → 本机缓存克隆 → 本机构建 → 上传产物。
 *
 * 这条链路专门绕开服务器上的 next build：1 核 2GB 的机器做 Turbopack 生产构建
 * 会把内存和 swap 吃满，而且一旦 SSH 控制台断开就很难判断构建到底有没有进展。
 * 缓存目录只按仓库地址隔离，切换分支时 fetch/reset 到最新 commit；node_modules
 * 留在缓存里复用，避免每次部署都从零安装。
 */
export async function deployGitLocal(server, dataRoot, { repoUrl, branch = 'main', job = null } = {}) {
  const url = String(repoUrl || '').trim();
  if (!/^https?:\/\/|^git@/.test(url)) throw new Error('Git 仓库地址不合法');
  const br = String(branch || 'main').trim();
  if (!/^[A-Za-z0-9_][A-Za-z0-9._/-]*$/.test(br) || br.includes('..')) throw new Error('Git 分支名不合法');

  const cacheRoot = path.join(dataRoot, 'tmp', 'git-build');
  fs.mkdirSync(cacheRoot, { recursive: true });
  const cacheKey = crypto.createHash('sha256').update(url).digest('hex').slice(0, 20);
  const repo = path.join(cacheRoot, cacheKey);
  const git = process.platform === 'win32' ? 'git.exe' : 'git';
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  const displayArgs = (args) => ['git', ...args.map((a) => (a === url ? '<repo>' : a))].join(' ');

  if (fs.existsSync(path.join(repo, '.git'))) {
    job?.line('out', `更新本地缓存仓库（${br}）…`);
    phaseDetail(job, 'build', `拉取 Git 分支 ${br}…`);
    const fetch = await spawnInto(job, git, ['-C', repo, 'fetch', '--depth', '1', 'origin', br], {
      cwd: cacheRoot,
      env,
      timeoutMs: 10 * 60 * 1000,
      display: displayArgs(['-C', repo, 'fetch', '--depth', '1', 'origin', br]),
    });
    if (fetch.code !== 0) throw new Error('拉取远程 Git 分支失败，请检查仓库地址、分支名和网络。');
    const reset = await spawnInto(job, git, ['-C', repo, 'reset', '--hard', 'FETCH_HEAD'], {
      cwd: cacheRoot,
      env,
      timeoutMs: 2 * 60 * 1000,
      display: displayArgs(['-C', repo, 'reset', '--hard', 'FETCH_HEAD']),
    });
    if (reset.code !== 0) throw new Error('切换到拉取到的 Git commit 失败。');
  } else {
    fs.rmSync(repo, { recursive: true, force: true });
    phaseDetail(job, 'build', `克隆 Git 分支 ${br}…`);
    const clone = await spawnInto(job, git, ['clone', '--depth', '1', '--branch', br, url, repo], {
      cwd: cacheRoot,
      env,
      timeoutMs: 15 * 60 * 1000,
      display: displayArgs(['clone', '--depth', '1', '--branch', br, url, repo]),
    });
    if (clone.code !== 0) throw new Error('克隆远程 Git 仓库失败，请检查仓库地址、分支名和网络。');
  }

  phaseDetail(job, 'build', '在本机构建 Next.js…');
  const result = await deployLocalBuild(server, dataRoot, { localRepo: repo, job });
  return { ...result, mode: 'git-local', repoUrl: url, branch: br, repoDir: repo };
}

export async function deploySource(server, dataRoot, { localSource, repoUrl, branch = 'main', job = null }) {
  await serviceAction(server, dataRoot, 'stop');
  await ensureLayout(server, dataRoot);
  await ensureServiceFiles(server, dataRoot);
  const src = sourceDir(server);
  let restore = '';
  let version = '';
  phaseDetail(job, 'build', localSource ? '上传源码包…' : '同步 Git 源码…');
  if (localSource) {
    const local = path.resolve(String(localSource).trim());
    if (!local || !fs.existsSync(local)) throw new Error('本机源码包不存在');
    version = sourceVersionOfFile(local);
    const remoteTgz = `${root(server)}/tmp/source-${Date.now().toString(36)}.tgz`;
    await scpToRemote(server, dataRoot, local, remoteTgz, { timeoutMs: MAX });
    await run(server, dataRoot, rootScript(server, `
STAGE=${q(src)}.new
rm -rf "$STAGE"; mkdir -p "$STAGE"
tar -xzf ${q(remoteTgz)} -C "$STAGE"
rm -f ${q(remoteTgz)}
[ -d ${q(src)}/node_modules ] && mv ${q(src)}/node_modules "$STAGE/node_modules" || true
[ -d ${q(src)}/.next ] && mv ${q(src)}/.next "$STAGE/.next" || true
rm -rf ${q(src)}
mv "$STAGE" ${q(src)}
`));
    await writeSourceVersionMarker(server, dataRoot, version, { source: 'archive' }, job);
  } else {
    const url = String(repoUrl || '').trim();
    if (!/^https?:\/\/|^git@/.test(url)) throw new Error('Git 仓库地址不合法');
    await runDetached(server, dataRoot, rootScript(server, `
export GIT_TERMINAL_PROMPT=0
if [ -d ${q(src)}/.git ]; then
  git -C ${q(src)} fetch --depth 1 origin ${q(branch || 'main')}
  git -C ${q(src)} reset --hard FETCH_HEAD
else
  rm -rf ${q(src)}
  git clone --depth 1 --branch ${q(branch || 'main')} ${q(url)} ${q(src)}
fi
`), job, { timeoutMs: 5 * 60 * 1000 });
    const commitOut = await quiet(server, dataRoot, rootScript(server, `git -C ${q(src)} rev-parse HEAD`), 30000);
    const commit = String(commitOut.stdout || '').trim();
    if (!/^[0-9a-f]{40}$/i.test(commit)) throw new Error('无法读取服务器源码的 Git 提交版本');
    version = `git-${commit.slice(0, 16)}`;
    await writeSourceVersionMarker(server, dataRoot, version, { source: 'git', commit }, job);
  }
  try {
    phaseDetail(job, 'build', '构建 Next.js…');
    const built = await runDetached(server, dataRoot, await assembleFromSource(server, dataRoot, version), job, { timeoutMs: MAX });
    phase(job, 'switch', '切换 release…');
    phase(job, 'start', '启动应用…');
    const started = await serviceAction(server, dataRoot, 'restart');
    return { ...built, version, started, ok: started.ok };
  } catch (e) {
    await serviceAction(server, dataRoot, 'start').catch(() => {});
    throw e;
  }
}

export async function backupDatabase(server, dataRoot, { label = '', job = null } = {}) {
  phase(job, 'backup', '备份数据库…');
  const safeLabel = String(label || '').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 30);
  const suffix = safeLabel ? '-' + safeLabel : '';
  const r = await run(server, dataRoot, rootScript(server, `
${sourceEnv(server)}
mkdir -p "$ROOT/backups"
STAMP=$(date +%Y%m%d-%H%M%S)
FILE="$ROOT/backups/db-$STAMP${suffix}.dump"
pg_dump "$DATABASE_URL" -Fc --no-owner --no-privileges -f "$FILE"
ls -l "$FILE" | awk '{print $5, $9}'
echo "file=$FILE"
`), MAX, job);
  const file = (r.stdout.match(/file=(.*)/)?.[1] || '').trim();
  return { ok: true, file, text: r.stdout };
}

export async function listBackups(server, dataRoot) {
  const r = await run(server, dataRoot, rootScript(server, `
mkdir -p "$ROOT/backups"
find "$ROOT/backups" -maxdepth 1 -type f -name '*.dump' -printf '%f\\t%s\\t%TY-%Tm-%Td %TH:%TM\\n' 2>/dev/null | sort -r || true
`));
  return {
    backups: r.stdout.split(/\r?\n/).filter(Boolean).map((line) => {
      const [name, size, mtime] = line.split('\t');
      return { name, size: Number(size) || 0, mtime: mtime || '' };
    }),
  };
}

export async function restoreDatabase(server, dataRoot, { backupFile, localBackup, job = null }) {
  let remoteFile = String(backupFile || '').trim();
  if (localBackup) {
    const local = path.resolve(String(localBackup).trim());
    if (!fs.existsSync(local)) throw new Error('本机备份文件不存在');
    remoteFile = `${root(server)}/tmp/restore-${Date.now().toString(36)}.dump`;
    await scpToRemote(server, dataRoot, local, remoteFile, { timeoutMs: MAX });
  }
  if (!remoteFile || !remoteFile.startsWith(root(server))) throw new Error('备份文件路径不合法');
  phase(job, 'backup', '备份当前数据库…');
  await backupDatabase(server, dataRoot, { label: 'before-restore', job });
  phase(job, 'stop', '停止应用…');
  await serviceAction(server, dataRoot, 'stop');
  try {
    phase(job, 'restore', '恢复数据库…');
    const r = await run(server, dataRoot, rootScript(server, `
${sourceEnv(server)}
[ -f ${q(remoteFile)} ] || { echo "备份文件不存在" >&2; exit 1; }
pg_restore -d "$DATABASE_URL" --clean --if-exists --no-owner --no-privileges ${q(remoteFile)}
echo restore-done
`), MAX, job);
    phase(job, 'start', '启动应用…');
    const started = await serviceAction(server, dataRoot, 'start');
    return { ok: true, text: r.stdout, started };
  } catch (e) {
    await serviceAction(server, dataRoot, 'start').catch(() => {});
    throw e;
  }
}

export async function downloadBackup(server, dataRoot, remoteFile, localFile) {
  const remote = String(remoteFile || '').trim();
  if (!remote.startsWith(backupsDir(server) + '/')) throw new Error('只能下载 backups 目录里的备份');
  return scpFromRemote(server, dataRoot, remote, localFile, { timeoutMs: MAX });
}

export async function dbCheck(server, dataRoot) {
  const r = await run(server, dataRoot, rootScript(server, `
${sourceEnv(server)}
psql "$DATABASE_URL" -Atc "
select 'tables='||count(*) from information_schema.tables where table_schema='public';
select 'users='||count(*) from users;
select 'projects='||count(*) from projects;
select 'tasks='||count(*) from tasks;
select 'db_size='||pg_size_pretty(pg_database_size(current_database()));
select 'connections='||count(*) from pg_stat_activity where datname=current_database();
"
`), 120000);
  return { ok: true, text: r.stdout };
}

export async function dbPushSchema(server, dataRoot, job = null) {
  const src = sourceDir(server);
  phase(job, 'push', '校验源码与部署版本…');
  const verRes = await quiet(server, dataRoot, rootScript(server, `
SRC=${q(src)}
REL=$(readlink -f "$ROOT/current" 2>/dev/null || true)
getver() { [ -f "$1" ] || return 0; head -1 "$1" | awk -F'"' '{print $4}'; }
printf 'src=%s\nrel=%s\n' "$(getver "$SRC/.ac-source.json")" "$(getver "$REL/.ac-release.json")"
`), 30000);
  const kv = {};
  for (const line of String(verRes.stdout || '').split(/\r?\n/)) {
    const i = line.indexOf('=');
    if (i > 0) kv[line.slice(0, i)] = line.slice(i + 1).trim();
  }
  const srcVer = kv.src || '';
  const relVer = kv.rel || '';
  if (!srcVer && !relVer) {
    throw new Error('无法修复表结构：服务器尚未同步源码版本，请先重新部署一次（新版启动器部署时会自动上传源码并写入版本标记）。');
  }
  if (!srcVer) {
    throw new Error(`无法修复表结构：服务器源码缺少版本标记（当前部署版本 ${relVer || '未知'}），请先重新部署。`);
  }
  if (!relVer) {
    throw new Error(`无法修复表结构：当前部署缺少版本标记（服务器源码 ${srcVer}），请先重新部署。`);
  }
  if (srcVer !== relVer) {
    throw new Error(`无法修复表结构：服务器源码版本（${srcVer}）与当前部署版本（${relVer}）不一致，请先重新部署使源码与产物版本对齐。`);
  }
  job?.line('out', `源码版本与当前部署版本一致：${srcVer}`);
  phase(job, 'push', '推送表结构…');
  const r = await run(server, dataRoot, rootScript(server, `
[ -d ${q(src)} ] || { echo "服务器上没有源码目录，无法推表结构" >&2; exit 1; }
${sourceEnv(server)}
export PATH=${q(nodeBin(server))}:$PATH
cd ${q(src)}
if [ ! -x node_modules/.bin/drizzle-kit ]; then
  npm install --prefer-offline --no-audit --no-fund
fi
npm run db:push -- --force
`), MAX, job);
  return { ok: true, version: srcVer, text: r.stdout };
}

export async function dbReset(server, dataRoot, confirmText, job = null) {
  if (String(confirmText || '').trim() !== '重置数据库') throw new Error('确认短语不正确');
  phase(job, 'backup', '备份数据库…');
  await backupDatabase(server, dataRoot, { label: 'before-reset', job });
  phase(job, 'stop', '停止应用…');
  await serviceAction(server, dataRoot, 'stop');
  phase(job, 'rebuild', '重建数据库…');
  const r = await run(server, dataRoot, rootScript(server, `
${sourceEnv(server)}
DB=$(psql "$DATABASE_URL" -Atc 'select current_database()')
USR=$(psql "$DATABASE_URL" -Atc 'select current_user')
sudo -u postgres dropdb --force --if-exists "$DB"
sudo -u postgres createdb -O "$USR" "$DB"
echo reset-done
`), MAX, job);
  try {
    await dbPushSchema(server, dataRoot, job);
  } catch (e) {
    await serviceAction(server, dataRoot, 'start').catch(() => {});
    throw e;
  }
  phase(job, 'start', '启动应用…');
  const started = await serviceAction(server, dataRoot, 'start');
  return { ok: true, text: r.stdout, started };
}

const SECRET_KEY_RE = /(SECRET|PASSWORD|TOKEN|KEY|APP_ID)/i;

export async function readEnv(server, dataRoot, { reveal = false } = {}) {
  const r = await quiet(server, dataRoot, rootScript(server, `
[ -f "$ENV_FILE" ] || { echo '@@NOENV'; exit 0; }
cat "$ENV_FILE"
`), 30000);
  const text = (r.stdout || '').replace(/\r\n/g, '\n');
  if (text.trim() === '@@NOENV') return { exists: false, path: envFile(server), entries: [] };
  const entries = [];
  for (const [i, line] of text.split('\n').entries()) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1];
    let value = m[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    const secret = SECRET_KEY_RE.test(key) || /:\/\/[^:@/\s]+:[^@/\s]+@/.test(value);
    const masked = secret && !reveal
      ? (value ? `${'•'.repeat(Math.max(0, Math.min(12, value.length - 4)))}${value.slice(-4)}` : '')
      : value;
    entries.push({ key, value: masked, secret, present: Boolean(value), line: i });
  }
  return { exists: true, path: envFile(server), entries };
}

export async function readEnvKeys(server, dataRoot) {
  const r = await run(server, dataRoot, rootScript(server, `
[ -f "$ENV_FILE" ] || { echo ""; exit 0; }
awk -F= '/^[A-Za-z_][A-Za-z0-9_]*=/{print $1}' "$ENV_FILE"
`));
  return { keys: r.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) };
}

export async function setEnv(server, dataRoot, updates) {
  const clean = {};
  for (const [k, v] of Object.entries(updates || {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error(`环境变量名不合法：${k}`);
    clean[k] = String(v ?? '');
  }
  if (!Object.keys(clean).length) throw new Error('没有要保存的环境变量');
  const r = await quiet(server, dataRoot, rootScript(server, `
[ -f "$ENV_FILE" ] || touch "$ENV_FILE"
cp "$ENV_FILE" "$ROOT/backups/app.env.$(date +%Y%m%d-%H%M%S).bak" 2>/dev/null || true
`), 30000);
  if (r.code !== 0) throw new Error('备份环境文件失败');
  const current = await quiet(server, dataRoot, rootScript(server, `cat "$ENV_FILE"`), 30000);
  const lines = (current.stdout || '').replace(/\r\n/g, '\n').split('\n');
  const seen = new Set();
  const next = lines.map((line) => {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(line);
    if (!m || !(m[1] in clean)) return line;
    seen.add(m[1]);
    return `${m[1]}=${clean[m[1]]}`;
  });
  for (const [k, v] of Object.entries(clean)) if (!seen.has(k)) next.push(`${k}=${v}`);
  const content = next.join('\n').replace(/\n+$/, '') + '\n';
  const b64 = Buffer.from(content, 'utf8').toString('base64');
  await run(server, dataRoot, rootScript(server, `
printf '%s' ${q(b64)} | base64 -d > "$ENV_FILE.tmp"
chmod 600 "$ENV_FILE.tmp"
mv "$ENV_FILE.tmp" "$ENV_FILE"
`), 60000);
  return { ok: true, keys: Object.keys(clean) };
}

export async function exportSite(server, dataRoot, { mode = 'full', label = '', job = null } = {}) {
  const full = mode !== 'db';
  const safeMode = full ? 'full' : 'db';
  const suffix = String(label || '').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 20);
  phase(job, 'db', '打包数据库…');
  const first = await run(server, dataRoot, rootScript(server, `
${sourceEnv(server)}
mkdir -p "$ROOT/backups" "$ROOT/tmp"
STAMP=$(date +%Y%m%d-%H%M%S)
STAGE="$ROOT/tmp/mig-$STAMP"
rm -rf "$STAGE"; mkdir -p "$STAGE"
pg_dump "$DATABASE_URL" -Fc --no-owner --no-privileges -f "$STAGE/database.dump"
printf '{"format":"agilecampus-site-migration","version":1,"mode":"%s","exportedAt":"%s"}\n' "${safeMode}" "$(date -Iseconds)" > "$STAGE/manifest.json"
echo "stage=$STAGE"
`), MAX, job);
  const stage = (first.stdout.match(/stage=(.*)/)?.[1] || '').trim();
  if (!stage) throw new Error('迁移包暂存目录创建失败');
  phase(job, 'app', full ? '打包应用与附件…' : '生成迁移包…');
  const r = await run(server, dataRoot, rootScript(server, `
STAGE=${q(stage)}
STAMP=${'${STAGE##*mig-}'}
if [ "${full ? '1' : '0'}" = "1" ]; then
  CURRENT=$(readlink -f "$ROOT/current" 2>/dev/null || true)
  if [ -n "$CURRENT" ] && [ -d "$CURRENT" ]; then cp -a "$CURRENT" "$STAGE/app"; fi
  if [ -d "$ROOT/data/uploads" ]; then mkdir -p "$STAGE/uploads"; cp -a "$ROOT/data/uploads/." "$STAGE/uploads/"; fi
fi
FILE="$ROOT/backups/site-$STAMP${suffix ? '-' + suffix : ''}.acmigrate"
tar -czf "$FILE" -C "$STAGE" .
rm -rf "$STAGE"
ls -l "$FILE" | awk '{print $5, $9}'
echo "file=$FILE"
`), MAX, job);
  const file = (r.stdout.match(/file=(.*)/)?.[1] || '').trim();
  return { ok: true, file, text: `${first.stdout}\n${r.stdout}` };
}

export async function importSite(server, dataRoot, { localPath, mode = 'full', confirmText, job = null }) {
  if (String(confirmText || '').trim() !== '导入迁移包') throw new Error('确认短语不正确。需要原样输入「导入迁移包」四个字。');
  const local = path.resolve(String(localPath || '').trim());
  if (!local || !fs.existsSync(local)) throw new Error('本机迁移包不存在');
  const full = mode !== 'db';
  const remoteTgz = `${root(server)}/tmp/import-${Date.now().toString(36)}.acmigrate`;
  phase(job, 'upload', '上传迁移包…');
  await scpToRemote(server, dataRoot, local, remoteTgz, { timeoutMs: MAX });
  phase(job, 'backup', '备份当前数据库…');
  await backupDatabase(server, dataRoot, { label: 'before-import', job });
  phase(job, 'restore', '解包并恢复…');
  await serviceAction(server, dataRoot, 'stop');
  let stage = '';
  try {
    const r = await run(server, dataRoot, rootScript(server, `
STAGE="$ROOT/tmp/mig-import-$(date +%Y%m%d-%H%M%S)"
rm -rf "$STAGE"; mkdir -p "$STAGE"
tar -xzf ${q(remoteTgz)} -C "$STAGE"
rm -f ${q(remoteTgz)}
[ -f "$STAGE/database.dump" ] || { echo "迁移包缺少 database.dump" >&2; exit 1; }
if [ "${full ? '1' : '0'}" = "1" ]; then
  [ -f "$STAGE/app/server.js" ] || { echo "迁移包缺少 app/server.js" >&2; exit 1; }
  REL="$ROOT/releases/import-$(date +%Y%m%d-%H%M%S)"
  cp -a "$STAGE/app" "$REL"
  find "$REL" -maxdepth 1 -name '.env*' -delete
  chown -R ${q(serviceUser(server))}:${q(serviceUser(server))} "$REL" 2>/dev/null || true
  ln -sfn "releases/$(basename "$REL")" "$ROOT/current"
  if [ -d "$STAGE/uploads" ]; then mkdir -p "$ROOT/data/uploads"; cp -a "$STAGE/uploads/." "$ROOT/data/uploads/"; fi
fi
echo "stage=$STAGE"
echo "db=$STAGE/database.dump"
`), MAX, job);
    stage = (r.stdout.match(/stage=(.*)/)?.[1] || '').trim();
    const dump = (r.stdout.match(/db=(.*)/)?.[1] || '').trim();
    if (!dump) throw new Error('迁移包解包失败');
    await run(server, dataRoot, rootScript(server, `
${sourceEnv(server)}
pg_restore -d "$DATABASE_URL" --clean --if-exists --no-owner --no-privileges ${q(dump)}
`), MAX, job);
    phase(job, 'app', '切换应用…');
    const started = await serviceAction(server, dataRoot, 'start');
    return { ok: true, full, started, text: r.stdout };
  } catch (e) {
    await serviceAction(server, dataRoot, 'start').catch(() => {});
    throw e;
  } finally {
    if (stage) await quiet(server, dataRoot, rootScript(server, `rm -rf ${q(stage)}`), 30000).catch(() => {});
  }
}

export async function listFiles(server, dataRoot) {
  const r = await run(server, dataRoot, rootScript(server, `
[ -d "$ROOT/data/uploads" ] || { exit 0; }
cd "$ROOT/data/uploads"
find . -type f -printf '%P\t%s\t%TY-%Tm-%Td %TH:%TM\n' 2>/dev/null | sort
`));
  return {
    files: r.stdout.split(/\r?\n/).filter(Boolean).map((line) => {
      const [rel, size, mtime] = line.split('\t');
      return { name: rel, size: Number(size) || 0, mtime: mtime || '' };
    }),
  };
}

function safeRel(rel) {
  const s = String(rel || '').split(String.fromCharCode(92)).join('/');
  if (!s || s.startsWith('/') || s.split('/').includes('..')) throw new Error('文件路径不合法');
  return s;
}

export async function uploadSiteFile(server, dataRoot, localPath) {
  const local = path.resolve(String(localPath || '').trim());
  if (!local || !fs.existsSync(local)) throw new Error('本机文件不存在');
  const name = path.basename(local);
  const remote = `${uploadsDir(server)}/${name}`;
  await run(server, dataRoot, rootScript(server, `mkdir -p ${q(uploadsDir(server))}`));
  await scpToRemote(server, dataRoot, local, remote, { timeoutMs: MAX });
  return { ok: true, name };
}

export async function deleteSiteFile(server, dataRoot, rel) {
  const name = safeRel(rel);
  const remote = `${uploadsDir(server)}/${name}`;
  await run(server, dataRoot, rootScript(server, `rm -f ${q(remote)}`));
  return { ok: true, name };
}

export async function downloadSiteFile(server, dataRoot, rel, localPath) {
  const name = safeRel(rel);
  return scpFromRemote(server, dataRoot, `${uploadsDir(server)}/${name}`, localPath, { timeoutMs: MAX });
}

export async function healthCheck(server, dataRoot) {
  const status = await probeServer(server, dataRoot);
  const checks = [];
  checks.push({
    title: 'SSH 连接',
    level: status.ok ? 'ok' : 'fail',
    detail: status.ok ? `${status.durationMs}ms` : (status.error || 'SSH 连接失败'),
  });
  if (!status.ok) return { ok: false, checks, status };
  checks.push({ title: '应用服务', level: status.service.active === 'active' ? 'ok' : 'fail', detail: `${status.service.activeState}/${status.service.subState}` });
  checks.push({ title: 'HTTP', level: status.http.status === 200 ? 'ok' : 'fail', detail: status.http.status ? `HTTP ${status.http.status} · ${status.http.ms ?? '—'}ms` : '无响应' });
  checks.push({ title: 'Nginx', level: status.nginx === 'active' ? 'ok' : 'fail', detail: status.nginx });
  checks.push({ title: 'PostgreSQL', level: status.postgresql === 'active' ? 'ok' : 'fail', detail: `${status.postgresql}${status.db.portListening ? ' · 5432 可连接' : ' · 5432 未监听'}` });
  checks.push({ title: '磁盘', level: Number(status.disk.usePct) < 85 ? 'ok' : 'warn', detail: `${status.disk.usePct}%` });
  const env = await quiet(server, dataRoot, rootScript(server, `[ -f "$ENV_FILE" ] && echo yes || echo no`), 20000);
  checks.push({ title: '环境文件', level: env.stdout.trim() === 'yes' ? 'ok' : 'fail', detail: envFile(server) });
  const rel = await quiet(server, dataRoot, rootScript(server, `readlink "$ROOT/current" 2>/dev/null || true`), 20000);
  checks.push({ title: '发布版本', level: rel.stdout.trim() ? 'ok' : 'warn', detail: rel.stdout.trim() || '未使用 releases/current 布局' });
  return { ok: checks.every((c) => c.level !== 'fail'), checks, status };
}

export async function rollbackTo(server, dataRoot, release) {
  return rollbackRelease(server, dataRoot, release);
}

export async function ensureRemoteReady(server, dataRoot) {
  return ensureServiceFiles(server, dataRoot);
}
