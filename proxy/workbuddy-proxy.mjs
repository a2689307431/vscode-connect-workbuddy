#!/usr/bin/env node
// WorkBuddy → OpenAI 兼容反向代理
// 让 VS Code 里的 Continue / Cline / Roo Code 等工具直接消耗 WorkBuddy 积分。
//
// 启动：node workbuddy-proxy.mjs [--port 8799]
// 客户端配置：baseURL = http://127.0.0.1:8799/v1 ，apiKey 随便填（真 token 由本进程注入）
//
// 依赖：dsh-connect-workbuddy 插件（复用它的凭据解密与 token 刷新）。

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL, fileURLToPath } from 'node:url';

// ── DSH 主目录：宿主 vs 我们的私有目录 ────────────────────────────────────
// 内嵌模块是 DSH 插件，它把「设备盐」之类的东西放在 $DSH_HOME 下。
// 本扩展不是 DSH，所以：
//   · WB_DSH_HOME        → 扩展自己的存储目录，**覆盖** $DSH_HOME 给模块用
//   · WB_LEGACY_DSH_HOME → 机器上真实的 ~/.dsh，只用来**读取**旧账号
// 覆盖必须在 import 模块之前完成（模块每次调用都会重新读 process.env）。
const REAL_DSH_HOME = process.env.WB_LEGACY_DSH_HOME
  || process.env.DSH_HOME
  || path.join(os.homedir(), '.dsh');

const PRIVATE_DSH_HOME = String(process.env.WB_DSH_HOME || '').trim();
if (PRIVATE_DSH_HOME) {
  try {
    // POSIX 上收紧到 0700：这个目录下有设备盐（以及上游可能写其他凭据）。
    // ⚠️ mode 只在新建时生效；已存在时（比如之前用 umask 022 建的 0755）
    //    必须再 chmod 一次才会修正。
    fs.mkdirSync(PRIVATE_DSH_HOME, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') {
      try { fs.chmodSync(PRIVATE_DSH_HOME, 0o700); } catch { /* 只读挂载等 */ }
    }
  } catch { /* 建不出来就让模块自己报 unwritable，别在启动时崩 */ }

  // 换目录不该换设备身份：老用户 ~/.dsh 里已有盐的话，先复制过来，
  // 这样上游看到的还是同一台设备。只复制一次，之后只写我们自己的。
  try {
    const own = path.join(PRIVATE_DSH_HOME, '.workbuddy-device.json');
    const legacy = path.join(REAL_DSH_HOME, '.workbuddy-device.json');
    if (!fs.existsSync(own) && fs.existsSync(legacy)) {
      fs.copyFileSync(legacy, own);
      // copyFileSync 会沿用源文件权限；显式收一下，避免 umask 影响
      try { fs.chmodSync(own, 0o600); } catch { /* Windows 上无意义 */ }
    }
  } catch { /* ignore */ }

  process.env.DSH_HOME = PRIVATE_DSH_HOME;
}

// ── 参数 ──────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const portIdx = argv.indexOf('--port');
// --port 0 = 让系统分配随机端口（扩展自己拉起时用，照抄 DSH shim 的 listen(0)）
const PORT = portIdx >= 0 ? Number(argv[portIdx + 1]) : 8799;

// 扩展拉起时会注入一个进程内随机 token，防止本机其它程序直接调这个端口白嫖积分。
// 手动双击启动时没有这个环境变量 → 跳过校验（方便 curl 调试）。
const AUTH_TOKEN = process.env.WB_PROXY_TOKEN || '';

// ── 随父进程退出（防孤儿） ────────────────────────────────────────────────
// extension.js 的 deactivate() 会杀这个进程，但**只在 VS Code 正常退出时**才调用。
// 崩溃、被 kill -9、macOS 强制退出、Linux 上 OOM、Docker 里重启容器……
// 这些情况下 deactivate 不会执行，代理就会变成孤儿进程常驻。
//
// 两个平台的检测方式不同：
//   · POSIX：轮询 process.ppid。父进程死了会被 init/systemd 收养，ppid 变成 1
//     （macOS 上 launchd 也是 1）。这条对 Linux / macOS 都有效。
//   · Windows：没有可靠的 ppid 轮询（父进程死掉 ppid 仍指向原值），
//     靠扩展注入的 stdin 管道 —— 父进程消失时 stdin 会 EOF。
//     所以 spawn 时 stdio 里的 stdin 必须是 'pipe'，不能是 'ignore'。
if (AUTH_TOKEN) {
  // 只有「被扩展拉起的」才需要守护；手动启动时保持常驻
  let orphanChecks = 0;
  let stdinClosed = false;

  if (process.platform === 'win32' && process.stdin) {
    const markClosed = () => { stdinClosed = true; };
    process.stdin.on('end', markClosed);
    process.stdin.on('close', markClosed);
    process.stdin.on('error', markClosed);
    process.stdin.resume();
  }

  const startParentWatch = () => {
    setInterval(() => {
      let orphaned = false;

      if (process.platform === 'win32') {
        // stdin 已 EOF 且没人来连 → 父进程没了
        orphaned = stdinClosed;
      } else {
        // 父进程被收养 → ppid 变 1（个别容器环境是 0）
        orphaned = process.ppid === 1 || process.ppid === 0;
      }

      if (!orphaned) {
        orphanChecks = 0;
        return;
      }

      // 连续两次确认，避免启动瞬间的抖动
      if (++orphanChecks < 2) return;
      console.log('父进程已退出，代理随之关闭');
      process.exit(0);
    }, 5000).unref();
  };

  startParentWatch();
}

const CN_CHAT_BASE = 'https://copilot.tencent.com';
// 国际站默认网关（桌面端用的那个）。**不要直接用这个常量拼 URL** ——
// 国际账号分两个品牌域（workbuddy.ai / codebuddy.ai），token 不跨品牌域通用，
// 必须按凭据自己的 domain 选网关。用 globalBaseOf(cred.domain)。
const GLOBAL_CHAT_BASE = 'https://www.workbuddy.ai';
const GLOBAL_CODEBUDDY_BASE = 'https://www.codebuddy.ai';
const PRODUCT = 'SaaS';

// ── 定位 host-heartbeat 模块所在目录 ──────────────────────────────────────
// 按优先级探测，找到第一个含 host-heartbeat-*.js 的目录。
// 这样既能在这台开发机上直接跑，也能在打包分发后从扩展目录加载。
// 需要同步升级时：把新版 host-heartbeat-*.js 覆盖到 <ext>/lib/ 即可。
function resolveLibDir() {
  // ⚠️ 必须用 fileURLToPath，不能用 URL.pathname ——
  //    后者是 URL 编码的（空格变 %20、中文变 %E4%B8%AD），
  //    路径里带空格或中文时会导致找不到模块。Windows 用户名常含中文。
  const here = path.dirname(fileURLToPath(import.meta.url));
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const localApp = process.env.LOCALAPPDATA || '';
  const roamApp = process.env.APPDATA || '';
  const isWin = process.platform === 'win32';

  // 候选顺序：显式指定 → 随扩展打包的 → 同目录 → 各包管理器布局。
  //
  // ⚠️ npm / pnpm / yarn 的全局目录在三个平台上**完全不同**：
  //    Windows  %APPDATA%\npm\node_modules
  //    macOS    /usr/local/lib/node_modules、/opt/homebrew/lib/node_modules（Apple Silicon）
  //             ~/.npm-global/lib/node_modules（常见的免 sudo 配置）
  //    Linux    /usr/local/lib/node_modules、/usr/lib/node_modules
  //             ~/.npm-global/lib/node_modules、~/.local/lib/node_modules
  // 早先这里只写了 Windows 的两条，macOS/Linux 上通过 npm 全局装的 DSH 根本找不到 ——
  // 表现是「模块找不到」而不是更明确的错误。
  const npmGlobals = isWin
    ? [
      roamApp ? path.join(roamApp, 'npm', 'node_modules') : '',
      localApp ? path.join(localApp, 'Programs', '@deepseek-ai', 'dsh', 'node_modules') : '',
    ]
    : [
      '/usr/local/lib/node_modules',
      '/usr/lib/node_modules',
      '/opt/homebrew/lib/node_modules',            // macOS Apple Silicon
      '/opt/local/lib/node_modules',               // MacPorts
      home ? path.join(home, '.npm-global', 'lib', 'node_modules') : '',
      home ? path.join(home, '.local', 'lib', 'node_modules') : '',
    ];

  const candidates = [
    process.env.WB_CONNECT_LIB || '',                        // ① 显式指定
    path.join(here, '..', 'lib'),                            // ② 随扩展打包的 <ext>/lib
    path.join(here, 'lib'),                                  // ③ 代理同目录下的 lib
    // ④ DSH profile（跨平台）
    home ? path.join(home, '.dsh', 'profiles', 'web', 'node_modules', 'dsh-connect-workbuddy', 'lib') : '',
    // ⑤ 各平台 npm 全局布局（Windows 那两条本身就是 node_modules 目录，不再拼一层）
    ...npmGlobals.map((d) => (d ? path.join(d, 'dsh-connect-workbuddy', 'lib') : '')),
  ].filter(Boolean);

  // ⑥ pnpm 全局（结构不同：<global>/5/node_modules/...）
  if (home) {
    candidates.push(
      path.join(home, '.local', 'share', 'pnpm', 'global', '5', 'node_modules', 'dsh-connect-workbuddy', 'lib')
    );
  }

  // ⑦ nvm 多版本：~/.nvm/versions/node/<ver>/lib/node_modules —— 取最新三个版本试
  if (!isWin && home) {
    try {
      const nvmRoot = path.join(home, '.nvm', 'versions', 'node');
      const vers = fs.readdirSync(nvmRoot).sort().reverse();
      for (const v of vers.slice(0, 3)) {
        candidates.push(
          path.join(nvmRoot, v, 'lib', 'node_modules', 'dsh-connect-workbuddy', 'lib')
        );
      }
    } catch { /* 没装 nvm，正常 */ }
  }

  for (const dir of candidates) {
    try {
      if (!fs.existsSync(dir)) continue;
      if (fs.readdirSync(dir).some((n) => /^host-heartbeat-.*\.js$/.test(n))) return dir;
    } catch { /* 无权限等，继续找下一个 */ }
  }

  throw new Error(
    '找不到 dsh-connect-workbuddy 模块（host-heartbeat-*.js）。\n' +
    '已尝试：\n  ' + candidates.join('\n  ') + '\n' +
    '请用环境变量 WB_CONNECT_LIB 指向它的 lib 目录。'
  );
}

const LIB = resolveLibDir();

// ── 加载插件模块 ──────────────────────────────────────────────────────────
/**
 * 找 host-heartbeat-*.js。
 *
 * ⚠️ 不能只 `find()` 取第一个：目录里可能因为覆盖升级残留**多个版本**，
 *    而 `readdirSync` 的顺序依赖文件系统（Linux ext4 是哈希序、macOS APFS 是
 *    名字序、Windows NTFS 是名字序）—— 「第一个」在三个平台上可能不是同一个文件。
 *    这里优先读 lib/package.json 里登记的 `upstream.file`，取不到才退回名字序最后
 *    一个（新的 hash 文件名通常字典序更大，虽不保证，但比随机好）。
 */
function findHeartbeatFile() {
  const picked = fs.readdirSync(LIB).filter((n) => /^host-heartbeat-.*\.js$/.test(n));
  if (!picked.length) throw new Error(`在 ${LIB} 下找不到 host-heartbeat-*.js`);

  // ① 按登记的文件名取（正确路径）
  let declared = '';
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(LIB, 'package.json'), 'utf8'));
    declared = pkg?.upstream?.file || '';
  } catch { /* 没有 package.json（手工放置），走兜底 */ }
  if (declared && picked.includes(declared)) {
    if (picked.length > 1) {
      console.warn(`⚠ ${LIB} 下有 ${picked.length} 个 host-heartbeat 文件，按 package.json 取 ${declared}`);
    }
    return path.join(LIB, declared);
  }

  // ② 兜底：名字序取最后一个，并明确警告有多个
  picked.sort();
  const f = picked[picked.length - 1];
  if (picked.length > 1) {
    console.warn(`⚠ ${LIB} 下有 ${picked.length} 个 host-heartbeat 文件，且无法按 package.json 判断，取 ${f}`);
    console.warn(`   建议只保留一个，或让 lib/package.json 的 upstream.file 指向正确文件`);
  }
  return path.join(LIB, f);
}

const hbPath = findHeartbeatFile();
const mod = await import(pathToFileURL(hbPath).href);

// ⚠️ 这个模块是打包产物，导出的**别名是压缩后的短名**（mod.C / mod.V / mod.rt…），
// 每次上游发版都可能变（5.13.1 → 5.18.2 就整批换了一遍）。所以按**原始导出名**
// 去文件里查别名，查不到才退回旧短名。这样升级只换文件、不改代码。
function exportAliases(file) {
  const src = fs.readFileSync(file, 'utf8');
  const at = src.lastIndexOf('export {');
  const map = new Map();
  if (at < 0) return map;
  const stmt = src.slice(at, src.indexOf('}', at));
  for (const m of stmt.matchAll(/([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)/g)) map.set(m[1], m[2]);
  return map;
}

const ALIASES = exportAliases(hbPath);

/** 按原始导出名取，取不到再用旧版本的短名兜底。 */
function pickExport(realName, ...legacyAliases) {
  const alias = ALIASES.get(realName);
  if (alias && mod[alias] !== undefined) return mod[alias];
  for (const a of legacyAliases) if (mod[a] !== undefined) return mod[a];
  return undefined;
}

const Store = pickExport('WorkBuddyCredentialStore', 'C');
const Client = pickExport('WorkBuddyUpstreamClient', 'V');
const FALLBACK_MODELS = pickExport('FALLBACK_WORKBUDDY_MODELS', 'p') || [];        // 国内
const FALLBACK_MODELS_GLOBAL = pickExport('FALLBACK_WORKBUDDY_MODELS_GLOBAL', 'm') || []; // 国际
const workbuddyAccountId = pickExport('workbuddyAccountId', 'F');

// ⚠️ 反风控：直接复用插件自己的请求体整形 / 指纹扰动函数。
// 上游两个网关都有一道「通道校验」闸门：system 消息如果以未批准的身份短语开头
// （例如 "You are an AI agent powered by DeepSeek Harness"），直接返回 11128
// （对用户显示成「渠道校验失败」）。插件的 prepareChatBody 就是绕这道闸门的：
//   ① stream 强制 true        ② developer → system
//   ③ 保证首条是 system        ④ 按 CHANNEL_GATE_PHRASES 表做同义改写
//   ⑤ 身份子句插零宽空格打断    ⑥ tool_choice 展平成字符串
//   ⑦ 对拒绝 off 档位的模型剔掉 reasoning_effort
// 直接用它的函数，插件一升级这边自动跟上，比自己抄一份更安全。
const prepareChatBody = pickExport('prepareChatBody', 'rt');                          // 请求体整形
const perturbChannelFingerprints = pickExport('perturbChannelFingerprints', 'nt');    // 11128 时的零宽扰动重试
const isCredentialRejectedError = pickExport('isCredentialRejectedError', 'ct');      // 401/403 的分类器

/** 这个异常是不是「凭据被上游拒绝」（该重新登录，不是网络问题）。 */
function isCredentialRejected(e) {
  if (!e) return false;
  if (typeof isCredentialRejectedError === 'function') {
    try { if (isCredentialRejectedError(e)) return true; } catch { /* ignore */ }
  }
  const status = Number(e.status ?? e.statusCode ?? 0);
  if (status === 401 || status === 403) return true;
  return /401|403|credential rejected|unauthori[sz]ed/i.test(String(e.message || ''));
}

if (!Store || !Client) {
  throw new Error(
    `host-heartbeat 导出结构变了：找不到 WorkBuddyCredentialStore / WorkBuddyUpstreamClient\n` +
    `（解析到的原始导出名共 ${ALIASES.size} 个，文件：${path.basename(hbPath)}）`
  );
}
if (typeof prepareChatBody !== 'function') {
  console.warn('⚠ 插件没有导出 prepareChatBody，将在裸透传模式下运行（风控风险更高）');
}

// 第二个参数是 identity（wire profile）。不传时上游默认 balanced —— 与官方客户端
// 一致的归属头（X-Product/X-IDE-* 同值）＋ 派生设备 id 对（X-Machine-ID /
// X-Session-ID）。这是 5.16 之后上游对抗风控的主要手段，跟着默认值走。
const upstream = new Client((msg) => log('[upstream]', msg), {}, {});

// ── 凭据存储目录 ──────────────────────────────────────────────────────────
// 默认落在扩展自己的存储目录（由扩展通过 WB_VAULT_DIR 传入），
// 这样完全不依赖 ~/.dsh，也不再需要 WorkBuddy 桌面客户端。
// 不传时退回插件的默认行为（~/.dsh/workbuddy-vault），兼容手动运行。
const VAULT_ROOT = process.env.WB_VAULT_DIR || '';

function vaultDirFor(region) {
  if (!VAULT_ROOT) return undefined; // 交给 Store 自己决定（兼容旧行为）
  return path.join(VAULT_ROOT, region);
}

// 两个区各一份 store
//
// ⚠️ refresh 回调必须**按区域补默认 domain**再交给上游：
//    上游 refreshToken() 用 `chatBase(cred)` 决定网关，而 chatBase 依赖
//    `cred.domain`；`regionOf('')` 返回 'cn'，所以 global 账号一旦 domain
//    丢失/为空，刷新请求会被打到国内网关 copilot.tencent.com → 必然失败
//    → 账号被误判成「登录失效」。
//    这里用 store 自己的 region 兜一个默认域名，保证刷新走对网关。
function defaultDomainFor(region) {
  return region === 'global' ? 'workbuddy.ai' : 'codebuddy.cn';
}

function refreshCredForRegion(region) {
  return (cred) => {
    const c = cred && typeof cred === 'object' ? cred : {};
    if (!String(c.domain || '').trim()) {
      return upstream.refreshToken({ ...c, domain: defaultDomainFor(region) });
    }
    return upstream.refreshToken(c);
  };
}

const stores = {
  cn: new Store({ region: 'cn', refresh: refreshCredForRegion('cn'), vaultDir: vaultDirFor('cn') }),
  global: new Store({ region: 'global', refresh: refreshCredForRegion('global'), vaultDir: vaultDirFor('global') }),
};

if (VAULT_ROOT) {
  for (const r of ['cn', 'global']) {
    const d = vaultDirFor(r);
    try {
      // 凭据目录：POSIX 上 0700。同样要注意「已存在时 mode 不生效」，补一次 chmod。
      fs.mkdirSync(d, { recursive: true, mode: 0o700 });
      if (process.platform !== 'win32') {
        try { fs.chmodSync(d, 0o700); } catch { /* 只读挂载等，忽略 */ }
      }
    } catch { /* ignore */ }
  }
}

// ── 旧 vault 账号导入 ─────────────────────────────────────────────────────
// 扩展只用自己 globalStorage 下的 vault（卸载即清理）。但用户在装本扩展之前
// 可能已经用别的方式登录过账号（DSH 插件、或别的工具写的 ~/.dsh vault），
// 那些账号在扩展里就"少一个"。
//
// 这里的策略：**只读旧目录、只补齐缺失项**，补齐后所有读写都走扩展自己的
// vault。不删旧文件，不动别的工具的数据。
function legacyVaultDirFor(region) {
  // ⚠️ 用 REAL_DSH_HOME，不是 process.env.DSH_HOME —— 后者已经被我们改指向
  // 扩展自己的目录了，再拿它去找旧账号会永远找不到。
  const dir = path.join(REAL_DSH_HOME, 'workbuddy-vault', region);
  const own = vaultDirFor(region);
  // 手动运行（没设 WB_VAULT_DIR）时两者是同一个目录，不需要导入
  if (!own || path.resolve(dir) === path.resolve(own)) return '';
  return dir;
}

function readVaultDoc(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!j || typeof j !== 'object') return null;
    if (!j.auth?.accessToken || !j.account?.uid) return null;
    return j;
  } catch {
    return null;
  }
}

/**
 * 把旧 vault 里、扩展 vault 里没有的账号复制过来。
 * @returns {{imported:string[], skipped:number}}
 */
function importLegacyAccounts(region = 'cn') {
  const legacy = legacyVaultDirFor(region);
  const own = vaultDirFor(region);
  const out = { imported: [], skipped: 0 };
  if (!legacy || !own) return out;

  let files = [];
  try {
    files = fs.readdirSync(legacy).filter((f) => f.endsWith('.json') && !f.startsWith('.'));
  } catch {
    return out; // 没有旧目录，正常
  }

  for (const name of files) {
    const target = path.join(own, name);
    try {
      if (fs.existsSync(target)) { out.skipped++; continue; }
    } catch { continue; }

    const doc = readVaultDoc(path.join(legacy, name));
    if (!doc) { out.skipped++; continue; }

    try {
      const tmp = `${target}.tmp`;
      // 凭据是明文 token：POSIX 上建成 0600，别默认跟着 umask 走成 0644
      fs.writeFileSync(tmp, JSON.stringify(doc, null, 2), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, target);
      out.imported.push(doc.account.nickname || doc.accountId || name);
    } catch (e) {
      log(`导入旧账号 ${name} 失败：${e?.message || e}`);
      out.skipped++;
    }
  }

  if (out.imported.length) {
    // 账号池缓存作废，让接下来的 /accounts 立刻看到新账号
    pool[region].loadedAt = 0;
    stores[region].invalidateScan?.();
    invalidateRegionCache();
    log(`[${region}] 已从旧 vault 导入 ${out.imported.length} 个账号：${out.imported.join('、')}`);
  }
  return out;
}

