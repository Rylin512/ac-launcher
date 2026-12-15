// 迁移部署：把当前部署打包带走，或把带回来的包还原到这台机器。
//
// 包里有什么、没有什么，是这里最要紧的约定：
//   · source/    运行目录里的源码副本（不含 node_modules / .next / .env*）
//   · database.dump  pg_dump -Fc 的自定义格式备份
//   · uploads/   运行目录 data/uploads 里的附件字节
//   · manifest.json 格式版本、导出时间、是否含源码、来源版本
//
// **绝不打包 .env 与面板配置**。它们装的是本机的密钥、端口与数据库连接串；
// 带到另一台机器上不但多半无效，还会把 AUTH_SECRET / API Key 复制出去。
// 目标机用自己的 .env 与自己的端口，只接收「源码 + 业务数据 + 附件」。
//
// 还原源码时也只替换 P.srcDir，不碰 P.repoDir —— 仓库目录对面板始终只读，
// 这是 README 里写死的边界，迁移不能成为例外。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnInto } from './jobs.mjs';
import { hashTree } from './config.mjs';
import { parseDsn } from './pg.mjs';
import { installDeps, buildApp, assembleStandalone } from './deploy.mjs';

export const MIGRATION_FORMAT = 'agilecampus-migration';
export const MIGRATION_VERSION = 1;
export const MIGRATION_EXT = '.acmigrate';
export const MANIFEST_NAME = 'agilecampus-migration.json';

const SOURCE_SKIP = new Set(['node_modules', '.next', '.git', 'coverage', '.vercel', '.playwright-mcp']);

const isEnvName = (name) => name === '.env' || name.startsWith('.env.');

/** 系统自带的 tar（Windows 10+ 是 bsdtar）。迁移包用 gzip tar，跨平台、不依赖第三方库。 */
function tarExe() {
  if (process.platform === 'win32') {
    const p = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    if (fs.existsSync(p)) return p;
  }
  return 'tar';
}

function clientExe(P, cfg, name) {
  if (cfg.dbMode === 'portable') {
    return path.join(P.pgBin, process.platform === 'win32' ? `${name}.exe` : name);
  }
  // 外部库：用 PATH 里的客户端。找不到时 spawnInto 会给出可读的启动失败。
  return name;
}

function dbTarget(P, cfg) {
  if (cfg.dbMode === 'portable') {
    return { host: '127.0.0.1', port: Number(cfg.pgPort), user: 'agilecampus', password: cfg.pgPassword, database: 'agilecampus' };
  }
  const dsn = parseDsn(cfg.databaseUrl);
  if (!dsn) throw new Error('外部数据库连接串无法解析，请先在设置里检查 DATABASE_URL。');
  return dsn;
}

function clientEnv(cfg, password) {
  const env = { ...process.env };
  if (password) env.PGPASSWORD = password;
  // 便携库用 scram；外部库也沿用同一个变量，连不上时 pg 自己会报清楚
  delete env.PGDATABASE;
  return env;
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

export function defaultExportPath(P, mode) {
  const desktop = path.join(os.homedir(), 'Desktop');
  const base = fs.existsSync(desktop) ? desktop : os.homedir();
  const name = path.basename(P.runtime).replace(/[^\w.-]+/g, '-') || 'agilecampus';
  return path.join(base, `${name}-${mode === 'db' ? '数据库' : '完整部署'}-${stamp()}${MIGRATION_EXT}`);
}

/** 递归复制，跳过依赖/构建产物/密钥。符号链接一律跳过，避免把包外的路径拖进来。 */
function copySourceTree(from, to, job) {
  let files = 0;
  let bytes = 0;

  (function walk(dir, rel) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (rel === '' && SOURCE_SKIP.has(e.name)) continue;
      if (isEnvName(e.name)) continue;
      if (e.name.endsWith('.tsbuildinfo')) continue;
      const src = path.join(dir, e.name);
      const dest = path.join(to, rel, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        fs.mkdirSync(dest, { recursive: true });
        walk(src, path.join(rel, e.name));
      } else if (e.isFile()) {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(src, dest);
        files += 1;
        try {
          bytes += fs.statSync(src).size;
        } catch {}
      }
    }
  })(from, '');

  job?.line('out', `已复制源码 ${files} 个文件（${fmtBytes(bytes)}）。`);
  return { files, bytes };
}

