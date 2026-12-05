// 远程部署与运维动作（第二阶段）。
//
// 所有动作都通过 SSH 执行固定脚本；用户输入只进入经过单引号转义的路径/分支/
// 环境变量值。没有远端 agent，也没有额外开放端口。
import fs from 'node:fs';
import path from 'node:path';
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

async function run(server, dataRoot, script, timeoutMs = 120000) {
  const r = await execRemote(server, dataRoot, script, { timeoutMs });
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

async function assembleFromSource(server, dataRoot) {
  const src = sourceDir(server);
  const script = rootScript(server, `
${sourceEnv(server)}
unset NODE_ENV
export PATH=${q(nodeBin(server))}:$PATH
export NODE_OPTIONS=--max-old-space-size=2048
export AC_SKIP_TYPECHECK=1
cd ${q(src)}
npm install --no-audit --no-fund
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
ln -sfn "releases/$(basename "$REL")" "$ROOT/current"
echo "release=$(basename "$REL")"
`);
  return script;
}

export async function deployArtifact(server, dataRoot, localArtifact) {
  const local = path.resolve(String(localArtifact || '').trim());
  if (!local || !fs.existsSync(local)) throw new Error('本机构建产物不存在，请检查路径');
  await serviceAction(server, dataRoot, 'stop');
  await ensureLayout(server, dataRoot);
  await ensureServiceFiles(server, dataRoot);
  const id = `release-${Date.now().toString(36)}`;
  const remoteTgz = `${root(server)}/tmp/${id}.tgz`;
  try {
    await run(server, dataRoot, rootScript(server, `mkdir -p "$ROOT/tmp" "$ROOT/releases"`));
    await scpToRemote(server, dataRoot, local, remoteTgz, { timeoutMs: MAX });
    const r = await run(server, dataRoot, rootScript(server, `
PREV=$(readlink "$ROOT/current" 2>/dev/null || true)
REL="$ROOT/releases/${id}"
rm -rf "$REL"; mkdir -p "$REL"
tar -xzf ${q(remoteTgz)} -C "$REL"
rm -f ${q(remoteTgz)}
if [ ! -f "$REL/server.js" ]; then echo "产物缺少 server.js" >&2; exit 1; fi
find "$REL" -maxdepth 1 -name '.env*' -delete
chown -R ${q(serviceUser(server))}:${q(serviceUser(server))} "$REL" 2>/dev/null || true
echo "$PREV" > "$ROOT/prev-current"
ln -sfn "releases/${id}" "$ROOT/current"
echo "release=${id}"
echo "prev=$PREV"
`), MAX);
    const started = await serviceAction(server, dataRoot, 'restart');
    if (!started.ok) throw new Error('新版本已切换，但应用未在端口上就绪，请查看日志或回滚。');
    return { ok: true, release: id, previous: (r.stdout.match(/prev=(.*)/)?.[1] || '').trim(), text: r.stdout, started };
  } catch (e) {
    // 部署失败时尽量切回上一版本，但不要把原始错误吞掉
    await quiet(server, dataRoot, rootScript(server, `
PREV=$(cat "$ROOT/prev-current" 2>/dev/null || true)
PREV=$(basename "$PREV" 2>/dev/null || true)
if [ -n "$PREV" ] && [ -d "$ROOT/releases/$PREV" ]; then ln -sfn "releases/$PREV" "$ROOT/current"; fi
`), 30000).catch(() => {});
    throw e;
  }
}

export async function deploySource(server, dataRoot, { localSource, repoUrl, branch = 'main' }) {
  await serviceAction(server, dataRoot, 'stop');
  await ensureLayout(server, dataRoot);
  await ensureServiceFiles(server, dataRoot);
  const src = sourceDir(server);
  let restore = '';
  if (localSource) {
    const local = path.resolve(String(localSource).trim());
    if (!fs.existsSync(local)) throw new Error('本机源码包不存在');
    const remoteTgz = `${root(server)}/tmp/source-${Date.now().toString(36)}.tgz`;
    await scpToRemote(server, dataRoot, local, remoteTgz, { timeoutMs: MAX });
    await run(server, dataRoot, rootScript(server, `
rm -rf ${q(src)}; mkdir -p ${q(src)}
tar -xzf ${q(remoteTgz)} -C ${q(src)}
rm -f ${q(remoteTgz)}
`));
  } else {
    const url = String(repoUrl || '').trim();
    if (!/^https?:\/\/|^git@/.test(url)) throw new Error('Git 仓库地址不合法');
    await run(server, dataRoot, rootScript(server, `
rm -rf ${q(src)}; git clone --depth 1 --branch ${q(branch || 'main')} ${q(url)} ${q(src)}
`), MAX);
  }
  try {
    const built = await run(server, dataRoot, await assembleFromSource(server, dataRoot), MAX);
    const started = await serviceAction(server, dataRoot, 'restart');
    return { ...built, started, ok: started.ok };
  } catch (e) {
    await serviceAction(server, dataRoot, 'start').catch(() => {});
    throw e;
  }
}

export async function backupDatabase(server, dataRoot, { label = '' } = {}) {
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
`), MAX);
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

export async function restoreDatabase(server, dataRoot, { backupFile, localBackup }) {
  let remoteFile = String(backupFile || '').trim();
  if (localBackup) {
    const local = path.resolve(String(localBackup).trim());
    if (!fs.existsSync(local)) throw new Error('本机备份文件不存在');
    remoteFile = `${root(server)}/tmp/restore-${Date.now().toString(36)}.dump`;
    await scpToRemote(server, dataRoot, local, remoteFile, { timeoutMs: MAX });
  }
  if (!remoteFile || !remoteFile.startsWith(root(server))) throw new Error('备份文件路径不合法');
  await backupDatabase(server, dataRoot, { label: 'before-restore' });
  await serviceAction(server, dataRoot, 'stop');
  try {
    const r = await run(server, dataRoot, rootScript(server, `
${sourceEnv(server)}
[ -f ${q(remoteFile)} ] || { echo "备份文件不存在" >&2; exit 1; }
pg_restore -d "$DATABASE_URL" --clean --if-exists --no-owner --no-privileges ${q(remoteFile)}
echo restore-done
`), MAX);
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

export async function dbPushSchema(server, dataRoot) {
  const src = sourceDir(server);
  const r = await run(server, dataRoot, rootScript(server, `
[ -d ${q(src)} ] || { echo "服务器上没有源码目录，无法推表结构" >&2; exit 1; }
${sourceEnv(server)}
export PATH=${q(nodeBin(server))}:$PATH
cd ${q(src)}
npm run db:push -- --force
`), MAX);
  return { ok: true, text: r.stdout };
}

export async function dbReset(server, dataRoot, confirmText) {
  if (String(confirmText || '').trim() !== '重置数据库') throw new Error('确认短语不正确');
  await backupDatabase(server, dataRoot, { label: 'before-reset' });
  await serviceAction(server, dataRoot, 'stop');
  const r = await run(server, dataRoot, rootScript(server, `
${sourceEnv(server)}
DB=$(psql "$DATABASE_URL" -Atc 'select current_database()')
USR=$(psql "$DATABASE_URL" -Atc 'select current_user')
sudo -u postgres dropdb --force --if-exists "$DB"
sudo -u postgres createdb -O "$USR" "$DB"
echo reset-done
`), MAX);
  try {
    await dbPushSchema(server, dataRoot);
  } catch (e) {
    await serviceAction(server, dataRoot, 'start').catch(() => {});
    throw e;
  }
  const started = await serviceAction(server, dataRoot, 'start');
  return { ok: true, text: r.stdout, started };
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