// ── Token 缓存 ────────────────────────────────────────────────────────────
const cache = { cn: null, global: null };

// ── 区域判定 ──────────────────────────────────────────────────────────────
// ⚠️ 照抄插件 regionOf()（host-heartbeat-*.js @3137）：**只有** workbuddy.ai /
//    codebuddy.ai 算国际，其它一律算国内。
//
// 早先这里的判断写反了（`includes('workbuddy.cn') || includes('tencent')`
// 才算国内），后果很严重：国内账号的 domain 是 `www.codebuddy.cn`，既不含
// workbuddy.cn 也不含 tencent → 被误判成国际区 → 请求发到 www.workbuddy.ai
// → 拿回国际市场模型表（fast-model / balanced-model / gpt-5.6-sol …），
// 这些 id 在国内根本不存在，探测全挂（0/16 可用）。
function isGlobalDomain(domain) {
  const d = String(domain || '').trim().toLowerCase();
  return (
    d === 'workbuddy.ai' || d.endsWith('.workbuddy.ai') ||
    d === 'codebuddy.ai' || d.endsWith('.codebuddy.ai')
  );
}

/**
 * 国际站网关：按凭据**自己的 domain** 选品牌域。
 * ⚠️ 照抄上游 globalBase()（host-heartbeat-*.js @5027）：
 *    上游注释明确写着「International accounts are NOT interchangeable across
 *    brand domains: a token issued at codebuddy.ai is rejected by the
 *    workbuddy.ai gateway (and vice versa)」。
 *
 * 早先这里所有国际账号都硬写 www.workbuddy.ai，导致用 codebuddy.ai 品牌
 * 登录的账号在「签到 / 模型目录 / 兜底聊天 / Origin-Referer」这几条代理自实现
 * 的请求上全部打错网关 → 401/404。正常聊天走 upstream.chatStream（它自己
 * 有 globalBase 分支）不受影响，所以表现为「能聊天但签到和模型列表是空的」。
 */
function globalBaseOf(domain) {
  const d = String(domain || '').trim().toLowerCase();
  if (d === 'codebuddy.ai' || d.endsWith('.codebuddy.ai')) return GLOBAL_CODEBUDDY_BASE;
  return GLOBAL_CHAT_BASE;
}

function chatBaseOf(cred) {
  return isGlobalDomain(cred?.domain) ? globalBaseOf(cred?.domain) : CN_CHAT_BASE;
}

// resolve() 内部可能触发刷新（refreshToken 一次性）。同一个区域的并发
// getCred 也必须共享一次 resolve，否则同样会撞「第二次用已作废的 refreshToken」。
const resolveInflight = new Map();

async function getCred(region = 'cn', force = false) {
  if (!force && cache[region]) return cache[region];

  const busy = resolveInflight.get(region);
  if (busy) return busy;

  const task = (async () => {
    const cred = await stores[region].resolve(); // 内部会按需刷新
    cache[region] = cred;
    return cred;
  })();

  resolveInflight.set(region, task);
  try {
    return await task;
  } finally {
    resolveInflight.delete(region);
  }
}

// ── 多账号池 ──────────────────────────────────────────────────────────────
// dsh-connect-workbuddy 的 WorkBuddyCredentialStore 本身就是多账号的：
//   accounts()          列出所有账号（桌面端登录的 + DSH vault 里登录的）
//   credentialFor(id)   取某个账号的完整凭据
//   needsRefresh(cred)  判断是否该刷新
//   refreshNow(cred)    刷新并写回 vault（与插件自身行为一致）
// 这里把「所有账号」串成池子：轮询选账号，失败自动切下一个。
// 单账号时会退化成和以前完全一样的行为。
const POOL_TTL_MS = 30_000;

function emptyPool() {
  return { accounts: [], loadedAt: 0, cursor: 0, tokens: new Map(), lastUsed: null };
}

const pool = { cn: emptyPool(), global: emptyPool() };

// ── 幽灵账号（2026-11-30 Linux 实测）─────────────────────────────────────
//
// 症状：只有一个号，账号池却有两行；其中一行名字是空的，那一行的积分永远
// 读不出来（`积分读取失败（）：fetch failed`）。模型列表里还多出一组同前缀的模型。
//
// 根因在上游 `workbuddyAccountId()`（host-heartbeat 内）：
//     const stable = credential.uin ?? credential.uid ?? credential.nickname ?? "unknown";
// 它用 `??`，而 `??` 只跳过 null/undefined —— **空字符串会被当成有效值**。
// 上游 `parseWorkBuddyAuth()` 又把缺失的 uid 填成 `""` 而不是省略：
//     uid: optionalCredentialField(identity["uid"], atRestKey) ?? "",
// 于是「uin/uid/nickname 全空」的残缺凭据稳定塌缩成同一个 hash：
//     stable = "" → id = e44e62b3dcc4513e9130fab5
// 若字段是整个缺失（undefined），则落到字面量：
//     stable = "unknown" → id = 93a0405ec2b2562ad1029675
//
// 这种账号的 `preferredAccountName()` 也返回 ""（三个字段都空），所以显示为无名。
// 它不是真人账号，只是 vault 里一份被规范化掉身份的残缺副本 —— 必须剔除。
const PHANTOM_ACCOUNT_IDS = new Set([
  '93a0405ec2b2562ad1029675', // stable = "unknown"（字段整个缺失）
  'e44e62b3dcc4513e9130fab5', // stable = ""（字段存在但全为空串）
]);

/**
 * 这个账号是不是「结构上不可能对应真人」的幽灵条目？
 *
 * 判定按「有没有可用身份」而不是只看 id：
 *   · 已知的两个塌缩 id → 一定是幽灵
 *   · 没有 id → 无法取凭据，留着只会报错
 *   · 没有名字 **且** id 是塌缩形态 → 幽灵
 * 注意：**不能只因为「没名字」就删**。真实账号也可能暂时没有昵称
 * （企业号、刚登录还没拉到资料），那种情况有正常 id，凭据能用。
 */
function isPhantomAccount(a) {
  if (!a || typeof a.id !== 'string' || !a.id) return true;
  if (PHANTOM_ACCOUNT_IDS.has(a.id)) return true;
  return false;
}

/**
 * 账号池清洗：剔除幽灵条目，并按「真实身份」去重。
 *
 * 去重的必要性：同一个账号可能同时以「有 uin 的完整凭据」和「只有 uid 的
 * 残缺凭据」两种形态出现（vault 一份、桌面 .info 一份），它们的 id 不同，
 * 但其实是同一个人。上游只按 id 去重，而这里 id 恰好不同，于是界面上两行。
 *
 * 身份键用**昵称**：uin/uid 在 accounts() 返回值里根本不暴露（只有 id），
 * 所以只能拿昵称判重。保留凭据更「新」的那条（tokenExpiresAtMs 更大）。
 */
function sanitizeAccounts(list) {
  const kept = [];
  const seen = new Map(); // 昵称 → kept 下标

  for (const a of Array.isArray(list) ? list : []) {
    if (isPhantomAccount(a)) {
      log(`忽略幽灵账号（id=${a?.id ?? '?'}，名称=${JSON.stringify(a?.accountName ?? '')}）`);
      continue;
    }

    const name = String(a.accountName || '').trim();
    const key = name ? name.toLowerCase() : null;

    if (key && seen.has(key)) {
      const i = seen.get(key);
      const prev = kept[i];
      if ((a.tokenExpiresAtMs || 0) > (prev.tokenExpiresAtMs || 0)) {
        log(`账号「${name}」有重复条目，保留凭据更新的那条（${prev.id} → ${a.id}）`);
        kept[i] = a;
      } else {
        log(`账号「${name}」有重复条目，保留原有那条（${prev.id}）`);
      }
      continue;
    }

    if (key) seen.set(key, kept.length);
    kept.push(a);
  }

  return kept;
}

/**
 * 把幽灵账号在磁盘上的 vault 文件删掉。
 *
 * 为什么必须删：`sanitizeAccounts` 只是「显示层」过滤。上游 `scanAll()` 每次
 * 都会重新扫 vault 目录，只要那个文件还在，幽灵条目就会一次次被造出来 ——
 * 而且 `syncVault()` 还可能在刷新时**重新写回**它。所以要在源头清掉。
 *
 * 安全边界（三条都满足才删）：
 *   ① 只动我们自己 vault 目录（`WB_VAULT_DIR`），绝不碰用户的 ~/.dsh
 *   ② 文件名必须是这 24 位十六进制 id 之一（精确匹配，不做通配）
 *   ③ 只删这两个已知的「结构上不可能」的 id
 */
function purgePhantomVaultFiles(region = 'cn') {
  const dir = vaultDirFor(region);
  if (!dir) return 0; // 手动运行模式：不碰默认目录

  let removed = 0;
  for (const id of PHANTOM_ACCOUNT_IDS) {
    const file = path.join(dir, `${id}.json`);
    try {
      if (!fs.existsSync(file)) continue;
      fs.unlinkSync(file);
      removed++;
      log(`[${region}] 已删除幽灵账号的 vault 文件：${id}.json`);
    } catch (e) {
      // 删不掉不算致命（可能只读），显示层过滤仍然生效
      log(`[${region}] 删除幽灵 vault 文件 ${id}.json 失败：${e?.message || e}`);
    }
  }
  return removed;
}

async function listAccounts(region = 'cn') {
  const p = pool[region];
  if (p.accounts.length && Date.now() - p.loadedAt < POOL_TTL_MS) return p.accounts;

  // 每次重新扫描前补齐旧 vault 的账号：用户可能在别的工具里刚加过账号
  try { importLegacyAccounts(region); } catch { /* 导入失败不影响列表 */ }

  // 先清磁盘再扫描：否则这一轮还会读到刚被删掉的那两条
  try { purgePhantomVaultFiles(region); } catch { /* 清理失败不影响列表 */ }

  const raw = await stores[region].accounts();
  const list = sanitizeAccounts(raw);
  if (list.length !== raw.length) {
    log(`[${region}] 账号池清洗：${raw.length} → ${list.length}（剔除幽灵/重复条目）`);
  }
  p.accounts = list;
  p.loadedAt = Date.now();

  // 账号消失时清掉它的 token 缓存
  const ids = new Set(list.map((a) => a.id));
  for (const id of [...p.tokens.keys()]) if (!ids.has(id)) p.tokens.delete(id);

  // 轮询指针越界保护
  if (p.cursor >= list.length) p.cursor = 0;
  return list;
}

// ⚠️ 刷新必须去重：refreshToken 是**一次性**的。
// 多个并发请求（同一轮对话里有并发工具调用很常见）同时发现 token 过期、
// 各自调一次 refreshNow()，第二个就会拿已经被第一个消费掉的 refreshToken 去换，
// 上游判定失效 → 用户看到「登录反复失效」，而且可能把 vault 里的凭据也写坏。
// 所以按 `${region}:${accountId}` 记住「正在刷新的那个 Promise」，后来的直接复用。
const refreshInflight = new Map();

async function credForAccount(accountId, region = 'cn') {
  const p = pool[region];
  const cached = p.tokens.get(accountId);
  if (cached && !stores[region].needsRefresh(cached)) return cached;

  const key = `${region}:${accountId}`;
  const busy = refreshInflight.get(key);
  if (busy) {
    log(`账号 ${accountId} 正在刷新中，等待同一个结果`);
    return busy;
  }

  const task = (async () => {
    let cred = await stores[region].credentialFor(accountId);
    if (!cred) return null;

    if (stores[region].needsRefresh(cred)) {
      try {
        cred = await stores[region].refreshNow(cred);
      } catch (e) {
        log(`账号 ${accountId} 刷新失败：${whyFetchFailed(e)}`);
        return null;
      }
    }
    p.tokens.set(accountId, cred);
    return cred;
  })();

  refreshInflight.set(key, task);
  try {
    return await task;
  } finally {
    refreshInflight.delete(key);
  }
}

// ── 积分余额 ──────────────────────────────────────────────────────────────
// 上游端点：POST {billingBase}/v2/billing/meter/get-user-resource
// 企业账号走另一条：POST {billingBase}/billing/meter/get-enterprise-user-usage
//
// 这两条的分支、套餐聚合、「已用 vs 剩余」的坑、月付/一次性包的过期时间，
// 插件 WorkBuddyUpstreamClient.fetchCredits() 已经全部处理好了，
// 直接复用 —— 插件升级时这边自动跟上，比自己抄一份安全。
const CREDITS_TTL_MS = 60_000;
const creditsCache = new Map(); // `${region}:${accountId}` → { at, value }