function copyDirMerge(from, to, job) {
  if (!fs.existsSync(from)) {
    job?.line('out', '源目录没有上传附件，跳过 uploads。');
    return { files: 0, bytes: 0 };
  }
  let files = 0;
  let bytes = 0;
  (function walk(dir, rel) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isSymbolicLink()) continue;
      const src = path.join(dir, e.name);
      const dest = path.join(to, rel, e.name);
      if (e.isDirectory()) {
        fs.mkdirSync(dest, { recursive: true });
        walk(src, path.join(rel, e.name));
      } else if (e.isFile()) {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(src, dest);
        files += 1;
        try {
          bytes += fs.statSync(src).size;
        } catch {}
      }
    }
  })(from, '');
  job?.line('out', `已复制上传附件 ${files} 个文件（${fmtBytes(bytes)}）。`);
  return { files, bytes };
}

function fmtBytes(n) {
  if (!Number.isFinite(n)) return '—';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${u[i]}`;
}

function removeTree(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
}

/** 列归档成员并挡住路径穿越。只接受普通的相对路径。 */
async function listArchive(job, archive) {
  const r = await spawnInto(job, tarExe(), ['-tzf', archive], { timeoutMs: 5 * 60 * 1000, quiet: true });
  if (r.code !== 0) throw new Error('读不了这个迁移包（tar 列出内容失败）。请确认文件完整、没有被改过扩展名。');
  const names = (r.output || '')
    .split(/\r?\n/)
    .map((s) => s.trim().replace(/\\/g, '/').replace(/^\.\//, ''))
    .filter(Boolean);
  for (const n of names) {
    if (n.startsWith('/') || /^[A-Za-z]:/.test(n) || n.split('/').includes('..')) {
      throw new Error(`迁移包里有不安全的路径（${n}），已拒绝解包。`);
    }
  }
  return names;
}

async function extractArchive(job, archive, dest) {
  fs.mkdirSync(dest, { recursive: true });
  const r = await spawnInto(job, tarExe(), ['-xzf', archive, '-C', dest], { timeoutMs: 30 * 60 * 1000 });
  if (r.code !== 0) throw new Error('解包失败，请查看上方 tar 的原始输出。');
}

function readManifest(dir) {
  for (const rel of [MANIFEST_NAME, path.join('migration', MANIFEST_NAME)]) {
    const file = path.join(dir, rel);
    if (!fs.existsSync(file)) continue;
    let m;
    try {
      m = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      throw new Error(`迁移包清单不是合法 JSON：${e.message}`);
    }
    if (m.format !== MIGRATION_FORMAT) throw new Error('这不是 AgileCampus 的迁移包（清单格式不符）。');
    if (Number(m.version) > MIGRATION_VERSION) {
      throw new Error(`迁移包版本 ${m.version} 比当前启动器新，请先更新启动器。`);
    }
    return { manifest: m, base: path.dirname(file) };
  }
  throw new Error('迁移包里找不到清单文件，无法确认内容。');
}

/**
 * 只读预览：让界面在真正动手前把「包是什么、有多大」摆出来。
 *
 * 只从归档里**流式读清单**，不整包解压——完整迁移包可能上百 MB，
 * 点一下「预览」就把源码全倒到临时目录，既慢又白占磁盘。
 */
export async function inspectMigration(job, archivePath) {
  const archive = path.resolve(String(archivePath || '').trim());
  if (!archive || !fs.existsSync(archive)) throw new Error('找不到迁移包，请检查路径。');
  const names = await listArchive(job, archive);

  let manifest = null;
  for (const rel of [MANIFEST_NAME, `migration/${MANIFEST_NAME}`]) {
    const r = await spawnInto(job, tarExe(), ['-xOf', archive, `./${rel}`], { timeoutMs: 60000, quiet: true });
    if (r.code !== 0 || !r.output) continue;
    try {
      manifest = JSON.parse(r.output);
    } catch (e) {
      throw new Error(`迁移包清单不是合法 JSON：${e.message}`);
    }
    break;
  }
  if (!manifest) throw new Error('迁移包里找不到清单文件，无法确认内容。');
  if (manifest.format !== MIGRATION_FORMAT) throw new Error('这不是 AgileCampus 的迁移包（清单格式不符）。');
  if (Number(manifest.version) > MIGRATION_VERSION) {
    throw new Error(`迁移包版本 ${manifest.version} 比当前启动器新，请先更新启动器。`);
  }

  const has = (prefix) => names.some((n) => n === prefix || n.startsWith(`${prefix}/`));
  return {
    archive,
    size: fs.statSync(archive).size,
    manifest,
    hasSource: has(manifest.source?.dir || 'source'),
    hasDatabase: names.includes(manifest.database?.file || 'database.dump') || names.includes(`./${manifest.database?.file || 'database.dump'}`),
    hasUploads: has(manifest.uploads?.dir || 'uploads'),
  };
}

/**
 * 仅解出迁移包里的 source/，供中枢「从迁移包登记新项目」使用。
 *
 * 只解源码，不解附件与数据库——那两样由面板的「导入迁移包」在目标部署里还原。
 * 这样中枢登记出来的项目可以先正常启动面板，再决定是完整导入还是只导入数据库。
 */
export async function unpackSource(archivePath, destDir, job, manifest) {
  const archive = path.resolve(String(archivePath || '').trim());
  if (!archive || !fs.existsSync(archive)) throw new Error('找不到迁移包，请检查路径。');
  const info = manifest ? null : await inspectMigration(job, archive);
  const m = manifest || info.manifest;
  if (!m.source) throw new Error('这是一个「仅数据库」迁移包，里面没有源码，不能用来登记新项目。请改用面板的「导入迁移包」。');
  if (info && !info.hasSource) throw new Error('迁移包里声明了源码，但归档里找不到 source/ 目录。');

  const dest = path.resolve(String(destDir || '').trim());
  if (!dest) throw new Error('请给出解包目标目录。');
  const created = !fs.existsSync(dest);
  if (!created) {
    let entries = [];
    try {
      entries = fs.readdirSync(dest);
    } catch (e) {
      throw new Error(`目标目录不可用：${e.message}`);
    }
    if (entries.length) throw new Error(`目标目录不是空目录，拒绝覆盖：${dest}`);
  }
  fs.mkdirSync(dest, { recursive: true });
  try {
    job?.line('out', `解包源码 → ${dest}`);
    // 成员名带 `./` 前缀时，tar 把开头的 `.` 也算一层：`./source/package.json`
    // 要 strip 2 才落到 `package.json`。不带前缀的归档则 strip 1。两种都试一次。
    const attempts = [
      { strip: '2', pattern: './source/*' },
      { strip: '1', pattern: 'source/*' },
    ];
    let ok = false;
    for (const a of attempts) {
      const r = await spawnInto(job, tarExe(), ['-xzf', archive, '-C', dest, '--strip-components=' + a.strip, a.pattern], {
        timeoutMs: 60 * 60 * 1000,
      });
      if (r.code === 0 && fs.existsSync(path.join(dest, 'package.json'))) {
        ok = true;
        break;
      }
      // 失败的尝试可能已经把目录铺了一半；清掉再来，避免两种前缀混在一起
      for (const name of fs.readdirSync(dest)) removeTree(path.join(dest, name));
    }
    if (!ok) throw new Error('解包源码失败：归档里可能没有可用的 source/package.json。');
    return { dest, manifest: m };
  } catch (e) {
    if (created) removeTree(dest);
    throw e;
  }
}

// ------------------------------------------------------------------ 导出

/**
 * 导出迁移包。
 * mode = 'full'（源码 + 数据库 + 附件）| 'db'（只导出数据库）
 */
export async function exportMigration(P, cfg, job, { mode = 'full', outPath } = {}) {
  if (mode !== 'full' && mode !== 'db') throw new Error('导出模式只能是 full 或 db。');
  if (!cfg.dbMode) throw new Error('还没有配置数据库，无法导出。请先完成首次部署或设置数据库。');

  const out = path.resolve(String(outPath || '').trim() || defaultExportPath(P, mode));
  if (fs.existsSync(out) && !fs.statSync(out).isFile()) throw new Error(`导出路径不是一个文件：${out}`);
  fs.mkdirSync(path.dirname(out), { recursive: true });

  const staging = path.join(P.tmpDir, `migration-export-${Date.now()}`);
  removeTree(staging);
  fs.mkdirSync(staging, { recursive: true });

  try {
    // 1. 数据库：便携库没跑就先拉起来；外部库只探测
    const db = dbTarget(P, cfg);
    if (cfg.dbMode === 'portable') {
      const { pgStatus, startPortable, installPortable, initCluster } = await import('./pg.mjs');
      const st = await pgStatus(P, cfg);
      if (st.state !== 'running') {
        await installPortable(P, job);
        await initCluster(P, cfg, job, { allowWipe: false });
        await startPortable(P, cfg, job);
      }
    }
    job.step(1);
    job.line('out', `从 ${db.host}:${db.port}/${db.database} 导出数据库…`);
    const dumpFile = path.join(staging, 'database.dump');
    const dump = await spawnInto(
      job,
      clientExe(P, cfg, 'pg_dump'),
      ['-h', db.host, '-p', String(db.port), '-U', db.user, '-d', db.database, '-Fc', '--no-owner', '--no-privileges', '-f', dumpFile],
      { env: clientEnv(cfg, db.password), timeoutMs: 30 * 60 * 1000 }
    );
    if (dump.code !== 0 || !fs.existsSync(dumpFile)) {
      throw new Error('数据库导出失败，请查看上方 pg_dump 的原始输出。');
    }
    job.line('out', `数据库已导出：${fmtBytes(fs.statSync(dumpFile).size)}。`);

    // 2. 附件与源码（只有完整包才带）
    let sourceStats = null;
    let uploadStats = null;
    if (mode === 'full') {
      job.step(2);
      sourceStats = copySourceTree(P.srcDir, path.join(staging, 'source'), job);
      uploadStats = copyDirMerge(path.join(P.runtime, 'data', 'uploads'), path.join(staging, 'uploads'), job);
    }

    // 3. 清单。只写「是什么」，不写任何密钥。
    let appVersion = null;
    try {
      appVersion = JSON.parse(fs.readFileSync(path.join(P.srcDir, 'package.json'), 'utf8')).version || null;
    } catch {}
    const manifest = {
      format: MIGRATION_FORMAT,
      version: MIGRATION_VERSION,
      kind: mode,
      exportedAt: new Date().toISOString(),
      appVersion,
      projectName: path.basename(P.runtime),
      projectLabel: path.basename(P.repoDir || P.runtime),
      source: mode === 'full' ? { dir: 'source', files: sourceStats?.files ?? 0, bytes: sourceStats?.bytes ?? 0 } : null,
      database: { file: 'database.dump', engine: 'postgresql', format: 'custom', host: db.host, port: db.port, name: db.database },
      uploads: mode === 'full' ? { dir: 'uploads', files: uploadStats?.files ?? 0, bytes: uploadStats?.bytes ?? 0 } : null,
      notes: [
        '不包含 .env 与面板配置，目标机使用自己的端口与密钥。',
        mode === 'full' ? '解包后会重建前端再启动，前置条件：目标机装有 Node 运行时（启动器会准备）。' : '只恢复数据库，源码与附件保持目标机现状。',
      ],
    };
    fs.writeFileSync(path.join(staging, MANIFEST_NAME), JSON.stringify(manifest, null, 2), 'utf8');

    // 4. 打包
    job.step(mode === 'full' ? 3 : 2);
    job.line('out', `正在打包 → ${out}`);
    const pack = await spawnInto(job, tarExe(), ['-czf', out, '-C', staging, '.'], { timeoutMs: 60 * 60 * 1000 });
    if (pack.code !== 0) {
      removeTree(out);
      throw new Error('打包失败，请查看上方 tar 的原始输出。');
    }
    const size = fs.statSync(out).size;
    job.line('out', `迁移包已生成：${out}（${fmtBytes(size)}）`);
    return { ok: true, path: out, size, manifest };
  } finally {
    removeTree(staging);
  }
}

// ------------------------------------------------------------------ 还原

async function ensurePortableRunning(P, cfg, job, pgMod) {
  await pgMod.installPortable(P, job);
  await pgMod.initCluster(P, cfg, job, { allowWipe: false });
  await pgMod.startPortable(P, cfg, job);
  await pgMod.ensureDatabase(P, cfg, job);
}

/**
 * 把库换成备份里的那一份。
 *
 * 有建库权限时删库重建，得到和源机一模一样的库；没有时退到
 * `pg_restore --clean --if-exists`（只清对象、不删库），并在日志里说明。
 * 先查权限再决定，是为了避免「DROP 成功、CREATE 失败」把目标库留在半空状态。
 */
async function restoreDatabase(P, cfg, job, dumpFile) {
  const db = dbTarget(P, cfg);
  const psql = clientExe(P, cfg, 'psql');
  const env = clientEnv(cfg, db.password);
  const conn = ['-h', db.host, '-p', String(db.port), '-U', db.user];

  // 权限问 postgres 库，不问目标库：目标库可能还不存在（外部库第一次迁移），
  // 而「能不能建库」与目标库在不在是两件事。
  const perm = await spawnInto(job, psql, [...conn, '-d', 'postgres', '-tAc', 'select (rolsuper or rolcreatedb) from pg_roles where rolname=current_user'], {
    env,
    timeoutMs: 30000,
    quiet: true,
  });
  const canCreate = String(perm.output || '').trim().split(/\r?\n/).pop() === 't';

  if (canCreate) {
    job.line('out', `停掉到 ${db.database} 的现有连接，然后删库重建…`);
    const terminate = await spawnInto(
      job,
      psql,
      [...conn, '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c',
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${db.database}' AND pid <> pg_backend_pid();`],
      { env, timeoutMs: 60000 }
    );
    if (terminate.code !== 0) job.line('err', '终止旧连接时有一步没成功，继续尝试删库。');
    const ident = `"${String(db.database).replace(/"/g, '""')}"`;
    const reset = await spawnInto(job, psql, [...conn, '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', `DROP DATABASE IF EXISTS ${ident};`, '-c', `CREATE DATABASE ${ident};`], {
      env,
      timeoutMs: 120000,
    });
    if (reset.code !== 0) throw new Error('删库/建库失败。请确认该数据库用户有 CREATEDB 权限，或先手工停止所有连接。');
    job.line('out', '数据库已重建，开始还原备份…');
  } else {
    job.line('out', '当前数据库用户没有建库权限，改用 pg_restore --clean（只清对象，不删库）。');
  }

  const args = [...conn, '-d', db.database, '--no-owner', '--no-privileges', '--exit-on-error'];
  if (!canCreate) args.push('--clean', '--if-exists');
  args.push(dumpFile);
  const r = await spawnInto(job, clientExe(P, cfg, 'pg_restore'), args, { env, timeoutMs: 60 * 60 * 1000 });
  if (r.code !== 0) {
    throw new Error('数据库还原失败。若提示「role does not exist」之类，通常是备份来自另一套账号体系；请查看上方 pg_restore 输出。');
  }
  job.line('out', '数据库还原完成。');
}

/** 用包里 source/ 替换运行目录的源码副本，保留 .env*。 */
function replaceSource(P, sourceDir, job) {
  if (!fs.existsSync(path.join(sourceDir, 'package.json'))) {
    throw new Error('迁移包里的 source/ 不完整（缺 package.json），无法还原源码。');
  }
  const envFiles = [];
  let kept = 0;
  for (const name of fs.readdirSync(P.srcDir)) {
    if (isEnvName(name)) {
      envFiles.push(name);
      continue;
    }
    removeTree(path.join(P.srcDir, name));
    kept += 1;
  }
  job.line('out', `已清空运行目录源码（保留 ${envFiles.length ? envFiles.join('、') : '无'} .env 文件）。`);
  copySourceTree(sourceDir, P.srcDir, job);
  return { envFiles, removed: kept };
}

/**
 * 导入迁移包。
 * mode = 'full' 同时替换源码、附件与数据库；'db' 只还原数据库。
 */
export async function importMigration(P, cfg, job, { mode = 'full', archivePath }, deps = {}) {
  const proc = deps.proc;
  if (!proc) throw new Error('内部错误：导入流程缺少进程管理模块。');
  if (mode !== 'full' && mode !== 'db') throw new Error('导入模式只能是 full 或 db。');

  const archive = path.resolve(String(archivePath || '').trim());
  if (!archive || !fs.existsSync(archive)) throw new Error('找不到迁移包，请检查路径。');
  job.line('out', `检查迁移包：${archive}（${fmtBytes(fs.statSync(archive).size)}）`);
  await listArchive(job, archive);

  const staging = path.join(P.tmpDir, `migration-import-${Date.now()}`);
  removeTree(staging);
  try {
    await extractArchive(job, archive, staging);
    const { manifest, base } = readManifest(staging);
    if (mode === 'full' && !manifest.source) {
      throw new Error('这是一个「仅数据库」迁移包，不能按完整部署导入。请把导入模式改成「仅数据库」。');
    }
    const dumpFile = path.join(base, manifest.database?.file || 'database.dump');
    if (!fs.existsSync(dumpFile)) throw new Error('迁移包里没有数据库备份文件。');
    const sourceDir = path.join(base, manifest.source?.dir || 'source');
    if (mode === 'full' && !fs.existsSync(path.join(sourceDir, 'package.json'))) {
      throw new Error('迁移包里的源码不完整（缺 package.json），不能按完整部署导入。');
    }

    // 1. 先停应用：数据库删库重建与源码替换都不能有活连接/活工作目录
    job.step(1);
    const before = await proc.appStatus(P, cfg);
    const wasRunning = before.adopted;
    if (wasRunning) {
      job.line('out', `先停止正在运行的应用（PID ${before.pid}）…`);
      await proc.stopApp(P, cfg, (m) => job.line('out', m));
    } else {
      job.line('out', '应用当前未运行。');
    }

    // 2. 数据库模式没配过就按便携库准备
    if (!cfg.dbMode) {
      const { randomToken, saveConfig, ensureEnvFile } = await import('./config.mjs');
      const { portableDsn } = await import('./config.mjs');
      cfg.dbMode = 'portable';
      cfg.pgPassword = cfg.pgPassword || randomToken(18);
      cfg.databaseUrl = portableDsn(cfg);
      saveConfig(P, cfg);
      ensureEnvFile(P, cfg, (m) => job.line('out', m), { regenerate: false });
      job.line('out', '本机还没有数据库配置，已按便携模式准备。');
    }

    // 3. 便携库拉起来
    if (cfg.dbMode === 'portable') {
      const pgMod = await import('./pg.mjs');
      await ensurePortableRunning(P, cfg, job, pgMod);
    }

    // 4. 源码 + 附件（完整包）
    if (mode === 'full') {
      job.step(2);
      job.line('out', `还原源码到 ${P.srcDir}（仓库目录保持只读，不会动 ${P.repoDir}）…`);
      replaceSource(P, sourceDir, job);
      const uploads = path.join(base, manifest.uploads?.dir || 'uploads');
      if (fs.existsSync(uploads)) {
        copyDirMerge(uploads, path.join(P.runtime, 'data', 'uploads'), job);
      }
    }

    // 5. 数据库
    job.step(mode === 'full' ? 3 : 2);
    await restoreDatabase(P, cfg, job, dumpFile);

    // 6. 完整包：安装依赖、构建、装配、启动。仅数据库：按原状拉回来。
    if (mode === 'full') {
      job.step(4);
      job.line('out', '安装依赖并重建前端（首次约需几分钟）…');
      await installDeps(P, job, { force: true, registry: cfg.registry });
      await buildApp(P, cfg, job, proc);
      assembleStandalone(P, job);
      const { ensureEnvFile } = await import('./config.mjs');
      ensureEnvFile(P, cfg, (m) => job.line('out', m), { regenerate: false });
      job.step(5);
      job.line('out', '启动应用…');
      const started = await proc.restartApp(P, cfg, (m) => job.line('out', m));
      cfg.builtAt = Date.now();
      cfg.sourceHash = hashTree(P.srcDir);
      const { saveConfig } = await import('./config.mjs');
      saveConfig(P, cfg);
      return { ok: true, mode, started, manifest };
    }

    if (wasRunning) {
      job.line('out', '重启应用，让它接上还原后的数据库…');
      await proc.restartApp(P, cfg, (m) => job.line('out', m));
    } else {
      job.line('out', '应用原本没有运行，保持停止；需要时在面板点「启动」。');
    }
    return { ok: true, mode, wasRunning, manifest };
  } finally {
    removeTree(staging);
  }
}