function isoOrNull(ms) {
  return typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * 读某个账号的剩余积分。带 60 秒缓存（上游按账号串行调用，聊天时不该反复打）。
 * @param {string} accountId
 * @param {'cn'|'global'} region
 * @param {boolean} force 跳过缓存
 */
async function creditsFor(accountId, region = 'cn', force = false) {
  const key = `${region}:${accountId}`;
  const hit = creditsCache.get(key);
  if (!force && hit && Date.now() - hit.at < CREDITS_TTL_MS) return hit.value;

  if (typeof upstream.fetchCredits !== 'function') {
    throw new Error('当前 dsh-connect-workbuddy 模块没有 fetchCredits()，请升级 host-heartbeat 到含积分接口的版本');
  }

  const cred = await credForAccount(accountId, region);
  if (!cred) throw new Error(`账号 ${accountId} 的凭据不可用（token 刷新失败？）`);

  const raw = await upstream.fetchCredits(cred);
  const value = {
    total: typeof raw?.total === 'number' ? raw.total : null,
    expiringSoon: typeof raw?.expiringSoon === 'number' ? raw.expiringSoon : 0,
    nearestExpiry: isoOrNull(raw?.nearestExpiryMs),
    packages: (Array.isArray(raw?.packages) ? raw.packages : []).map((p) => ({
      name: typeof p.packageName === 'string' ? p.packageName : '(未命名)',
      remain: typeof p.remain === 'number' ? p.remain : null,
      size: typeof p.size === 'number' ? p.size : null,
      monthly: p.monthly === true,
      refreshAt: isoOrNull(p.refreshAtMs),
      expiresAt: isoOrNull(p.expiresAtMs),
    })),
    fetchedAt: new Date().toISOString(),
  };
  creditsCache.set(key, { at: Date.now(), value });
  return value;
}

function clearCreditsCache(accountId, region) {
  if (!accountId) { creditsCache.clear(); return; }
  creditsCache.delete(`${region}:${accountId}`);
}

// ── 每日签到 ──────────────────────────────────────────────────────────────
// 接口逆向自官方客户端，2026-11-04 实测可用：
//   POST {chat}/v2/billing/meter/checkin-activity-status  今日状态 + 连续天数
//   POST {chat}/v2/billing/meter/daily-checkin           签到（幂等）
// ⚠️ 只放在代理里做：签到和聊天共用同一份 token，刷新必须只有一处，
//    否则两个进程同时写 vault 会互相覆盖。
const CHECKIN_TIMEOUT_MS = 20_000;

function checkinHeaders(cred) {
  const h = {
    'Accept': 'application/json',
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${cred.accessToken}`,
    'User-Agent': 'WorkBuddy',
  };
  if (cred.uid) h['X-User-Id'] = cred.uid;
  if (cred.domain) h['X-Domain'] = cred.domain;
  if (cred.enterpriseId) {
    h['X-Enterprise-Id'] = cred.enterpriseId;
    h['X-Tenant-Id'] = cred.enterpriseId;
  }
  return h;
}

/** 响应可能裹一层 data / result，按 key 逐层找。 */
function pickField(obj, key) {
  if (!obj || typeof obj !== 'object') return undefined;
  if (obj[key] !== undefined && obj[key] !== null) return obj[key];
  for (const wrap of ['data', 'result', 'resp', 'response']) {
    const v = obj[wrap];
    if (v && typeof v === 'object') {
      const r = pickField(v, key);
      if (r !== undefined && r !== null) return r;
    }
  }
  return undefined;
}

async function callCheckinEndpoint(cred, path) {
  const res = await fetch(`${chatBaseOf(cred)}${path}`, {
    method: 'POST',
    headers: checkinHeaders(cred),
    body: '{}',
    signal: AbortSignal.timeout(CHECKIN_TIMEOUT_MS),
  });
  const text = await res.text();
  let body = null;
  // 空响应体是「今日已签」的正常形态，不是解析失败
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  return { http: res.status, body };
}

/** 强制刷新某个账号的 token，并同步账号池缓存。 */
async function refreshCredFor(accountId, region, cred) {
  try {
    const next = await stores[region].refreshNow(cred);
    if (!next) return null;
    pool[region].tokens.set(accountId, next);
    return next;
  } catch (e) {
    log(`账号 ${accountId} 刷新失败：${whyFetchFailed(e)}`);
    return null;
  }
}

/** 上游 fetchCheckinStatus() 的返回 → 我们内部统一的形状。 */
function normalizeUpstreamStatus(s) {
  if (!s || typeof s !== 'object') return null;
  return {
    ok: true,
    active: s.active !== false,
    checkedIn: s.todayCheckedIn === true,
    streakDays: Number(s.streakDays ?? 0),
    totalCredits: Number(s.totalCredits ?? 0),
    todayCredit: Number(s.todayCredit ?? 0),
    isStreakDay: s.isStreakDay === true,
    activityName: typeof s.activityName === 'string' ? s.activityName : '',
  };
}

/** 上游 fetchCheckinStatus() 失败时，刷新一次 token 再试。 */
async function tryUpstreamStatus(cred, accountId, region) {
  if (typeof upstream.fetchCheckinStatus !== 'function') return null;
  try {
    return normalizeUpstreamStatus(await upstream.fetchCheckinStatus(cred));
  } catch (e) {
    if (isCredentialRejected(e)) {
      const next = await refreshCredFor(accountId, region, cred);
      if (next) {
        try {
          return normalizeUpstreamStatus(await upstream.fetchCheckinStatus(next));
        } catch (e2) {
          log(`签到状态查询失败（${accountId}）：${e2?.message || e2}`);
          return null;
        }
      }
    }
    log(`签到状态查询失败（${accountId}），改用自己的实现：${e?.message || e}`);
    return null;
  }
}

async function checkinStatusFor(accountId, region = 'cn') {
  let cred = await credForAccount(accountId, region);
  if (!cred) return { ok: false, error: 'AUTH', message: '凭据不可用' };

  // 优先用模块自带的实现：它的 billing 头带完整 wire identity，和官方客户端一致
  const native = await tryUpstreamStatus(cred, accountId, region);
  if (native) return native;

  let { http, body } = await callCheckinEndpoint(cred, '/v2/billing/meter/checkin-activity-status');
  if (http === 401 || http === 403) {
    const next = await refreshCredFor(accountId, region, cred);
    if (next) ({ http, body } = await callCheckinEndpoint(next, '/v2/billing/meter/checkin-activity-status'));
  }
  if (http === 401 || http === 403) return { ok: false, error: 'AUTH', message: '登录已失效，请重新登录账号' };
  if (http < 200 || http >= 300) return { ok: false, error: 'HTTP', message: `查询失败（HTTP ${http}）` };

  return {
    ok: true,
    active: pickField(body, 'active') !== false,
    checkedIn: pickField(body, 'today_checked_in') === true || pickField(body, 'today_checked_in') === 1,
    streakDays: Number(pickField(body, 'streak_days') ?? 0),
    totalCredits: Number(pickField(body, 'total_credits') ?? 0),
    todayCredit: Number(pickField(body, 'today_credit') ?? pickField(body, 'daily_credit') ?? 0),
    isStreakDay: pickField(body, 'is_streak_day') === true,
    activityName: pickField(body, 'activity_name') ?? '',
  };
}

async function checkinFor(accountId, region = 'cn') {
  let cred = await credForAccount(accountId, region);
  if (!cred) return { result: 'AUTH', message: '凭据不可用' };

  // ① 优先用模块自带的 claimDailyCheckin()（同样的 billing 头 + wire identity）
  if (typeof upstream.claimDailyCheckin === 'function') {
    let native = null;
    try {
      native = await upstream.claimDailyCheckin(cred);
    } catch (e) {
      if (isCredentialRejected(e)) {
        const next = await refreshCredFor(accountId, region, cred);
        if (next) {
          cred = next;
          try { native = await upstream.claimDailyCheckin(cred); } catch (e2) { native = { __error: e2 }; }
        } else {
          return { result: 'AUTH', message: '登录已失效，请重新登录账号' };
        }
      } else if (/已签|10001/.test(String(e?.message || ''))) {
        const st = await checkinStatusFor(accountId, region).catch(() => null);
        return { result: 'ALREADY', message: '今日已签', ...(st?.ok ? { status: st } : {}) };
      } else {
        native = { __error: e };
      }
    }

    if (native && !native.__error) {
      const st = await checkinStatusFor(accountId, region).catch(() => null);
      const credit = Number(native.credit ?? 0);
      return {
        result: 'CLAIMED',
        credit: Number.isFinite(credit) && credit > 0 ? credit : undefined,
        message: Number.isFinite(credit) && credit > 0 ? `签到成功 +${credit} 积分` : '签到成功',
        ...(st?.ok ? { status: st } : {}),
      };
    }
    if (native?.__error) {
      log(`上游 claimDailyCheckin 失败（${accountId}），改用自己的实现：${native.__error?.message || native.__error}`);
      // 重新读一次凭据：上面可能刚刷新过
      cred = (await credForAccount(accountId, region)) || cred;
    }
  }

  let { http, body } = await callCheckinEndpoint(cred, '/v2/billing/meter/daily-checkin');
  if (http === 401 || http === 403) {
    const next = await refreshCredFor(accountId, region, cred);
    if (next) ({ http, body } = await callCheckinEndpoint(next, '/v2/billing/meter/daily-checkin'));
  }
  if (http === 401 || http === 403) return { result: 'AUTH', message: '登录已失效，请重新登录账号' };

  const status = async () => {
    const st = await checkinStatusFor(accountId, region).catch(() => null);
    return st?.ok ? { status: st } : {};
  };

  // 已签：null 响应体，或 code 10001，或 msg 含「已签」
  const already = body === null
    || body?.code === 10001
    || String(pickField(body, 'msg') ?? '').includes('已签');
  if (already && http < 500) {
    return { result: 'ALREADY', message: '今日已签', ...(await status()) };
  }

  const credit = pickField(body, 'credit');
  if (credit !== undefined && credit !== null) {
    return { result: 'CLAIMED', credit: Number(credit), message: `签到成功 +${credit} 积分`, ...(await status()) };
  }
  if (http >= 200 && http < 300) {
    return { result: 'CLAIMED', message: '签到成功', ...(await status()) };
  }

  // 活动没开（新账号 / 活动已结束）时给个能看懂的结论，而不是干巴巴的 HTTP 400
  const st = await checkinStatusFor(accountId, region).catch(() => null);
  if (st?.ok && st.active === false) {
    return { result: 'NO_ACTIVITY', message: '当前账号没有进行中的签到活动', status: st };
  }
  return {
    result: 'ERROR',
    message: String(pickField(body, 'msg') ?? `HTTP ${http}`),
    http,
    ...(st?.ok ? { status: st } : {}),
  };
}

/** 旧路径：自己拼头。只在模块没导出 chatStream 时兜底。 */
function fetchChatRaw(cred, bodyJson, signal) {
  const base = chatBaseOf(cred);
  return fetch(`${base}/v2/chat/completions`, {
    method: 'POST',
    headers: chatHeaders(cred),
    body: bodyJson,
    ...(signal ? { signal } : {}),
  });
}

/**
 * 发一次 chat 请求。
 *
 * 优先走模块的 `chatStream()` —— 它带 wire identity（设备/归属头），
 * 并会把失败体分类成 kind（session_dead / hard_credit / channel_reject…）。
 * 失败时合成一个 Response 回来，这样调用方的 `res.ok / res.status / res.text()`
 * 全都不用改。
 */
async function fetchChat(cred, bodyJson, signal) {
  if (typeof upstream.chatStream !== 'function') {
    return fetchChatRaw(cred, bodyJson, signal);
  }
  const r = await upstream.chatStream(cred, bodyJson, signal);
  if (r?.response) {
    if (r.kind) r.response.wbKind = r.kind;
    return r.response;
  }
  const status = Number(r?.status) > 0 ? Number(r.status) : 502;
  const res = new Response(String(r?.message ?? 'upstream unavailable'), {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  });
  res.wbKind = r?.kind || 'server';
  return res;
}

/** 上游的失败分类 → 给人看的一句话。 */
const KIND_MESSAGE = {
  hard_credit: '积分已用尽',
  session_dead: '登录已失效',
  account_restricted: '账号被限制',
  policy_reject: '内容被安全策略拒绝',
  channel_reject: '通道校验失败（11128）',
  model_busy: '模型繁忙，请稍后重试',
  model_queue: '模型排队中，请稍后重试',
  soft_rate: '请求过于频繁，请稍后重试',
  not_found: '模型不存在',
  server: '上游服务异常',
  client: '请求被上游拒绝',
};

/** 这些分类说明「这把凭据不行了」，应当触发重新登录。 */
const DEAD_KINDS = new Set(['session_dead', 'account_restricted']);

// 区域常量提到这里（原本定义在 1400 行开外），因为下面的 encodeAccountModel
// 在模块顶部区就要用到。放在前面纯粹是「读代码时先定义后使用」的习惯，
// `const` 在模块求值时完成初始化，函数体内引用不受位置影响。
const REGIONS = ['cn', 'global'];

// ── 账号分组（模型 id 里编码账号）──────────────────────────────────────────
// 不轮询。默认用「当前账号」——和插件完全一致，即 WorkBuddyCredentialStore.current()
// （桌面端选中的那个，或 rotatedAccount）。
// 想在客户端里直接指定账号时，用 /v1/models?perAccount=1 拿到的 id：
//     "@<accountId>|<modelId>"      （旧形态，兼容）
//     "@<region>:<accountId>|<modelId>"   （新形态，带区域）
// 客户端原样回传即可，代理会剥掉前缀并锁定那个账号。
//
// ⚠️ 为什么前缀必须带区域（2026-12-12，修 issue #1 时发现）：
//    `workbuddyAccountId()` 是 `sha256("workbuddy\0" + (uin ?? uid ?? nickname))`，
//    **完全不看区域**。所以同一个 uin 只要在国内站和国际站各登录一次，
//    两边算出来的 accountId 完全一样 —— 这时候：
//      · `/v1/models?perAccount=1` 会给两个区域产出**逐字节相同的模型 id**，
//        VS Code 侧两个分组里的条目 id 冲突，选中哪个都分不清；
//      · `regionOfAccountId()` 只会找到最先遍历到的那个区域（恒为 cn），
//        于是国际账号的对话被发到国内站 → 404 / 计费错账号。
//    把区域编进前缀，这两个问题一起消失。旧形态仍然解析，
//    只是拿不到区域，仍然走 `regionOfAccountId` 反查。
const ACCOUNT_MODEL_RE = /^@(?:([a-z]+):)?([0-9A-Za-z_-]{6,64})\|(.+)$/;

function encodeAccountModel(accountId, modelId, region = null) {
  const r = REGIONS.includes(region) ? `${region}:` : '';
  return `@${r}${accountId}|${modelId}`;
}

function parseAccountModel(modelId) {
  const m = ACCOUNT_MODEL_RE.exec(String(modelId || ''));
  if (!m) return null;
  return {
    // 旧形态没有区域信息 → null，调用方自行反查
    region: REGIONS.includes(m[1]) ? m[1] : null,
    accountId: m[2],
    model: m[3],
  };
}

/**
 * 当前该用哪个账号（**区域内**的默认值）。
 * 优先 `store.current()`（桌面端选中 / rotatedAccount），与插件语义一致；
 * 拿不到就退到 accounts() 里 selected 的那个，再不行取第一个。
 *
 * ⚠️ 这只是「某个区域自己的默认值」。**跨区域的单一当前账号**见
 *    `activeSelection()` —— 那才是 UI 上「切换账号」和 `/credits` 该跟随的东西。
 */
async function pickCurrentAccount(region, accounts) {
  if (!accounts.length) return null;
  try {
    const cur = await stores[region].current();
    if (cur && typeof workbuddyAccountId === 'function') {
      const id = workbuddyAccountId(cur);
      const hit = accounts.find((a) => a.id === id);
      if (hit) return hit;
    }
  } catch { /* ignore */ }
  return accounts.find((a) => a.selected === true) || accounts[0];
}

// ── 跨区域「当前账号」（bianb2b 在 issue #1 指出的坑）─────────────────────
//
// 问题：每个区域各算一个 `isCurrent`，两个区域都有账号时会出现**两条**
// `isCurrent: true`。扩展的「切换账号」里有这个早退分支：
//
//     if (pick.isCurrent) { showInformationMessage('已经在用…'); return; }
//
// 于是双区混排后，点国际账号会被当成「已选中」直接返回，**切不动**。
// 而且 `/credits`（不带 id）落到 region=cn 的当前账号 → 底部余额永远是国内那个。
//
// 修法（按他建议）：代理维护**一个**跨区域的当前账号 `{id, region}`，
// `/accounts` 只标一个 `isCurrent`，`/accounts/select` 写它，`/credits` 不带 id 时跟随它。
//
// ⚠️ 必须**落盘**：每次重启 VS Code 都会重启代理，纯内存态的话重载后又回到国内账号，
//    用户会以为切换没生效。存到 `<vault>/.active-account.json`（不放进 cn/ 或 global/，
//    因为它是跨区域概念）。
const ACTIVE_FILE = VAULT_ROOT ? path.join(VAULT_ROOT, '.active-account.json') : '';

let activeCache = undefined; // undefined = 还没读过；null = 明确没有

/** 读用户显式选过的跨区当前账号；没有/损坏就返回 null（调用方回退到区域默认）。 */
function activeSelection() {
  if (activeCache !== undefined) return activeCache;
  activeCache = null;
  if (!ACTIVE_FILE) return null;
  try {
    const j = JSON.parse(fs.readFileSync(ACTIVE_FILE, 'utf8'));
    if (j && typeof j.id === 'string' && j.id && REGIONS.includes(j.region)) {
      activeCache = { id: j.id, region: j.region };
    }
  } catch { /* 文件不存在 / 损坏 → 没有显式选择 */ }
  return activeCache;
}

/** 写跨区当前账号。`null` = 清除（回到各区域自己的默认）。 */
function setActiveSelection(sel) {
  const next = sel && typeof sel.id === 'string' && sel.id && REGIONS.includes(sel.region)
    ? { id: sel.id, region: sel.region }
    : null;
  activeCache = next;
  if (!ACTIVE_FILE) return next;
  try {
    if (next) {
      const tmp = `${ACTIVE_FILE}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ ...next, at: Date.now() }, null, 2), {
        encoding: 'utf8', mode: 0o600,
      });
      fs.renameSync(tmp, ACTIVE_FILE);
    } else {
      try { fs.unlinkSync(ACTIVE_FILE); } catch { /* 已经没了 */ }
    }
  } catch (e) {
    log(`写入跨区当前账号失败：${e?.message || e}`);
  }
  return next;
}

/**
 * 解析「现在到底该算哪个账号是当前」。
 *
 * 顺序：① 用户显式选过的（落盘）→ ② 各区域自己的默认（国内优先，保持旧行为）。
 * 返回 `{ id, region }` 或 null。
 */
async function resolveActiveAccount() {
  const explicit = activeSelection();
  if (explicit) {
    // 校验它还在：账号可能已经退登/被删
    try {
      const list = await listAccounts(explicit.region);
      if (list.some((a) => a.id === explicit.id)) return explicit;
    } catch { /* 读不到就先信它，避免因为一次抖动丢掉用户的选择 */ }
    log(`跨区当前账号 ${explicit.id} 已不存在，回退到区域默认`);
    setActiveSelection(null);
  }
  // 没显式选择 → 用国内区的默认（与 1.0.6 及以前完全一致）
  try {
    const list = await listAccounts('cn');
    const cur = await pickCurrentAccount('cn', list);
    if (cur) return { id: cur.id, region: 'cn' };
  } catch { /* ignore */ }
  try {
    const list = await listAccounts('global');
    const cur = await pickCurrentAccount('global', list);
    if (cur) return { id: cur.id, region: 'global' };
  } catch { /* ignore */ }
  return null;
}

// ── 账号冷却（多账号自动切换用）────────────────────────────────────────────
//
// 为什么需要：带 `@accountId|` 前缀的请求只锁定一个账号，它一旦限流/欠费就整个失败。
// 用户点了「193 的 deepseek」，193 恰好不能用，应该自动顶上 191 的同名模型
// （会弹通知告知），而不是让他自己去下拉框里重选。
//
// 设计取舍：
//   · **只存内存**，进程重启即清空。这是有意的 —— 冷却是一种瞬时状态，
//     持久化反而会在「用户第二天才用」时把已经恢复的账号继续挡在外面。
//   · 每种错误类型冷却时长不同（见 COOLDOWN_RULES）。只冷却「换号能解决」的类型：
//     session_dead / account_restricted / hard_credit / soft_rate / model_busy / model_queue
//   · 401 不在这里处理 —— 调用点已经会刷 token 重试一轮，仍失败才算这个账号暂时不可用。
//
// key 是 `${region}:${accountId}`。
const COOLDOWN_RULES = {
  // kind → 冷却毫秒数
  session_dead: 10 * 60_000, // 登录失效：等用户重登，10 分钟内别再打
  account_restricted: 30 * 60_000, // 账号被限制：长冷却
  hard_credit: 60 * 60_000, // 积分用尽：1 小时（月中用尽的账号基本不会自己恢复）
  soft_rate: 60_000, // 请求太频繁：1 分钟就够（上游按分钟滑动窗口）
  model_busy: 30_000, // 模型繁忙：短冷却
  model_queue: 30_000, // 排队中：短冷却
};
const cooldownMap = new Map(); // key → { until, kind, at }

function cooldownKey(region, accountId) {
  return `${region}:${accountId}`;
}

/** 这个账号现在可以试吗？ */
function isCoolingDown(region, accountId) {
  const e = cooldownMap.get(cooldownKey(region, accountId));
  if (!e) return false;
  if (Date.now() >= e.until) {
    cooldownMap.delete(cooldownKey(region, accountId));
    return false;
  }
  return true;
}

/** 剩余冷却秒数（0 表示没在冷却）。 */
function cooldownRemainingSec(region, accountId) {
  const e = cooldownMap.get(cooldownKey(region, accountId));
  if (!e) return 0;
  const left = e.until - Date.now();
  return left > 0 ? Math.ceil(left / 1000) : 0;
}

/** 记一次失败。只有 COOLDOWN_RULES 里列出的 kind 才冷却。 */
function markCooldown(region, accountId, kind) {
  const ms = COOLDOWN_RULES[kind];
  if (!ms || !accountId) return false;
  cooldownMap.set(cooldownKey(region, accountId), {
    until: Date.now() + ms,
    kind,
    at: Date.now(),
  });
  log(`账号 ${accountId} 进入冷却 ${Math.round(ms / 1000)}s（${kind}）`);
  return true;
}

/** 请求成功后清掉这个账号的冷却（防止过期状态一直挂着）。 */
function clearCooldown(region, accountId) {
  if (accountId) cooldownMap.delete(cooldownKey(region, accountId));
}

/** 这个错误类型值得换号再试吗？ */
function isFailoverableKind(kind) {
  return Object.prototype.hasOwnProperty.call(COOLDOWN_RULES, kind);
}

/** 这些分类说明「请求本身就不该被接受」，换账号只会把同样的内容再发一遍。 */
const ABORT_KINDS = new Set(['policy_reject']);

/**
 * 全部账号都失败时，挑哪个原因当「主报错」。
 *
 * 排序依据是「用户该先处理哪个」：账号被封 / 登录失效是账号本身的问题，
 * 限流只是等一会儿。取最小的那个当标题，其余放在逐账号明细里。
 */
function SEVERITY_RANK(kind) {
  switch (kind) {
    case 'account_restricted': return 0; // 账号被限制：最需要用户干预
    case 'session_dead': return 1;       // 登录失效：重登即可
    case 'hard_credit': return 2;        // 积分用尽：充值或换号
    case 'policy_reject': return 3;      // 内容被拒：改内容
    case 'channel_reject': return 4;
    case 'soft_rate': return 5;          // 限流：等一会儿
    case 'model_busy':
    case 'model_queue': return 6;
    default: return 7;
  }
}

// 测试钩子：WB_TEST_COOLDOWN=<accountId>[,<accountId>] 启动时把这些账号直接标成
// 「积分用尽」冷却。**只在排查时用** —— 无法稳定复现上游 429，靠它验证换号链路。
// 不设置这个环境变量时代码路径完全不存在，对正常使用零影响。
if (process.env.WB_TEST_COOLDOWN) {
  for (const id of process.env.WB_TEST_COOLDOWN.split(',').map((s) => s.trim()).filter(Boolean)) {
    markCooldown('cn', id, 'hard_credit');
    markCooldown('global', id, 'hard_credit');
    log(`[测试钩子] 账号 ${id} 已被标记为冷却`);
  }
}

// 测试钩子：WB_TEST_FAIL=<accountId>[:<次数>][,<accountId>[:<次数>]...]
//   让指定账号的前 N 次（默认 1）chat 请求直接返回合成的 `hard_credit` 失败。
//   和 WB_TEST_COOLDOWN 互补：那个测「已知冷却 → 直接换号」，
//   这个测「先试了、运行时才失败 → 换号」（更常见，也更难自然复现）。
// 同样是环境变量守卫，不设置就完全不存在。
const testFailPlan = new Map(); // accountId → 剩余要失败几次
const testFailKind = new Map(); // accountId → 要合成的 kind（默认 hard_credit）
if (process.env.WB_TEST_FAIL) {
  for (const spec of process.env.WB_TEST_FAIL.split(',').map((s) => s.trim()).filter(Boolean)) {
    const [id, times] = spec.split(':');
    const n = Number(times);
    if (id) testFailPlan.set(id, Number.isFinite(n) && n > 0 ? Math.floor(n) : 1);
  }
  if (testFailPlan.size) log(`[测试钩子] 将强制失败的账号：${[...testFailPlan.keys()].join(', ')}`);
}

// 测试钩子：WB_TEST_FAIL_KINDS=<accountId>:<kind>[,...]
//   指定某个账号失败时该报什么分类。默认 hard_credit，
//   用来验证「积分用尽 / 账号被限制 / 登录失效」在界面上确实能区分开。
if (process.env.WB_TEST_FAIL_KINDS) {
  for (const spec of process.env.WB_TEST_FAIL_KINDS.split(',').map((s) => s.trim()).filter(Boolean)) {
    const at = spec.lastIndexOf(':');
    if (at <= 0) continue;
    const id = spec.slice(0, at);
    const kind = spec.slice(at + 1).trim();
    if (id && kind) testFailKind.set(id, kind);
  }
  if (testFailKind.size) log(`[测试钩子] 失败分类：${[...testFailKind].map(([k, v]) => `${k}=${v}`).join(', ')}`);
}

/** 消耗一次「强制失败」额度；返回 true 表示这次请求应该被合成失败。 */
function consumeTestFail(accountId) {
  if (!testFailPlan.size) return false;
  const left = testFailPlan.get(accountId) || 0;
  if (left <= 0) return false;
  testFailPlan.set(accountId, left - 1);
  log(`[测试钩子] 账号 ${accountId} 强制失败（剩余额度 ${left - 1}）`);
  return true;
}

/** 造一个假的失败响应，形状和 fetchChat 返回的一致（带 wbKind）。 */
function synthFailure(kind) {
  // 每类失败用最接近真实情况的 HTTP 状态码，免得扩展侧的分支判断走错路。
  const STATUS_OF = {
    hard_credit: 402,
    soft_rate: 429,
    session_dead: 401,
    account_restricted: 403,
    policy_reject: 400,
    channel_reject: 403,
    model_busy: 503,
    model_queue: 503,
  };
  const status = STATUS_OF[kind] || 500;
  const res = new Response(
    JSON.stringify({ error: { message: `[test-hook] synthetic ${kind}` } }),
    { status, headers: { 'content-type': 'application/json; charset=utf-8' } }
  );
  res.wbKind = kind;
  return res;
}

// ── 换号通知 ──────────────────────────────────────────────────────────────
// 「本要用 A，结果切到了 B」这个事实要传给扩展，让它弹个通知告诉用户
// （用户明确选了 A 的模型，换成 B 意味着消耗另一个账号的积分，不能瞒着）。
//
// 为什么用 WeakMap 而不是直接挂属性：Response 对象的可扩展性没有 API 保证，
// 用 WeakMap 无论对象 frozen 与否都能记；也不污染对象本身。
const failoverNotes = new WeakMap();

function rememberFailover(res, info) {
  try {
    failoverNotes.set(res, info);
  } catch { /* 极端情况下忽略 */ }
}

function readFailover(res) {
  try {
    return failoverNotes.get(res) || null;
  } catch {
    return null;
  }
}

// ── OAuth 登录（无需 WorkBuddy 桌面客户端，跨平台）──────────────────────────
// 照抄 dsh-connect-workbuddy 的 src/oauth.ts：
//   ① POST {base}/v2/plugin/auth/state?platform=workbuddy  → state + authUrl
//   ② 用户在浏览器打开 authUrl 完成登录
//   ③ GET  {base}/v2/plugin/auth/token?state=<state>
//        code=11217 "login ing..."  → 还没登录，继续轮询
//        code=0/200 + accessToken   → 成功
//   ④ GET  {base}/v2/plugin/account（Bearer）→ uid/nickname/uin/enterpriseId
//
// ⚠️ 第 ④ 步的路径是 **`/v2/plugin/account`**，不是 `/v2/plugin/login/account`。
//    早先照抄 DSH 的 `src/oauth.ts` 写成了 `/login/account`，实测那个端点
//    恒定返回 `{"code":12151,"msg":"12151:not choose login account"}`
//    （HTTP 200，但 `data` 为空）。后果是 `oauthCollectAccount()` 拿不到身份
//    → `nickname` / `uin` / `uid` 全空 → `workbuddyAccountId()`
//    塌缩成 `sha256("workbuddy\0")` = `e44e62b3dcc4513e9130fab5`
//    → 命中 `PHANTOM_ACCOUNT_IDS` → 刚写进 vault 的文件立刻被幽灵净化删掉
//    → 用户看到「登录成功，账号名是 e 开头一串乱码，但账号池和模型列表里都没有」。
//    实测（2026-12-12，用真实 cn token）：
//      /v2/plugin/login/account → code=12151，无 data
//      /v2/plugin/account       → code=0，data={uid,nickname,uin,type,...}
//    `lib/` 里的上游模块用的也是 `/v2/plugin/account`（见 isGatewayAuthRejection
//    上方注释提到的「SAME token answered 200 on /v2/plugin/account」）。
const OAUTH_API_PREFIX = '/v2/plugin';
const OAUTH_ACCOUNT_PATH = '/v2/plugin/account';
const OAUTH_CN_BASE = 'https://www.codebuddy.cn';
const OAUTH_GLOBAL_BASE = 'https://www.workbuddy.ai';
const OAUTH_GLOBAL_CODEBUDDY_BASE = 'https://www.codebuddy.ai';
// 国际站允许的 OAuth 起点（白名单）。token 不跨品牌域通用，所以要能选对域，
// 但绝不能变成「任意 base 都能把凭据发过去」—— 那等于凭据外泄通道。
const OAUTH_GLOBAL_BASES = [OAUTH_GLOBAL_BASE, OAUTH_GLOBAL_CODEBUDDY_BASE];
const OAUTH_SESSION_TTL_MS = 10 * 60 * 1000; // state 有效期 10 分钟

/** loginId -> { region, base, state, expiresAtMs, done, result?, error? } */
const oauthSessions = new Map();

function oauthBase(region, explicitBase) {
  if (region === 'cn') return OAUTH_CN_BASE;
  const t = typeof explicitBase === 'string' ? explicitBase.trim().replace(/\/+$/, '') : '';
  if (!t) return OAUTH_GLOBAL_BASE;
  // 只认白名单里的国际站品牌域
  const hit = OAUTH_GLOBAL_BASES.find((b) => b === t);
  if (!hit) {
    log(`OAuth：忽略非白名单的 base（${t}），改用默认国际站`);
    return OAUTH_GLOBAL_BASE;
  }
  return hit;
}

function oauthFirstString(src, keys) {
  for (const k of keys) {
    const v = src?.[k];
    if (typeof v === 'string' && v.trim() !== '') return v.trim();
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  }
  return '';
}

function oauthEnvelopeData(doc) {
  const d = doc?.data;
  return typeof d === 'object' && d !== null && !Array.isArray(d) ? d : {};
}

/** 过期时间容忍：绝对时间戳（秒/毫秒）或相对 TTL（秒）。 */
function oauthExpiryMs(src, absoluteKeys, ttlKeys) {
  for (const k of absoluteKeys) {
    const v = src?.[k];
    if (typeof v === 'number' && v > 0) return v > 0xe8d4a51000 ? v : v * 1e3;
    if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) {
      const n = Number(v);
      return n > 0xe8d4a51000 ? n : n * 1e3;
    }
  }
  for (const k of ttlKeys) {
    const v = src?.[k];
    if (typeof v === 'number' && v > 0) return Date.now() + v * 1e3;
  }
  return undefined;
}

/** ① 申请 state，返回要打开的授权页。 */
async function oauthStart(region = 'cn', explicitBase) {
  const base = oauthBase(region, explicitBase);
  const res = await fetch(`${base}${OAUTH_API_PREFIX}/auth/state?platform=workbuddy`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: '{}',
    signal: AbortSignal.timeout(30_000),
  });
  const doc = await res.json().catch(() => null);
  if (!doc) throw new Error(`登录服务返回了非 JSON（HTTP ${res.status}）`);

  const data = oauthEnvelopeData(doc);
  const state = oauthFirstString(data, ['state', 'State']);
  if (!state) throw new Error(`登录服务没有下发 state（HTTP ${res.status}, code=${doc.code ?? '?'}, msg=${doc.msg ?? ''}）`);

  const authUrl =
    oauthFirstString(data, ['authUrl', 'auth_url', 'url', 'Url']) ||
    `${base}/login?state=${encodeURIComponent(state)}`;

  const loginId = `wbo_${crypto.randomUUID().replaceAll('-', '')}`;
  oauthSessions.set(loginId, {
    region,
    base,
    state,
    expiresAtMs: Date.now() + OAUTH_SESSION_TTL_MS,
    done: false,
  });

  return { loginId, verificationUri: authUrl, expiresIn: Math.floor(OAUTH_SESSION_TTL_MS / 1000) };
}

/** ④ 拿账号资料，组装成 Store 能接受的凭据。 */
async function oauthCollectAccount(session, accessToken, tokenData) {
  const headers = { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' };
  const domain = oauthFirstString(tokenData, ['domain', 'Domain']);
  if (domain) headers['X-Domain'] = domain;

  let profile = {};
  let profileError = '';
  try {
    const r = await fetch(`${session.base}${OAUTH_ACCOUNT_PATH}`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(30_000),
    });
    const doc = await r.json().catch(() => null);
    if (doc) {
      // 上游业务码：0/200 才算成功。非 0 时 `data` 可能是空对象，
      // 直接取会把「没拿到资料」误当成「资料里没有昵称」。
      const code = typeof doc.code === 'number' ? doc.code : -1;
      if (code === 0 || code === 200) {
        profile = oauthEnvelopeData(doc);
      } else {
        profileError = `code=${code} ${doc.msg || ''}`.trim();
      }
    } else {
      profileError = `HTTP ${r.status}，非 JSON`;
    }
  } catch (e) {
    profileError = e?.message || String(e);
  }
  if (profileError) log(`登录取资料失败（${OAUTH_ACCOUNT_PATH}）：${profileError}`);

  const expiresAtMs =
    oauthExpiryMs(tokenData, ['expiresAt', 'expires_at'], ['expiresIn', 'expires_in']) ?? 0;
  const refreshExpiresAtMs = oauthExpiryMs(
    tokenData,
    ['refreshExpiresAt', 'refresh_expires_at'],
    ['refreshExpiresIn', 'refresh_expires_in'],
  );

  const nick = oauthFirstString(profile, ['nickname', 'NickName', 'ScreenName']);
  const uin = oauthFirstString(profile, ['uin', 'Uin']);
  const ent = oauthFirstString(profile, ['enterpriseId', 'EnterpriseId']);

  return {
    accessToken,
    refreshToken: oauthFirstString(tokenData, ['refreshToken', 'refresh_token', 'RefreshToken']),
    expiresAtMs,
    ...(refreshExpiresAtMs === undefined ? {} : { refreshExpiresAtMs }),
    domain: domain || oauthFirstString(profile, ['domain', 'Domain']),
    uid: oauthFirstString(profile, ['uid', 'Uid', 'userId', 'UserID']),
    ...(nick === '' ? {} : { nickname: nick }),
    ...(uin === '' ? {} : { uin }),
    ...(ent === '' ? {} : { enterpriseId: ent }),
  };
}

/** ③ 轮询一次登录结果。拿到 token 就写入 vault。 */
async function oauthPoll(loginId, region = 'cn') {
  const s = oauthSessions.get(loginId);
  if (!s) return { done: true, error: '登录会话不存在，请重新发起' };
  if (s.region !== region) return { done: true, error: '登录会话属于另一个区域' };
  if (s.done) {
    return s.result ? { done: true, account: s.result } : { done: true, error: s.error || '登录已结束' };
  }
  if (Date.now() > s.expiresAtMs) {
    s.done = true;
    oauthSessions.delete(loginId);
    return { done: true, error: '登录超时，请重新发起' };
  }

  let res;
  try {
    res = await fetch(
      `${s.base}${OAUTH_API_PREFIX}/auth/token?state=${encodeURIComponent(s.state)}`,
      { method: 'GET', headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(30_000) },
    );
  } catch {
    return { done: false }; // 网络抖动，下次再试
  }

  const doc = await res.json().catch(() => null);
  if (!doc) return { done: false };

  const code = typeof doc.code === 'number' ? doc.code : -1;
  if (code !== 0 && code !== 200) {
    // 11217 = "login ing..."，正常的"还没登录"，继续等
    if (code === 11217) return { done: false, pending: true, hint: '等待浏览器完成登录' };
    return { done: false, pending: true, hint: `code=${code} ${doc.msg || ''}`.trim() };
  }

  const data = oauthEnvelopeData(doc);
  const accessToken = oauthFirstString(data, ['accessToken', 'access_token', 'AccessToken']);
  if (!accessToken) return { done: false };

  s.done = true;
  try {
    const credential = await oauthCollectAccount(s, accessToken, data);

    // ⚠️ 身份字段全空 → 绝不能写库（2026-12-12 用户实际踩到的坑）。
    //
    //    `workbuddyAccountId()` 是 `sha256("workbuddy\0" + (uin ?? uid ?? nickname))`。
    //    三个字段都没有时，stable 退化成空串 → id 恒定塌缩成
    //    `e44e62b3dcc4513e9130fab5`，而这个 id 在 PHANTOM_ACCOUNT_IDS 名单里，
    //    `purgePhantomVaultFiles()` 下一轮就会把刚写的文件删掉。
    //
    //    结果对用户来说是：「登录成功，账号名是 e 开头一串乱码，
    //    但账号池和模型列表里都没有」—— 看起来像登录失败了，其实 token 拿到了，
    //    只是身份没取到、被自己的净化逻辑吃掉了。
    //
    //    正确做法是**在源头拒绝**并告诉用户原因，而不是写一份注定被删的凭据。
    if (!credential.nickname && !credential.uin && !credential.uid) {
      s.error =
        '登录成功但没能取到账号身份（昵称 / uin / uid 全空），这份凭据无法使用。' +
        '多半是上游 `/v2/plugin/account` 拒绝了这次请求，请重试；' +
        '若反复出现，请附上 WorkBuddy 输出面板的日志反馈。';
      oauthSessions.delete(loginId);
      log('✗ OAuth 登录中止：身份字段全空，拒绝写入 vault');
      return { done: true, error: s.error };
    }

    const accountId = await stores[s.region].addOAuthAccount(credential);
    // 让账号池立刻能看到新账号
    pool[s.region].loadedAt = 0;
    pool[s.region].tokens.set(accountId, credential);
    s.result = {
      id: accountId,
      name: credential.nickname || credential.uin || accountId,
      domain: credential.domain,
    };
    log(`✓ OAuth 登录成功：${s.result.name}`);
    oauthSessions.delete(loginId);
    return { done: true, account: s.result };
  } catch (e) {
    s.error = e?.message || String(e);
    oauthSessions.delete(loginId);
    return { done: true, error: s.error };
  }
}

// ── 工具 ──────────────────────────────────────────────────────────────────
/**
 * 读账号池；失败时直接回 500 并返回 null，调用方 `if (!list) return;` 即可。
 *
 * 为什么要抽：`/accounts`、`/checkin/status`、`/checkin`、`/accounts/select`
 * 四个端点里都有这同一段 8 行模板
 *     let list = [];
 *     try { list = await listAccounts(region); }
 *     catch (e) { return send(res, 500, { error: { message: String(e?.message || e) } }); }
 * 改动一处错误格式就要同步改四遍，很容易漏。
 */
// ── 多区域支持（issue #1）─────────────────────────────────────────────────
//
// 背景：账号池按区域分开（vault/cn、vault/global），早先所有端点都只认
// `?region=cn|global`，默认 cn。国际站账号登录成功后凭据写进了 vault/global，
// 但扩展侧从来不传 region，于是「登录国际站 = 白登」。
//
// 现在支持两种跨区域用法：
//   · `?all=1`        → 合并两个区域返回，每条带 `region` 字段
//   · 按账号 id 反查   → `/credits?id=<id>` 自动判断该账号属于哪个区域
//
// 注意：**不能简单地默认 all=1**。合并意味着每次请求都要读两个 vault
// （多一次 Rust/磁盘 IO），而且 `/v1/models` 的结果会被 VS Code 缓存 ——
// 区域信息必须显式出现在 model id 前缀里，靠客户端传对 region 更可靠。
// （`REGIONS` 定义在文件顶部「账号分组」一节，那里是 encodeAccountModel 的位置。）

/** 该请求是否要合并两个区域。 */
function wantsAllRegions(u) {
  return u.searchParams.get('all') === '1';
}

/** 显式指定的区域；没指定就是 null（调用方自行决定默认值）。 */
function explicitRegion(u) {
  const r = u.searchParams.get('region');
  return r === 'global' ? 'global' : (r === 'cn' ? 'cn' : null);
}

// id → region 的短期缓存。
//
// 为什么需要：`/chat/completions` 每次请求都要按模型前缀反查区域。
// `listAccounts()` 本身有 30 秒缓存，但两个区域都要 await 一遍、
// 还要 some() 遍历。聊天是高频路径，这里多一层直接命中更划算。
//
// TTL 用 60 秒：账号增删改名的频率很低，而且真变了也只是路由错一次，
// 下一次请求前 `listAccounts` 的 30 秒缓存过期后会自然纠正。
const REGION_OF_ID_TTL_MS = 60_000;
const regionOfIdCache = new Map(); // accountId → { region, at }

/** 账号池变动时清掉（登录 / 导入 / 切换账号后调用）。 */
function invalidateRegionCache() {
  regionOfIdCache.clear();
}

/**
 * 按账号 id 反查它属于哪个区域（先查一个区域的池，再查另一个）。
 *
 * 为什么需要：`/credits?id=xxx`、`/accounts/select`、`/chat/completions`
 * 这些请求里，客户端只给了账号 id，不一定知道它在国内还是国际。
 * 早先直接按 cn 查，国际账号必然 404。
 *
 * @returns {Promise<'cn'|'global'|null>} 找不到返回 null
 */
async function regionOfAccountId(accountId) {
  if (!accountId) return null;

  const hit = regionOfIdCache.get(accountId);
  if (hit && Date.now() - hit.at < REGION_OF_ID_TTL_MS) return hit.region;

  const found = [];
  for (const r of REGIONS) {
    try {
      const list = await listAccounts(r);
      if (list.some((a) => a.id === accountId)) found.push(r);
    } catch { /* 该区域读不到就继续试下一个 */ }
  }
  if (!found.length) return null;

  // ⚠️ 同一 uin 在两区会算出相同 id（见 ACCOUNT_MODEL_RE 上方注释）。
  //    这时反查结果是歧义的，只能保守地选第一个；真正可靠的区域在
  //    模型 id 前缀里（`@<region>:<id>|`），调用方应优先用那个。
  //    这里打条日志，方便排查「明明选了国际模型却发到国内」。
  if (found.length > 1) {
    log(`⚠️ 账号 ${accountId} 在国内站和国际站都存在（id 冲突），按 ${found[0]} 处理；` +
        '客户端应改用带区域前缀的模型 id');
  }
  regionOfIdCache.set(accountId, { region: found[0], at: Date.now() });
  return found[0];
}

/**
 * 读某个区域（或全部区域）的账号池。
 *
 * @param {string[]} regions 要读的区域列表（`['cn']` / `['cn','global']`）
 * @returns {Promise<Array>} 账号数组，每个带 `region` 字段；单区域失败不影响其它
 */
async function listAccountsMulti(regions) {
  const out = [];
  for (const r of regions) {
    try {
      const list = await listAccounts(r);
      for (const a of list) out.push({ ...a, region: r });
    } catch (e) {
      log(`读取 ${r} 区域账号失败：${e?.message || e}`);
    }
  }
  return out;
}

async function requireAccounts(res, region) {
  try {
    return await listAccounts(region);
  } catch (e) {
    send(res, 500, { error: { message: String(e?.message || e) } });
    return null;
  }
}

function send(res, code, obj, extraHeaders = null) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'access-control-allow-origin': '*',
    'access-control-allow-headers': '*',
    'access-control-allow-methods': 'GET,POST,OPTIONS',
    ...(extraHeaders || {}),
  });
  res.end(body);
}

/** 把「换号」事实变成响应头（没有换号就返回空对象）。 */
function failoverHeaders(up) {
  const fo = readFailover(up);
  if (!fo) return {};
  const h = {
    'x-wb-failover-from': encodeURIComponent(fo.fromName || fo.fromId || ''),
    'x-wb-failover-to': encodeURIComponent(fo.toName || fo.toId || ''),
  };
  // 扩展侧要靠 id 把状态栏/钱包切到实际在用的账号（名字只是给人看的）
  if (fo.fromId) h['x-wb-failover-from-id'] = encodeURIComponent(fo.fromId);
  if (fo.toId) h['x-wb-failover-to-id'] = encodeURIComponent(fo.toId);
  // 失败分类（hard_credit / soft_rate / account_restricted …）。
  // 用户要能分清「积分用尽」和「账号被封」—— 只说「已自动切换」等于没说。
  if (fo.kind) h['x-wb-failover-kind'] = encodeURIComponent(fo.kind);
  if (fo.region) h['x-wb-failover-region'] = fo.region === 'global' ? 'global' : 'cn';
  return h;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function log(...a) {
  const t = new Date().toTimeString().slice(0, 8);
  console.log(`[${t}]`, ...a);
}

/** 这个异常是不是「网络不通」（区别于 401 之类的鉴权问题）。 */
function isNetworkError(e) {
  const c = e?.cause;
  const code = String(c?.code || '');
  if (/^(ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|UND_ERR)/.test(code)) return true;
  return /fetch failed|network|socket hang up|timeout/i.test(String(e?.message || ''));
}

/**
 * 把 fetch 的 `TypeError: fetch failed` 展开成能定位的形式。
 * 裸的 "fetch failed" 分不清是 DNS、TLS、连接被重置还是超时，
 * 而排查时这几个的处置方式完全不同。
 */
function whyFetchFailed(e) {
  if (!e) return '';
  const base = String(e.message || e);
  const c = e.cause;
  if (!c) return base;
  const bits = [c.code, c.message].filter((x) => typeof x === 'string' && x && x !== base);
  return bits.length ? `${base} ← ${[...new Set(bits)].join(' / ')}` : base;
}

// ── 模型别名兜底 ──────────────────────────────────────────────────────────
// 上游对未知模型返回 {"code":11102,"msg":"model [xxx] service info not found"}，
// 而 VS Code 扩展会把它显示成「请求体格式错误」—— 极误导。
// 这里先按别名表纠一次，别名表没有再问上游要真实列表做模糊匹配。
const MODEL_ALIASES = {
  'deepseek-flash': 'deepseek-v4-flash',
  'deepseek-pro': 'deepseek-v4-pro',
  'deepseek-chat': 'deepseek-v4-flash',
  'deepseek-reasoner': 'deepseek-v4-pro',
  'deepseek-v4.1-flash': 'deepseek-v4-flash',
  'deepseek-v4-flash-vision-exp': 'deepseek-v4-flash',
  'deepseek-v4-flash-exp': 'deepseek-v4-flash',
};

// 模型清单按区域分开存：两个市场的模型 id 完全不重叠，
// 共用一份会导致「查 CN 的清单去纠 GLOBAL 的模型名」这种错误。
const modelState = {
  cn: { ids: null, catalog: null, verified: null, promotions: [] },
  global: { ids: null, catalog: null, verified: null, promotions: [] },
};

let verifiedIds = null;    // 实测 200 的 id 集合（可选，用于标注）

// ↓↓↓ 以下筛选规则照抄 dsh-connect-workbuddy（host-heartbeat-*.js）↓↓↓
//   ROUTER_MODEL_IDS   @1011  ["auto", "default-model"]  —— 上游路由器，不是真模型
//   selectCliModels    @4691  —— 用 agents[name=cli].models 当白名单
//   MEDIA_TAGS         @1192  —— 生图/生视频标签
const ROUTER_MODEL_IDS = new Set(['auto', 'default-model']);
const MEDIA_TAGS = ['text-to-image', 'image-to-image', 'text-to-video', 'image-to-video'];

function isRouterModelId(id) {
  return ROUTER_MODEL_IDS.has(id);
}

// ── 档位预设（快速 / 均衡 / 极致 …）───────────────────────────────────────
//
// ⚠️ `fast-model` / `balanced-model` / `primary-model` / `max-model` **不在**
//    ROUTER_MODEL_IDS 里 —— 上游把它们当真实条目发布。但实测行为等同于路由器：
//    由服务端决定最终落哪个模型。
//
// 实测（2026-12-12，各 3~4 次，路由稳定）：
//
//   国内站（名字是中文）：
//     fast-model     「快速」 ×0.15 → 实际落到 `hy4-flash-free`（**credit=0，免费**）
//     balanced-model 「均衡」 ×0.5  → 实际落到 `hy4`
//     deep-model     「极致」 ×1    → 实际落到 `hy4`
//   国际站（名字是英文，**不是别名**，是独立模型）：
//     fast-model     「Fast」     ×0.34 → resp.model 原样返回，credit=0
//     balanced-model 「Balanced」 ×0.59 → 独立
//     primary-model  「Primary」  ×3.31 → 独立（免费账号 11158 无权限）
//     max-model      「Max」      ×1.33 → 独立
//
// ⚠️ **目录给预设的倍率不可信**：国内 `fast-model` 标 ×0.15，实际走的是免费
//    的 `hy4-flash-free`；`balanced-model`(×0.5) 和 `deep-model`(×1) 落到的是
//    同一个 `hy4`。所以这些条目的 `credit_multiplier` 是「档位名义价」，
//    不是真实计费。UI 必须说清楚（见 is_preset / preset_observed）。
//
// 用户的要求（2026-12-12）：**这类档位预设排在模型列表最上面**。
const PRESET_MODEL_IDS = new Set([
  'fast-model',
  'balanced-model',
  'deep-model',
  'primary-model',
  'max-model',
]);

/** 预设的显示顺序（越小越靠前），按「能力递增」排。两区各一套，不冲突。 */
const PRESET_ORDER = new Map([
  ['fast-model', 0],
  ['balanced-model', 1],
  ['deep-model', 2],
  ['primary-model', 2],
  ['max-model', 3],
]);

/**
 * 置顶徽章。用 U+2460 起的圈号：实测 `localeCompare` 下能稳定排在
 * ASCII 名（Hy4 / GLM / DeepSeek…）之前，而 `★` `▸` `⚡` 与中文名混排时
 * 顺序会反转，不可靠。
 */
const PRESET_BADGES = ['①', '②', '③', '④', '⑤'];

/**
 * 实测观测到的落地模型（**仅国内站**，2026-12-12）。
 *
 * ⚠️ 必须按区域区分：国际站也有同名 `fast-model` / `balanced-model`，
 *    但它们是**独立模型**（`resp.model` 原样返回），不是别名。
 *    只按 id 查会让国际站错误地显示「→ hy4-flash-free」。
 *
 * ⚠️ 值里**不要带括号或「免费」字样**：客户端会把它拼进模型名
 *    （`快速（hy4-flash-free · ≈×0.15）`），再套一层括号就成了
 *    `hy4-flash-free（免费）` 这种嵌套，很难看。倍率由客户端单独显示。
 *
 * **只是提示，不是契约** —— 服务端随时可能改，所以只在名字/tooltip 里说明，
 * 绝不拿它做计费或路由决策。
 */
const PRESET_OBSERVED_CN = new Map([
  ['fast-model', 'hy4-flash-free'],
  ['balanced-model', 'hy4'],
  ['deep-model', 'hy4'],
]);

/** 某区域的这个预设有没有实测映射（只有国内有）。 */
function presetObservedFor(id, region) {
  if (region !== 'cn') return null;
  return PRESET_OBSERVED_CN.get(id) ?? null;
}

function isPresetModelId(id) {
  return PRESET_MODEL_IDS.has(id);
}

// 照抄 selectCliModels：白名单 = agents 里 name==='cli' 的 models 数组
function selectCliModels(rawModels, agents) {
  const byId = new Map();
  for (const m of Array.isArray(rawModels) ? rawModels : []) {
    if (m && typeof m === 'object' && typeof m.id === 'string') byId.set(m.id, m);
  }
  let cliIds;
  for (const a of Array.isArray(agents) ? agents : []) {
    if (a && typeof a === 'object' && a.name === 'cli' && Array.isArray(a.models)) {
      cliIds = a.models.filter((id) => typeof id === 'string');
      break;
    }
  }
  const ids = cliIds && cliIds.length ? cliIds : [...byId.keys()];
  return ids
    .filter((id) => !isRouterModelId(id))
    .map((id) => byId.get(id))
    .filter(Boolean);
}

/**
 * 兜底模型 id（只在目录拉不到时用）。
 * ⚠️ 必须按区域选，不能把 CN / GLOBAL 两份合并 —— 两个市场的模型 id 完全不
 *    重叠（国内 hy3/glm-5.3/…，国际 fast-model/gpt-5.6-sol/…），合并后会给出
 *    一堆本区域根本不存在的 id，请求全 11102。
 */
function fallbackModelsFor(region = 'cn') {
  return region === 'global' ? (FALLBACK_MODELS_GLOBAL || []) : (FALLBACK_MODELS || []);
}

function knownModelIds(region = 'cn') {
  const st = modelState[region] ?? modelState.cn;
  if (st.ids) return st.ids;
  const raw = fallbackModelsFor(region);
  const ids = raw.map((m) => (typeof m === 'string' ? m : (m?.id ?? m?.name ?? ''))).filter(Boolean);
  st.ids = new Set(ids);
  return st.ids;
}

// 模型目录端点（照抄插件 MODELS_CATALOG_PATH @2257）
const MODELS_CATALOG_PATH = '/v2/enterprises/personal/models';

// ── 积分倍率（模型目录的 `credits` 字段）────────────────────────────────
//
// 上游给每个模型一个积分倍率，形如 `"x0.11 credits"` / `"x0.00"` / `"x0.69"`：
// 同一次对话，`kimi-k3-1`（x1.62）花的积分是 `deepseek-v4.1-flash`（x0.11）的
// **约 15 倍**，`hy4flash-free`（x0.00）则完全免费。用户不看这个数字，
// 根本不知道自己在花多少钱。
//
// 照抄插件 parseCreditMultiplier()：用正则从字符串里抠出 `x<数字>`，
// 抠不出就返回 undefined（**绝不猜**——显示一个错误的价格比不显示更糟）。
function parseCreditMultiplier(value) {
  if (typeof value !== 'string') return undefined;
  const m = /x\s*([0-9]*\.?[0-9]+)/i.exec(value);
  if (!m) return undefined;
  const n = Number(m[1]);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

/** 把倍率格式化成给人看的样子：0 → "免费"，0.11 → "×0.11"。 */
function creditMultiplierLabel(mult) {
  if (typeof mult !== 'number' || !Number.isFinite(mult)) return '';
  if (mult === 0) return '免费';
  return `×${mult}`;
}

/**
 * 促销条目（`data.modelPromotions`）→ 内部形状。
 *
 * 上游结构：
 *   { id, kind, enabled, modelIds: [], priority, badge: {label, color, icon},
 *     hover: {textZh, action}, discount: {discountedCredits:"0x", factor:0, displayMode},
 *     schedule: {timezone, validFrom, validUntil} }
 *
 * ⚠️ **`enabled: true` 不代表现在生效**。实测 2026-12-11 拉到的
 *    `hy4-flash-free-trial-202611` 仍然是 `enabled: true`，但
 *    `validUntil` 是 `2026-12-01` —— 早就过期了。只看 enabled 会把
 *    过期促销当成生效中，给用户显示一个不存在的优惠价。
 */
function parsePromotions(raw) {
  const out = [];
  for (const p of Array.isArray(raw) ? raw : []) {
    if (!p || typeof p !== 'object') continue;
    if (p.enabled === false) continue;
    const modelIds = Array.isArray(p.modelIds)
      ? p.modelIds.filter((x) => typeof x === 'string')
      : [];
    if (!modelIds.length) continue;

    // 折后倍率：discountedCredits 是字符串（"0x" / "0.06x" / "0.06"），
    // factor 是数字。两个都试，字符串优先（照抄插件）。
    let mult;
    const dc = p.discount?.discountedCredits;
    if (typeof dc === 'string') {
      const stripped = dc.replace(/x$/i, '').trim();
      const n = Number(stripped);
      if (stripped !== '' && Number.isFinite(n) && n >= 0) mult = n;
    }
    if (mult === undefined && typeof p.discount?.factor === 'number'
      && Number.isFinite(p.discount.factor) && p.discount.factor >= 0) {
      mult = p.discount.factor;
    }

    const from = Date.parse(p.schedule?.validFrom ?? '');
    const until = Date.parse(p.schedule?.validUntil ?? '');
    out.push({
      id: typeof p.id === 'string' ? p.id : '',
      modelIds,
      label: typeof p.badge?.label === 'string' ? p.badge.label : '',
      text: typeof p.hover?.textZh === 'string' ? p.hover.textZh
        : (typeof p.hover?.textEn === 'string' ? p.hover.textEn : ''),
      multiplier: mult,
      displayMode: p.discount?.displayMode === 'replace' ? 'replace' : 'strikethrough',
      from: Number.isFinite(from) ? from : null,
      until: Number.isFinite(until) ? until : null,
      priority: typeof p.priority === 'number' ? p.priority : 0,
    });
  }
  // 高优先级在前 —— 同分时促销优先（照抄插件：价格徽章比权限徽章更有行动价值）
  out.sort((a, b) => b.priority - a.priority);
  return out;
}

/** 这条促销现在生效吗？（按时间窗口判断，不看 enabled） */
function isPromotionActive(promo, now = Date.now()) {
  if (!promo) return false;
  if (promo.from !== null && now < promo.from) return false;
  if (promo.until !== null && now >= promo.until) return false;
  return true;
}

/**
 * 某模型当前生效的最高优先级促销。
 *
 * 促销的存在感全靠这个函数 —— 过期的必须过滤掉，否则用户会看到
 * 「限时免费」但实际照常扣费，那比不显示更糟。
 */
function activePromotionFor(modelId, promotions) {
  for (const p of Array.isArray(promotions) ? promotions : []) {
    if (p.modelIds.includes(modelId) && isPromotionActive(p)) return p;
  }
  return null;
}

/**
 * 目录条目的**形状适配**。
 *
 * 目录可能来自两个地方，结构不同：
 *  ① 代理自己拉 `/v2/enterprises/personal/models` → 几乎就是上游原始 JSON
 *     · contextWindow: { defaultLength, supportedLengths }
 *     · credits: "x0.11 credits"   （字符串）
 *     · maxOutputTokens / maxInputTokens / maxAllowedSize / tags
 *  ② 上游 `fetchModels()` → 已被 `parseUpstreamModel()` 归一化
 *     · contextWindow: 300000      （**数字**）
 *     · creditMultiplier: 0.11     （**已解析的数字**）
 *     · maxTokens / supportsToolCall / reasoning{...}
 *     · 没有 tags、没有 credits 字符串
 *
 * 早先 `modelList()` 只认 ①，切到 ② 之后上下文长度全变 0、倍率全变空 ——
 * 用户看到的是「模型列表里价格和窗口都没了」。所以统一在这里读。
 */
function catalogView(m) {
  const cw = m?.contextWindow;
  const cwObj = cw && typeof cw === 'object' ? cw : null;
  const cwNum = typeof cw === 'number' && Number.isFinite(cw) ? cw : 0;
  const supported = Array.isArray(cwObj?.supportedLengths) ? cwObj.supportedLengths : [];
  const defaults = cwObj?.defaultLength ?? 0;
  const ctx = Math.max(
    0,
    m?.maxInputTokens ?? 0,
    m?.maxAllowedSize ?? 0,
    cwNum,
    defaults,
    ...supported,
  ) || 0;

  // 倍率：归一化形状已解析好，原始形状要从 "x0.11 credits" 里抠
  const mult = typeof m?.creditMultiplier === 'number'
    ? m.creditMultiplier
    : parseCreditMultiplier(m?.credits);

  const tags = Array.isArray(m?.tags) ? m.tags : [];
  const reasoning = m?.reasoning;

  return {
    ctx,
    contextDefault: cwObj?.defaultLength ?? (cwNum || ctx),
    supported,
    mult,
    tags,
    isMedia: tags.some((t) => MEDIA_TAGS.includes(t)),
    maxOutput: m?.maxOutputTokens ?? m?.maxTokens ?? null,
    credits: m?.credits ?? null,
    supportsImages: m?.supportsImages ?? false,
    // 归一化形状里没有 supportsReasoning 字段，用 reasoning 块是否存在代替
    supportsReasoning: m?.supportsReasoning ?? (reasoning !== undefined),
    reasoningEfforts: reasoning?.supportedEfforts ?? null,
    reasoningDefault: reasoning?.defaultEffort ?? null,
    canDisableThinking: reasoning?.canDisableThinking === true,
  };
}

// 拉目录并按插件规则筛选。这是权威清单 —— 和 DSH 里看到的一致。
async function refreshModelIds(region = 'cn') {
  const st = modelState[region] ?? modelState.cn;

  /** 把一份选好的清单写进 modelState，并打日志。 */
  const applyCatalog = (selected, promotions) => {
    if (!selected?.length) return false;
    st.catalog = selected;
    st.ids = new Set(selected.map((m) => m.id));
    // 促销和模型清单在**同一个响应**里，不额外发请求。
    // 存原始（已解析成内部形状），用的时候再按时间窗口筛。
    st.promotions = promotions;
    const media = selected.filter((m) => catalogView(m).isMedia);
    const chat = selected.filter((m) => !media.includes(m));
    log(`[${region}] 已同步 ${selected.length} 个模型（chat ${chat.length} / 媒体 ${media.length}）：`);
    log('  ' + chat.map((m) => m.id).join(', '));
    if (media.length) log('  [媒体] ' + media.map((m) => m.id).join(', '));
    // 倍率是「选哪个模型」的关键信息，启动时就记下来，省得用户猜
    const rates = chat
      .map((m) => ({ id: m.id, mult: catalogView(m).mult }))
      .filter((x) => x.mult !== undefined)
      .sort((a, b) => a.mult - b.mult);
    if (rates.length) {
      log(`  倍率：${rates.map((r) => `${r.id}=${creditMultiplierLabel(r.mult)}`).join('  ')}`);
    }
    const active = st.promotions.filter((p) => isPromotionActive(p));
    if (st.promotions.length) {
      log(`  促销：${st.promotions.length} 条，其中生效 ${active.length} 条` +
        (active.length ? `（${active.map((p) => `${p.label}:${p.modelIds.join('/')}`).join('，')}）` : ''));
    }
    return true;
  };

  /** 从上游给每个模型挂的 `promos` 数组里还原出促销表（按 id 去重）。 */
  const promosFromModels = (models) => {
    const seen = new Map();
    for (const m of models) {
      for (const p of Array.isArray(m?.promos) ? m.promos : []) {
        if (p && typeof p === 'object' && typeof p.id === 'string' && !seen.has(p.id)) seen.set(p.id, p);
      }
    }
    return parsePromotions([...seen.values()]);
  };

  try {
    const cred = await getCred(region);

    // ① 优先走上游的 fetchModels。
    //
    // ⚠️ 这不是「更省事」，是**国际站唯一正确的读法**：
    //    · 两区都读 `/v3/config`（官方 App 用的那份文档）；
    //    · 国际站要分别用 CLI UA 和 App UA 各读一次再合并 —— 两份文档不是
    //      超集关系，只读一份就会丢掉整批模型（fast-model / balanced-model /
    //      primary-model / hy4-preview 只在 CLI 那份里）。
    //    早先代理自己只打 `/v2/enterprises/personal/models`（国内站专用端点），
    //    国际站恒定 HTTP 404 → 全程吃内置快照，用户拿不到实时目录和促销。
    if (typeof upstream.fetchModels === 'function') {
      try {
        const r = await upstream.fetchModels(cred);
        const selected = Array.isArray(r?.models) ? r.models : [];
        if (r?.degraded) {
          log(`[${region}] 目录降级：缺 ${r.degraded.missing}，用 ${r.degraded.used} 顶上`);
        }
        if (applyCatalog(selected, promosFromModels(selected))) return true;
        log(`[${region}] 上游 fetchModels 返回空清单`);
      } catch (e) {
        log(`[${region}] 上游 fetchModels 失败，改用自己的目录请求：${whyFetchFailed(e)}`);
      }
    }

    // ② 兜底：自己的实现（历史行为，主要服务国内站）。
    const base = chatBaseOf(cred);
    const res = await fetch(`${base}${MODELS_CATALOG_PATH}`, {
      headers: catalogHeaders(cred), // 用 PRODUCT_UA，不是 CLIENT_UA
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) {
      log(`模型目录 HTTP ${res.status}，退回该区域内置常量`);
      return false;
    }
    const j = await res.json();
    if (j.code !== 0) {
      log(`模型目录 code=${j.code} ${j.msg || ''}，退回该区域内置常量`);
      return false;
    }
    const data = j.data ?? {};
    const selected = selectCliModels(data.models, data.agents);
    if (applyCatalog(selected, parsePromotions(data.modelPromotions))) return true;
    log('目录解析为空，退回该区域内置常量');
  } catch (e) {
    log(`模型目录异常：${whyFetchFailed(e)}`);
  }
  return false;
}

// 同一区域同时只跑一次目录请求。调用方可以 await 到「目录已就绪」，
// 避免在目录还没回来时把内置兜底表发出去 —— 那份表少了 deepseek-v4.1-flash
// 等模型，客户端一缓存，下拉框里就会一直缺。
const catalogJobs = { cn: null, global: null };

function ensureCatalog(region = 'cn', { force = false } = {}) {
  if (!force && modelState[region]?.catalog) return Promise.resolve(true);
  if (!catalogJobs[region]) {
    catalogJobs[region] = refreshModelIds(region).finally(() => {
      catalogJobs[region] = null;
    });
  }
  return catalogJobs[region];
}

// 探测哪些模型真的能调通。只探测 chat 模型（跳过生图/生视频）。
async function verifyModels(region = 'cn') {
  const catalog = modelState[region]?.catalog ?? null;
  const chatModels = (catalog ?? []).filter(
    (m) => !(m.tags ?? []).some((t) => MEDIA_TAGS.includes(t)),
  );
  if (!chatModels.length) return;

  log(`探测 ${chatModels.length} 个 chat 模型可用性…`);
  const ok = new Set();
  const bad = [];

  const probe = async (id) => {
    try {
      const cred = await getCred(region);
      // 和正式请求走同一套整形 + 同一套头（含 wire identity），保持一致
      const probeSrc = JSON.stringify({
        model: id,
        messages: [{ role: 'user', content: '在' }],
        stream: true,
        max_tokens: 8,
      });
      const probeBody = typeof prepareChatBody === 'function' ? prepareChatBody(probeSrc, {}) : probeSrc;
      // 优先用模块自带的 probeChat（自己管超时，且和 chatStream 共用头）
      if (typeof upstream.probeChat === 'function') {
        const r = await upstream.probeChat(cred, probeBody, AbortSignal.timeout(45_000));
        if (r?.ok) { ok.add(id); try { await r.response?.body?.cancel(); } catch { /* ignore */ } }
        else bad.push(id);
        return;
      }
      const res = await fetchChatRaw(cred, probeBody, AbortSignal.timeout(45_000));
      if (res.ok) { ok.add(id); try { await res.body?.cancel(); } catch { /* ignore */ } }
      else bad.push(id);
    } catch {
      bad.push(id);
    }
  };

  for (let i = 0; i < chatModels.length; i += 5) {
    await Promise.all(chatModels.slice(i, i + 5).map((m) => probe(m.id)));
  }

  const st = modelState[region] ?? modelState.cn;
  st.verified = ok;
  verifiedIds = ok;
  log(`[${region}] 探测完成：${ok.size}/${chatModels.length} 可用`);
  if (bad.length) log(`[${region}] 不可用：${bad.join(', ')}`);
}

function resolveModel(name, region = 'cn') {
  if (!name) return name;
  const known = knownModelIds(region);
  if (known.has(name)) return name;                 // 本来就是真的，放行
  const alias = MODEL_ALIASES[name];
  if (alias && known.has(alias)) return alias;      // 别名表命中
  // 模糊：把 "deepseek-flash" 里的 flash 拿去匹配 "deepseek-v4-flash"
  const lower = String(name).toLowerCase();
  const cands = [...known].filter((id) => {
    const il = id.toLowerCase();
    return lower.split(/[-_.]/).every((seg) => seg && il.includes(seg));
  });
  if (cands.length) {
    // 取最短的（最贴近原名）
    cands.sort((a, b) => a.length - b.length);
    return cands[0];
  }
  return name; // 兜不住，原样发给上游，让它自己报错
}

// ── 上游请求 ──────────────────────────────────────────────────────────────

// ↓↓↓ 以下 header 构造全部照抄 dsh-connect-workbuddy 的 host-heartbeat-*.js ↓↓↓
// ⚠️ 这里只抄**常量值**，不抄行号 —— 上游每次发版行号都会漂。
//    核对方式：在 lib/host-heartbeat-*.js 里搜 `const CLIENT_UA =` / `const PRODUCT_UA =`。
//    5.38.17 实测：两个常量仍是 "CLI/2.63.2 CodeBuddy/2.63.2" 与
//    "WorkBuddy/5.8.3 WorkBuddy/5.8.3 CLI/2.161.0"（与 5.38.14 完全一致）。
//    上游注释还说明「版本后缀是惰性的」——`WorkBuddy/1.0.0 CLI/2.63.2 CodeBuddy/2.63.2`
//    返回同样的文档，真正决定下发哪份目录的是 UA 的**结构**（带不带 CLI 段、带不带
//    WorkBuddy 段），不是版本号。所以这几个常量没变就不必跟着改。
const CLIENT_UA = 'CLI/2.63.2 CodeBuddy/2.63.2';
const PRODUCT_UA = 'WorkBuddy/5.8.3 WorkBuddy/5.8.3 CLI/2.161.0';
const APP_VERSION = PRODUCT_UA.match(/WorkBuddy\/([^\s]+)/u)?.[1] ?? '5.8.3';
const CN_BILLING_BASE = 'https://www.codebuddy.cn';

function originReferer(cred) {
  // 与上游 originReferer()（host-heartbeat-*.js @5060）一致：
  //   global → globalBase(cred.domain)，cn → CN_BILLING_BASE
  return isGlobalDomain(cred?.domain) ? globalBaseOf(cred?.domain) : CN_BILLING_BASE;
}

/** 每个上游请求共享的 header */
function commonHeaders(cred) {
  return {
    'Accept': 'application/json, text/plain, */*',
    'X-Requested-With': 'XMLHttpRequest',
    'Origin': originReferer(cred),
    'Referer': `${originReferer(cred)}/`,
    'User-Agent': CLIENT_UA,
  };
}

/**
 * 32 位小写 hex 的 UUIDv7 —— 官方客户端请求 id 的形态（如 `01a169…`）。
 * 照抄插件 `uuidv7()`。
 *
 * 插件注释：上游**不会**因为 v4 拒绝请求（带连字符的 v4 今天照样 200），
 * 所以这是「让使用统计页看起来和官方一致」的保真修正，不是闸门。
 * 但既然目标是「尽可能一致」，就按官方的来。
 */
function uuidv7(nowMs = Date.now()) {
  const bytes = crypto.randomBytes(16);
  for (let index = 0; index < 6; index++) {
    bytes[index] = Math.floor(nowMs / 2 ** (8 * (5 - index))) & 255;
  }
  bytes[6] = (bytes[6] & 15) | 112; // version 7
  bytes[8] = (bytes[8] & 63) | 128; // variant
  return bytes.toString('hex');
}

/**
 * IDE 身份头 —— 官方桌面客户端在 chat 请求里会带。
 * 照抄插件 `ideHeaders()`：`X-IDE-Type` 保持 `CLI`（不冒充桌面端），
 * `X-IDE-Version` 从 PRODUCT_UA 里取，避免两处版本号漂移。
 *
 * 插件注释：缺了这三个头，网关的「使用端」列会是**空的**，
 * 你的请求在 WorkBuddy 使用统计页上显示成「未标识客户端」，
 * 而官方 App 的请求显示 `WorkBuddy`。这是很明显的非官方流量特征。
 */
function ideHeaders() {
  return {
    'X-IDE-Type': 'CLI',
    'X-IDE-Name': 'WorkBuddy',
    'X-IDE-Version': APP_VERSION,
  };
}

/**
 * 对话身份三元组（官方桌面端每个请求都带；共享同一 id 会 11128）。
 * 照抄插件 `conversationHeaders('chat', { usageIdentity: true })`：
 * 三个值**互不相同**且**每次请求全新生成**（插件注释明确说不要跨请求复用，
 * 那等于伪造一个自己并不拥有的会话身份）。
 */
function conversationHeaders() {
  const messageId = uuidv7();
  return {
    'X-Conversation-ID': uuidv7(),
    'X-Conversation-Request-ID': uuidv7(),
    'X-Conversation-Message-ID': messageId,
    'X-Request-ID': messageId, // 官方客户端在用 usageIdentity 时会额外带上这个
  };
}

/** chat 请求的完整 header（照抄 chatHeaders） */
function chatHeaders(cred) {
  return {
    ...commonHeaders(cred),
    'Content-Type': 'application/json',
    ...(cred.uid === '' || cred.uid === undefined ? { 'X-No-User-Id': '1' } : { 'X-User-Id': cred.uid }),
    ...(cred.enterpriseId === undefined || cred.enterpriseId === ''
      ? { 'X-No-Enterprise-Id': '1' }
      : { 'X-Enterprise-Id': cred.enterpriseId }),
    ...(cred.domain === '' || cred.domain === undefined ? { 'X-No-Department-Info': '1' } : { 'X-Domain': cred.domain }),
    'X-Product': PRODUCT,
    ...ideHeaders(),
    'Authorization': `Bearer ${cred.accessToken}`,
    ...conversationHeaders(),
  };
}

/** 模型目录请求的 header（照抄 readMedia：Accept/Origin/Referer/User-Agent） */
function catalogHeaders(cred) {
  return {
    'Authorization': `Bearer ${cred.accessToken}`,
    'Accept': 'application/json',
    'Origin': originReferer(cred),
    'Referer': `${originReferer(cred)}/`,
    'User-Agent': PRODUCT_UA, // 注意：目录用 PRODUCT_UA，不是 CLIENT_UA
  };
}

async function callUpstream(bodyObj, region = 'cn', retryOn401 = true, opts = {}) {
  // ① 模型名纠偏（别名 / 模糊匹配），避免上游 11102
  // ① 先剥掉账号前缀（@<accountId>|<model>），再做模型名纠偏
  const mapped = { ...bodyObj };
  let forcedAccountId = null;
  {
    const parsed = parseAccountModel(mapped.model);
    if (parsed) {
      forcedAccountId = parsed.accountId;
      mapped.model = parsed.model;
    }
  }
  if (mapped.model) {
    const fixed = resolveModel(mapped.model, region);
    if (fixed !== mapped.model) log(`模型名纠正：${mapped.model} → ${fixed}`);
    mapped.model = fixed;
  }
  // ② ⚠️ 关键：不传 reasoning_effort 时，上游把「思考过程」直接混进 content，
  //    reasoning_content 字段虽然在但恒为空串。显式传档位才会分离出思考。
  //    实测（deepseek-v4.1-flash，同一道题）：
  //      不传           → reasoning 0 字符 / content 2592
  //      effort=high    → reasoning 1580 / content 457
  //      effort=max     → reasoning 2213 / content 570
  //    照抄 dsh-connect-workbuddy 的 workBuddyThinkingLevelMap()：档位取上游目录里
  //    该模型声明的 reasoning.supportedEfforts，默认用 reasoning.defaultEffort。
  //
  // ⚠️ 但思考 token **和正文一样计费**。用户显式选了「停用」时（opts.disableReasoning），
  //    绝不能套默认档 —— 那会让「我明明关了思考」变成「每个请求多烧 1500+ token」。
  if (opts.disableReasoning) {
    delete mapped.reasoning_effort;
    log('思考档位：用户选择停用，跳过默认档');
  } else if (mapped.reasoning_effort === undefined) {
    const info = modelState[region]?.catalog?.find?.((m) => m.id === mapped.model);
    const efforts = info?.reasoning?.supportedEfforts;
    const dflt = info?.reasoning?.defaultEffort;
    if (Array.isArray(efforts) && efforts.length && typeof dflt === 'string' && efforts.includes(dflt)) {
      mapped.reasoning_effort = dflt;
    }
  } else {
    log(`思考档位：用户指定 ${mapped.reasoning_effort}`);
  }

  // ③ 照抄插件的 prepareChatBody：反通道指纹 + 强制流式 + tool_choice 展平
  //    （这一步是「不容易被判定为非官方客户端」的核心，别删）
  let prepared;
  try {
    const src = JSON.stringify({ ...mapped, stream: true });
    prepared = typeof prepareChatBody === 'function' ? prepareChatBody(src, {}) : src;
  } catch (e) {
    log('请求体整形失败，退回裸透传：', e?.message || e);
    prepared = JSON.stringify({ ...mapped, stream: true });
  }

  // ④ 账号池：单账号时会退化成与旧版完全一致的行为
  let accounts = [];
  try {
    accounts = await listAccounts(region);
  } catch (e) {
    log('账号列表读取失败，退回单账号模式：', e?.message || e);
  }

  if (accounts.length === 0) {
    const cred = await getCred(region);
    const res = await fetchChat(cred, prepared);
    if (res.status === 401 && retryOn401) {
      log('401 → 强制刷新 token 后重试');
      cache[region] = null;
      await getCred(region, true);
      return callUpstream(bodyObj, region, false, opts);
    }
    return res;
  }

  // ④ 选定账号：带前缀就锁定指定账号，否则用「当前账号」——不轮询
  const p = pool[region];
  let targets;
  // primary = 用户明确指定的那个账号（只有带前缀时才有）。
  // 请求最后落在 primary 之外的账号上，就算「换号」，要通知客户端。
  let primary = null;

  if (forcedAccountId) {
    const hit = accounts.find((a) => a.id === forcedAccountId);
    if (hit) {
      // 用户明确选了这个账号的模型。它优先；不能用时自动顶上别的账号。
      // ⚠️ 这里必须一次性把候选列表铺全（而不是只给 [hit]）——
      //    因为「先试 hit，运行时才失败」才是最常发生的情况，
      //    光有 [hit] 的话循环跑完一轮就没了，根本走不到换号。
      primary = hit;
      targets = [hit, ...accounts.filter((a) => a.id !== hit.id)];
      log(`指定账号「${hit.accountName}」（共 ${targets.length} 个候选）`);
    } else {
      log(`指定账号 ${forcedAccountId} 已不存在，退回当前账号`);
      targets = accounts;
    }
  } else {
    targets = accounts;
    // 把「当前账号」排到最前面，其余作为失败兜底
    const current = await pickCurrentAccount(region, accounts);
    if (current) targets = [current, ...accounts.filter((a) => a.id !== current.id)];
  }

  // 把冷却中的账号挪到队尾，但**不删** —— 全都在冷却时还得有人干活。
  // 这样「已知不能用」的账号不会白花一次往返，「说不定已经恢复」的仍有机会。
  const cooled = (a) => isCoolingDown(region, a.id);
  if (primary && cooled(primary) && targets.length > 1) {
    log(`指定账号「${primary.accountName}」正在冷却，优先用其它账号兜底`);
  }
  targets = [...targets.filter((a) => !cooled(a)), ...targets.filter(cooled)];

  const n = targets.length;
  let lastRes = null;
  let lastErr = null;
  // 每个账号试过之后是什么结局。全部失败时要把这些告诉用户 ——
  // 「积分用尽」和「账号被限制」是两件完全不同的事，不能只报一个笼统的 500。
  const tried = [];
  // 用户明确指定的那个账号的失败响应。全部账号都失败时优先返回它：
  // 用户选的是 A，给他看 B 的报错会让人以为是别的问题。
  let primaryRes = null;

  for (let i = 0; i < n; i++) {
    const acct = targets[i];
    const row = { id: acct.id, name: acct.accountName || acct.id, kind: '', status: 0 };
    tried.push(row);
    // 本账号最后一次响应（和跨账号的 lastRes 分开，避免 A 的失败类型被算到 B 头上）
    let acctRes = null;

    let cred;
    try {
      cred = await credForAccount(acct.id, region);
    } catch (e) {
      lastErr = e;
      row.kind = 'no_cred';
      continue;
    }
    if (!cred) {
      if (n > 1) log(`账号「${acct.accountName}」没有可用凭据，跳过`);
      row.kind = 'no_cred';
      continue;
    }

    // 单账号最多试 3 轮：① 正常 ② 401 刷 token / 4xx 用零宽扰动 ③ 兜底
    let bodyForAttempt = prepared;
    let perturbationTried = false;

    for (let same = 0; same < 3; same++) {
      let res;
      try {
        res = consumeTestFail(acct.id)
          ? synthFailure(testFailKind.get(acct.id) || 'hard_credit')
          : await fetchChat(cred, bodyForAttempt);
      } catch (e) {
        lastErr = e;
        break;
      }

      if (res.ok) {
        p.lastUsed = acct.id;
        row.kind = 'ok';
        row.status = res.status;
        // 成功了：清掉这个账号可能残留的冷却状态，
        // 否则「限流 1 分钟」到期前如果它自己恢复了，会被无谓地排到队尾。
        clearCooldown(region, acct.id);
        if (n > 1 || forcedAccountId) log(`✓ 账号「${acct.accountName}」`);
        // 用户指定的账号没能用上、最终落在别的账号 → 告诉调用方（会转成响应头，扩展弹通知）
        if (primary && primary.id !== acct.id) {
          log(`↪ 换号：${primary.accountName} → ${acct.accountName}`);
          rememberFailover(res, {
            fromId: primary.id,
            fromName: primary.accountName,
            toId: acct.id,
            toName: acct.accountName,
            // 换号的**原因**（来自用户指定账号的那次失败）。
            // 没有它，用户只知道「换了」，不知道是额度用完了还是账号出事了。
            kind: primaryRes?.wbKind || '',
            region,
          });
        }
        return res;
      }

      acctRes = res;
      lastRes = res;

      // 401/403 或分类为「凭据已死」→ 刷新这个账号的 token 再试一次
      if ((res.status === 401 || DEAD_KINDS.has(res.wbKind)) && same === 0) {
        log(`账号「${acct.accountName}」401，刷新 token 后重试`);
        p.tokens.delete(acct.id);
        try {
          cred = await credForAccount(acct.id, region);
        } catch {
          cred = null;
        }
        if (cred) continue;
        break;
      }

      // 4xx 且首轮 → 可能是 11128「通道校验」，用插件的零宽扰动再试一次
      if (
        !perturbationTried &&
        (res.status === 400 || res.status === 403 || res.status === 422) &&
        typeof perturbChannelFingerprints === 'function'
      ) {
        const pert = perturbChannelFingerprints(prepared, false);
        if (pert) {
          perturbationTried = true;
          log(`账号「${acct.accountName}」返回 ${res.status}，疑似通道校验，改用零宽扰动重试`);
          bodyForAttempt = pert;
          continue;
        }
      }
      break;
    }

    // 这个账号彻底不可用了 —— 记一次冷却（只对「换号能解决」的类型生效），
    // 下次请求就会优先用别的账号，不用再白花一次往返。
    row.kind = acctRes?.wbKind || (acctRes ? `http_${acctRes.status}` : (lastErr ? 'network' : 'unknown'));
    row.status = acctRes?.status ?? 0;
    // 记下「用户指定的那个账号」为什么失败 —— 换号通知要靠它说明原因
    if (primary && acct.id === primary.id && acctRes) primaryRes = acctRes;

    if (acctRes && isFailoverableKind(acctRes.wbKind)) {
      markCooldown(region, acct.id, acctRes.wbKind);
    }
    // 请求本身被拒（内容安全策略）→ 换账号也是同样结果，直接收工，
    // 不要把同一段内容往每个账号上都发一遍。
    if (acctRes && ABORT_KINDS.has(acctRes.wbKind)) {
      log(`账号「${acct.accountName}」返回 ${acctRes.wbKind}，属请求级拒绝，不再换号`);
      break;
    }
    if (n > 1) log(`账号「${acct.accountName}」不可用（HTTP ${acctRes?.status ?? lastRes?.status}），换下一个`);
  }

  // ── 全部账号都失败 ────────────────────────────────────────────────
  // 优先把「用户选的那个账号」的失败返回去：他选了 A，给他看 B 的报错会误导。
  // 顺便在响应体里列出每个账号的结局，扩展侧会拼成「积分用尽 / 账号被限制」。
  const summary = tried
    .filter((t) => t.kind && t.kind !== 'ok')
    .map((t) => ({ id: t.id, name: t.name, kind: t.kind, status: t.status }));
  if (summary.length) {
    const victim = primaryRes || lastRes;
    if (victim) {
      // ⚠️ 只挂自定义属性（wbKind / wbTried）。
      //    Response 的 status 是**只读 getter**，赋值在 ESM 严格模式下直接抛
      //    TypeError —— 一旦抛在这里，后面的 wbTried 就挂不上了，
      //    用户又变回「只看到一句笼统错误」。状态码的 401 映射在外层发响应时做。
      //
      // 多账号全挂时，顶部的 kind 只代表「最后试的那个」，直接拿它当报错原因会误导
      // （用户选的是 A，却看到 C 的 429）。所以按「用户该先处理哪个」挑一个当标题，
      // 其余全部放在逐账号明细里。
      const lead = primaryRes
        ? summary.find((t) => t.id === primary?.id)
        : summary.slice().sort((a, b) => SEVERITY_RANK(a.kind) - SEVERITY_RANK(b.kind))[0];
      try {
        // 用独立的 wbLeadKind，不改 wbKind。
        // 改 wbKind 会让「账号被限制 + HTTP 429」这种文案和状态码对不上；
        // 而且 wbKind 还代表「最后试的那个账号」，留着它对排查有用。
        if (lead?.kind) victim.wbLeadKind = lead.kind;
      } catch { /* ignore */ }
      try {
        victim.wbTried = summary;
      } catch { /* 挂不上就退化成原来的报错 */ }
    }
    log('全部账号失败：' + summary.map((t) => `${t.name}=${t.kind}`).join(', '));
  }
  if (primaryRes) return primaryRes;
  if (lastRes) return lastRes;
  throw lastErr || new Error('所有 WorkBuddy 账号都不可用');
}

// 把 SSE 聚合成一次完整响应（客户端要 stream:false 时用）
async function aggregate(res) {
  // ⚠️ res.body 可能为 null：204、HEAD、或响应体已被上游消费过一次。
  //    直接 .getReader() 会抛「Cannot read properties of null」，
  //    而这个函数在「非流式请求」路径上，抛出去就是给客户端一个 500。
  if (!res || !res.body) {
    return {
      id: 'wb-empty',
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: 'unknown',
      choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'stop' }],
    };
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let content = '';
  let reasoning = '';
  let id = 'wb-' + Date.now();
  let model = 'unknown';
  let finish = 'stop';
  let usage = null;
  const toolCalls = [];

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const raw of lines) {
      const s = raw.trim();
      if (!s.startsWith('data:')) continue;
      const p = s.slice(5).trim();
      if (p === '[DONE]') continue;
      let j;
      try { j = JSON.parse(p); } catch { continue; }
      if (j.id) id = j.id;
      if (j.model) model = j.model;
      if (j.usage) usage = j.usage;
      const ch = j.choices?.[0];
      if (!ch) continue;
      if (ch.finish_reason) finish = ch.finish_reason;
      const d = ch.delta || {};
      if (d.content) content += d.content;
      if (d.reasoning_content) reasoning += d.reasoning_content;
      if (Array.isArray(d.tool_calls)) {
        for (const tc of d.tool_calls) {
          const i = tc.index ?? 0;
          if (!toolCalls[i]) toolCalls[i] = { id: tc.id, type: 'function', function: { name: '', arguments: '' } };
          if (tc.id) toolCalls[i].id = tc.id;
          if (tc.function?.name) toolCalls[i].function.name += tc.function.name;
          if (tc.function?.arguments) toolCalls[i].function.arguments += tc.function.arguments;
        }
      }
    }
  }

  const msg = { role: 'assistant', content };
  if (reasoning) msg.reasoning_content = reasoning;
  if (toolCalls.length) msg.tool_calls = toolCalls.filter(Boolean);

  return {
    id,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message: msg, finish_reason: finish }],
    ...(usage ? { usage } : {}),
  };
}

// ── 模型列表 ──────────────────────────────────────────────────────────────
function modelList(region = 'cn') {
  const catalog = modelState[region]?.catalog ?? null;
  // 有目录元数据就用真实的（已按插件规则筛选）
  if (catalog?.length) {
    const data = catalog.map((m) => {
      // 条目形状可能是上游原始 JSON，也可能是 `fetchModels()` 归一化后的 ——
      // 统一由 catalogView() 抹平（细节见它的注释）。
      const v = catalogView(m);
      const promo = activePromotionFor(m.id, modelState[region]?.promotions);
      // 促销生效时给一个「实际会扣多少」：折后倍率优先，拿不到就用原倍率
      const effective = (promo && typeof promo.multiplier === 'number') ? promo.multiplier : v.mult;
      const isPreset = isPresetModelId(m.id);
      const presetIdx = isPreset ? (PRESET_ORDER.get(m.id) ?? 99) : -1;
      return {
        id: m.id,
        object: 'model',
        created: Math.floor(Date.now() / 1000),
        owned_by: 'workbuddy',
        // 档位预设加序号徽章 —— VS Code 的下拉框按 name 排序（实测
        // localeCompare），光靠「返回顺序置顶」在 UI 上无效。
        // `①` 实测能稳定排在 ASCII 模型名之前，是唯一可靠的办法。
        name: isPreset
          ? `${PRESET_BADGES[Math.min(presetIdx, PRESET_BADGES.length - 1)]} ${m.name ?? m.id}`
          : (m.name ?? m.id),
        // 非标准字段：客户端会忽略，方便调试和生成配置
        context_length: v.ctx,
        context_default: v.contextDefault,
        context_supported: v.supported,
        max_output_tokens: v.maxOutput,
        supports_images: v.supportsImages,
        supports_tool_call: v.supportsToolCall ?? true,
        supports_reasoning: v.supportsReasoning,
        // 思考档位（照抄上游目录的 reasoning 块，供客户端决定传什么 effort）
        reasoning_effort_supported: v.reasoningEfforts,
        reasoning_effort_default: v.reasoningDefault,
        can_disable_thinking: v.canDisableThinking,
        credits: v.credits,
        // ── 积分倍率（1.0.6 起）──────────────────────────────────────
        // credit_multiplier 是解析好的数字（0 = 免费），拿不到就是 null
        // ⚠️ 档位预设的这个数是「档位名义价」，不是真实计费（见 PRESET_MODEL_IDS
        //    上方注释）。客户端展示时必须配合 is_preset 提示。
        credit_multiplier: typeof v.mult === 'number' ? v.mult : null,
        credit_multiplier_label: creditMultiplierLabel(v.mult),
        // 档位预设标记：客户端据此加「由服务端决定实际模型」的说明
        ...(isPreset
          ? {
            is_preset: true,
            ...(presetObservedFor(m.id, region)
              ? { preset_observed: presetObservedFor(m.id, region) }
              : {}),
          }
          : {}),
        // 有生效中的促销时，把「实际扣多少」也带上（仅前端展示用）
        ...(promo
          ? {
            promotion: {
              label: promo.label,
              text: promo.text,
              multiplier: typeof promo.multiplier === 'number' ? promo.multiplier : null,
              display_mode: promo.displayMode,
              until: promo.until ? new Date(promo.until).toISOString() : null,
            },
            effective_credit_multiplier: typeof effective === 'number' ? effective : null,
            effective_credit_multiplier_label: creditMultiplierLabel(effective),
          }
          : {}),
        tags: v.tags,
        is_media: v.isMedia,
        verified: modelState[region]?.verified
          ? modelState[region].verified.has(m.id)
          : null,
      };
    });

    // 档位预设置顶。返回顺序本身也排（客户端若尊重顺序就更直接；
    // 若按 name 排则由上面的序号徽章兜底）。
    data.sort((a, b) => {
      const pa = isPresetModelId(a.id) ? (PRESET_ORDER.get(a.id) ?? 99) : 1000;
      const pb = isPresetModelId(b.id) ? (PRESET_ORDER.get(b.id) ?? 99) : 1000;
      return pa - pb; // 稳定排序：同分保持目录原顺序
    });

    return { object: 'list', data };
  }

  // 目录拉不到 → 用上游常量兜底。
  //
  // ⚠️ 这些常量是**真实**的模型快照（上游在 2026-12-10 通过 fetchModels 重读过），
  //    不是编造的 —— 国际站确实有 gpt-6.2-astra / gemini-4-hydrogen / grok-4.7
  //    这类模型（2026-12-12 向用户确认过）。
  //
  //    但它是**不完整**的：上游注释明确说快照会 drift（旧的模型可能已下线，
  //    新的没收录）。所以：
  //      · 只在目录真的拉不到时用它（登录失败 / 跨区 token / 网络问题）
  //      · 日志里明确标出来，排查时一眼知道「当前用的是快照不是实时目录」
  //      · 目录一旦恢复，立刻换成实时数据（ensureCatalog 会覆盖 st.catalog）
  const ids = [...knownModelIds(region)];
  // ⚠️ 兜底单模型必须按区域给：早先两区都写 'deepseek-v4-flash'，
  //    国际站没有这个 id，会直接 11102 报错。
  const lastResort = region === 'global' ? 'hy4flash-free' : 'deepseek-v4-flash';
  const list = ids.length ? ids : [lastResort];
  log(`[${region}] 模型目录未就绪，用内置快照兜底（${list.length} 个，可能已过期）`);
  // 兜底路径也用同一套预设置顶规则（快照里同样有 fast-model / balanced-model …）
  const ordered = [...list].sort((a, b) => {
    const pa = isPresetModelId(a) ? (PRESET_ORDER.get(a) ?? 99) : 1000;
    const pb = isPresetModelId(b) ? (PRESET_ORDER.get(b) ?? 99) : 1000;
    return pa - pb;
  });
  return {
    object: 'list',
    data: ordered.map((id) => {
      const isPreset = isPresetModelId(id);
      const presetIdx = isPreset ? (PRESET_ORDER.get(id) ?? 99) : -1;
      return {
        id,
        object: 'model',
        created: Math.floor(Date.now() / 1000),
        owned_by: 'workbuddy',
        ...(isPreset
          ? {
            name: `${PRESET_BADGES[Math.min(presetIdx, PRESET_BADGES.length - 1)]} ${id}`,
            is_preset: true,
            ...(presetObservedFor(id, region)
              ? { preset_observed: presetObservedFor(id, region) }
              : {}),
          }
          : {}),
        // 标记「这条来自快照」，客户端/排查时能区分
        from_fallback: true,
      };
    }),
  };
}

// ── HTTP 服务 ─────────────────────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const p = u.pathname;

  if (req.method === 'OPTIONS') return send(res, 204, {});

  // 鉴权（仅在 WB_PROXY_TOKEN 存在时启用）。/health 放行，方便探活。
  if (AUTH_TOKEN && p !== '/health' && p !== '/') {
    const presented = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || '').trim());
    const a = Buffer.from(presented?.[1] || '');
    const b = Buffer.from(AUTH_TOKEN);
    const ok = a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
    if (!ok) {
      log('✗ 401 鉴权失败', p);
      return send(res, 401, { error: { message: 'unauthorized' } });
    }
  }

  try {
    // 健康检查
    //   /health           → 两个区域各报一份（与 /accounts 默认全区一致）
    //   /health?region=cn → 只看国内
    if (p === '/health' || p === '/') {
      const actualPort = server.address()?.port ?? PORT;
      const only = explicitRegion(u);
      const regions = only ? [only] : REGIONS;
      const byRegion = {};
      let info = { ok: true, port: actualPort };
      for (const r of regions) {
        const one = {};
        try {
          const cred = await getCred(r);
          Object.assign(one, { region: r, domain: cred.domain, signedIn: true });
        } catch (e) {
          Object.assign(one, { region: r, signedIn: false, error: String(e?.message || e) });
        }
        try {
          const accts = await listAccounts(r);
          one.accounts = accts.length;
          one.accountNames = accts.map((a) => a.accountName);
          const used = pool[r]?.lastUsed && accts.find((a) => a.id === pool[r].lastUsed);
          if (used) one.lastUsedAccount = used.accountName;
        } catch { /* ignore */ }
        byRegion[r] = one;
      }
      if (only) {
        // 单区请求：保持老形状（顶层字段就是该区的）
        info = { ...info, ...byRegion[only] };
      } else {
        info = { ...info, regions: REGIONS, byRegion };
      }
      return send(res, 200, info);
    }

    // ── 测试钩子控制端点（只在 WB_TEST_HOOKS=1 时挂载）──────────────────────
    // 为什么需要：换号的两种触发方式（「已知冷却」和「先试了才失败」）都得能
    // 稳定复现才测得了。预置环境变量只能覆盖前者，且会在第一次请求就生效，
    // 没法先测「正常情况下不换号」。所以给一个运行时开关：
    //   POST /__test/hook { "fail": "<accountId>[:<次数>]" }  → 让该账号下次失败
    //   POST /__test/hook { "cooldown": "<accountId>[:<kind>]" } → 直接标记冷却
    //   POST /__test/hook { "clear": true }                   → 清空冷却与失败额度
    // 端口只监听本机，且必须显式设 WB_TEST_HOOKS=1，正常运行时这个分支不存在。
    if (p === '/__test/hook' && req.method === 'POST' && process.env.WB_TEST_HOOKS === '1') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      let j = {};
      try { j = JSON.parse(raw || '{}'); } catch { /* 忽略畸形体 */ }
      const out = { ok: true };
      if (j.clear) {
        cooldownMap.clear();
        testFailPlan.clear();
        out.cleared = true;
      }
      if (j.fail) {
        const [id, times] = String(j.fail).split(':');
        const n = Number(times);
        if (id) testFailPlan.set(id, Number.isFinite(n) && n > 0 ? Math.floor(n) : 1);
        out.fail = id ? { id, times: testFailPlan.get(id) } : null;
      }
      if (j.cooldown) {
        const [id, kind] = String(j.cooldown).split(':');
        if (id) {
          markCooldown('cn', id, kind || 'hard_credit');
          markCooldown('global', id, kind || 'hard_credit');
        }
        out.cooldown = id ? { id, kind: kind || 'hard_credit' } : null;
      }
      log(`[测试钩子] /__test/hook → ${JSON.stringify(out)}`);
      return send(res, 200, out);
    }

    // 账号列表
    //   ?credits=1  顺手把每个账号的剩余积分一起带上（并行请求，单个失败不影响其它）
    //   ?all=1      合并 cn + global 两个区域，每条带 `region` 字段（issue #1）
    if (p === '/accounts' && req.method === 'GET') {
      const all = wantsAllRegions(u);
      const regions = all ? REGIONS : [(explicitRegion(u) || 'cn')];
      const region = all ? 'all' : regions[0];
      const withCredits = u.searchParams.get('credits') === '1';

      const list = all ? await listAccountsMulti(REGIONS) : await requireAccounts(res, region);
      if (!list) return;

      // ── 「当前账号」是**跨区域唯一**的（issue #1 补充点）─────────────
      //
      // ⚠️ 早先是「每个区域各算一个 isCurrent」，合并模式下会出现两条
      //    isCurrent: true → 扩展「切换账号」点任意一个都走 `if (pick.isCurrent) return`
      //    → 双区混排后**点国际账号切不动**（bbb2b 实测报的）。
      //    现在只解析出一个 {id, region}，`/accounts` 里只有它标 isCurrent。
      const active = await resolveActiveAccount();
      const isActive = (a) => !!active && active.id === a.id && active.region === (a.region || region);

      // 积分是「锦上添花」：任何账号读失败都只记 null，绝不让 /accounts 整个 500
      const creditMap = new Map();
      if (withCredits && list.length) {
        const results = await Promise.allSettled(
          list.map((a) => creditsFor(a.id, a.region || region))
        );
        results.forEach((r, i) => {
          if (r.status === 'fulfilled') creditMap.set(list[i].id, r.value);
          else log(`积分读取失败（${list[i].accountName}）：${r.reason?.message || r.reason}`);
        });
      }

      return send(res, 200, {
        region,
        ...(all ? { regions: REGIONS } : {}),
        count: list.length,
        strategy: '默认用当前账号（与插件一致）；请求里的模型 id 带 @<accountId>| 前缀可锁定账号；失败才顺延到其它账号',
        // 跨区域的单一当前账号。`active` 是唯一真源；`current` 保留给老客户端，
        // 语义收窄成「这个区域自己的默认值」。
        active: active ? { id: active.id, region: active.region } : null,
        current: all ? null : (() => {
          const hit = active && active.region === region ? list.find((a) => a.id === active.id) : null;
          return hit ? { id: hit.id, name: hit.accountName } : null;
        })(),
        lastUsed: all ? null : pool[region].lastUsed,
        accounts: list.map((a, i) => {
          const c = creditMap.get(a.id);
          const aRegion = a.region || region;
          return {
            index: i + 1,
            id: a.id,
            name: a.accountName,
            // 合并模式下客户端必须知道每条属于哪个区域，否则请求会发错地方
            region: aRegion,
            domain: a.domain,
            source: a.source,
            desktopSelected: a.selected === true,
            // ⚠️ 跨区唯一：整个列表中最多一个 true
            isCurrent: isActive(a),
            tokenExpiresAt: a.tokenExpiresAtMs ? new Date(a.tokenExpiresAtMs).toISOString() : null,
            isLastUsed: a.id === pool[aRegion].lastUsed,
            // 冷却中（近期刚失败过，暂时轮到别的账号顶上）。
            // 只在内存里，是本进程观察到的瞬时状态，不代表上游永久状态。
            cooldownSec: cooldownRemainingSec(aRegion, a.id),
            ...(withCredits
              ? {
                  credits: c ? c.total : null,
                  creditError: c ? null : '读取失败',
                  // 最早过期的积分包（非月付），用于在总览里提示浪费风险。
                  // 上游 fetchCredits 已经排除了「已用完」和「已过期」的包，
                  // 所以 null = 没有会过期的积分（只有月付包 / 已用尽）。
                  nearestExpiry: c?.nearestExpiry ?? null,
                  expiringSoon: c?.expiringSoon ?? 0,
                }
              : {}),
          };
        }),
      });
    }

    // 查某个账号的剩余积分（含套餐明细）
    //   GET /credits?id=<accountId>&region=cn&force=1
    //   不传 id 时用「当前账号」
    //
    // ⚠️ 不传 region 且传了 id 时，**按账号 id 反查区域**（issue #1）。
    //    早先直接按 cn 查，国际账号必然 404 —— 而客户端只知道自己选了哪个
    //    账号的模型，不一定知道它在哪个区域。
    if (p === '/credits' && req.method === 'GET') {
      const force = u.searchParams.get('force') === '1';
      let accountId = (u.searchParams.get('id') || '').trim();
      let accountName = null;

      try {
        let region = explicitRegion(u);
        if (!region) {
          // 没显式指定：有 id 就按 id 反查；
          // 没有 id 就**跟随跨区当前账号**（issue #1 补充点 ③）——
          // 早先这里退回 cn，导致切到国际账号后状态栏仍显示国内余额。
          if (accountId) {
            region = (await regionOfAccountId(accountId)) || 'cn';
          } else {
            const active = await resolveActiveAccount();
            region = active?.region || 'cn';
            if (active) accountId = active.id;
          }
        }
        const list = await listAccounts(region);
        if (!list.length) {
          return send(res, 404, { error: { message: '还没有任何账号，请先登录' } });
        }
        if (accountId) {
          const hit = list.find((a) => a.id === accountId);
          if (!hit) return send(res, 404, { error: { message: `account ${accountId} not found` } });
          accountName = hit.accountName;
        } else {
          const cur = await pickCurrentAccount(region, list);
          if (!cur) return send(res, 404, { error: { message: '没有可用的当前账号' } });
          accountId = cur.id;
          accountName = cur.accountName;
        }

        const credits = await creditsFor(accountId, region, force);
        return send(res, 200, { ok: true, region, accountId, accountName, ...credits });
      } catch (e) {
        log('GET /credits 失败：', whyFetchFailed(e));
        return send(res, 502, {
          error: { message: whyFetchFailed(e), kind: isNetworkError(e) ? 'NETWORK' : undefined },
        });
      }
    }

    // 每日签到：查今日状态
    //   GET /checkin/status?region=cn → 每个账号 { checkedIn, streakDays, todayCredit }
    //   ?all=1 → 两个区域合并（issue #1：国际账号也要能参与）
    //
    // ⚠️ 默认（不传 region、不传 all）必须查**全部区域**，与 /accounts 的默认
    //    行为保持一致。早先默认 `|| 'cn'` 会让任何不显式带 ?all=1 的调用方
    //    静默看不到国际账号（账号在列表里却查不到签到状态，用户会以为没登录）。
    //    只有显式 ?region=cn / ?region=global 才收窄到单区。
    if (p === '/checkin/status' && req.method === 'GET') {
      const only = explicitRegion(u);
      const all = wantsAllRegions(u) || !only;
      const regions = all ? REGIONS : [only];
      const accounts = [];
      for (const r of regions) {
        let list = [];
        try { list = await listAccounts(r); } catch { continue; }
        const sub = await Promise.all(list.map(async (a) => {
          const st = await checkinStatusFor(a.id, r)
            .catch((e) => ({ ok: false, error: 'EXCEPTION', message: String(e?.message || e) }));
          return { id: a.id, name: a.accountName, region: r, ...st };
        }));
        accounts.push(...sub);
      }
      return send(res, 200, {
        ok: true,
        region: all ? 'all' : regions[0],
        ...(all ? { regions: REGIONS } : {}),
        accounts,
      });
    }

    // 每日签到：执行（幂等，已签返回 ALREADY）
    //   POST /checkin  { ids?: string[], all?: true } → 逐账号 { result, credit, status }
    //
    // ⚠️ 传了 ids 但没传 __region 时，按 ids 里的账号反查区域（issue #1）。
    //    这样扩展侧「只签到这个账号」就不用自己判断它在哪个区域。
    if (p === '/checkin' && req.method === 'POST') {
      let body = {};
      try {
        const raw = await readBody(req);
        if (raw) body = JSON.parse(raw);
      } catch { /* 允许空 body = 全部账号 */ }
      const ids = Array.isArray(body.ids) && body.ids.length ? body.ids : null;

      // 决定要处理哪些区域
      //
      // ⚠️ 兜底必须是 REGIONS（两区），不是 ['cn']。理由同上：账号池默认是全区的，
      //    签到也得是全区，否则国际账号永远签不上。
      let regions;
      if (body.__region === 'global') regions = ['global'];
      else if (body.__region === 'cn') regions = ['cn'];
      else if (body.all === true) regions = REGIONS;
      else if (ids) {
        // 按 id 反查（可能跨区域）——先全部查出来，再各自归属
        regions = REGIONS;
      } else {
        regions = REGIONS;
      }

      const results = [];
      for (const region of regions) {
        let list = [];
        try { list = await listAccounts(region); } catch { continue; }
        if (ids && regions.length > 1) {
          // 跨区域 + 指定 ids：只处理确实属于这个区域的那些
          const sub = list.filter((a) => ids.includes(a.id));
          if (!sub.length) continue;
          list = sub;
        }
        if (!list.length) continue;
        const targets = ids ? list.filter((a) => ids.includes(a.id)) : list;
        const sub = await Promise.all(targets.map(async (a) => {
          try {
            const r = await checkinFor(a.id, region);
            if (r.result === 'CLAIMED' || r.result === 'ALREADY') clearCreditsCache(a.id, region);
            return { id: a.id, name: a.accountName, region, ...r };
          } catch (e) {
            return { id: a.id, name: a.accountName, region, result: 'ERROR', message: `异常：${e?.message || e}` };
          }
        }));
        results.push(...sub);
      }

      if (!results.length) {
        return send(res, 404, { error: { message: '还没有任何账号，请先登录' } });
      }
      log(`签到：${results.map((r) => `${r.name}:${r.result}`).join('  ')}`);
      return send(res, 200, {
        ok: true,
        region: regions.length > 1 ? 'all' : regions[0],
        at: new Date().toISOString(),
        results,
      });
    }

    // 补齐旧 vault 里的账号（启动时已自动跑一次，这个端点用于手动重试）
    if (p === '/accounts/import' && req.method === 'POST') {
      const region = u.searchParams.get('region') === 'global' ? 'global' : 'cn';
      const r = importLegacyAccounts(region);
      return send(res, 200, { ok: true, region, ...r });
    }

    // 手动切换当前账号
    //   POST { "id": "<accountId>", "region": "cn" }  指定账号
    //   POST { "id": "", "region": "cn" }             清除，回到区域默认
    //
    // ⚠️ 不传 region 时按 id 反查区域（issue #1）—— 扩展侧只知道账号 id，
    //    不一定知道它在国内还是国际。早先默认 cn，国际账号必然 404。
    //
    // ⚠️ **落盘**成跨区唯一的当前账号（`<vault>/.active-account.json`）。
    //    纯内存态时每次 VS Code 重载都回到默认账号，用户会以为切换没生效
    //    （bbb2b 在 issue #1 补充里明确提了这一点）。
    if (p === '/accounts/select' && req.method === 'POST') {
      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch {
        return send(res, 400, { error: { message: 'invalid JSON body' } });
      }
      const id = typeof body.id === 'string' ? body.id.trim() : '';
      let region = body.region === 'global' ? 'global' : (body.region === 'cn' ? 'cn' : null);
      if (!region) {
        region = (id ? await regionOfAccountId(id) : null) || 'cn';
      }

      if (id === '') {
        stores[region].setRotatedAccount(undefined);
        setActiveSelection(null);
        const list = await listAccounts(region).catch(() => []);
        const cur = await pickCurrentAccount(region, list).catch(() => null);
        log('已恢复默认账号（清除跨区当前账号）');
        return send(res, 200, {
          ok: true,
          region,
          current: cur ? { id: cur.id, name: cur.accountName } : null,
          active: activeSelection(),
        });
      }

      const list = await listAccounts(region).catch(() => []);
      const hit = list.find((a) => a.id === id);
      if (!hit) return send(res, 404, { error: { message: `account ${id} not found` } });

      stores[region].setRotatedAccount(id);
      // 跨区唯一真源：UI 的「切换账号」和 /credits（不带 id）都跟它走
      setActiveSelection({ id, region });
      clearCreditsCache(id, region);
      log(`已切换到账号「${hit.accountName}」（${region}，已落盘）`);
      return send(res, 200, {
        ok: true,
        region,
        current: { id: hit.id, name: hit.accountName },
        active: activeSelection(),
      });
    }

    // ── OAuth 登录（无需 WorkBuddy 桌面客户端）────────────────────────────
    // POST /auth/start  { region?, base? }  → { loginId, verificationUri, expiresIn }
    // POST /auth/poll   { loginId, region? } → { done, account? | error?, pending?, hint? }
    if (p === '/auth/start' && req.method === 'POST') {
      let body = {};
      try {
        const raw = await readBody(req);
        if (raw.trim()) body = JSON.parse(raw);
      } catch { /* 允许空 body */ }
      const region = body.region === 'global' ? 'global' : 'cn';
      try {
        const started = await oauthStart(region, body.base);
        log(`OAuth 已发起（${region}），等待浏览器登录`);
        return send(res, 200, { ok: true, region, ...started });
      } catch (e) {
        log('✗ OAuth 发起失败：', e?.message || e);
        return send(res, 500, { error: { message: String(e?.message || e) } });
      }
    }

    if (p === '/auth/poll' && req.method === 'POST') {
      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch {
        return send(res, 400, { error: { message: 'invalid JSON body' } });
      }
      const region = body.region === 'global' ? 'global' : 'cn';
      const loginId = typeof body.loginId === 'string' ? body.loginId : '';
      if (!loginId) return send(res, 400, { error: { message: 'missing loginId' } });
      try {
        const r = await oauthPoll(loginId, region);
        return send(res, 200, r);
      } catch (e) {
        return send(res, 500, { error: { message: String(e?.message || e) } });
      }
    }

    // 模型列表（客户端启动时会探测）
    //   ?perAccount=1 → 按账号展开：同一模型 × 每个账号各一条，id 形如 @<accountId>|<model>
    //   ?all=1        → 合并 cn + global（issue #1：国际账号的模型也要出现在下拉框）
    if ((p === '/v1/models' || p === '/models') && req.method === 'GET') {
      const all = wantsAllRegions(u);
      const regions = all ? REGIONS : [(explicitRegion(u) || 'cn')];
      const region = all ? 'all' : regions[0];

      // 目录是 listen 之后才异步拉的。客户端可能在 READY 后几毫秒就来问，
      // 这时先等目录（最多 6 秒），别把兜底表发出去。
      for (const r of regions) {
        if (!modelState[r]?.catalog) {
          await Promise.race([
            ensureCatalog(r),
            new Promise((res2) => setTimeout(res2, 6000)),
          ]);
        }
      }

      // 合并各区域的模型列表（按 id 去重，保留第一个）
      let base;
      if (all) {
        const merged = [];
        const seenIds = new Set();
        for (const r of regions) {
          const st = modelState[r];
          if (!st?.catalog) continue;
          for (const m of modelList(r).data) {
            if (seenIds.has(m.id)) continue;   // cn / global 的模型 id 基本不重叠，这里只做防御
            seenIds.add(m.id);
            merged.push(m);
          }
        }
        base = { object: 'list', data: merged };
      } else {
        base = modelList(region);
      }

      if (u.searchParams.get('perAccount') !== '1') return send(res, 200, base);

      // 收集各区域的账号（合并模式要全部）
      const acctEntries = [];
      for (const r of regions) {
        let list = [];
        try { list = await listAccounts(r); } catch { /* ignore */ }
        const cur = await pickCurrentAccount(r, list).catch(() => null);
        for (const a of list) acctEntries.push({ acct: a, region: r, isCurrent: a.id === cur?.id });
      }

      // ⚠️ 以前这里是 `if (accts.length <= 1)` 走一条「不展开」的捷径，
      //    直接把裸模型 id（如 `hy4std`）返回。后果很严重：
      //
      //    · 冷启动时 listAccounts() 可能还没扫完 vault → 慢一拍拿到 0 或 1 个账号
      //      → 返回裸 id → 扩展侧 parseAccountModelId() 匹配不上
      //      → 所有账号的模型 **混成一个组**（用户 2026-11-22 报的截图）
      //    · 而且 `/v1/models` 的结果会被 VS Code 缓存（chat.cachedLanguageModels.v2），
      //      一旦缓存了裸模型，要等下一次刷新才会变成分组形态
      //    · 更糟的是它返回了 account_id/account_name 却没有把 id 编码成
      //      `@<id>|<model>`，元数据自相矛盾
      //
      //    现在：只要有账号就一律展开成带前缀的 id。单账号时前缀是冗余的，
      //    但「id 形态始终一致」远比省几个字节重要 —— 扩展侧、缓存、状态栏跟随
      //    全都依赖这个约定。
      //
      //    issue #1 补充：**合并模式下尤其不能走捷径**。两个区各只有 1 个账号是
      //    很常见的情况，如果返回裸 id，客户端根本没法判断该发到哪个区域。
      if (!acctEntries.length) {
        // 真的一个账号都没有：别返回裸模型（会让下拉框出现点下去就报错的项），
        // 给空列表，让扩展侧走「请先登录」的引导。
        return send(res, 200, { ...base, data: [], accounts: [], ...(all ? { regions } : {}) });
      }

      const data = [];
      // 每个区域的模型目录只算一次（modelList 内部会做不少 map，别在账号循环里重复调）
      const modelsByRegion = new Map();
      for (const r of regions) modelsByRegion.set(r, modelList(r).data);

      for (const { acct: a, region: aRegion, isCurrent } of acctEntries) {
        // 该账号所属区域的模型目录（合并模式下不能用 base.data，那是并集）
        const regionModels = modelsByRegion.get(aRegion) || [];
        for (const m of regionModels) {
          data.push({
            ...m,
            // 带区域前缀：同 uin 在国内/国际站会算出相同 accountId，
            // 不带区域就会产出重复 id（详见 ACCOUNT_MODEL_RE 上方注释）
            id: encodeAccountModel(a.id, m.id, aRegion),
            base_id: m.id,
            // base_name = 不带账号后缀的干净模型名。
            // 客户端按账号分组时必须用它，否则会出现「模型 · 账号 · 账号」双写。
            base_name: m.name,
            name: `${m.name} · ${a.accountName}`,
            account_id: a.id,
            account_name: a.accountName,
            account_region: aRegion,
            account_current: isCurrent,
          });
        }
      }
      return send(res, 200, {
        ...base,
        data,
        ...(all ? { regions } : {}),
        accounts: acctEntries.map(({ acct: a, region: aRegion, isCurrent }) => ({
          id: a.id,
          name: a.accountName,
          region: aRegion,
          source: a.source,
          current: isCurrent,
        })),
      });
    }

    // 手动重跑模型可用性探测
    if (p === '/refresh-models' && req.method === 'POST') {
      const region = u.searchParams.get('region') === 'global' ? 'global' : 'cn';
      await ensureCatalog(region, { force: true });
      await verifyModels(region);
      const st = modelState[region] ?? modelState.cn;
      return send(res, 200, {
        ok: true,
        region,
        catalog: st.ids ? st.ids.size : 0,
        verified: st.verified ? st.verified.size : 0,
        usable: st.verified ? [...st.verified] : [],
      });
    }

    // 对话
    if (p === '/v1/chat/completions' || p === '/chat/completions') {
      if (req.method !== 'POST') return send(res, 405, { error: { message: 'method not allowed' } });

      let body;
      try { body = JSON.parse(await readBody(req)); }
      catch { return send(res, 400, { error: { message: 'invalid JSON body' } }); }

      const wantStream = body.stream === true;
      // ⚠️ 区域判定优先级（issue #1）：
      //   ⓪ 模型 id 带 `@<region>:<accountId>|` 前缀 → 直接用那个区域
      //      （同 uin 两区同 id，只有前缀里的区域是可靠的）
      //   ① 旧形态 `@<accountId>|` 前缀 → 按那个账号实际所属的区域反查
      //   ② 显式 __region
      //   ③ 默认 cn
      let region = body.__region === 'global' ? 'global' : 'cn';
      {
        const parsed = parseAccountModel(body.model);
        if (parsed?.region) {
          if (parsed.region !== region) {
            log(`按模型前缀区域路由到 ${parsed.region}（账号 ${parsed.accountId}）`);
          }
          region = parsed.region;
        } else if (parsed?.accountId) {
          const realRegion = await regionOfAccountId(parsed.accountId).catch(() => null);
          if (realRegion && realRegion !== region) {
            log(`按账号前缀路由到 ${realRegion}（账号 ${parsed.accountId}）`);
            region = realRegion;
          }
        }
      }
      delete body.__region;
      // 扩展侧「思考模式 = 停用」时带这个内部标记，意思是「别套默认档」。
      // 必须在这里删掉，绝不能发给上游（那是未知字段，可能触发 11128）。
      const disableReasoning = body.__disable_reasoning === true;
      delete body.__disable_reasoning;

      // ── 请求画像（诊断「积分消耗变快」用）──────────────────────────────
      // 不改变任何行为，只把「这次到底发了多少东西」记下来。
      // 积分按 token 计费，而 client 侧看不到真实 token 数 —— 只能在这里观测：
      //   · msg     消息条数（agent 模式会随工具轮次增长）
      //   · chars   messages 的 JSON 字符数（≈ prompt token × 3~4）
      //   · tools   工具定义数量（每轮都重发，是隐形大头）
      //   · maxOut  max_tokens 上限（输出 token 按这个天花板计费的风险）
      try {
        const msgs = Array.isArray(body.messages) ? body.messages : [];
        const msgChars = JSON.stringify(msgs).length;
        const toolChars = body.tools ? JSON.stringify(body.tools).length : 0;
        const hasReasoning = msgs.some((m) => typeof m.content === 'string' && m.content.includes('reasoning'));
        // 系统提示词的「语言」决定模型用什么语言思考（2026-12-11 实测：
        // 同样的用户消息，加一句中文 system 后中文思考占比从 7% 升到 20%）。
        // 所以记一条：有没有 system、开头是什么语言。
        const sys = msgs.find((m) => m.role === 'system');
        let sysInfo = '无';
        if (sys) {
          const t = typeof sys.content === 'string'
            ? sys.content
            : (Array.isArray(sys.content) ? sys.content.map((p) => p?.text ?? '').join('') : '');
          let cjk = 0;
          for (const ch of t) if (ch.codePointAt(0) >= 0x2e80) cjk++;
          const ratio = t.length ? cjk / t.length : 0;
          // 顺便记下 system 是不是被清空过（长度 0 但存在 = 转换环节丢了内容）
          sysInfo = t.length
            ? `有(${t.length}字符,${ratio > 0.3 ? '中文' : ratio > 0.05 ? '中英混杂' : '英文'})`
            : '有(空内容⚠)';
        }
        log(
          `请求画像 model=${body.model} msg=${msgs.length} ` +
          `chars=${msgChars} tools=${body.tools?.length ?? 0}(${toolChars}字符) ` +
          `maxOut=${body.max_tokens ?? '(未设)'} stream=${wantStream} ` +
          `system=${sysInfo}` +
          (hasReasoning ? ' [正文含reasoning字样]' : '')
        );
      } catch { /* 诊断失败不影响请求 */ }

      const t0 = Date.now();
      const up = await callUpstream(body, region, true, { disableReasoning });
      if (!up.ok) {
        const txt = await up.text();
        // 多账号全挂时 wbLeadKind 是「用户该先处理哪个」的那个原因；
        // 单账号 / 没汇总时它就是 wbKind。
        const kind = up.wbLeadKind || up.wbKind || '';
        const friendly = KIND_MESSAGE[kind];
        // 分类为「凭据已死」时统一报 401，扩展那边才会给出「重新登录」的指引
        const status = DEAD_KINDS.has(kind) ? 401 : up.status;
        log(`✗ 上游 ${up.status}${kind ? ` [${kind}]` : ''} ${((Date.now() - t0) / 1000).toFixed(1)}s — ${txt.slice(0, 200)}`);
        // 多账号全挂时，把每个账号的结局一并带出去 ——
        // 「积分用尽」和「账号被限制」修法完全不同，不能只报一句笼统的失败。
        const tried = Array.isArray(up.wbTried) && up.wbTried.length ? up.wbTried : null;
        const tailMsg = tried && tried.length > 1
          ? '\n' + tried.map((t) => `${t.name}：${KIND_MESSAGE[t.kind] || t.kind}`).join('；')
          : '';
        return send(res, status, {
          error: {
            message: (friendly ? `${friendly}（HTTP ${up.status}）` : `WorkBuddy upstream ${up.status}`) + tailMsg,
            type: kind || 'upstream_error',
            detail: txt.slice(0, 2000),
            ...(tried ? { tried } : {}),
          },
        });
      }

      if (wantStream) {
        // 透传 SSE（上游格式已是标准 OpenAI chunk）
        //
        // 若本来要用 A、结果切到了 B，用响应头告知扩展，让它弹个通知。
        // ⚠️ 用 header 而不是往 SSE 里塞字段：塞字段要改 stream 解析，
        //    而且 OpenAI 客户端会看到不认识的 chunk 键（有些会直接报错）。
        const headers = {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          'connection': 'keep-alive',
          'access-control-allow-origin': '*',
          ...failoverHeaders(up),
        };
        res.writeHead(200, headers);
        const reader = up.body.getReader();
        let n = 0;
        // 从流里抠出 usage（上游在最后一个 chunk 里给，需要 stream_options.include_usage）
        let usage = null;
        let tail = '';
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            const buf = Buffer.from(value);
            res.write(buf);
            n++;
            // 只保留尾部一小段用于找 usage，避免把整个流缓存下来
            tail += buf.toString('utf8');
            if (tail.length > 8192) tail = tail.slice(-8192);
            const m = /"usage"\s*:\s*(\{[^}]*\})/.exec(tail);
            if (m) {
              try { usage = JSON.parse(m[1]); } catch { /* 跨 chunk 截断，等下一段 */ }
            }
          }
        } catch (e) {
          log('流中断：', whyFetchFailed(e));
        }
        res.end();
        const secs = ((Date.now() - t0) / 1000).toFixed(1);
        if (usage) {
          log(
            `✓ 流式 ${body.model} ${n} chunk ${secs}s — ` +
            `prompt=${usage.prompt_tokens ?? '?'} completion=${usage.completion_tokens ?? '?'} ` +
            `total=${usage.total_tokens ?? '?'}` +
            (usage.prompt_tokens_details?.cached_tokens != null
              ? ` cached=${usage.prompt_tokens_details.cached_tokens}`
              : '')
          );
        } else {
          log(`✓ 流式 ${body.model} ${n} chunk ${secs}s — (上游未返回 usage)`);
        }
        return;
      }

      // 非流式：聚合成一个 JSON
      const agg = await aggregate(up);
      agg.model = agg.model || body.model;
      send(res, 200, agg, failoverHeaders(up));
      log(`✓ 非流式 ${body.model} ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      return;
    }

    return send(res, 404, { error: { message: `unknown path ${p}` } });
  } catch (e) {
    log('✗ 异常：', e?.stack || e);
    if (!res.headersSent) return send(res, 500, { error: { message: String(e?.message || e) } });
    res.end();
  }
});

// ── 离线自检：账号池净化 ───────────────────────────────────────────────────
// 不读凭据、不联网，只验证 sanitizeAccounts / isPhantomAccount 的判定。
//   node proxy/workbuddy-proxy.mjs --selftest
// 放在 listen 之前，--selftest 时直接退出，不会起服务。
if (argv.includes('--selftest')) {
  let pass = 0;
  let fail = 0;
  const eq = (label, actual, expected) => {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    const ok = a === e;
    console.log(`  ${ok ? '✓' : '✗'} ${label}${ok ? '' : `\n      实际 ${a}\n      期望 ${e}`}`);
    ok ? pass++ : fail++;
  };

  console.log('=== 1. 幽灵 id 必须被剔除 ===');
  eq('stable="unknown" 的 id', isPhantomAccount({ id: '93a0405ec2b2562ad1029675', accountName: '' }), true);
  eq('stable="" 的 id', isPhantomAccount({ id: 'e44e62b3dcc4513e9130fab5', accountName: 'klx' }), true);

  console.log('\n=== 2. 正常账号必须保留 ===');
  eq('有名字有 id', isPhantomAccount({ id: 'ac797d1fcce701d3a90fb7a0', accountName: 'klx' }), false);
  eq('名字含空格', isPhantomAccount({ id: 'ac797d1fcce701d3a90fb7a0', accountName: ' klx ' }), false);
  eq('★ 无名字但有正常 id（企业号/刚登录）', isPhantomAccount({ id: 'ac797d1fcce701d3a90fb7a0', accountName: '' }), false);
  eq('id 缺失', isPhantomAccount({ accountName: 'klx' }), true);
  eq('id 为空串', isPhantomAccount({ id: '', accountName: 'klx' }), true);
  eq('null 条目', isPhantomAccount(null), true);

  console.log('\n=== 3. 同一账号两种 id 形态应合并 ===');
  {
    const input = [
      { id: 'a8705e9b5c045890702193d3', accountName: 'klx', tokenExpiresAtMs: 100 },
      { id: 'ac797d1fcce701d3a90fb7a0', accountName: 'klx', tokenExpiresAtMs: 200 },
    ];
    const out = sanitizeAccounts(input);
    eq('合并后剩 1 条', out.length, 1);
    eq('保留凭据更新的那条', out[0].id, 'ac797d1fcce701d3a90fb7a0');
  }

  console.log('\n=== 4. 不同账号不能被误合并 ===');
  {
    const input = [
      { id: 'a8705e9b5c045890702193d3', accountName: 'klx' },
      { id: 'ac797d1fcce701d3a90fb7a0', accountName: '大王' },
    ];
    eq('两条都保留', sanitizeAccounts(input).length, 2);
  }

  console.log('\n=== 5. 完整场景：一真一幽灵（Linux 实测形态）===');
  {
    const input = [
      { id: 'ac797d1fcce701d3a90fb7a0', accountName: 'klx', tokenExpiresAtMs: 999 },
      { id: 'e44e62b3dcc4513e9130fab5', accountName: '', tokenExpiresAtMs: 0 },
    ];
    const out = sanitizeAccounts(input);
    eq('只剩真实账号', out.length, 1);
    eq('留下的是 klx', out[0].accountName, 'klx');
  }

  console.log('\n=== 6. 空输入 / 异常输入 ===');
  eq('空数组', sanitizeAccounts([]).length, 0);
  eq('非数组', sanitizeAccounts(null).length, 0);
  eq('全是幽灵', sanitizeAccounts([{ id: '93a0405ec2b2562ad1029675' }]).length, 0);

  console.log('\n=== 7. 无名字的真实账号不能被删（防误伤）===');
  {
    const input = [
      { id: 'ac797d1fcce701d3a90fb7a0', accountName: '' },
      { id: 'b1234567890abcdef1234567', accountName: '' },
    ];
    eq('两条无名真账号都保留', sanitizeAccounts(input).length, 2);
  }

  console.log('\n=== 8. 刷新去重表的存在性 ===');
  // 并发刷新去重是「一次性 refreshToken」的唯一防线。
  // 这里只能验证结构存在，真正的并发行为要跑 E2E（见 proxy/tests）。
  eq('refreshInflight 是 Map', refreshInflight instanceof Map, true);
  eq('resolveInflight 是 Map', resolveInflight instanceof Map, true);
  eq('初始为空', refreshInflight.size === 0 && resolveInflight.size === 0, true);

  console.log(`\n========== 通过 ${pass} / 失败 ${fail} ==========`);
  process.exit(fail ? 1 : 0);
}


server.listen(PORT, '127.0.0.1', async () => {
  const actualPort = server.address().port;

  // ⚠️ WB_PROXY_READY 是扩展解析端口的约定格式，改动需同步 extension.js。
  //
  // ⚠️ 但**不能在打印 READY 之后再预热账号池**：扩展收到 READY 会立刻
  //    去拉 /v1/models?perAccount=1，那时账号池还是空的，会返回裸模型 id
  //    → VS Code 把不同账号的模型混成一个组并写进 chat.cachedLanguageModels.v2
  //    （用户 2026-11-22 报的截图就是这个问题）。
  //
  //    所以先把账号池和模型目录都准备好，再宣告 READY。代价是扩展多等
  //    几百毫秒，换来的是第一眼看到的分组就是对的。

  // 先把旧 vault 里缺失的账号补进来，否则账号数会比实际少。
  // 必须在 getCred() 之前：扩展 vault 为空、旧 vault 有账号时也要能补上。
  for (const r of ['cn', 'global']) {
    try {
      const r2 = importLegacyAccounts(r);
      if (r2.imported.length) console.log(`  导入   : ${r2.imported.join(' / ')}（来自旧 vault）`);
    } catch (e) {
      console.log(`  ⚠ 导入旧 vault 账号失败（${r}）：${e?.message || e}`);
    }
  }

  // 预热账号池（/v1/models?perAccount=1 依赖它，不能等到请求时才填）
  //
  // ⚠️ 必须**两个区都预热**：只预热 cn 时，global 池在 READY 后仍是冷的，
  //    扩展第一次拉 /v1/models?perAccount=1 会拿到「只有国内账号」的列表
  //    → 国际分组第一屏是空的（要等下一次刷新才出现）。
  let prewarmOk = false;
  let prewarmTotal = 0;
  for (const r of ['cn', 'global']) {
    try {
      const accts = await listAccounts(r);
      prewarmTotal += accts.length;
      if (accts.length > 0) prewarmOk = true;
      if (accts.length > 1) {
        console.log(`  账号池 : [${r}] ${accts.length} 个账号已就绪`);
      }
    } catch (e) {
      console.log(`  ⚠ 预热账号池失败（${r}）：${e?.message || e}`);
    }
  }
  if (prewarmTotal > 1) {
    console.log(`  账号池 : 共 ${prewarmTotal} 个账号（${REGIONS.join(' + ')}）`);
  }

  // 预热模型目录（同理：客户端 READY 后可能几毫秒就来问）
  for (const r of ['cn', 'global']) {
    try {
      await Promise.race([
        ensureCatalog(r),
        new Promise((res) => setTimeout(res, 8000)),
      ]);
    } catch (e) {
      console.log(`  ⚠ 预热模型目录失败（${r}）：${e?.message || e}`);
    }
  }

  // 到这里 /v1/models?perAccount=1 已经能给出正确的「每账号一组」形态了
  console.log(`WB_PROXY_READY port=${actualPort}`);

  console.log('─'.repeat(60));
  console.log(`WorkBuddy 代理已启动  http://127.0.0.1:${actualPort}`);
  console.log(`  模块   : ${path.basename(hbPath)}`);
  console.log(`  鉴权   : ${AUTH_TOKEN ? '已启用（进程内随机 token）' : '未启用（手动启动模式）'}`);
  console.log(`  数据   : ${PRIVATE_DSH_HOME || REAL_DSH_HOME}${PRIVATE_DSH_HOME ? '（扩展私有）' : ''}`);
  console.log(`  端点   : POST /v1/chat/completions`);
  console.log(`  模型   : GET /v1/models`);
  console.log(`  健康   : GET /health`);

  try {
    const cred = await getCred('cn');
    // 区域以凭据里的 domain 为准（国内账号的 domain 是 www.codebuddy.cn）
    const region = isGlobalDomain(cred.domain) ? 'global' : 'cn';
    console.log(`  账号   : ${cred.domain || '?'}（token 长度 ${String(cred.accessToken).length}，区域 ${region}）`);
    const accts = await listAccounts('cn').catch(() => []);
    if (accts.length > 1) {
      const cur = await pickCurrentAccount('cn', accts).catch(() => null);
      console.log(`  账号池 : ${accts.length} 个 → ${accts.map((a) => a.accountName).join(' / ')}`);
      console.log(`  当前   : ${cur?.accountName || '?'}（模型列表按账号分组，选带账号名的模型即锁定该账号）`);
    }
    await ensureCatalog(region);   // 拉目录（权威清单）
    await verifyModels(region);    // 探测哪些真能用
  } catch (e) {
    console.log(`  ⚠ 还没有可用的 WorkBuddy 账号`);
    console.log(`    在 VS Code 命令面板执行「WorkBuddy: 登录账号」即可`);
    console.log(`    （内部原因：${String(e?.message || e).split('\n')[0].slice(0, 160)}）`);
  }
  console.log('─'.repeat(60));
});
