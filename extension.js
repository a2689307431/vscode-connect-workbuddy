'use strict';

/**
 * WorkBuddy for Copilot Chat
 *
 * 通过 VS Code 的 languageModelChatProviders API，把本地 WorkBuddy 代理
 * (http://127.0.0.1:8799/v1) 暴露的模型注入到 Copilot Chat 的模型下拉框里。
 *
 * 模型清单从代理的 GET /v1/models 动态读取 —— 不硬编码。
 */

const vscode = require('vscode');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');
const { spawn, execFileSync } = require('node:child_process');

const SECTION = 'connect-workbuddy';
const VENDOR = 'workbuddy';

const DEFAULT_PROXY_URL = 'http://127.0.0.1:8799/v1';

// ── 自动更新 ──────────────────────────────────────────────────────
// 这个扩展不上 Marketplace（会被下架，见 README），只发 GitHub Release。
// 所以没有商店的自动更新，只能自己做：查 Release → 下载 vsix → 装。
//
// 边界（做不到的事，别指望）：
//   · 不能静默安装 —— 调 installExtension 会走 VS Code 的安装流程
//   · 装完必须重载窗口才生效（扩展代码已在内存里，替换文件不影响运行中的实例）
//   · 只有「我自己拉起的仓库」可信；不接受任意 URL（见下 releaseRepo）
const RELEASE_REPO = 'a2689307431/vscode-connect-workbuddy';
const UPDATE_LAST_CHECK_KEY = 'updateLastCheck';
const UPDATE_SKIP_KEY = 'updateSkippedVersion';
// 每天最多查一次，避免打开窗口就发请求
const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

// activate() 里赋值的扩展上下文（checkForUpdates 需要读写 globalState）
let extensionContext = null;
// 最近一次查更新失败的原因（用于给用户更准的提示，而不是一句「网络问题」）
let lastUpdateError = '';
// 已知的新版本号；非空时状态栏会加个提示
let pendingUpdateVersion = null;

let output;
function log(...args) {
  if (!output) return;
  const cfg = vscode.workspace.getConfiguration(SECTION);
  if (cfg.get('debug') !== true) return;
  output.appendLine('[' + new Date().toTimeString().slice(0, 8) + '] ' + args.map(String).join(' '));
}

/**
 * 更新路径专用日志：**无条件落盘**到 %TEMP%/workbuddy-update.log
 *
 * 为什么不复用 log()：
 *   log() 受 `debug` 设置门控（默认一条不打印），而且 OutputChannel 的内容
 *   **不落盘** —— 用户报「检查更新失败」时，远程完全拿不到证据。
 *   更新出问题几乎必然跟网络环境有关，必须先把现场留住。
 */
function ulog(...args) {
  const line = new Date().toISOString() + ' ' + args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
  try {
    fs.appendFileSync(path.join(os.tmpdir(), 'workbuddy-update.log'), line + '\n');
  } catch {
    /* 落盘失败不能影响主流程 */
  }
  log(line);
}

// ── 代理进程管理（跟着 VS Code 生死）───────────────────────────────
// 抄 dsh-connect-workbuddy 的 loopback shim 三个要点：
//   1. 随机端口（listen(0)），不用固定的 8799
//   2. 仅绑 127.0.0.1
//   3. 进程内随机 Bearer token，防本机其它程序白嫖积分
// 区别只在于：shim 活在 DSH 进程里，这里是一个独立子进程，
// 由 VS Code 扩展负责拉起和关闭。
const proxyState = {
  url: '',      // 运行时确定，如 http://127.0.0.1:54321/v1
  token: '',    // spawn 时随机生成；复用外部代理时为空
  child: null,  // 只有自己拉起的才非空 → deactivate 时只杀自己的
};

function getProxyUrl() {
  if (proxyState.url) return proxyState.url;
  const cfg = vscode.workspace.getConfiguration(SECTION);
  return String(cfg.get('proxyUrl') || '').trim().replace(/\/+$/, '') || DEFAULT_PROXY_URL;
}

function getApiKey() {
  if (proxyState.token) return proxyState.token;
  const cfg = vscode.workspace.getConfiguration(SECTION);
  return String(cfg.get('apiKey') || 'workbuddy-local-proxy');
}

function findProxyScript(extensionPath) {
  const candidates = [
    process.env.WB_PROXY_SCRIPT || '',
    // 随扩展打包的那份（正式分发路径）
    path.join(extensionPath, 'proxy', 'workbuddy-proxy.mjs'),
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c;
    } catch { /* ignore */ }
  }
  return '';
}

// 代理和上游模块都用到了这两个特性，低于这个版本会在 import 阶段就崩：
//   · 内置 fetch            → Node 18.0
//   · AbortSignal.timeout() → Node 17.3
// Ubuntu 22.04 自带的 node 是 12、Debian 11 是 12、macOS 上 nvm 可能装着很老的版本，
// 所以**必须逐版本校验**，不能「找到 node 就用」。
const MIN_NODE_MAJOR = 18;

/** 取一个 node 可执行文件的主版本号；拿不到就返回 0。 */
function nodeMajorVersion(cmd, env) {
  try {
    const out = execFileSync(cmd, ['-v'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 3000,
      env: env ? { ...process.env, ...env } : process.env,
    });
    const m = /v(\d+)\./.exec(String(out));
    return m ? Number(m[1]) : 0;
  } catch {
    return 0;
  }
}

function resolveNodeBinary() {
  const cfg = vscode.workspace.getConfiguration(SECTION);
  const custom = String(cfg.get('nodePath') || '').trim();
  const tried = [];

  // ① 用户显式指定的路径 —— 版本不够也照用（用户可能比探测更清楚），
  //    但**跑不起来**的路径不能照用：那等于保证启动失败。
  if (custom && fs.existsSync(custom)) {
    const major = nodeMajorVersion(custom);
    // ⚠️ major === 0 表示「-v 执行失败」，不是「版本是 0」。
    //    早先只判 `major && major < MIN` —— 0 被短路跳过 → 静默返回这个
    //    根本跑不起来的路径，代理在 import 阶段崩，而报错信息只会说
    //    「模块找不到」，完全指不到「你配的 nodePath 是坏的」。
    //    macOS 上指向 wrapper 脚本、nvm/fnm 的坏 shim 都会触发。
    if (major === 0) {
      log(`⚠ 设置的 nodePath（${custom}）无法执行 \`-v\`，忽略该设置并继续探测`);
      output?.appendLine(
        `⚠ connect-workbuddy.nodePath 指向的 Node（${custom}）无法执行（\`-v\` 失败）。` +
        `可能不是真正的 node 二进制（nvm/fnm shim、包装脚本），已忽略并继续自动探测。`
      );
    } else {
      if (major < MIN_NODE_MAJOR) {
        log(`⚠ 设置的 nodePath（${custom}）是 v${major}，低于要求的 v${MIN_NODE_MAJOR}，可能启动失败`);
        output?.appendLine(
          `⚠ connect-workbuddy.nodePath 指向 Node v${major}，本扩展需要 v${MIN_NODE_MAJOR}+。` +
          `请升级 Node，或清空该设置改用 VS Code 自带的 Electron。`
        );
      }
      return { cmd: custom, args: [], env: {} };
    }
  }

  // ② 常见安装位置（按平台）
  //
  // ⚠️ macOS 必须单独列：从 Dock/Spotlight 启动的 GUI 应用**不读 shell 的
  //    PATH**，继承到的是 launchd 那一份（通常只有 /usr/bin:/bin:/usr/sbin:/sbin）。
  //    而 Homebrew 装在 /opt/homebrew/bin（Apple Silicon）或 /usr/local/bin（Intel），
  //    nvm/fnm 装在 ~/.nvm 或 ~/Library/Application Support/fnm 下 ——
  //    所以下面第 ③ 步的 `which node` 在 macOS 上**大概率找不到**，必须有这条兜底。
  //    （Linux 上 GUI 一般也会走 ~/.profile，风险小，但没有统一保证，一并列出。）
  const home = process.env.HOME || process.env.USERPROFILE || '';
  const probe = [];
  if (process.platform === 'win32') {
    probe.push('C:/Program Files/nodejs/node.exe', 'C:/Program Files (x86)/nodejs/node.exe');
  } else if (process.platform === 'darwin') {
    probe.push(
      '/opt/homebrew/bin/node',   // Apple Silicon Homebrew
      '/usr/local/bin/node',      // Intel Homebrew / 官方 pkg 安装
      '/opt/local/bin/node',      // MacPorts
    );
    // nvm / fnm：装在用户目录下，只有真正有版本目录时才会命中
    if (home) {
      try {
        const nvmDir = path.join(home, '.nvm', 'versions', 'node');
        if (fs.existsSync(nvmDir)) {
          // 按版本号降序取最新的那个（nvm 目录名形如 v20.11.0）
          const vers = fs.readdirSync(nvmDir)
            .filter((n) => /^v\d+/.test(n))
            .sort((a, b) => {
              const pa = a.slice(1).split('.').map(Number);
              const pb = b.slice(1).split('.').map(Number);
              return (pb[0] - pa[0]) || (pb[1] - pa[1]) || (pb[2] - pa[2]);
            });
          for (const v of vers) probe.push(path.join(nvmDir, v, 'bin', 'node'));
        }
      } catch { /* 没有 nvm，正常 */ }
      probe.push(
        // fnm 的默认目录（别名目录总是指向当前默认版本）
        path.join(home, 'Library', 'Application Support', 'fnm', 'aliases', 'default', 'bin', 'node'),
        // 常见的手动安装
        path.join(home, '.local', 'bin', 'node'),
      );
    }
  } else {
    probe.push(
      '/usr/local/bin/node',
      '/usr/bin/node',
      '/usr/local/lib/nodejs/bin/node',
    );
    if (home) probe.push(path.join(home, '.local', 'bin', 'node'));
  }

  for (const p of probe) {
    if (!p || !fs.existsSync(p)) continue;
    const major = nodeMajorVersion(p);
    tried.push(p + ' → v' + (major || '?'));
    if (major >= MIN_NODE_MAJOR) return { cmd: p, args: [], env: {} };
  }

  // ③ 从 PATH 里找（Linux / macOS 主要靠这条）
  //
  // ⚠️ `which node` 在 macOS 上常常返回 **nvm/fnm 的 shim 脚本**而不是真正的
  //    二进制。shim 本身是个 shell 脚本，能跑 `-v`（因为里面有 exec），
  //    但它依赖 $NVM_DIR 等环境变量 —— 我们 spawn 时用的是 `{...process.env}`，
  //    在 GUI 启动的场景里这些变量并不存在，于是「探测时能用、真启动时崩」。
  //    处理：优先返回解析过 symlink 的真实路径；解析不出来就原样用（至少比没有强）。
  try {
    const which = process.platform === 'win32' ? 'where' : 'which';
    const out = execFileSync(which, ['node'], { encoding: 'utf8', windowsHide: true, timeout: 3000 });
    const cands = String(out).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    for (const first of cands) {
      if (!fs.existsSync(first)) continue;
      const major = nodeMajorVersion(first);
      tried.push(first + ' → v' + (major || '?'));
      if (major >= MIN_NODE_MAJOR) {
        // 尝试解析成真实二进制。realpathSync 失败（悬空链接）就退回原路径。
        let resolved = first;
        try {
          resolved = fs.realpathSync(first);
        } catch { /* 保持原路径 */ }
        // 只有解析后仍能执行才采用；否则说明是个依赖环境的 shim，原样返回
        if (resolved !== first && nodeMajorVersion(resolved) >= MIN_NODE_MAJOR) {
          return { cmd: resolved, args: [], env: {} };
        }
        return { cmd: first, args: [], env: {} };
      }
    }
  } catch { /* PATH 里没有 node（或没有 which），正常 */ }

  // ④ 兜底：VS Code 自带的 Electron 以 node 模式运行。
  //    它的 Node 版本跟着 VS Code 走，1.116 已经是很新的 Node，够用。
  if (tried.length) {
    log(`系统中找到的 node 版本都低于 v${MIN_NODE_MAJOR}：${tried.join('、')}，改用 VS Code 内置运行时`);
    output?.appendLine(
      `提示：系统中的 Node 版本偏低（${tried.join('、')}），已改用 VS Code 内置的运行时。`
    );
  }
  return { cmd: process.execPath, args: [], env: { ELECTRON_RUN_AS_NODE: '1' } };
}

async function probeHealth(url, timeoutMs = 1500) {
  try {
    const r = await fetch(url + '/health', { signal: AbortSignal.timeout(timeoutMs) });
    return r.ok;
  } catch {
    return false;
  }
}

/**
 * 保证有一个可用的代理。
 *   ① 配置里显式写了 proxyUrl  → 完全交给用户，不插手
 *   ② 8799 上已有手动启动的代理 → 复用（不杀）
 *   ③ 都没有 → 自己 spawn 一个随机端口的，记下 PID
 */
/**
 * 把旧的 `local.vscode-connect-workbuddy` 存储目录迁移到当前扩展 ID 下。
 *
 * 为什么需要：`globalStoragePath` = `<userDataDir>/globalStorage/<publisher>.<name>`。
 * 0.7.8 及以前的 publisher 是 `local`，改名后路径会变，老用户的 `vault/`（登录凭据）
 * 和 `dsh-home/`（设备盐）看起来会「凭空消失」，被迫重新登录。
 *
 * 规则：
 *   · 只在新目录**还没有**对应内容时才复制，绝不覆盖已有数据
 *   · 复制而非移动 —— 万一用户又装回旧版本，旧目录仍然可用
 *   · 只复制 vault/ 与 dsh-home/，不碰日志之类
 *   · 全程失败只记日志，不阻塞激活
 */
function migrateLegacyStorage(context) {
  const cur = context.globalStoragePath;
  if (!cur) return;

  const curId = path.basename(cur);
  // 只有「已经是新 ID」时才需要从旧 ID 拉数据
  const LEGACY_IDS = ['local.vscode-connect-workbuddy'];
  if (LEGACY_IDS.includes(curId)) return;

  const parent = path.dirname(cur);
  for (const oldId of LEGACY_IDS) {
    const from = path.join(parent, oldId);
    if (from === cur || !fs.existsSync(from)) continue;

    for (const sub of ['vault', 'dsh-home']) {
      const src = path.join(from, sub);
      const dst = path.join(cur, sub);
      if (!fs.existsSync(src)) continue;
      try {
        if (fs.existsSync(dst) && fs.readdirSync(dst).length) continue; // 已有数据，不覆盖
        // 迁移目标是凭据目录，父目录也要收紧（cpSync 会继承源权限，但新建的父目录不会）
        fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
        fs.cpSync(src, dst, { recursive: true });
        log(`已从旧目录迁移 ${sub}：${oldId} → ${curId}`);
      } catch (e) {
        log(`迁移 ${sub} 失败：`, e?.message || e);
      }
    }
  }
}

async function ensureProxy(context) {
  const cfg = vscode.workspace.getConfiguration(SECTION);
  const manual = String(cfg.get('proxyUrl') || '').trim().replace(/\/+$/, '');

  if (manual) {
    proxyState.url = manual;
    log('使用配置指定的代理：' + manual);
    return;
  }

  if (await probeHealth(DEFAULT_PROXY_URL)) {
    proxyState.url = DEFAULT_PROXY_URL;
    log('复用已在运行的手动代理（8799）');
    output.appendLine('复用已在运行的手动代理 ' + DEFAULT_PROXY_URL);
    return;
  }

  const script = findProxyScript(context.extensionPath);
  if (!script) {
    proxyState.url = DEFAULT_PROXY_URL;
    output.appendLine('⚠ 找不到 workbuddy-proxy.mjs，请手动启动代理');
    return;
  }

  const token = crypto.randomBytes(32).toString('base64url');
  const node = resolveNodeBinary();
  log('拉起代理：', node.cmd, script);

  // 凭据存储目录交给扩展管理 —— 这样不依赖 ~/.dsh，也不依赖 WorkBuddy 桌面端。
  // OAuth 登录拿到的账号会写到 globalStoragePath 下。
  //
  // ⚠️ globalStoragePath 的路径含 "<publisher>.<name>"，所以**改 publisher 会换目录**，
  //    老用户的账号看起来会「消失」。这里做一次性迁移（见 migrateLegacyStorage）。
  const vaultDir = path.join(context.globalStoragePath, 'vault');
  // 内嵌模块是 DSH 插件，会往 $DSH_HOME 写设备盐。这里把它指到扩展自己的目录，
  // 家目录一个文件都不新增；旧的 ~/.dsh 只作为「读取旧账号」的来源。
  const dshHome = path.join(context.globalStoragePath, 'dsh-home');
  const realDshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  try {
    migrateLegacyStorage(context);
  } catch (e) {
    log('迁移旧存储目录失败（不影响新账号登录）：', e?.message || e);
  }
  for (const d of [vaultDir, dshHome]) {
    try {
      // POSIX 上收紧到 0700：里面是凭据和设备盐
      //
      // ⚠️ `mkdirSync(mode)` **只在新建时生效**。如果目录已经存在（比如之前用
      //    umask 022 建的，权限是 0755），再调一次不会修正 —— 凭据就一直是
      //    其他用户可以读的。所以额外 chmod 一次。
      //    Windows 上 mode 被内核忽略，chmod 也可能抛，统一包 try/catch。
      fs.mkdirSync(d, { recursive: true, mode: 0o700 });
      if (process.platform !== 'win32') {
        try { fs.chmodSync(d, 0o700); } catch { /* 只读挂载等，忽略 */ }
      }
    } catch { /* ignore */ }
  }

  // ⚠️ stdin 必须是 'pipe' 而不是 'ignore'：
  //    代理在 Windows 上靠 stdin EOF 判断「父进程已退出」，'ignore' 时拿不到这个信号，
  //    代理会在 VS Code 崩溃后变成孤儿进程。POSIX 上另用 ppid 轮询，两种方式都留着。
  const child = spawn(node.cmd, [...node.args, script, '--port', '0'], {
    env: {
      ...process.env,
      WB_PROXY_TOKEN: token,
      WB_VAULT_DIR: vaultDir,
      WB_DSH_HOME: dshHome,
      WB_LEGACY_DSH_HOME: realDshHome,
      ...node.env,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  // 不往 stdin 写任何东西，只是保持管道打开
  try { child.stdin?.on('error', () => { /* EPIPE，进程已退出，忽略 */ }); } catch { /* ignore */ }
  proxyState.child = child;
  proxyState.token = token;

  // 记下 stderr 尾部：代理崩了（比如 node 版本太低）时要把原因带给用户，
  // 只报 "code=1" 完全没法排查。提到外层，是因为就绪后的退出监听也要用。
  const errTail = [];

  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('代理启动超时（15 秒）')), 15_000);
    let buf = '';
    child.stdout.on('data', (d) => {
      const s = d.toString();
      buf += s;
      for (const line of s.split('\n')) {
        if (line.trim()) output.appendLine('[proxy] ' + line.trimEnd());
      }
      const m = /WB_PROXY_READY port=(\d+)/.exec(buf);
      if (m) {
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    });
    child.stderr.on('data', (d) => {
      for (const line of d.toString().split('\n')) {
        if (!line.trim()) continue;
        output.appendLine('[proxy:err] ' + line.trimEnd());
        errTail.push(line.trim());
        if (errTail.length > 8) errTail.shift();
      }
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error('无法启动代理进程：' + (e?.message || e)));
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      const detail = errTail.length ? '\n' + errTail.join('\n') : '';
      reject(new Error('代理进程提前退出，code=' + code + detail));
    });
  });

  proxyState.url = `http://127.0.0.1:${port}/v1`;
  output.appendLine('代理已就绪 ' + proxyState.url);
  log('代理端口 ' + port);

  // 就绪之后再挂一个退出监听：代理在运行期崩掉（OOM、上游模块抛未捕获异常）
  // 时，各处的 fetch 只会报「fetch failed」，用户根本看不出是代理没了。
  // 这里显式说一句，并把 stderr 尾部带出来。
  child.on('exit', (code) => {
    if (proxyState.child !== child) return; // 已被主动关闭/替换
    proxyState.child = null;
    proxyState.url = '';
    const tail = errTail.slice(-4).join('\n');
    output.appendLine(`[proxy] 代理进程已退出（code=${code}）${tail ? '\n' + tail : ''}`);
    setStatusBar('error', '$(warning) WorkBuddy 代理已退出', '点这里重试');
    log('代理进程退出 code=' + code);
  });
}

// ── 账号 ──────────────────────────────────────────────────────────
function baseUrl() {
  const u = getProxyUrl();
  return u.endsWith('/v1') ? u.slice(0, -3) : u;
}

// ⚠️ 代理的账号池按区域分开（vault/cn、vault/global），`/accounts` 等接口的
// region 参数默认是 cn。早先这里所有调用都不传 region，结果**国际站账号
// 在钱包里完全不存在**（issue #1）。现在统一用 `?all=1` 合并两个区域。
const REGIONS = ['cn', 'global'];
const REGION_LABEL = { cn: '国内站', global: '国际站' };

function normRegion(r) {
  return r === 'global' ? 'global' : 'cn';
}

/**
 * 严格版：只认 cn / global，其它（含 undefined / ''）返回 ''。
 *
 * 和 `normRegion()` 的区别：那个是「兜底成 cn」，适合「一定要有个区域」的场景；
 * 这个是「没写就说没写」，适合读配置 —— 老配置里没有 `workbuddyRegion`
 * 字段，硬补成 cn 会让过滤逻辑误判。
 */
function normRegionOrEmpty(r) {
  return r === 'cn' || r === 'global' ? r : '';
}

/** 查剩余积分。不传 accountId 时用代理侧该区域的「当前账号」。 */
async function fetchCredits(accountId, force = false, region = 'cn') {
  const q = new URLSearchParams();
  if (accountId) q.set('id', accountId);
  if (force) q.set('force', '1');
  q.set('region', normRegion(region));
  const j = await proxyJson('/credits?' + q.toString(), { timeout: 20_000 });
  return { ...j, region: j?.region || normRegion(region) };
}

/**
 * 账号池：一次 `?all=1` 拿两个区域的账号，每条带自己的 `region`。
 *
 * ⚠️ 早先是并行发两次（cn + global）再合并。改成 all=1 的理由：
 *   · 少一次 HTTP 往返（账号池是钱包/切换账号的必经之路）
 *   · 两个区域的 `current` / `lastUsed` 由代理统一判定，不会出现
 *     「客户端拼出来的 isCurrent 有两个」这种矛盾状态
 *
 * 代理是旧版（不认 all=1）时，只会返回 cn 的账号 —— 行为与以前一致，
 * 不会报错，只是看不到国际账号。所以这里不需要探测代理版本。
 */
async function fetchPool({ withCredits = false } = {}) {
  const q = new URLSearchParams();
  q.set('all', '1');
  if (withCredits) q.set('credits', '1');
  const j = await proxyJson('/accounts?' + q.toString(), { timeout: withCredits ? 40_000 : 20_000 });
  const accounts = Array.isArray(j.accounts) ? j.accounts : [];
  // 老代理没有 region 字段 → 一律视为 cn
  return accounts.map((a) => ({ ...a, region: normRegion(a.region) }));
}

// ── 每日签到 ──────────────────────────────────────────────────────
// 逻辑放在代理里（和聊天共用同一份 token），这里只负责调用和展示。
async function fetchCheckinStatus(region = null) {
  // 不传区域 → 全区域（与账号池默认行为一致）。
  // 早先默认 'cn'，导致「查这个国际账号的签到状态」会拿到国内的结果。
  const qs = region ? '?region=' + normRegion(region) : '?all=1';
  return proxyJson('/checkin/status' + qs, { timeout: 40_000 });
}

/** 两个区域的签到状态并成 Map(id → 状态)；拿不到就是空 Map。 */
async function fetchCheckinMap() {
  const map = new Map();
  try {
    const j = await proxyJson('/checkin/status?all=1', { timeout: 40_000 });
    for (const a of j.accounts || []) map.set(a.id, a);
  } catch (e) {
    log('读取签到状态失败：' + (e?.message || e));
  }
  return map;
}

async function postCheckin(ids, region = 'cn') {
  const payload = Array.isArray(ids) && ids.length ? { ids } : {};
  if (region === 'global') payload.__region = 'global';
  const res = await fetch(baseUrl() + '/checkin', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + getApiKey() },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(90_000),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 404) {
      throw new Error(
        '当前代理不支持签到（可能是旧版或外部代理）。请清空 connect-workbuddy.proxyUrl 让扩展自己拉起代理，或升级外部代理。'
      );
    }
    throw new Error(j?.error?.message || `POST /checkin 返回 HTTP ${res.status}`);
  }
  return j;
}

let checkinRunning = false;

function localDayKey(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 跑一轮签到并汇报。silent = 不弹窗（自动签到用）。 */
async function performCheckin({ silent = false, ids = null, region = null } = {}) {
  if (checkinRunning) {
    if (!silent) vscode.window.showInformationMessage('WorkBuddy：正在签到中，请稍候');
    return null;
  }
  checkinRunning = true;
  try {
    return await doCheckin({ silent, ids, region });
  } finally {
    checkinRunning = false;
  }
}

async function doCheckin({ silent = false, ids = null, region = null } = {}) {
  // 不指定区域就两个区域都跑一遍（国际站账号以前根本签不到）
  const targets = region ? [normRegion(region)] : REGIONS;
  const settled = await Promise.allSettled(
    targets.map((r) => postCheckin(ids, r).then((j) => ({ region: r, j })))
  );

  const results = [];
  const errors = [];
  for (const s of settled) {
    if (s.status === 'rejected') { errors.push(s.reason); continue; }
    for (const x of Array.isArray(s.value.j.results) ? s.value.j.results : []) {
      results.push({ ...x, region: s.value.region });
    }
  }
  // 一个区域都没签成 → 把错误抛给上层
  if (!results.length && errors.length === targets.length) throw errors[0];

  const claimed = results.filter((r) => r.result === 'CLAIMED');
  const already = results.filter((r) => r.result === 'ALREADY');
  const failed = results.filter((r) => r.result !== 'CLAIMED' && r.result !== 'ALREADY');

  output.appendLine(
    `签到：成功 ${claimed.length}，已签 ${already.length}` + (failed.length ? `，失败 ${failed.length}` : '')
  );
  for (const r of results) {
    output.appendLine(`  ${r.name || r.id}: ${r.result}${r.credit ? ' +' + r.credit : ''} ${r.message || ''}`);
  }

  if (claimed.length) {
    await refreshCreditsStatus({ quiet: true, force: true });
    await refreshPoolSnapshot({ force: true });
  }

  if (!silent) {
    const detail = results.length
      ? results.map((r) => {
        const streak = r.status?.streakDays ? `（连续 ${r.status.streakDays} 天）` : '';
        return `${r.name || r.id}：${r.message || r.result}${streak}`;
      }).join('\n')
      : '还没有登录任何账号。';

    // 明细一律进输出面板 —— toast 只有一行，塞得下就只有「成功 N 个」这种摘要
    if (results.length) {
      output.appendLine('── 签到明细 ──');
      for (const line of detail.split('\n')) output.appendLine('  ' + line);
    }

    if (!results.length) {
      await vscode.window.showInformationMessage(
        'WorkBuddy：还没有登录账号，先执行「WorkBuddy: 登录账号」',
        { modal: true, detail }
      );
    } else if (failed.length && !claimed.length && !already.length) {
      // 全失败是异常，保留对话框引人注意，但明细走 toast 的按钮
      void vscode.window
        .showErrorMessage(
          `WorkBuddy：${failed.length} 个账号签到失败`,
          '查看详情',
          '显示日志'
        )
        .then((pick) => {
          if (pick === '查看详情') {
            void vscode.window.showInformationMessage(detail, { modal: true });
          } else if (pick === '显示日志') {
            output.show();
          }
        });
    } else {
      // 累加所有账号的签到收益 —— 早先只取 claimed[0].credit，
      // 4 个账号各 +100 时会显示「+100」，看着像总数，是误导。
      const totalGain = claimed.reduce((sum, r) => sum + (Number(r.credit) || 0), 0);
      const headline = claimed.length
        ? `WorkBuddy：签到成功 ${claimed.length} 个账号` +
          (totalGain > 0 ? `，+${totalGain} 积分` : '')
        : failed.length
          ? `WorkBuddy：${failed.length} 个账号签到失败`
          : 'WorkBuddy：今天已经签过了';
      // 非阻塞 toast —— 不挡住用户，明细点「详情」再看
      void vscode.window.showInformationMessage(headline, '详情').then((pick) => {
        if (pick === '详情') {
          void vscode.window.showInformationMessage(detail, { modal: true });
        }
      });
    }
  }
  return { claimed, already, failed, results };
}

const AUTO_CHECKIN_KEY = 'autoCheckinDay';

/**
 * 自动签到：每天最多一次，只在用户显式开启 `autoCheckin` 时执行。
 * 全部失败时不记日期，下次开窗口还会再试。
 */
async function maybeAutoCheckin(context) {
  const cfg = vscode.workspace.getConfiguration(SECTION);
  if (cfg.get('autoCheckin') !== true) return null;
  if ((await checkAccountCount()) <= 0) return null;

  const day = localDayKey();
  if (context.globalState.get(AUTO_CHECKIN_KEY) === day) {
    log('自动签到：今天已经跑过');
    return null;
  }

  // 服务端「今天」的分界在 0 点附近。太早跑可能把昨天当成今天，
  // 所以 02:00 前先不签，改成 02:05 再补一次（窗口一直开着也能补上）。
  const now = new Date();
  if (now.getHours() < 2) {
    const target = new Date(now);
    target.setHours(2, 5, 0, 0);
    const waitMs = Math.max(1000, target - now);
    const timer = setTimeout(() => {
      // ⚠️ 醒来后必须**重新进入**这个函数，不能带着等待前的 `day` 往下走：
      //    · 等到 02:05 时已经跨天，旧的 day 记进去会导致今天还能再签一次
      //    · 这期间用户可能关掉了 autoCheckin，也可能已经手动签过
      //    重入一次就自动重新读设置、重新算 day、重新判「今天是否已跑过」。
      maybeAutoCheckin(context).catch((e) => output.appendLine('自动签到异常：' + (e?.message || e)));
    }, waitMs);
    if (typeof timer.unref === 'function') timer.unref();
    context.subscriptions.push({ dispose: () => clearTimeout(timer) });
    output.appendLine(`自动签到：等到 02:05 再签（约 ${Math.round(waitMs / 60000)} 分钟后）`);
    return null;
  }

  // 等启动时的模型拉取/积分刷新忙完再发
  await new Promise((r) => setTimeout(r, 10_000));

  try {
    const out = await performCheckin({ silent: true });
    if (!out || !out.results.length) {
      output.appendLine('自动签到：没有可签到的账号');
      return out;
    }
    // 只有所有账号都确认过（成功或今日已签）才记日期；有失败就下次启动重试
    if (out.failed.length) {
      output.appendLine(`自动签到：${out.failed.length} 个账号失败，今天稍后启动会重试`);
      return out;
    }
    await context.globalState.update(AUTO_CHECKIN_KEY, day);
    if (out.claimed.length) {
      const names = out.claimed.map((r) => r.name || r.id).join('、');
      vscode.window.showInformationMessage(`WorkBuddy：已自动签到（${names}）`);
    }
    return out;
  } catch (e) {
    output.appendLine('自动签到失败：' + (e?.message || e));
    return null;
  }
}

// ── 状态栏积分 ────────────────────────────────────────────────────
// 状态栏跟随「你实际在用哪个账号」：
//   · 模型 id 形如 `@<accountId>|<model>`（代理 /v1/models?perAccount=1 生成）
//   · 换模型的下拉选择没有 API 事件，所以用 provideTokenCount 当探针
//     （见 provideTokenCount 注释），发请求时再确认一次
//   · 还没选过 / 没发过请求时，退回代理侧的「当前账号」
// 上游按账号串行查询，所以别太勤：定时刷新 5 分钟一次，
// 切账号 / 换模型 / 登录成功 / 手动刷新时立刻更新。
let statusBar = null;
let creditsTimer = null;
let creditsInFlight = null;
let creditsInFlightKey; // 上面那个请求是给 `区域:账号` 发的

// 状态栏正在跟踪的账号。null = 用代理侧该区域的「当前账号」
let trackedAccountId = null;
let trackedRegion = 'cn';

// 账号池快照：状态栏 tooltip 和钱包都用它，省得每次点开都重新问上游
let poolSnapshot = { at: 0, accounts: [], total: null, partial: false, error: null };
const POOL_TTL_MS = 60_000;

/** 解析 `@<region>:?<accountId>|<modelId>`；不是这个格式返回 null（裸模型名）。 */
const ACCOUNT_MODEL_RE = /^@(?:([a-z]+):)?([0-9A-Za-z_-]{6,64})\|(.+)$/;

/**
 * 同一形态，但只要求出现在字符串**末尾**（前面可以带 `workbuddy/<组名>/`）。
 * `state.vscdb` 的 `chat.currentLanguageModel.*` 存的是整串，用得上这个。
 */
const ACCOUNT_MODEL_SUFFIX_RE = /@(?:([a-z]+):)?([0-9A-Za-z_-]{6,64})\|(.+)$/;

/** 把正则 match 数组转成统一结构（区域合法性只在这里判断一次）。 */
function modelIdFromMatch(m) {
  if (!m) return null;
  // 区域只可能是 cn / global；其它值当作「没写区域」处理（旧代理的形态）
  const region = m[1] === 'cn' || m[1] === 'global' ? m[1] : null;
  return { region, accountId: m[2], model: m[3] };
}

function parseAccountModelId(id) {
  return modelIdFromMatch(ACCOUNT_MODEL_RE.exec(String(id || '')));
}

/**
 * 账号所在区域。
 * 优先用模型 id 前缀里的区域（同 uin 两区同 id 时，快照查到的那个不可靠）；
 * 其次查账号池快照；最后退回当前跟踪的区域。
 */
function regionOfAccount(accountId, hintRegion = null) {
  if (hintRegion === 'cn' || hintRegion === 'global') return hintRegion;
  const hits = poolSnapshot.accounts.filter((a) => a.id === accountId);
  if (hits.length === 1) return normRegion(hits[0].region);
  if (hits.length > 1) {
    // 同 id 跨区：快照无法区分，只能退回当前跟踪的区域（不要瞎猜另一个）
    return hits.some((a) => normRegion(a.region) === trackedRegion)
      ? trackedRegion
      : normRegion(hits[0].region);
  }
  return trackedRegion;
}

/**
 * 拉一遍账号池并缓存。失败保留旧快照（宁可显示略旧的总数，也不要忽然空白）。
 * `partial` = 有账号的积分没读到，此时 total 是下限。
 */
async function refreshPoolSnapshot({ force = false } = {}) {
  if (!force && poolSnapshot.accounts.length && Date.now() - poolSnapshot.at < POOL_TTL_MS) {
    return poolSnapshot;
  }
  try {
    const accounts = await fetchPool({ withCredits: true });
    const known = accounts.filter((a) => typeof a.credits === 'number' && Number.isFinite(a.credits));
    poolSnapshot = {
      at: Date.now(),
      accounts,
      total: known.length ? known.reduce((s, a) => s + a.credits, 0) : null,
      partial: known.length !== accounts.length,
      error: null,
    };
    // 只有国际站账号时，默认区域得跟着走，否则 /credits 永远 404
    if (!trackedAccountId && trackedRegion === 'cn') {
      const cn = accounts.filter((a) => a.region === 'cn').length;
      const gl = accounts.filter((a) => a.region === 'global').length;
      if (!cn && gl) trackedRegion = 'global';
    }
    log(`账号池：${accounts.length} 个账号，合计 ${poolSnapshot.total ?? '?'}`);
  } catch (e) {
    poolSnapshot = { ...poolSnapshot, error: String(e?.message || e) };
    log('账号池读取失败：' + (e?.message || e));
  }
  return poolSnapshot;
}

/** 刷新间隔（秒 → 毫秒），从设置读，最小 60 秒 */
function creditsRefreshMs() {
  const s = Number(vscode.workspace.getConfiguration(SECTION).get('creditsRefreshSeconds'));
  return (Number.isFinite(s) && s >= 60 ? s : 300) * 1000;
}

/** 1234.56 → "1,235"；1.2 → "1.2"。整数就省略小数。 */
function formatCredits(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return null;
  const rounded = Math.round(n * 100) / 100;
  return rounded.toLocaleString('en-US', {
    maximumFractionDigits: Number.isInteger(rounded) ? 0 : 2,
  });
}

/**
 * 状态栏里的账号名要短。
 * 手机号上游本来就会脱敏（如 `138****0000`，自身就短），昵称则截到 8 个字。
 */
function shortenAccountName(name) {
  const s = String(name || '').trim();
  if (!s) return '';
  return s.length > 10 ? s.slice(0, 9) + '…' : s;
}

/**
 * 有新版本时重绘状态栏。
 *
 * 幂等：先把上一次加的角标和提示剥掉，再重新加。
 * 否则每次积分刷新都会多叠一条分隔线。
 *
 * ⚠️ tooltip 可能是 MarkdownString，也可能是**纯字符串**
 *    （setStatusBar('error', …, '读不到积分：' + msg) 就是字符串）。
 *    早期只处理了 MarkdownString，结果「有新版本 + 积分读取失败」同时出现时，
 *    错误信息会被整条吞掉。
 */
const UPDATE_TIP_MARK = '$(arrow-up) **有新版本';

/** 把 tooltip 统一读成文本（MarkdownString 或 string 都行）。 */
function tooltipText(tip) {
  if (typeof tip === 'string') return tip;
  if (tip && typeof tip.value === 'string') return tip.value;
  return '';
}

function renderStatusBarForUpdate() {
  if (!statusBar) return;
  // ① 剥掉上一次的角标
  statusBar.text = String(statusBar.text || '').replace(/\s*\$\(arrow-up\)$/, '');
  // ② 剥掉上一次的提示（含前面的分隔线），保留原有内容
  let base = tooltipText(statusBar.tooltip);
  const at = base.indexOf(UPDATE_TIP_MARK);
  if (at >= 0) {
    const cut = base.lastIndexOf('---', at);
    base = (cut >= 0 ? base.slice(0, cut) : base.slice(0, at)).trimEnd();
  }
  if (!pendingUpdateVersion) {
    statusBar.tooltip = base ? new vscode.MarkdownString(base) : '';
    statusBar.show();
    return;
  }
  // ③ 重新加
  statusBar.text = `${statusBar.text} $(arrow-up)`;
  const tip = new vscode.MarkdownString(base);
  tip.appendMarkdown(`\n\n---\n\n${UPDATE_TIP_MARK} ${pendingUpdateVersion}** · 点钱包 → 检查更新`);
  statusBar.tooltip = tip;
  statusBar.show();
}

function setStatusBar(state, text, tooltip, command = 'connect-workbuddy.showCredits') {
  if (!statusBar) return;
  // 用户可以在设置里关掉状态栏
  if (vscode.workspace.getConfiguration(SECTION).get('showCreditsInStatusBar') === false) {
    statusBar.hide();
    return;
  }
  statusBar.text = text;
  statusBar.tooltip = tooltip;
  statusBar.command = command;
  statusBar.show();
  // 有新版本时统一由它加角标 + tooltip 提示（幂等，不会叠加）
  if (pendingUpdateVersion) renderStatusBarForUpdate();
  switch (state) {
    case 'ok': statusBar.backgroundColor = undefined; break;
    case 'warn': statusBar.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground'); break;
    case 'error': statusBar.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground'); break;
    default: statusBar.backgroundColor = undefined;
  }
}

/** 刷新状态栏上的积分。失败也不弹窗，只把状态栏变红。 */
function refreshCreditsStatus({ quiet = false, force = false } = {}) {
  const wantAccount = trackedAccountId || null;
  const wantRegion = normRegion(trackedRegion);
  const key = `${wantRegion}:${wantAccount || ''}`;
  // 同一个 `区域:账号` 正在查就直接复用；换了账号必须重新发起
  if (creditsInFlight && creditsInFlightKey === key) {
    return creditsInFlight;
  }
  creditsInFlightKey = key;
  const task = (async () => {
    try {
      // 跟随正在使用的账号；没跟踪就交给代理用该区域的「当前账号」
      const c = await fetchCredits(wantAccount || undefined, force, wantRegion);
      // 请求期间用户又切了账号 → 这次结果已过时，丢掉
      if (`${normRegion(trackedRegion)}:${trackedAccountId || ''}` !== key) return null;
      const num = formatCredits(c.total);
      if (num === null) {
        setStatusBar('error', '$(warning) WorkBuddy 积分 ?', '没读到余额（点这里看详情）');
        return null;
      }
      // 服务端认出的账号名以它为准（切账号后名字也会更新）。
      //
      // ⚠️ 但只有「我们明确指定了账号」时才接受这个纠正。
      //    当 wantAccount 为 null（还没确定跟踪谁）时，代理会返回**它自己的默认账号**
      //    —— 那不是用户的意图。早先无条件覆盖会把默认账号固化成 trackedAccountId，
      //    导致「首次打开 / 代理刚重启」时状态栏和钱包都锁死在错误的账号上，
      //    直到用户主动切一次模型才纠正。
      if (wantAccount && c.accountId && c.accountId !== trackedAccountId) {
        trackedAccountId = c.accountId;
      }
      const low = c.total <= 0;
      const soon = typeof c.expiringSoon === 'number' && c.expiringSoon > 0;
      const label = c.accountName || c.accountId || '当前账号';
      // tooltip 只放「余额 / 账号 / 最近到期 / 点击提示」四样东西。
      // 账号池明细在钱包里看 —— 悬停铺一屏（旧的要 21 行）太吵。
      const tipParts = [`**${num}** 积分 · \`${label}\``];
      if (c.nearestExpiry) {
        const days = calendarDaysUntil(c.nearestExpiry);
        // 日期解析失败（NaN）就别显示 —— 否则会渲染成「NaN 天后积分到期」
        if (Number.isFinite(days)) {
          const when = days <= 0 ? '今天' : `${days} 天后`;
          const amount = soon ? `（${formatCredits(c.expiringSoon)} 分）` : '';
          tipParts.push(`${days <= 7 ? '⚠️ ' : ''}${when}积分到期${amount}`);
        }
      }
      tipParts.push('_点击打开钱包_');
      const tip = new vscode.MarkdownString(tipParts.join('\n\n'));
      // 带账号名，否则两个账号余额相近时根本分不清现在显示的是谁
      const shortName = shortenAccountName(label);
      const text = shortName
        ? `$(credit-card) ${num} · ${shortName}`
        : `$(credit-card) ${num}`;
      setStatusBar(low ? 'warn' : 'ok', text, tip);
      if (!quiet) log(`积分刷新：${num}（${label}）`);
      // tooltip 只显示当前账号，不再需要账号池快照；
      // 但钱包打开时仍要用，所以按原来的节奏在后台补一次。
      if (!poolSnapshot.accounts.length || Date.now() - poolSnapshot.at >= POOL_TTL_MS) {
        refreshPoolSnapshot().catch(() => {});
      }
      return c;
    } catch (e) {
      const msg = String(e?.message || e);
      // 账号属于另一个区域（快照滞后）→ 自动纠正后重试一次，避免误报错
      if (wantAccount && /not found|不存在/i.test(msg)) {
        const other = poolSnapshot.accounts.find((a) => a.id === wantAccount);
        if (other && normRegion(other.region) !== wantRegion) {
          trackedRegion = normRegion(other.region);
          if (creditsInFlightKey === key) { creditsInFlight = null; creditsInFlightKey = undefined; }
          return refreshCreditsStatus({ quiet, force });
        }
      }
      // 没登录 / 代理没起来：状态栏直接藏起来，比挂个红叉友好
      if (/还没有任何账号|没有可用的当前账号|unauthorized|ECONNREFUSED|fetch failed/i.test(msg)) {
        if (statusBar) statusBar.hide();
        if (!quiet) log('积分不可用（正常，通常是还没登录）：' + msg);
        return null;
      }
      setStatusBar('error', '$(warning) WorkBuddy 积分 ?', '读不到积分：' + msg);
      if (!quiet) log('积分刷新失败：' + msg);
      return null;
    } finally {
      if (creditsInFlightKey === key) {
        creditsInFlight = null;
        creditsInFlightKey = undefined;
      }
    }
  })();
  creditsInFlight = task;
  return task;
}

/**
 * 状态栏切到某个账号。三处调用：
 *   · provideTokenCount —— 模型下拉框换了模型（探针，传 force:false 走缓存）
 *   · provideLanguageModelChatResponse —— 真正发请求时（确认一次）
 *   · 钱包/切换账号命令 —— 用户显式操作（force:true）
 *
 * `force` 三态：不传 = 换账号才强制刷缓存；true = 一定强制；false = 一定不强制。
 */
function trackAccount(accountId, { force, region = null } = {}) {
  const nextRegion = region ? normRegion(region) : (accountId ? regionOfAccount(accountId) : trackedRegion);
  const changed = (accountId || null) !== trackedAccountId || nextRegion !== trackedRegion;
  if (!changed && force !== true) return Promise.resolve(null);
  trackedAccountId = accountId || null;
  trackedRegion = nextRegion;
  const doForce = force === undefined ? changed : force === true;
  return refreshCreditsStatus({ force: doForce });
}

// ── 感知「用户在模型下拉框里选了哪个模型」───────────────────────────
// 这是本项目最难的一个点，前两次尝试都失败了，记录清楚：
//
//   ① provideLanguageModelChatResponse —— 只有真正发请求时才触发，
//      用户切完模型不发消息就看不到变化（最早的行为，用户投诉的就是这个）。
//   ② provideTokenCount —— 看起来是唯一能在「切模型时」被调到的回调，
//      但实测两个问题：一是它收到的第一个参数是**模型 id 字符串**而不是
//      模型对象（workbench 里 `computeTokenLength(o,e,t)` 直接把 id 传下来），
//      写 `model?.id` 永远 undefined；二是更根本的，模型下拉框的
//      `_applyModelSelection` 只做 `{...ctx, selectedModelId}` + `onSelect`，
//      **完全不触发 token 重算**，所以它根本不会被调用。
//
//   ③ 最终方案：Copilot Chat 每次切换模型都会把选择写进全局 SQLite 的
//      `chat.currentLanguageModel.panel`，值形如
//        workbuddy/WorkBuddy · <账号名>/@<accountId>|<modelId>
//      我们监听那个文件（fs.watch + 轮询兜底），读到 accountId 就切状态栏。
//      实测 4 次连续切换全部在 0~1 秒内跟上，账号名/id 都正确。
//
// 为什么用 node:sqlite 而不是自己扫字节：SQLite 会复用页面，
// 旧值会残留在文件里，纯字节正则极容易读到过期数据（踩过，读到了上一轮的账号）。
// 扩展宿主的 Node 是 v24（ELECTRON_RUN_AS_NODE），node:sqlite 可稳定使用；
// 老版本 VS Code 没有它时自动降级为「只在发请求时更新」，不报错。

// 两个互不相干的聊天入口各存各的，都要监听（见 readSelectedModels 注释）。
// 顺序有意义：同时变化时后者覆盖前者，内联聊天排后面（用户刚在编辑器里按 Ctrl+I 时优先它）。
const SELECTED_MODEL_KEYS = [
  'chat.currentLanguageModel.panel',
  'chat.currentLanguageModel.editor',
];
const SELECTED_MODEL_POLL_MS = 1000;

let selectedModelWatcher = null;
let selectedModelTimer = null;
let selectedModelSig = '';
let selectedModelStamp = ''; // `mtimeMs:size`，没变就不必开库（省掉每秒拷 600KB）
let sqliteState = null; // null = 未探测，false = 不可用，否则是 module
// 上一个状态：`key → "accountId|model|label"`。两份值都留着，
// 这样能判断出「哪个 key 刚变过」，而不是盲猜。
let selectedModelPrev = new Map();

/**
 * 全局 state.vscdb 的位置。
 * globalStorageUri = <userDataDir>/globalStorage/<extId>，所以往上退两级就是 userDataDir。
 */
function globalStateDbPath(context) {
  const candidates = [];
  try {
    const gs = context.globalStorageUri?.fsPath;
    if (gs) candidates.push(path.join(path.dirname(path.dirname(gs)), 'globalStorage', 'state.vscdb'));
  } catch { /* 继续 */ }
  try {
    const cml = modelsConfigPath(context); // <userDataDir>/User/chatLanguageModels.json
    if (cml) candidates.push(path.join(path.dirname(path.dirname(cml)), 'globalStorage', 'state.vscdb'));
  } catch { /* 继续 */ }
  for (const p of candidates) {
    try { if (p && fs.existsSync(p)) return p; } catch { /* 继续 */ }
  }
  return candidates[0] || '';
}

function loadSqlite() {
  if (sqliteState !== null) return sqliteState;
  try {
    sqliteState = require('node:sqlite');
  } catch (e) {
    sqliteState = false;
    log('node:sqlite 不可用（选中的模型无法实时跟随）：' + (e?.message || e));
  }
  return sqliteState;
}

/**
 * 读「当前选中的模型」，返回 { accountId, model, label } 或 null。
 * 每次读一份拷贝再打开 —— 直接打开正在被 VS Code 写的库会拿到 SQLITE_BUSY。
 */
/**
 * 读所有「聊天入口」的当前选中模型，返回 `Map<key, {accountId, model, label}>`。
 *
 * VS Code 有两个互不相干的聊天入口，各记各的：
 *   chat.currentLanguageModel.panel    侧边栏聊天面板（Ctrl+Alt+I）
 *   chat.currentLanguageModel.editor   编辑器内联聊天（Ctrl+I）
 * 只监听 panel 的话，在内联聊天里切到 WorkBuddy 的模型，状态栏不会跟随。
 * 所以两个都读，谁变了就跟谁。
 *
 * 每次读一份拷贝再打开 —— 直接打开正在被 VS Code 写的库会拿到 SQLITE_BUSY。
 */
function readSelectedModels(context) {
  const out = new Map();
  const sqlite = loadSqlite();
  if (!sqlite) return out;
  const db = globalStateDbPath(context);
  if (!db) return out;

  const tmp = path.join(os.tmpdir(), `wb-selmodel-${process.pid}.vscdb`);
  try {
    fs.copyFileSync(db, tmp);
    const conn = new sqlite.DatabaseSync(tmp, { readOnly: true });
    try {
      for (const key of SELECTED_MODEL_KEYS) {
        let row;
        try {
          row = conn.prepare(`SELECT value FROM ItemTable WHERE key = ?`).get(key);
        } catch { continue; }
        if (!row?.value) continue;
        const raw = String(row.value).trim();
        // 形如 workbuddy/WorkBuddy · 账号名/@<accountId>|<modelId>
        //   或 workbuddy/WorkBuddy · 国内 · 账号名/@<region>:<accountId>|<modelId>
        const m = ACCOUNT_MODEL_SUFFIX_RE.exec(raw);
        if (!m) continue;
        const head = raw.slice(0, m.index);
        // 前缀必须是我们的 vendor，别的提供方（copilot/xxx 之类）直接跳过
        if (!/^workbuddy\//.test(head)) continue;
        const label = head.replace(/^[^/]*\/\s*WorkBuddy\s*·?\s*/, '').replace(/\/\s*$/, '').trim();
        const picked = modelIdFromMatch(m);
        out.set(key, {
          region: picked.region,
          accountId: picked.accountId,
          model: picked.model.trim(),
          label,
        });
      }
    } finally {
      conn.close();
    }
  } catch (e) {
    log('读选中的模型失败：' + (e?.message || e));
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
  }
  return out;
}

/**
 * 检查一次；只对「刚变过的那个入口」做跟随。
 *
 * 为什么需要 `prev` 而不是简单取某个 key：两个入口各存各的值，用户可能
 * 面板里用 A 账号、内联里用 B 账号。只有**刚被改动**的那个才代表用户此刻的意图，
 * 否则轮询会拿另一个入口的旧值把状态栏反复改回去。
 */
function pollSelectedModel(context) {
  const db = globalStateDbPath(context);
  if (!db) return;

  // ⚠️ 先比 mtime+size，没变就直接返回。
  //    state.vscdb 有 600 KB，每秒拷一次再开库纯属浪费（笔记本上看得出来）。
  let stamp = '';
  try {
    const st = fs.statSync(db);
    stamp = `${st.mtimeMs}:${st.size}`;
  } catch {
    return;
  }
  if (stamp === selectedModelStamp) return;
  selectedModelStamp = stamp;

  const now = readSelectedModels(context);
  // ⚠️ 区域必须进签名：同一 uin 在国内站/国际站是两个账号，但 accountId 相同，
  //    只用 accountId 会认为「没变」而跳过跟随（issue #1）。
  const sigOf = (v) => (v ? `${v.region || ''}:${v.accountId}|${v.model}` : '');

  // 找出这次真正变化的入口（可能有多个 key 同时被写，取第一个有内容的）
  //
  // ⚠️ 首次运行时 selectedModelPrev 是空 Map：panel 和 editor 两个 key 都会
  //    「看起来刚变过」，而循环顺序是 panel → editor —— 后者会把 changed 覆盖成
  //    editor 的账号。这正是「刚打开显示大王，发一条消息才变回初見」的原因：
  //    用户在面板里选的是初見，但内联聊天里上次留的是大王。
  //
  //    两条修正：
  //      ① 首次运行只建立基线，不触发任何跟随（返回）
  //      ② 后续如果两个 key 同时变，按 SELECTED_MODEL_KEYS 的顺序优先（panel 优先），
  //         不做「后者覆盖前者」
  const isFirstRun = selectedModelPrev.size === 0;

  let changed = null;
  if (!isFirstRun) {
    for (const key of SELECTED_MODEL_KEYS) {
      const prev = selectedModelPrev.get(key);
      const cur = now.get(key);
      // 只认「真的变了」的那个；一旦定下就不让后面的 key 覆盖
      if (!changed && sigOf(prev) !== sigOf(cur) && cur) changed = cur;
    }
  }
  // 先把快照更新掉，避免下一轮重复判定
  selectedModelPrev = new Map();
  for (const key of SELECTED_MODEL_KEYS) selectedModelPrev.set(key, now.get(key));

  if (isFirstRun) {
    log('模型选择监听：建立首轮基线（不触发跟随）');
    return;
  }

  const sig = changed ? sigOf(changed) : '';
  if (sig === selectedModelSig) return;
  selectedModelSig = sig;
  if (!changed) return;

  // 已经是这个账号在跟踪了，不用重复请求。
  // 连区域一起比：同 uin 两区同 id，只比 id 会把「切到国际版同名账号」当成没变化。
  const changedRegion = changed.region || regionOfAccount(changed.accountId);
  if (changed.accountId === trackedAccountId && changedRegion === trackedRegion) return;
  log(`下拉框切到账号 ${changed.accountId}（${changed.label || '?'}，${changedRegion}）`);
  trackAccount(changed.accountId, { force: false, region: changedRegion }).catch(() => {});
}

/**
 * 把「模型下拉框里选的模型」切换到另一个账号上。
 *
 * 场景：用户选了 A 账号的 deepseek，A 欠费，代理自动用 B 顶上并通知了用户。
 * 此时如果只改状态栏，下拉框仍然显示「A 的 deepseek」—— 用户看到的和实际
 * 在用的对不上，而且下一轮对话又要重走一次「A 失败 → 换 B」。
 *
 * 这里直接改 VS Code 全局状态（与用户手动在下拉框里选是同一套写入），
 * 只换账号段，模型名保持不变。
 *
 * 失败不影响主流程（例如模型在 B 上没有、或 state.vscdb 不可写），
 * 静默降级为「只提醒，不切换」。
 */
function followModelSelection(context, accountId, region = 'cn') {
  try {
    const db = globalStateDbPath(context);
    const sqlite = loadSqlite();
    if (!db || !sqlite) return false;

    const targetRegion = normRegion(region);
    // 同 uin 两区同 id → 必须连区域一起匹配，否则可能拿到另一个区域的昵称
    const acct =
      poolSnapshot.accounts.find(
        (a) => a.id === accountId && normRegion(a.region) === targetRegion,
      ) || poolSnapshot.accounts.find((a) => a.id === accountId);
    const acctName = acct?.name || '';

    // ⚠️ 直接对**原库**改，不能「拷一份改完覆盖回去」——
    //    state.vscdb 是 WAL 模式，VS Code 随时有 `-wal` / `-shm`；
    //    整文件覆盖会丢掉 VS Code 尚未 checkpoint 的写入，
    //    Windows 上还可能因为文件被独占而 EBUSY 直接失败。
    //    走 SQLite 自己的事务，锁由它协调。
    let conn = null;
    let changedAny = false;
    try {
      conn = new sqlite.DatabaseSync(db);
      // VS Code 正在写的时候等一会儿，别立刻抛 SQLITE_BUSY
      try { conn.exec('PRAGMA busy_timeout = 2000'); } catch { /* 老版本不支持就算了 */ }

      for (const key of SELECTED_MODEL_KEYS) {
        let row;
        try {
          row = conn.prepare('SELECT value FROM ItemTable WHERE key = ?').get(key);
        } catch { continue; }
        const raw = row?.value ? String(row.value).trim() : '';
        const m = ACCOUNT_MODEL_SUFFIX_RE.exec(raw);
        if (!m) continue;
        const prev = modelIdFromMatch(m);
        const head = raw.slice(0, m.index);
        const vendor = head.slice(0, head.indexOf('/') + 1); // 'workbuddy/'
        if (!/^workbuddy\/$/.test(vendor)) continue; // 不是我们的模型
        // 已经在这个账号上就跳过。区域也要一致才算「已经」——
        // 同 uin 国内外两区同 id，光比 id 会把「换到国际版同名账号」当成没变化。
        if (prev.accountId === accountId && (prev.region || targetRegion) === targetRegion) continue;

        const model = prev.model.trim();
        // 组名段按多区域规则重算：换号后可能从国内组跳到国际组，
        // 组名必须跟着变，否则 VS Code 找不到这个组（单区域时结果与原串一致）。
        const groupLabel = groupNameFor(
          { id: accountId, name: acctName, region: targetRegion },
          poolSnapshot.accounts,
        );
        // 模型 id 里必须带区域前缀 —— 这是代理路由的唯一可靠依据
        const next = `${vendor}${groupLabel}/@${targetRegion}:${accountId}|${model}`;
        try {
          conn.prepare('UPDATE ItemTable SET value = ? WHERE key = ?').run(next, key);
          changedAny = true;
          log(`下拉框已跟随换号：${key} → @${targetRegion}:${accountId}|${model}`);
        } catch (e) {
          log(`写入 ${key} 失败：` + (e?.message || e));
        }
      }
    } finally {
      try { conn?.close(); } catch { /* ignore */ }
    }

    // 让监听器把这次「我们自己的写入」当成已知状态，不要当成用户操作再跟一遍
    if (changedAny) selectedModelStamp = '';
    void region;
    return changedAny;
  } catch (e) {
    log('跟随换号修改下拉框失败：' + (e?.message || e));
    return false;
  }
}

/**
 * 从 state.vscdb 里同步读出「用户当前选中的模型」，并立刻设为跟踪目标。
 *
 * 为什么启动时必须先跑这一步：
 *   首屏刷新积分时 `trackedAccountId` 还是 null，于是 `refreshCreditsStatus()` 会
 *   问代理「当前是哪个账号」—— 代理答的是**桌面端选中的 / 列表第一个**，
 *   而不是用户在模型下拉框里实际选的那个。结果就是「刚打开时余额显示的账号
 *   和真正在用的账号对不上」，要等 `startSelectedModelWatch` 的轮询（0~1s 后）
 *   才纠正。
 *
 * 这里在设置状态栏之前先读一次，把首屏就对齐。
 * 读不到（旧版 VS Code / 没有 node:sqlite / 还没选过）就静默返回，行为与旧版一致。
 *
 * @returns {boolean} 是否成功确定了一个账号
 */
function seedTrackedAccountFromSelection(context) {
  try {
    const db = globalStateDbPath(context);
    if (!db || !loadSqlite()) return false;

    const map = readSelectedModels(context);
    // 两个入口可能各不相同（面板 / 内联），优先面板那个
    const order = ['panel', 'editor'];
    let picked = null;
    for (const name of order) {
      for (const [key, v] of map) {
        if (key.includes(name) && v) { picked = v; break; }
      }
      if (picked) break;
    }
    if (!picked) {
      // 没按名字匹配到就取第一个有值的（键名将来变了也不至于失效）
      picked = [...map.values()][0] || null;
    }
    if (!picked?.accountId) return false;

    // 同步设置，不走 trackAccount（那个会触发 refreshCreditsStatus，
    // 而我们就是想让它用这个账号去取）
    trackedAccountId = picked.accountId;
    // 区域也要跟上：账号可能在 global，用 cn 去查必然 404。
    // 优先用模型 id 前缀里的区域（同 uin 两区同 id 时，快照里查出来的不可靠），
    // 其次才查 poolSnapshot（调用点在 refreshPoolSnapshot 之后，通常已就绪）。
    trackedRegion = regionOfAccount(picked.accountId, picked.region);
    log(`启动时跟随下拉框选中账号：${picked.accountId}（${picked.label || '?'}，${trackedRegion}）`);

    // 同时把监听器的基线对齐，避免它随后又把状态「改回」别的账号。
    // ⚠️ 格式必须和 sigOf() 一致（含区域），否则第一轮就误判为「有变化」。
    selectedModelSig = `${picked.region || trackedRegion}:${picked.accountId}|${picked.model}`;
    return true;
  } catch (e) {
    log('启动时读取选中模型失败：' + (e?.message || e));
    return false;
  }
}

function startSelectedModelWatch(context) {
  const db = globalStateDbPath(context);
  if (!db) {
    log('找不到 state.vscdb，跳过错过的模型监听');
    return;
  }
  if (!loadSqlite()) return;

  const stop = () => {
    if (selectedModelWatcher) { try { selectedModelWatcher.close(); } catch { /* ignore */ } selectedModelWatcher = null; }
    if (selectedModelTimer) { clearInterval(selectedModelTimer); selectedModelTimer = null; }
  };

  stop();
  // fs.watch 反应快但可能漏事件（尤其是 SQLite 的 WAL 写入），
  // 所以配一个 1 秒的轮询兜底；轮询本身很便宜（读一次 key 就退出）。
  try {
    selectedModelWatcher = fs.watch(db, { persistent: false }, () => {
      clearTimeout(global.__wbSelDeb);
      global.__wbSelDeb = setTimeout(() => pollSelectedModel(context), 120);
    });
    selectedModelWatcher.on('error', (e) => {
      log('state.vscdb 监听出错，改为纯轮询：' + (e?.message || e));
      try { selectedModelWatcher.close(); } catch { /* ignore */ }
      selectedModelWatcher = null;
    });
  } catch (e) {
    log('无法监听 state.vscdb，改为纯轮询：' + (e?.message || e));
  }

  // ⚠️ 轮询定时器只能在**函数末尾建一次**。
  //
  //    早先这里也建了一次，末尾「先建立基线」之后又建了一次 —— 后一次覆盖了
  //    变量，前一个 timer 再也没有任何引用能拿到，`stop()` 只清得掉后一个。
  //    结果是每次重新初始化都泄漏一个永久 setInterval（虽然 unref 了不会
  //    阻止进程退出，但每次重连都白跑一次 pollSelectedModel，且闭包里的
  //    context 一直不释放）。基线建立不需要定时器配合，所以只留末尾那次。

  context.subscriptions.push({ dispose: stop });

  // ⚠️ 先建立基线，再开轮询。
  //
  //    早先是「靠 pollSelectedModel 的第一次运行建立基线」，但它前面有个
  //    `if (stamp === selectedModelStamp) return` —— 只要数据库在两次调用之间
  //    没被改，基线就永远建立不起来，于是每次轮询都当成「首次运行」，
  //    两个入口谁优先全靠运气。
  //
  //    现在显式建立：读一次当前值存进 selectedModelPrev 和 selectedModelSig。
  //    这样后续的轮询只会对「真的被改过」的 key 做跟随。
  try {
    const init = readSelectedModels(context);
    selectedModelPrev = new Map();
    for (const key of SELECTED_MODEL_KEYS) selectedModelPrev.set(key, init.get(key) || null);

    // 基线 sig 和 pollSelectedModel 里的 sigOf() 保持同一格式，
    // 否则第一轮轮询会以为自己「发现了变化」而白跑一次。
    // 取值用「当前跟踪的账号」+ 该入口记录的 model；两者都没有就留空。
    let baseModel = '';
    let baseRegion = trackedRegion;
    for (const [, v] of init) {
      if (v && v.accountId === trackedAccountId) {
        baseModel = v.model || '';
        baseRegion = v.region || trackedRegion;
        break;
      }
    }
    selectedModelSig = trackedAccountId ? `${baseRegion}:${trackedAccountId}|${baseModel}` : '';
    log(`模型选择监听：基线已建立（跟踪 ${trackedAccountId || '无'}）`);
  } catch (e) {
    log('建立模型选择基线失败：' + (e?.message || e));
  }

  selectedModelTimer = setInterval(() => pollSelectedModel(context), SELECTED_MODEL_POLL_MS);
  if (typeof selectedModelTimer.unref === 'function') selectedModelTimer.unref();

  log('已开始监听模型下拉框的选择');
}

// ── 「分组是否已同步」的一次性信号 ────────────────────────────────
// 背景：VS Code 的 _resolveAllLanguageModels 先调一次「无组」的
// provideLanguageModelChatInformation，再按配置里的每个组各调一次。
// 我们靠 hasAccountGroups() 让无组调用返回空数组，从而不出现混合组。
//
// 但如果 provider 在**分组写进配置文件之前**就被调用（冷启动竞态），
// 那次无组调用会返回全部模型 → VS Code 渲染成混合组并写进
// chat.cachedLanguageModels.v2 缓存，之后要等下次重解析才恢复。
//
// 所以：首轮解析时，如果发现「还没有分组但账号数 > 0」，就等分组同步
// 完成（最多 GROUPS_READY_TIMEOUT_MS）再看一眼，而不是立刻吐全部模型。
let groupsReadyPromise = null;
let groupsReadyResolve = null;
let groupsReady = false;

function markGroupsReady() {
  groupsReady = true;
  if (groupsReadyResolve) {
    groupsReadyResolve();
    groupsReadyResolve = null;
  }
}

/** 等分组就绪（已就绪则立刻返回）。超时返回 false，调用方按兜底处理。 */
function waitGroupsReady(timeoutMs = 8000) {
  if (groupsReady) return Promise.resolve(true);
  if (!groupsReadyPromise) {
    groupsReadyPromise = new Promise((resolve) => { groupsReadyResolve = resolve; });
  }
  return Promise.race([
    groupsReadyPromise.then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), timeoutMs)),
  ]);
}

// ── 账号分组（模型下拉框里每个账号一个分组）──────────────────────────
// VS Code 的模型下拉框只能按 `chatLanguageModels.json` 里的
// { name, vendor } 条目分组（源码里 _resolveAllLanguageModels 会为每个条目
// 单独调一次 provider，并把条目的其它字段放进 options.configuration）。
// 所以「每个账号一组」只能靠往那个文件里写条目，扩展没法凭空创建分组。
//
// 文件位置（VS Code 内部叫 currentProfile.languageModelsResource）：
//   Windows  %APPDATA%\<变体>\User\chatLanguageModels.json
//   macOS    ~/Library/Application Support/<变体>/User/chatLanguageModels.json
//   Linux    ~/.config/<变体>/User/chatLanguageModels.json
// 变体：Code（稳定版）/ Code - Insiders / VSCodium / Cursor …
// 也支持 --user-data-dir 指定的目录，所以优先用 context 给的 URI 反推。
const GROUP_PREFIX = 'WorkBuddy';

/**
 * 用户数据目录名（<userDataDir> 的最后一段）。
 * 只有在拿不到任何 context URI 时才用得到 —— 写死 "Code" 会让
 * Insiders / VSCodium / Cursor 写到错误目录。
 */
function userDataDirName() {
  const app = String(vscode.env?.appName || '');
  if (/insider/i.test(app)) return 'Code - Insiders';
  if (/vscodium/i.test(app)) return 'VSCodium';
  if (/cursor/i.test(app)) return 'Cursor';
  if (/windsurf/i.test(app)) return 'Windsurf';
  if (/codium/i.test(app)) return 'VSCodium';
  return 'Code';
}

function modelsConfigPath(context) {
  // ① 首选：globalStorageUri = <userDataDir>/globalStorage/<extId>
  try {
    const gs = context.globalStorageUri?.fsPath;
    if (gs) {
      const userDir = path.dirname(path.dirname(gs));
      return path.join(userDir, 'chatLanguageModels.json');
    }
  } catch { /* 继续下一个来源 */ }

  // ② 次选：从 logUri 往上找到名为 logs 的那层，它的父目录就是 userDataDir
  //    logUri 形如 <userDataDir>/logs/<会话>/window1/exthost/<扩展名>，
  //    层数可能随版本变，所以按名字找而不是数层数。
  try {
    let cur = context.logUri?.fsPath;
    for (let depth = 0; cur && depth < 6; depth++) {
      const parent = path.dirname(cur);
      if (path.basename(cur) === 'logs') {
        // ⚠️ 不能返回 <userDataDir>/chatLanguageModels.json ——
        //    真实位置是 <userDataDir>/User/chatLanguageModels.json
        return path.join(parent, 'User', 'chatLanguageModels.json');
      }
      if (parent === cur) break;
      cur = parent;
    }
  } catch { /* 继续 */ }

  // ③ 兜底：按平台约定 + 变体名拼
  //
  // 三端各自的「用户配置根」：
  //   Windows  %APPDATA%                        （Roaming）
  //   macOS    ~/Library/Application Support
  //   Linux    $XDG_CONFIG_HOME 或 ~/.config     ← 必须尊重 XDG，否则
  //            $XDG_CONFIG_HOME=~/cfg 的用户会拿到错路径
  const home = process.env.HOME || process.env.USERPROFILE || '';
  let base = '';
  if (process.platform === 'darwin') {
    base = home ? path.join(home, 'Library', 'Application Support') : '';
  } else if (process.platform === 'win32') {
    base = process.env.APPDATA || (home ? path.join(home, 'AppData', 'Roaming') : '');
  } else {
    // Linux / 其他 POSIX
    base = process.env.XDG_CONFIG_HOME || (home ? path.join(home, '.config') : '');
  }
  return base
    ? path.join(base, userDataDirName(), 'User', 'chatLanguageModels.json')
    : '';
}

/** 读 chatLanguageModels.json；文件不存在/坏了都返回空数组。 */
function readModelsConfig(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const j = JSON.parse(raw);
    return Array.isArray(j) ? j : [];
  } catch (e) {
    if (e?.code !== 'ENOENT') log('读 chatLanguageModels.json 失败：' + (e?.message || e));
    return [];
  }
}

/** 写回（首次改动前备份一次，原子写）。 */
function writeModelsConfig(file, list) {
  try {
    // 只保留「扩展第一次改动之前」的原件；后续重写不覆盖，避免备份跟着一起坏掉
    const bak = file + '.workbuddy-bak';
    if (fs.existsSync(file) && !fs.existsSync(bak)) {
      fs.copyFileSync(file, bak);
    }
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(list, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, file);
    // ⚠️ 写完必须让 hasAccountGroups 的缓存失效。
    //    写入和随后的读取可能落在同一毫秒，mtimeMs 相同 → 会拿到写之前的结论。
    invalidateGroupsProbe();
    return true;
  } catch (e) {
    log('写 chatLanguageModels.json 失败：' + (e?.message || e));
    throw e;
  }
}

// 组名里不能有奇怪字符，且要能稳定地反查回账号 id。
//
// ⚠️ 必须带区域标识（2026-12-12 修 issue #1 时发现）：
//    国内站和国际站可能有**同名账号**（比如同一个人两边都注册了「初見」）。
//    只按昵称命名会让两个组重名 → VS Code 认为它们是同一个组 →
//    两个账号的模型混在一起，用户分不清哪个模型花哪个账号的钱。
const REGION_BADGE = { cn: '国内', global: '国际' };

/**
 * @param {object} account 账号（至少要有 name / id / region）
 * @param {Array} [allAccounts] 全部账号，用于判断「是不是多区域」。
 *        不传就看 `poolSnapshot`；两者都没有时保守地按单区域处理。
 */
function groupNameFor(account, allAccounts) {
  const region = normRegion(account?.region);
  const badge = REGION_BADGE[region];
  const nick = String(account?.name || account?.id || '').trim();
  // 只在有多个区域时才加前缀 —— 纯国内用户看到的组名保持原样，
  // 不给他们增加视觉噪音。
  const pool = Array.isArray(allAccounts) ? allAccounts : poolSnapshot.accounts;
  const multiRegion = Array.isArray(pool) && pool.some(
    (a) => normRegion(a.region) !== region,
  );
  return multiRegion
    ? `${GROUP_PREFIX} · ${badge} · ${nick}`
    : `${GROUP_PREFIX} · ${nick}`;
}

function isOurGroup(g) {
  return g && g.vendor === VENDOR && typeof g.name === 'string' && g.name.startsWith(GROUP_PREFIX);
}

// 「配置文件里是否已经有我们的账号分组」被 provider 每次调用时查询，
// 但 VS Code 一次解析会对每个组各调一次，所以加个短缓存。
//
// ⚠️ 缓存条件必须包含「真读过一次」，不能只比 mtime：
//    早期写法是 `{ file:'', mtimeMs:0, has:false }`，然后
//    `if (probe.file===file && probe.mtimeMs===mtimeMs) return probe.has;`
//    —— 如果 statSync 给出的 mtimeMs 正好是 0（虚拟文件系统、某些网络盘、
//    时钟异常时都会），首次调用就会命中这个「初始值」，返回 false，
//    并且**永远缓存 false**。表现就是：配置文件里明明有 4 个分组，
//    provider 却一直以为没有 → 无组调用返回全部模型 → 所有账号的模型
//    混成一个组（2026-11-22 用户报的现象）。
//    现在用 `at > 0` 保证「至少真读过一次」才允许命中缓存。
let groupsProbe = { file: '', mtimeMs: -1, has: false, at: 0 };

/** 让分组探测缓存失效（写完配置文件后必须调）。 */
function invalidateGroupsProbe() {
  groupsProbe = { file: '', mtimeMs: -1, has: false, at: 0 };
}

/** 配置文件里是否存在 vendor=workbuddy 且名字以 "WorkBuddy" 开头的条目。 */
function hasAccountGroups(context) {
  const file = modelsConfigPath(context);
  if (!file) return false;

  let mtimeMs;
  try {
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch {
    return false; // 文件不存在 → 没有分组
  }

  // 只有「真读过一次」且文件没变过，才复用上次结论
  if (groupsProbe.at > 0 && groupsProbe.file === file && groupsProbe.mtimeMs === mtimeMs) {
    return groupsProbe.has;
  }

  const has = readModelsConfig(file).some(isOurGroup);
  groupsProbe = { file, mtimeMs, has, at: Date.now() };
  return has;
}

/**
 * 按当前账号列表同步分组条目。
 * @returns {{added:string[], removed:string[], kept:string[]}}
 */
function syncAccountGroups(context, accounts) {
  const file = modelsConfigPath(context);
  if (!file) throw new Error('找不到 chatLanguageModels.json 的位置');

  const list = readModelsConfig(file);
  const others = list.filter((g) => !isOurGroup(g));

  // 保留用户自己建的同名组（非本扩展格式的），按 (vendor:name) 去重
  const want = [];
  const seenName = new Set(others.map((g) => `${g.vendor}:${g.name}`));
  for (const a of accounts) {
    const name = groupNameFor(a, accounts);
    if (seenName.has(`${VENDOR}:${name}`)) continue;
    seenName.add(`${VENDOR}:${name}`);
    want.push({
      name,
      vendor: VENDOR,
      workbuddyAccount: a.id,
      // 显式记下区域：provider 侧要按它决定「这个组该显示哪些模型」，
      // 不能只靠账号 id（同名账号 id 不同，但名字相同容易混淆）
      workbuddyRegion: normRegion(a.region),
    });
  }

  const before = new Set(list.filter(isOurGroup).map((g) => g.name));
  const after = new Set(want.map((g) => g.name));
  const added = [...after].filter((n) => !before.has(n));
  const removed = [...before].filter((n) => !after.has(n));
  const kept = [...after].filter((n) => before.has(n));

  // 顺序保持：别人的组在前，我们的组在后。
  // 内容没变就不写 —— 否则每次激活都 touch 一次用户配置，还会触发文件监听。
  const next = [...others, ...want];
  const changed = JSON.stringify(next) !== JSON.stringify(list);
  if (changed) writeModelsConfig(file, next);
  return { added, removed, kept, changed, file };
}

/**
 * 按当前账号同步分组，不弹窗（登录成功 / 激活时调用）。
 * @returns {Promise<{added:string[], removed:string[], kept:string[], file:string}|null>}
 */
async function autoSyncGroups(context, { silent = true } = {}) {
  let accounts = [];
  try {
    accounts = await fetchPool();
  } catch (e) {
    if (!silent) throw e;
    log('分组同步跳过（读不到账号）：' + (e?.message || e));
    return null;
  }
  if (!accounts.length) return null;

  let result;
  try {
    result = syncAccountGroups(context, accounts);
  } catch (e) {
    log('分组同步失败：' + (e?.message || e));
    return null;
  }

  if (result.added.length || result.removed.length) {
    output.appendLine(
      `分组已同步：+${result.added.length} -${result.removed.length}（共 ${accounts.length} 组）`
    );
    for (const n of result.added) output.appendLine('  + ' + n);
    for (const n of result.removed) output.appendLine('  - ' + n);
  }
  return result;
}

// ── 命令实现（与注册分离）──────────────────────────────────────────
// 这些函数原本直接内联在 activate() 的 registerCommand 回调里，activate 因此
// 长到 500 多行，改任何一条命令都要在几百行里找位置。现在拆出来：
//   · 函数名 = 命令语义，便于 grep
//   · 错误处理统一交给 registerCommand()（见上面）
//   · 需要 provider 的函数把 provider 当参数传（不在 activate 里用闭包）

/**
 * `WorkBuddy: 登录账号` —— 选区域 → 发起 OAuth → 开浏览器 → 轮询 → 收尾。
 *
 * 收尾这一段有实际价值，别简化掉：
 *   · 记下登录前已有账号，用来识别「浏览器沿用了旧会话」这个坑
 *   · 登录成功后清模型缓存、清账号数缓存、补分组、刷积分
 */
async function cmdLogin(context, provider) {
  // ① 选区域（国际站有两个品牌域，token 不跨域通用，必须让用户选对）
  const regionPick = await vscode.window.showQuickPick(
    [
      { label: '国内版（CodeBuddy 账号）', description: 'www.codebuddy.cn', region: 'cn', recommended: true },
      { label: '国际版（WorkBuddy 账号）', description: 'www.workbuddy.ai', region: 'global' },
      { label: '国际版（CodeBuddy 账号）', description: 'www.codebuddy.ai — 用 CodeBuddy 国际站注册的账号', region: 'global', base: 'https://www.codebuddy.ai' },
    ],
    { placeHolder: '选择要登录的区域' }
  );
  if (!regionPick) return;
  const region = regionPick.region;

  // 记下登录前已有账号：登录完如果还是其中某个，说明浏览器用的是旧会话，
  // 用户以为换了账号其实没换。
  let beforeIds = new Set();
  try {
    beforeIds = new Set((await fetchPool()).map((a) => a.id));
  } catch { /* 拿不到就不做这个判断 */ }

  // ② 发起登录
  let started;
  try {
    started = await oauthStart(region, regionPick.base);
  } catch (e) {
    vscode.window.showErrorMessage('WorkBuddy：发起登录失败 — ' + (e?.message || e));
    return;
  }
  output.appendLine(`OAuth 发起：${started.verificationUri}`);

  // ③ 打开浏览器
  const opened = await vscode.env.openExternal(vscode.Uri.parse(started.verificationUri));
  if (!opened) {
    const copy = await vscode.window.showWarningMessage(
      '无法自动打开浏览器，请手动复制这个链接登录：',
      { modal: true, detail: started.verificationUri },
      '复制链接'
    );
    if (copy === '复制链接') await vscode.env.clipboard.writeText(started.verificationUri);
  }

  // ④ 轮询（在状态栏显示进度，用户可随时取消）
  const account = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: 'WorkBuddy 登录中',
      cancellable: true,
    },
    async (progress, cancelToken) => {
      const deadline = Date.now() + (started.expiresIn || 600) * 1000;
      let tick = 0;
      while (Date.now() < deadline) {
        if (cancelToken.isCancellationRequested) return { cancelled: true };

        await new Promise((r) => setTimeout(r, 2000));
        tick++;
        if (tick % 5 === 0) {
          progress.report({ message: `等待浏览器完成登录…（还剩 ${Math.round((deadline - Date.now()) / 1000)} 秒）` });
        }

        let r;
        try {
          r = await oauthPoll(started.loginId, region);
        } catch {
          continue; // 网络抖动，继续轮询
        }
        if (r.done) {
          if (r.account) return { account: r.account };
          return { error: r.error || '登录失败' };
        }
      }
      return { error: '登录超时，请重新发起' };
    }
  );

  // ⑤ 结果处理
  if (account?.cancelled) {
    vscode.window.showInformationMessage('WorkBuddy：已取消登录');
    return;
  }
  if (account?.error) {
    vscode.window.showErrorMessage('WorkBuddy：登录失败 — ' + account.error);
    output.appendLine('登录失败：' + account.error);
    return;
  }
  if (!account?.account) return;

  cachedModels = null;
  accountCountCache = { value: -1, at: 0 }; // 强制重新查
  await context.globalState.update(PROMPT_KEY, false);
  provider._onDidChange.fire();
  const wasExisting = beforeIds.has(account.account.id);
  output.appendLine(
    `登录成功 → ${account.account.name}（${account.account.id}）` +
    (wasExisting ? '  ← 这个账号之前已经登录过' : '')
  );
  if (wasExisting) {
    // 浏览器里还留着上一个账号的登录状态时，点授权页会自动沿用旧账号
    const pick = await vscode.window.showWarningMessage(
      `WorkBuddy：这个账号「${account.account.name}」之前已经登录过了，账号数没有增加。`,
      {
        modal: true,
        detail:
          '要添加另一个账号，请先在浏览器里退出 WorkBuddy / CodeBuddy 登录，' +
          '或者用无痕窗口打开授权页，然后再执行一次「WorkBuddy: 登录账号」。',
      },
      '重新登录'
    );
    if (pick === '重新登录') {
      vscode.commands.executeCommand('connect-workbuddy.login');
      return;
    }
  } else {
    vscode.window.showInformationMessage(
      `WorkBuddy：已登录「${account.account.name}」，模型列表已刷新`
    );
  }
  await refreshPoolSnapshot({ force: true });
  await refreshCreditsStatus();
  // 新账号 → 顺手把模型分组补齐（失败不打扰用户，日志里有）
  await autoSyncGroups(context, { silent: true });
}

/** `WorkBuddy: 刷新模型列表` —— 清缓存、重新拉、顺手刷积分。 */
async function cmdRefreshModels(provider) {
  cachedModels = null;
  provider._onDidChange.fire();
  const list = await fetchModels(true);
  vscode.window.showInformationMessage(`WorkBuddy：已刷新 ${list.length} 个模型`);
  // 顺手把积分也刷一下（用户主动刷新的语义）
  await refreshCreditsStatus();
}

/** `WorkBuddy: 每日签到` —— 带进度提示跑一轮。 */
async function cmdCheckin() {
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'WorkBuddy 签到中…' },
    () => performCheckin({ silent: false })
  );
}

/** `WorkBuddy: 检查更新` —— 先重探代理（用户可能刚改设置），再查。 */
async function cmdCheckUpdates() {
  invalidateProxyCache();
  const proxy = detectProxyUrl();
  output.appendLine(`[更新] 代理：${proxy || '（无，直连）'}`);
  await checkForUpdates({ silent: false, force: true });
}

/**
 * `WorkBuddy: 重置更新检查计时`
 * 排查用：想立刻验证启动自动检查，不用去改 VS Code 的 state.vscdb。
 */
async function cmdResetUpdateCheck(context) {
  await context.globalState.update(UPDATE_LAST_CHECK_KEY, 0);
  const skipped = context.globalState.get(UPDATE_SKIP_KEY);
  if (skipped) await context.globalState.update(UPDATE_SKIP_KEY, undefined);
  output.appendLine('已重置更新检查计时' + (skipped ? `，并清掉「跳过 ${skipped}」` : ''));
  const p = await vscode.window.showInformationMessage(
    'WorkBuddy：已重置更新检查计时，重载窗口后会重新自动检查更新。',
    '立即重载'
  );
  if (p === '立即重载') vscode.commands.executeCommand('workbench.action.reloadWindow');
}

/** `WorkBuddy: 按账号生成模型分组` —— 写 chatLanguageModels.json。 */
async function cmdSyncGroups(context, provider) {
  let accounts = [];
  try {
    accounts = await fetchPool();
  } catch (e) {
    vscode.window.showErrorMessage('WorkBuddy：读取账号失败 — ' + (e?.message || e));
    return;
  }
  if (!accounts.length) {
    vscode.window.showWarningMessage('WorkBuddy：还没有账号，先登录再分组。');
    return;
  }

  let result;
  try {
    result = syncAccountGroups(context, accounts);
  } catch (e) {
    const pick = await vscode.window.showErrorMessage(
      'WorkBuddy：写分组配置失败 — ' + (e?.message || e),
      '显示日志'
    );
    if (pick === '显示日志') output.show();
    return;
  }

  output.appendLine(
    `分组已同步：+${result.added.length} -${result.removed.length}（共 ${accounts.length} 组）`
  );
  for (const n of result.added) output.appendLine('  + ' + n);
  for (const n of result.removed) output.appendLine('  - ' + n);

  // provider 缓存要清掉，否则新组的模型列表还是旧的
  cachedModels = null;
  provider._onDidChange.fire();

  const msg =
    `已为 ${accounts.length} 个账号准备好模型分组` +
    (result.added.length ? `（新增 ${result.added.length} 组）` : '') +
    (result.removed.length ? `（移除 ${result.removed.length} 组）` : '');

  const pick = await vscode.window.showInformationMessage(
    msg,
    '重载窗口生效',
    '打开配置文件'
  );
  if (pick === '重载窗口生效') {
    vscode.commands.executeCommand('workbench.action.reloadWindow');
  } else if (pick === '打开配置文件') {
    vscode.window.showTextDocument(vscode.Uri.file(result.file));
  }
}

/**
 * `WorkBuddy: 切换账号` —— 只影响「不带 @accountId| 前缀」的模型
 * （外部客户端用的裸模型名，或老版本客户端）。
 */
async function cmdSwitchAccount(provider) {
  let info;
  try {
    // credits=1：顺手把每个账号的剩余积分也带回来，方便直接对比
    info = await fetchPool({ withCredits: true });
  } catch (e) {
    vscode.window.showErrorMessage('WorkBuddy：读取账号失败 — ' + (e?.message || e));
    return;
  }
  if (!info.length) {
    vscode.window.showWarningMessage(
      'WorkBuddy：还没登录任何账号。执行「WorkBuddy: 登录账号」即可（无需桌面客户端）。'
    );
    return;
  }

  const items = info.map((a) => {
    const credit = formatCredits(a.credits);
    return {
      label: (a.isCurrent ? '$(check) ' : '$(account) ') + a.name,
      description: [
        credit === null ? '积分 —' : `${credit} 积分`,
        REGION_LABEL[a.region] || a.region,
        a.source,
        a.desktopSelected ? '桌面端选中' : '',
        a.isLastUsed ? '最近使用' : '',
      ]
        .filter(Boolean)
        .join(' · '),
      detail: `token 到期 ${a.tokenExpiresAt || '未知'}`,
      id: a.id,
      region: a.region,
      isCurrent: a.isCurrent === true,
    };
  });

  const pick = await vscode.window.showQuickPick(items, {
    placeHolder: '选择当前 WorkBuddy 账号（影响不带账号前缀的模型调用）',
    matchOnDescription: true,
  });
  if (!pick) return;
  // ⚠️ 这个早退必须**连区域一起比**。代理侧的 `isCurrent` 现在是跨区唯一的
  //    （issue #1 补充点），但老代理仍可能给两个区各标一个 true —— 只比
  //    `pick.isCurrent` 会让双区混排时点国际账号直接返回、**切不动**
  //    （bbb2b 实测报的就是这个）。
  if (pick.isCurrent && pick.region === trackedRegion) {
    vscode.window.showInformationMessage(
      `已经在用「${pick.label.replace(/^\$\([^)]+\)\s*/, '')}」`
    );
    return;
  }

  try {
    const r = await selectAccount(pick.id, pick.region);
    cachedModels = null;
    provider._onDidChange.fire();
    output.appendLine(`已切换当前账号 → ${r?.current?.name || pick.id}`);
    vscode.window.showInformationMessage(`WorkBuddy：已切换到「${r?.current?.name || pick.id}」`);
    // 账号变了：状态栏跟踪的账号一起切过去，并绕过缓存拿新数字
    await trackAccount(pick.id, { force: true, region: pick.region });
  } catch (e) {
    vscode.window.showErrorMessage('WorkBuddy：切换失败 — ' + (e?.message || e));
  }
}

// ── 钱包：账号池总览 → 单账号明细 ─────────────────────────────────
// 以前点状态栏是一个 modal：先看「当前账号」，再看别的账号得点「查看其它账号」
// 跳进另一个列表，来回退很别扭。现在改成两级 QuickPick：
//
//   总览  所有账号一行一个（区域 / 余额 / 签到 / 到期），外加刷新、签到、切号、登录
//   明细  单个账号的积分包和到期时间，外加针对这个账号的操作
//
// 两级之间可以来回跳，Esc 退出。所有数据都带区域，国内站和国际站的账号
// 都出现在同一张表里。

const SEP = vscode.QuickPickItemKind.Separator;

/** decodeURIComponent 遇到畸形转义会抛 —— 响应头里的账号名不该把整个请求带崩 */
function safeDecode(s) {
  try {
    return decodeURIComponent(String(s || ''));
  } catch {
    return String(s || '');
  }
}

/**
 * 上游失败分类 → 给人看的中文原因。
 *
 * 为什么必须有：用户要能分清「这个账号积分用完了」和「这个账号被限制了」——
 * 前者充值 / 等重置，后者可能得换号或联系客服，完全是两条路。
 * 只说「暂时不可用，已自动切换」等于什么都没说。
 *
 * 与代理侧的 KIND_MESSAGE 保持一致（那边是内部日志口径，这里是给用户看的措辞）。
 */
const KIND_LABELS = {
  hard_credit: '积分已用尽',
  soft_rate: '请求太频繁，已限流',
  account_restricted: '账号被限制',
  session_dead: '登录已失效',
  model_busy: '模型繁忙',
  model_queue: '模型排队中',
  channel_reject: '通道校验失败',
  policy_reject: '内容被安全策略拒绝',
  not_found: '模型不存在',
  server: '上游服务异常',
  client: '请求被上游拒绝',
  no_cred: '没有可用凭据',
  network: '网络异常',
};

function kindLabel(kind) {
  if (!kind) return '';
  if (KIND_LABELS[kind]) return KIND_LABELS[kind];
  // 代理对没有分类的 HTTP 失败会写成 `http_429` 这种形式
  const m = /^http_(\d{3})$/.exec(String(kind));
  if (m) return `HTTP ${m[1]}`;
  return String(kind);
}

// 换号提醒的去重状态：同一对「A → B」10 分钟内只弹一次。
// 否则用户选中一个欠费账号后，每条消息都会弹一次警告。
const FAILOVER_NOTICE_TTL_MS = 10 * 60_000;
let lastFailoverNotice = { pair: '', at: 0 };

function fmtTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('zh-CN');
}

function fmtDay(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('zh-CN');
}

/**
 * 距离 `iso` 还有几个「自然日」（今天 = 0，明天 = 1）。
 *
 * 为什么不用 `ceil((ms - now) / 86400000)`：
 *   · 「1 小时后到期」会被算成「1 天后」，吓人且不准
 *   · 用日历日差，「今天到期」就是今天，「明天到期」就是明天，和用户的直觉一致
 * 用 Math.round 而不是 floor，是为了抵消夏令时造成的 ±1 小时偏移。
 * 无法解析时返回 NaN（调用方按「没有」处理）。
 */
function calendarDaysUntil(iso) {
  const ms = new Date(iso).getTime();
  if (Number.isNaN(ms)) return NaN;
  const startOfDay = (t) => {
    const d = new Date(t);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  };
  return Math.round((startOfDay(ms) - startOfDay(Date.now())) / 86_400_000);
}

/**
 * 总览里每个账号的「积分会过期吗」提示。
 *
 * 数据来自代理 `/accounts?credits=1` 的 `nearestExpiry` —— 上游 fetchCredits()
 * 只统计**非月付**积分包（月付包是「每月重置」，不算浪费），且已排除
 * 「已用完」和「已过期」的包。所以：
 *   nearestExpiry = null  → 没有会作废的积分（全月付 / 已用尽），不需要提醒
 *   nearestExpiry 有值    → 那天这些积分就废了，越近越要提醒
 *
 * 分档（按剩余天数）：
 *   ≤ 7 天   → ⚠️ 红字催，标出还剩多少分要作废
 *   ≤ 30 天  → 提一句，不吓人
 *   > 30 天  → 只给日期，正常
 */
function packageExpiryHint(account) {
  if (account.credits == null) {
    return account.creditError ? '积分读取失败' : '';
  }
  const iso = account.nearestExpiry;
  if (!iso) return ''; // 没有会过期的积分包，这行就空着（不占位）

  const days = calendarDaysUntil(iso);
  if (!Number.isFinite(days)) return '';
  if (new Date(iso).getTime() <= Date.now()) return ''; // 已过期：上游已排除这类包，防御一下
  const date = fmtDay(iso);

  // formatCredits 对非法值返回 null，不能直接塞进模板串（会显示 "null 分"）
  const soonNum = Number(account.expiringSoon) || 0;
  const soonText = soonNum > 0 ? formatCredits(soonNum) : null;
  const amount = soonText ? `（${soonText} 分）` : '';

  if (days <= 0) return `⚠️ 积分今天到期${amount}`;
  if (days <= 7) return `⚠️ ${days} 天后积分到期${amount}`;
  if (days <= 30) return `${days} 天后最早到期 ${date}${amount}`;
  return `最早到期 ${date}`;
}

/** 积分包 → 每个包一行（QuickPickItem）。 */
function packageItems(packages) {
  return packages.map((p) => {
    const remain = formatCredits(p.remain);
    const size = formatCredits(p.size);
    const when = p.monthly
      ? (p.refreshAt ? `每月 ${fmtDay(p.refreshAt)} 重置` : '每月重置')
      : (p.expiresAt ? `${fmtDay(p.expiresAt)} 到期` : '');
    return {
      label: '$(package) ' + p.name,
      description: `${remain === null ? '?' : remain}${size ? ' / ' + size : ''}`,
      detail: when || undefined,
      got: 'info',
    };
  });
}

/** 明细 → 可粘贴的纯文本（「复制明细」用）。 */
function formatWalletDetail(account, detail, checkin) {
  const lines = [
    `WorkBuddy · ${account.name || account.id}（${REGION_LABEL[account.region] || account.region}）`,
    `剩余合计：${formatCredits(detail?.total ?? account.credits) ?? '—'} 积分`,
  ];
  if (checkin?.checkedIn) {
    lines.push(`签到：今日已签 · 连续 ${checkin.streakDays || 1} 天` +
      (checkin.todayCredit ? ` · 今日 +${checkin.todayCredit}` : ''));
  } else if (checkin) {
    lines.push('签到：今日未签');
  }
  if (detail?.nearestExpiry) lines.push(`最近到期：${fmtTime(detail.nearestExpiry)}`);
  const expiring = Number(detail?.expiringSoon) || 0;
  if (expiring > 0) lines.push(`注意：其中 ${formatCredits(expiring)} 将在 30 天内过期`);
  const pkgs = Array.isArray(detail?.packages) ? detail.packages : [];
  if (pkgs.length) {
    lines.push('', '积分包：');
    for (const p of packageItems(pkgs)) {
      lines.push(`  · ${p.label.replace(/^\$\([^)]+\)\s*/, '')}：${p.description}` +
        (p.detail ? `（${p.detail}）` : ''));
    }
  }
  if (account.tokenExpiresAt) {
    lines.push('', `token 到期：${fmtTime(account.tokenExpiresAt)}（到期会自动刷新，无需操作）`);
  }
  return lines.join('\n');
}

/** 总览列表。 */
async function walletOverview(accounts, checkinMap) {
  const items = [];
  for (const a of accounts) {
    const credit = formatCredits(a.credits);
    const marks = [];
    // 只标「状态栏跟踪」——「代理当前账号」(a.isCurrent) 对用户没有行动价值：
    // 从下拉框选的模型永远带 @accountId| 前缀，一定锁定到具体账号，
    // 只有裸模型名（老客户端 / 手动 curl）才会落到默认账号上。
    if (a.id === trackedAccountId) marks.push('状态栏跟踪');
    const ck = checkinMap.get(a.id);
    // streakDays 是「连续天数」（上游字段 streak_days），不是累计次数。
    // 别简写成「已签 N 天」——那看着像总共签了多少天。
    if (ck?.checkedIn) marks.push(`连签 ${ck.streakDays || 1} 天`);
    // 冷却中：这个账号刚失败过，请求会优先落到别的账号上。
    // 只在本进程观察到（内存态），重启代理就清空 —— 用来解释「为什么没走我选的账号」。
    if (a.cooldownSec > 0) marks.push(`冷却 ${Math.ceil(a.cooldownSec / 60)} 分钟`);
    items.push({
      id: `acc|${a.region}|${a.id}`,
      acc: a,
      label: (a.id === trackedAccountId ? '$(check) ' : '$(account) ') + (a.name || a.id),
      description:
        (credit === null ? '积分 —' : `积分 ${credit}`) +
        (marks.length ? '  ·  ' + marks.join(' · ') : ''),
      detail: [
        REGION_LABEL[a.region] || a.region,
        a.domain,
        packageExpiryHint(a),
      ].filter(Boolean).join(' · '),
    });
  }

  items.push({ label: '操作', kind: SEP });
  items.push({ label: '$(refresh) 刷新全部余额', got: 'refresh' });
  items.push({ label: '$(check-all) 一键签到（全部账号）', got: 'checkin' });
  items.push({ label: '$(graph) 模型积分倍率一览', got: 'rates' });
  items.push({ label: '$(sync) 同步模型分组', got: 'groups' });
  items.push({ label: '$(add) 登录新账号', got: 'login' });
  items.push({
    label: '$(cloud-download) 检查更新' + (pendingUpdateVersion ? `（有新版本 ${pendingUpdateVersion}）` : ''),
    got: 'update',
  });
  items.push({ label: '$(output) 显示日志', got: 'logs' });

  const total = poolSnapshot.total;
  return vscode.window.showQuickPick(items, {
    title: `WorkBuddy 钱包 · ${accounts.length} 个账号` +
      (total === null ? '' : ` · 合计 ${formatCredits(total)}${poolSnapshot.partial ? '+' : ''} 积分`),
    placeHolder: '选一个账号看明细，或选下面的操作',
    matchOnDescription: true,
    // 不设 ignoreFocusOut：默认行为就是「点到列表外任何地方就关闭」。
    // 设 true 会让列表失焦后粘住不走，只能按 Esc —— 顶在最前面非常难受。
  });
}

/**
 * 模型积分倍率一览（钱包 → 操作 → 模型积分倍率一览）。
 *
 * 为什么放在钱包里：倍率决定「同样的对话花多少积分」，和余额是同一件事的
 * 两面。用户看到余额掉得快时，最该看的下一屏就是这里。
 *
 * 只读展示，不改任何东西。按倍率升序排 —— 最便宜的排最前面。
 */
async function showModelRates() {
  let models = [];
  try {
    models = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: 'WorkBuddy 读取模型倍率…' },
      // 用缓存版即可：倍率变化很慢（上游按天调），不值得为它强制拉一次
      () => fetchModels(),
    );
  } catch (e) {
    vscode.window.showErrorMessage('WorkBuddy：读取模型列表失败 — ' + (e?.message || e));
    return;
  }

  // 同一模型可能在多个账号下重复出现；倍率是模型属性，去重
  const byId = new Map();
  for (const m of Array.isArray(models) ? models : []) {
    if (m?.is_media) continue;
    const id = String(m.base_id || m.id || '').replace(/^@[^|]+\|/, '');
    if (!id || byId.has(id)) continue;
    byId.set(id, m);
  }
  const list = [...byId.values()];

  // 有倍率的排前面（升序），没倍率的垫底并注明
  const withRate = list.filter((m) => typeof m.credit_multiplier === 'number');
  const noRate = list.filter((m) => typeof m.credit_multiplier !== 'number');
  withRate.sort((a, b) => a.credit_multiplier - b.credit_multiplier);

  if (!withRate.length) {
    vscode.window.showInformationMessage(
      'WorkBuddy：没有读到模型倍率。代理可能需要重启（旧版代理没有这个字段）。'
    );
    return;
  }

  const items = [];
  items.push({
    label: '倍率越低越省积分',
    kind: SEP,
  });

  const fmt = (mult) => (mult === 0 ? '免费' : `×${mult}`);

  // 最便宜的标出来，方便一眼找到
  const cheapest = withRate[0]?.credit_multiplier;
  const priciest = withRate[withRate.length - 1]?.credit_multiplier;

  for (const m of withRate) {
    const mult = m.credit_multiplier;
    const promo = m.promotion;
    const detailBits = [];
    if (typeof m.context_length === 'number' && m.context_length > 0) {
      detailBits.push(`${Math.round(m.context_length / 1000)}k 上下文`);
    }
    if (m.credits) detailBits.push(`上游原值 ${String(m.credits).trim()}`);
    if (m.supports_reasoning) detailBits.push('支持思考');

    let star = '';
    if (mult === cheapest) star = '$(star-full) ';
    items.push({
      label: `${star}$(symbol-numeric) ${fmt(mult)}  ${m.name || m.id}`,
      description: promo
        ? `${promo.label} → 实付 ${m.effective_credit_multiplier_label || fmt(promo.multiplier)}`
        : (mult === priciest && priciest !== cheapest ? '最贵' : ''),
      detail: detailBits.length ? detailBits.join(' · ') : undefined,
    });
  }

  if (noRate.length) {
    items.push({ label: '未标注倍率（上游没给）', kind: SEP });
    for (const m of noRate) {
      items.push({
        label: '$(question) ' + (m.name || m.id),
        description: '倍率未知',
      });
    }
  }

  const span = cheapest === priciest
    ? fmt(cheapest)
    : `最低 ${fmt(cheapest)} · 最高 ${fmt(priciest)}（相差 ${(priciest / (cheapest || 0.01)).toFixed(1)} 倍）`;

  await vscode.window.showQuickPick(items, {
    title: `WorkBuddy 模型积分倍率 · ${withRate.length} 个模型`,
    placeHolder: span,
    matchOnDescription: true,
  });
}

/**
 * 单个账号的明细页。返回 { action, detail }：
 * action: 'stay'（原地重绘）/ 'refresh' / 'checkin-one' / 'select' / 'copy' / 'back'
 */
async function walletAccountDetail(account, { force = true, checkin = null } = {}) {
  let detail = null;
  let err = null;
  try {
    detail = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: `WorkBuddy 读取「${account.name}」…` },
      () => fetchCredits(account.id, force, account.region)
    );
  } catch (e) {
    err = e;
  }

  const credit = formatCredits(detail?.total ?? account.credits);
  const expiring = Number(detail?.expiringSoon) || 0;
  const items = [];

  items.push({ label: '$(arrow-left) 返回账号池', got: 'back' });

  items.push({ label: '概况', kind: SEP });
  items.push({
    label: '$(credit-card) 剩余合计',
    description: credit === null ? '—' : `${credit} 积分`,
    detail: [
      detail?.nearestExpiry ? `最早积分到期 ${fmtTime(detail.nearestExpiry)}` : '',
      expiring > 0 ? `⚠️ ${formatCredits(expiring)} 将在 30 天内作废` : '',
      REGION_LABEL[account.region] || account.region,
      account.domain,
    ].filter(Boolean).join(' · ') || undefined,
    got: 'info',
  });
  items.push({
    label: '$(sign-in) 签到',
    description: checkin === null || checkin === undefined
      ? '状态未知'
      : checkin.checkedIn
        ? `今日已签 · 连续 ${checkin.streakDays || 1} 天` + (checkin.todayCredit ? ` · +${checkin.todayCredit}` : '')
        : '今日未签',
    got: 'info',
  });

  items.push({ label: '积分包', kind: SEP });
  const pkgs = Array.isArray(detail?.packages) ? detail.packages : [];
  if (pkgs.length) {
    items.push(...packageItems(pkgs));
  } else {
    items.push({
      label: err
        ? '$(warning) 读取失败：' + String(err?.message || err)
        : '没有查到积分包（企业账号，或余额已用尽）',
      got: 'info',
    });
  }

  items.push({ label: '操作', kind: SEP });
  items.push({ label: '$(refresh) 刷新这个账号', got: 'refresh' });
  if (account.id !== trackedAccountId) {
    items.push({ label: '$(arrow-swap) 设为代理当前账号', got: 'select' });
  }
  items.push({ label: '$(check-all) 只签到这个账号', got: 'checkin-one' });
  items.push({ label: '$(copy) 复制明细', got: 'copy' });

  const pick = await vscode.window.showQuickPick(items, {
    title: `${account.name || account.id} · ${REGION_LABEL[account.region] || account.region}`,
    placeHolder: credit === null ? '积分 —' : `剩余 ${credit} 积分`,
    // 不设 ignoreFocusOut：点列表外 / 按 Esc 直接关闭整个钱包。
    // 想回上一级请点第一行「← 返回账号池」——两者语义不同：
    //   Esc / 点空白 = 「我不想看了」→ 全关
    //   ← 返回账号池 = 「换个账号看」→ 回总览
  });
  if (!pick) return { action: 'close', detail };
  return { action: pick.got || 'stay', detail };
}

/**
 * 钱包主流程。
 * @returns {Promise<void>} 用户按 Esc 或选了会离开的动作就返回
 */
async function showWallet(context) {
  let accounts = [];
  let checkinMap = new Map();
  let needCheckin = true;

  for (;;) {
    const snap = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: 'WorkBuddy 读取账号池…' },
      () => refreshPoolSnapshot({ force: true })
    );
    accounts = snap.accounts;

    if (needCheckin && accounts.length) {
      checkinMap = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Window, title: 'WorkBuddy 读取签到状态…' },
        () => fetchCheckinMap()
      ).catch(() => new Map());
      needCheckin = false;
    }

    if (!accounts.length) {
      const pick = await vscode.window.showWarningMessage(
        'WorkBuddy：没读到账号' + (snap.error ? '（' + snap.error + '）' : ''),
        '登录账号',
        '显示日志'
      );
      if (pick === '登录账号') await vscode.commands.executeCommand('connect-workbuddy.login');
      else if (pick === '显示日志') output.show();
      return;
    }

    const pick = await walletOverview(accounts, checkinMap);
    if (!pick) return;

    // ── 选了某个账号 → 进入明细，直到用户返回 ──────────────────
    if (pick.acc) {
      const account = pick.acc;
      let force = true;
      let checkin = checkinMap.get(account.id) ?? null;
      let detail = null;
      let closeAll = false;
      for (;;) {
        const r = await walletAccountDetail(account, { force, checkin });
        force = false;
        const action = r.action;
        if (r.detail) detail = r.detail;
        // 「← 返回账号池」→ 回总览；Esc / 点空白 → 整个关掉
        if (action === 'back') break;
        if (action === 'close') {
          closeAll = true;
          break;
        }
        if (action === 'stay' || action === 'info') continue;
        if (action === 'refresh') { force = true; continue; }
        if (action === 'copy') {
          await vscode.env.clipboard.writeText(formatWalletDetail(account, detail, checkin));
          vscode.window.setStatusBarMessage('WorkBuddy：明细已复制到剪贴板', 2500);
          continue;
        }
        if (action === 'select') {
          try {
            await selectAccount(account.id, account.region);
            account.isCurrent = true;
            await trackAccount(account.id, { force: true, region: account.region });
            vscode.window.setStatusBarMessage(`WorkBuddy：已切换到「${account.name}」`, 3000);
          } catch (e) {
            vscode.window.showErrorMessage('WorkBuddy：切换失败 — ' + (e?.message || e));
          }
          force = true;
          continue;
        }
        if (action === 'checkin-one') {
          try {
            const out = await vscode.window.withProgress(
              { location: vscode.ProgressLocation.Notification, title: `WorkBuddy 签到「${account.name}」…` },
              () => performCheckin({ silent: true, ids: [account.id], region: account.region })
            );
            const one = out?.results?.[0];
            vscode.window.showInformationMessage(
              `WorkBuddy：${one?.name || account.name} ${one?.message || one?.result || '已签到'}`
            );
            needCheckin = true;
            // 重新读这个账号的签到状态（performCheckin 用的是 silent，不会带回来展示信息）
            checkin = await fetchCheckinStatus(account.region)
              .then((st) => (st.accounts || []).find((x) => x.id === account.id) || null)
              .catch(() => null);
          } catch (e) {
            vscode.window.showErrorMessage('WorkBuddy：签到失败 — ' + (e?.message || e));
          }
          force = true;
          continue;
        }
      }
      // 明细页按 Esc / 点空白 → 直接关掉钱包，不回总览
      if (closeAll) return;
      continue;
    }

    // ── 选了底部操作 ────────────────────────────────────────────
    switch (pick.got) {
      case 'refresh':
        break; // 下一轮会 force 重拉
      case 'checkin':
        await vscode.commands.executeCommand('connect-workbuddy.checkin');
        needCheckin = true;
        break;
      case 'rates':
        // 看完倍率回到钱包总览（不清 needCheckin，签到状态还有效）
        await showModelRates();
        break;
      case 'groups':
        await vscode.commands.executeCommand('connect-workbuddy.syncGroups');
        return;
      case 'login':
        await vscode.commands.executeCommand('connect-workbuddy.login');
        needCheckin = true;
        break;
      case 'update':
        await vscode.commands.executeCommand('connect-workbuddy.checkUpdates');
        return;
      case 'logs':
        output.show();
        return;
      default:
        break;
    }
  }
}

/**
 * 向本地代理发一个 JSON 请求，并把「非 2xx → 抛错」的模板收敛到一处。
 *
 * 为什么需要：`/accounts/select`、`/auth/start`、`/auth/poll`、`/checkin` 等
 * 六七个调用点原本各写一遍
 *     const res = await fetch(url, { method:'POST', headers:{…Bearer…}, body:… });
 *     const j = await res.json().catch(() => ({}));
 *     if (!res.ok) throw new Error(j?.error?.message || `HTTP ${res.status}`);
 * 它们唯一的差别是路径、body 和超时，重复得很没意义。
 *
 * @param {string} path    代理侧路径（以 `/` 开头，不含 /v1）
 * @param {object} opts
 * @param {'GET'|'POST'} [opts.method] 默认 GET
 * @param {object} [opts.body]         有 body 才发 POST 语义的 JSON
 * @param {number} [opts.timeout]      毫秒，默认 10s
 * @returns {Promise<any>} 解析后的 JSON（解析失败返回 {}）
 */
async function proxyJson(path, { method, body, timeout = 10_000 } = {}) {
  const headers = { authorization: 'Bearer ' + getApiKey() };
  const init = {
    method: method || (body === undefined ? 'GET' : 'POST'),
    headers,
    signal: AbortSignal.timeout(timeout),
  };
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }

  const res = await fetch(baseUrl() + path, init);
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j?.error?.message || `HTTP ${res.status}`);
  return j;
}

async function selectAccount(id, region = 'cn') {
  const body = { id };
  if (region === 'global') body.region = 'global';
  return proxyJson('/accounts/select', { body });
}

// ── 首次使用引导 ──────────────────────────────────────────────────
// 没登录过账号时，模型下拉框里应该是空的（而不是给一堆点了就报错的模型），
// 同时弹一次「立即登录」的提示。
const PROMPT_KEY = 'loginPromptShown';
let accountCountCache = { value: -1, at: 0 };
const ACCOUNT_COUNT_TTL = 30_000;

/** 查账号数。-1 表示查不到（代理没起）。两个区域合起来算。 */
async function checkAccountCount(force = false) {
  if (!force && Date.now() - accountCountCache.at < ACCOUNT_COUNT_TTL) {
    return accountCountCache.value;
  }
  try {
    const n = (await fetchPool()).length;
    accountCountCache = { value: n, at: Date.now() };
    return n;
  } catch {
    accountCountCache = { value: -1, at: Date.now() };
    return -1;
  }
}

/** 弹一次登录引导（用 globalState 记住，避免每次启动都打扰）。 */
async function promptLoginOnce(context, force = false) {
  const cfg = vscode.workspace.getConfiguration(SECTION);
  if (cfg.get('hideLoginPrompt') === true) {
    log('用户在设置里关闭了登录提示');
    return;
  }
  if (!force && context.globalState.get(PROMPT_KEY) === true) return;
  await context.globalState.update(PROMPT_KEY, true);

  const pick = await vscode.window.showInformationMessage(
    'WorkBuddy 还没有登录账号。登录后即可在 Copilot Chat 里直接使用 WorkBuddy 的模型。',
    '立即登录',
    '不再提示'
  );
  if (pick === '立即登录') {
    vscode.commands.executeCommand('connect-workbuddy.login');
  } else if (pick === '不再提示') {
    await cfg.update('hideLoginPrompt', true, vscode.ConfigurationTarget.Global);
  }
}

// ── OAuth 登录 ────────────────────────────────────────────────────
async function oauthStart(region, base) {
  const body = { region };
  // 国际站有两个品牌域，token 不跨域通用（上游 globalBase() 注释）：
  //   www.workbuddy.ai  —— WorkBuddy 桌面端 / 默认
  //   www.codebuddy.ai  —— CodeBuddy CLI 系
  // 只有 global 才允许指定 base；cn 固定走 www.codebuddy.cn。
  if (base && normRegion(region) === 'global') body.base = base;
  return proxyJson('/auth/start', { body, timeout: 35_000 });
}

async function oauthPoll(loginId, region) {
  return proxyJson('/auth/poll', { body: { loginId, region }, timeout: 35_000 });
}

// ── 拉模型清单 ────────────────────────────────────────────────────
let cachedModels = null;
let cachedAt = 0;
const CACHE_MS = 60_000;

async function fetchModels(force = false) {
  if (!force && cachedModels && Date.now() - cachedAt < CACHE_MS) return cachedModels;

  // ⚠️ all=1：把国际站账号的模型也拉进来（issue #1）。
  //    早先不带区域，代理默认只返回 cn 的模型 —— 国际账号登录成功，
  //    但下拉框里永远看不到它的模型。
  const url = getProxyUrl() + '/models?perAccount=1&all=1';
  log('GET', url);
  const res = await fetch(url, {
    headers: { authorization: 'Bearer ' + getApiKey(), accept: 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`代理 /models 返回 HTTP ${res.status}（代理没跑？）`);
  const j = await res.json();
  const list = Array.isArray(j.data) ? j.data : [];
  cachedModels = list;
  cachedAt = Date.now();
  const regions = [...new Set(list.map((m) => m.account_region).filter(Boolean))];
  log(`拿到 ${list.length} 个模型${regions.length > 1 ? `（区域：${regions.join(' + ')}）` : ''}`);
  return list;
}

/**
 * 思考档位 → VS Code 模型配置面板的 schema。
 *
 * 背景：VS Code 1.150+ 在模型详情页支持渲染 `configurationSchema`（一个 JSON-Schema
 * 子集），用户选的值会通过 `options.configuration.<key>` 回传给 provider。
 * 参考实现：vizards.deepseek-v4-for-copilot 的 buildThinkingEffortSchema()。
 *
 * ⚠️ 这是**可选字段**，旧版 VS Code 直接忽略 —— 所以不需要 proposed API，
 *    也不需要 `enabledApiProposals`。这也是「做好兼容」的做法：新版显示面板，
 *    旧版退回默认档，行为不崩。
 *
 * 档位取值和上游 reasoning_effort 一一对应：
 *   none  → 完全关闭思考（仅当模型 canDisableThinking 时才提供）
 *   low / medium / high / xhigh / max → 直接透传
 */
const EFFORT_LABELS = {
  none: { label: '停用', desc: '不产生思考内容，最省积分' },
  low: { label: '轻量', desc: '少量思考，速度快、消耗低' },
  medium: { label: '中等', desc: '平衡速度与深度' },
  high: { label: '标准', desc: '推荐日常使用' },
  xhigh: { label: '深度', desc: '更长的思考链，复杂问题更准' },
  max: { label: '极高', desc: '最长的思考链，消耗积分最多' },
};

function buildThinkingSchema(model) {
  const supported = Array.isArray(model.reasoning_effort_supported)
    ? model.reasoning_effort_supported
    : null;
  if (!supported?.length) return undefined;

  // canDisableThinking 为 true 时才提供「停用」
  const efforts = [
    ...(model.can_disable_thinking === true ? ['none'] : []),
    ...supported,
  ];
  if (!efforts.length) return undefined;

  const dflt = supported.includes(model.reasoning_effort_default)
    ? model.reasoning_effort_default
    : supported[0];

  return {
    properties: {
      reasoningEffort: {
        type: 'string',
        title: '思考模式',
        enum: efforts,
        enumItemLabels: efforts.map((e) => EFFORT_LABELS[e]?.label || e),
        enumDescriptions: efforts.map((e) => EFFORT_LABELS[e]?.desc || ''),
        // 默认取「标准」(high)：这是上游各模型声明最多的 defaultEffort，
        // 也是日常改代码够用的深度。想更省积分就在面板里选「停用」或「轻量」，
        // 想要更深的推理就选「深度」/「极高」。
        default: efforts.includes('high') ? 'high' : dflt,
        group: 'navigation',
      },
    },
  };
}

/**
 * 从 options 里读用户选的思考档位。
 *
 * 三个来源按优先级：请求级 modelOptions → modelConfiguration → configuration。
 * 都拿不到就返回 undefined（让代理用它的默认逻辑）。
 */
function readConfiguredEffort(options) {
  const v = options?.modelOptions?.reasoningEffort
    ?? options?.modelConfiguration?.reasoningEffort
    ?? options?.configuration?.reasoningEffort;
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

// ── 积分倍率（模型下拉框里显示）──────────────────────────────────────
// 上游给每个模型一个倍率，形如 `"x0.11 credits"`。代理已解析成
// `credit_multiplier`（数字，0 = 免费）和 `credit_multiplier_label`（"×0.11"）。
//
// 为什么值得显示：同一次对话，kimi-k3-1（×1.62）花的是
// deepseek-v4.1-flash（×0.11）的约 15 倍，hy4flash-free（×0.00）完全免费。
// 用户不看到这个数字，就只能靠「积分好像掉得快」来猜。
//
// ⚠️ 倍率现在直接拼进**模型名**（`DeepSeek-V4.1-Flash（×0.11）`），
//    不再走 `detail`。原因见 provideLanguageModelChatInformation 里的注释：
//    tooltip 只从 `detail` 取上下文那一段，倍率放进去看不到。
//
// 这个函数保留给「倍率一览」（钱包 → 操作 → 模型积分倍率一览）之外的
// 零散展示点用；下拉框本身不用它。

/** tooltip 里的倍率说明（多行）。没有倍率信息就返回空串。 */
function modelRateHint(m) {
  const lines = [];
  const mult = m?.credit_multiplier;
  if (typeof mult === 'number' && Number.isFinite(mult)) {
    lines.push(mult === 0
      ? '积分倍率：免费（不消耗积分）'
      : `积分倍率：×${mult}（同一次对话消耗的积分是 ×1.00 模型的 ${mult} 倍）`);
    if (typeof m.credits === 'string' && m.credits.trim()) {
      lines.push(`上游原值：${m.credits.trim()}`);
    }
  }

  // 档位预设（快速 / 均衡 / 极致 / Fast / Balanced …）：目录给的倍率是
  // 「档位名义价」，实际由服务端决定落哪个模型 —— 实测国内「快速」标 ×0.15
  // 却走免费的 hy4-flash-free，「均衡」和「极致」落到同一个 hy4。
  // 不说清楚的话，用户会按倍率选一个其实不准的档位。
  if (m?.is_preset === true) {
    lines.push('这是「档位预设」：由服务端按负载/策略挑具体模型，倍率只是名义价。');
    if (typeof m.preset_observed === 'string' && m.preset_observed) {
      const isFreeTarget = m.preset_observed === 'hy4-flash-free';
      lines.push(
        `　实测落到：${m.preset_observed}` +
        (isFreeTarget ? '（该模型本身免费，所以实际可能不扣积分）' : '') +
        ' —— 会变，仅供参照'
      );
    }
  }

  const promo = m?.promotion;
  if (promo && typeof promo === 'object') {
    const until = promo.until ? fmtDay(promo.until) : '';
    const effLabel = m?.effective_credit_multiplier_label || '';
    lines.push(
      `促销：${promo.label || '进行中'}${effLabel ? ` → 实付 ${effLabel}` : ''}`
      + (until ? `（${until} 结束）` : '')
    );
    if (promo.text) lines.push(`　　${promo.text}`);
  }
  return lines.length ? '\n' + lines.join('\n') : '';
}

/**
 * 思考内容的上报器。
 *
 * ⚠️ **1.0.6 起改成「逐 delta 直接上报」，不再攒批。**
 *
 * 为什么改（2026-12-11 实测 + 对照 vizards.deepseek-v4-for-copilot 0.9.6）：
 *   之前攒到 80 字符才发一次，一个回答的 2001 个 reasoning delta 被压成
 *   **99 个 part**（high 档更夸张：1205 → 29，压缩 42 倍）。用户的原话是
 *   「思考块特别少，感觉并没有给我全部呈现出来」—— 这是对的，不是错觉。
 *
 *   真正的内容一个字符都没丢（8102 字符全在），只是被聚合成了大块，
 *   所以看起来「不连贯 / 像被截断」。参考插件的 handleThinking() 是这样的：
 *
 *       function handleThinking(text, state, progress) {
 *         state.accumulatedReasoning += text;
 *         state.reasoningRunId ??= randomUUID();     // 连续思考共用一个 id
 *         progress.report(new LanguageModelThinkingPart(text, state.reasoningRunId));
 *       }
 *
 *   它**不攒批**，每个 delta 直接上报，所以界面上是一长串连续的思考，
 *   实时性也更好（不用等攒够 80 字符）。我们照做。
 *
 *   性能上是安全的：正文本来就逐 delta 上报（实测一次回答 1861 个），
 *   多加 2001 个 thinking part 是同量级，参考插件也这么干且用户反馈更流畅。
 *
 * runId 的三条规则（与参考实现一致，缺一条界面就会碎成「Thought for 1s」）：
 *   ① 连续思考的所有 part 共用同一个 id（`??=` 只在为空时生成）
 *   ② 出现正文 / 工具调用 / usage 时清空 → 下一段思考才另起一块
 *   ③ 纯空白的 delta 丢掉（上游噪音，见下）
 *
 * ⚠️ 必须过滤纯空白（2026-11-06 从 chatSessions/*.jsonl 取证）：WorkBuddy 部分
 * 模型的 reasoning_content 只返回空格和换行，真正的思考混在 content 里。
 * 不过滤的话每个工具调用前都会多出一个「内容只有一个空格」的思考块，全是噪音。
 * ⚠️ 也不能对内容 trim —— `"the " + "cat"` 会粘成 `"thecat"`，只判断「整段是否全空白」。
 *
 * @param {vscode.ChatResponseStream} progress 上报目标
 * @returns {{feedThinking(chunk:string):void, endThinkingRun():void, taken():boolean}}
 */
function createThinkingReporter(progress) {
  let runId;
  let sawAny = false;
  // 暂存「纯空白 delta」。不能直接丢 —— 思考文本里的段落换行全靠它，
  // 丢了会让大段思考粘成一坨。也不能直接发 —— 有些模型的 reasoning_content
  // 整段只有空格，直接发就多出一个空思考块。
  // 折中：先存着，等真内容来了再一起发；整轮都是空白就随 runId 一起丢掉。
  let pendingWs = '';

  return {
    /** 收到一段新的 reasoning_content —— 立刻上报，不攒批。 */
    feedThinking(chunk) {
      if (!chunk) return;
      if (!chunk.trim()) {
        // 纯空白：先攒着，不打断 runId（保持思考连续）
        pendingWs += chunk;
        return;
      }
      runId ??= crypto.randomUUID();
      // ⚠️ 必须把暂存的空白**拼进这次内容**再上报。
      //    单独发 pendingWs 会被 reportThinking 的「纯空白不报」兜底砍掉，
      //    导致思考文本里的段落换行全部丢失（实测 903 vs 907 字符）。
      const text = pendingWs ? pendingWs + chunk : chunk;
      pendingWs = '';
      sawAny = true;
      reportThinking(progress, text, runId);
    },
    /** 思考被打断（正文 / 工具调用 / usage）：清空 runId，下一段另起一块。 */
    endThinkingRun() {
      // 尾部空白没人接，直接丢（避免在块尾留一堆空行）
      pendingWs = '';
      runId = undefined;
    },
    /** 有没有产生过任何非空思考（供调用方决定是否上报统计）。 */
    taken() {
      return sawAny;
    },
  };
}

/**
 * 把代理返回的错误体翻译成一句人能看懂的话。
 *
 * 代理给的是「一句话 + 原始失败体」两段（`error.message` / `error.detail`），
 * 而 detail 本身可能又是一个嵌套 JSON 信封（上游把整个响应塞在 msg 里）。
 * 这段解析原本内联在 provideLanguageModelChatResponse 里，四层 try/catch 嵌套，
 * 抽出来之后主流程只剩一行调用。
 *
 * @param {string} txt  响应原文
 * @returns {string}    给用户看的消息（解析失败时返回原文）
 */
function parseUpstreamError(txt) {
  const raw = String(txt || '');
  let j;
  try {
    j = JSON.parse(raw);
  } catch {
    return raw;
  }

  const friendly = j?.error?.message;
  const detail = j?.error?.detail;
  const tried = Array.isArray(j?.error?.tried) ? j.error.tried : null;

  // detail 可能是嵌套的 JSON 信封，取里面的 msg / displayMsg
  let extra = typeof detail === 'string' ? detail : '';
  if (extra) {
    try {
      const nested = JSON.parse(extra);
      extra = nested?.msg || nested?.displayMsg || extra;
    } catch { /* 不是 JSON，保持原样 */ }
  }

  // 多账号全部失败：message 里已经带了逐账号原因（代理拼的），
  // 这里再兜一层，防止 message 被截断时用户看不到关键信息。
  let body;
  if (friendly) {
    // 两者内容重复时只留一份，否则拼起来啰嗦
    body = extra && !String(extra).includes(String(friendly))
      ? `${friendly}：${String(extra).slice(0, 300)}`
      : String(friendly);
  } else {
    body = extra ? String(extra) : raw;
  }

  if (tried && tried.length > 1) {
    const lines = tried
      .map((t) => `  · ${t.name || t.id}：${kindLabel(t.kind)}`)
      .join('\n');
    // 逐账号明细如果已经在 message 里了就不重复贴
    if (!body.includes('：') || !tried.every((t) => body.includes(t.name || ''))) {
      body = `${body}\n各账号情况：\n${lines}`;
    }
  }
  return body;
}

// ── 消息转换：VS Code → OpenAI ────────────────────────────────────
// VS Code 只公开了 User / Assistant；System（内部值 3）未导出，
// 所以按扩展惯例用数字兜底。
const ROLE_SYSTEM = 3;

function mapRole(role) {
  if (role === vscode.LanguageModelChatMessageRole.Assistant) return 'assistant';
  if (role === vscode.LanguageModelChatMessageRole.User) return 'user';
  if (role === ROLE_SYSTEM) return 'system';
  return 'user';
}

// LanguageModelDataPart 承载图片等二进制内容。它是较新的 API，
// 旧版 VS Code 上可能不存在 —— 所以用 typeof 守卫而不是直接 instanceof。
function isDataPart(part) {
  const Ctor = vscode.LanguageModelDataPart;
  if (typeof Ctor !== 'function') return false;
  try {
    return part instanceof Ctor;
  } catch {
    return false;
  }
}

/**
 * 是不是「思考内容」part？
 *
 * `LanguageModelThinkingPart` 是较新的 API（1.150+ 才有实例可用），
 * 旧版 VS Code 上构造函数不存在 —— 必须 typeof 守卫，否则 instanceof 会抛。
 */
function isThinkingPart(part) {
  const Ctor = vscode.LanguageModelThinkingPart;
  if (typeof Ctor !== 'function') return false;
  try {
    return part instanceof Ctor;
  } catch {
    return false;
  }
}

// 把「文本 + 若干图片」组装成 OpenAI 兼容的 content。
// 没有图片时保持纯字符串（兼容性最好），有图片才升级成多模态数组。
function buildContent(text, images) {
  if (!images.length) return text;
  const arr = [];
  if (text) arr.push({ type: 'text', text });
  for (const img of images) {
    arr.push({
      type: 'image_url',
      image_url: { url: `data:${img.mime};base64,${img.b64}` },
    });
  }
  return arr;
}

function toOpenAIMessages(messages) {
  const out = [];

  for (const msg of messages) {
    const role = mapRole(msg.role);

    let text = '';
    const images = [];
    const toolCalls = [];
    const toolResults = [];
    // 历史 assistant 消息里的「思考内容」。
    //
    // 为什么收集它（2026-12-11 加，参考 vizards.deepseek-v4-for-copilot）：
    // Copilot Chat 会把上一轮的思考以 LanguageModelThinkingPart 的形式塞进历史。
    // 如果不处理，这些 part 会被**静默丢弃** —— 模型看不到自己上一轮怎么想的，
    // 只能从正文反推。实测这会让思考风格漂移（更容易切回英文、更短）。
    //
    // 上游 OpenAI 兼容字段叫 reasoning_content，和 assistant 消息同级。
    let thinking = '';

    for (const part of msg.content) {
      if (part instanceof vscode.LanguageModelTextPart) {
        text += part.value;
      } else if (role === 'assistant' && isThinkingPart(part)) {
        // LanguageModelThinkingPart.value 可能是字符串或字符串数组
        const v = part.value;
        thinking += Array.isArray(v) ? v.join('') : (typeof v === 'string' ? v : '');
      } else if (isDataPart(part)) {
        // 图片 → OpenAI image_url（data URL 内联）
        const mime = String(part.mimeType || '');
        if (mime.startsWith('image/')) {
          try {
            images.push({ mime, b64: Buffer.from(part.data).toString('base64') });
          } catch { /* 读不出字节就跳过 */ }
        }
      } else if (part instanceof vscode.LanguageModelToolCallPart) {
        toolCalls.push({
          id: part.callId,
          type: 'function',
          function: { name: part.name, arguments: JSON.stringify(part.input ?? {}) },
        });
      } else if (part instanceof vscode.LanguageModelToolResultPart) {
        let content = '';
        for (const p of part.content) {
          if (p instanceof vscode.LanguageModelTextPart) content += p.value;
        }
        toolResults.push({ callId: part.callId, content });
      }
    }

    if (role === 'assistant') {
      if (text || toolCalls.length || thinking) {
        const m = { role: 'assistant', content: text || '' };
        if (toolCalls.length) m.tool_calls = toolCalls;
        // 把历史思考回填给上游。空字符串不传（有些模型会因此拒绝请求）。
        if (thinking.trim()) m.reasoning_content = thinking;
        out.push(m);
      }
    } else if (text || images.length) {
      out.push({ role, content: buildContent(text, images) });
      if (images.length) log(`消息含 ${images.length} 张图片（${images.map((i) => i.mime).join(', ')}）`);
    }

    for (const tr of toolResults) {
      out.push({ role: 'tool', tool_call_id: tr.callId, content: tr.content });
    }
  }

  return out;
}

function toOpenAITools(tools) {
  if (!Array.isArray(tools) || !tools.length) return undefined;
  return tools.map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: t.inputSchema ?? { type: 'object', properties: {} },
    },
  }));
}

// ── SSE 解析 ──────────────────────────────────────────────────────
async function* readSSE(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const raw of lines) {
        const line = raw.trim();
        if (!line || line.startsWith(':')) continue;
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') return;
        try {
          yield JSON.parse(payload);
        } catch { /* 跳过坏行 */ }
      }
    }

    // 上游不保证最后一行以换行结尾，EOF 时把残留的 data 行也处理掉
    const tail = buffer.trim();
    if (tail.startsWith('data:')) {
      const payload = tail.slice(5).trim();
      if (payload && payload !== '[DONE]') {
        try {
          yield JSON.parse(payload);
        } catch { /* 跳过坏行 */ }
      }
    }
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
}

// ── Token 估算（粗略，1 token ≈ 3.5 字符，中英文混合） ─────────────
function estimateTokens(text) {
  if (!text) return 0;
  let cjk = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (code >= 0x2e80) cjk++;
  }
  const other = text.length - cjk;
  return Math.ceil(cjk / 1.5 + other / 4);
}

function safeJson(v) {
  try {
    return JSON.stringify(v) ?? '';
  } catch {
    return '';
  }
}

/**
 * 估算一条消息里所有 part 的 token。
 *
 * ⚠️ 以前只统计 LanguageModelTextPart，工具调用 / 工具结果 / 图片**全算 0**，
 * 导致 agent 模式下上下文占用严重偏低（工具结果是真实上下文的大头）。
 * 这里按 part 类型分类统计 —— 做法参考 vizards.deepseek-v4-for-copilot
 * 的 provider/tokens.js，但只保留对我们有意义的几类。
 */
function estimateContentTokens(parts) {
  if (!Array.isArray(parts)) return 0;
  const DataPart = vscode.LanguageModelDataPart;
  const CallPart = vscode.LanguageModelToolCallPart;
  const ResultPart = vscode.LanguageModelToolResultPart;
  let total = 0;
  for (const part of parts) {
    if (!part) continue;
    if (part instanceof vscode.LanguageModelTextPart) {
      total += estimateTokens(part.value);
    } else if (typeof CallPart === 'function' && part instanceof CallPart) {
      // callId + 名字 + 参数 JSON 都是真实上下文
      total += estimateTokens(part.callId || '') + estimateTokens(part.name || '');
      total += estimateTokens(safeJson(part.input));
    } else if (typeof ResultPart === 'function' && part instanceof ResultPart) {
      total += estimateTokens(part.callId || '');
      // 工具结果本身是 part 数组，递归下去；不能被识别就退化成序列化长度
      const nested = estimateContentTokens(part.content);
      total += nested > 0 ? nested : estimateTokens(safeJson(part.content));
    } else if (typeof DataPart === 'function' && part instanceof DataPart) {
      const mime = String(part.mimeType || '');
      if (mime === USAGE_MIME) continue; // 我们自己上报的 usage，不算上下文
      // 图片：上游会把它压成一小段文字描述，给个保守常量而不是按字节数算。
      // 384 是参考插件（tokens.js 的 IMAGE_PART_FIXED_TOKENS）实测出来的值，
      // 比按字节数估可靠。
      if (mime.startsWith('image/')) { total += 384; continue; }
      // 文档等其它二进制：按字节数估，但要封顶，避免一个大附件吃满预算
      total += Math.min(Math.floor((part.data?.byteLength || 0) / 4), 4000);
    } else if (isThinkingPart(part)) {
      // 历史思考也是真实上下文（我们 1.0.6 起会把它回填给上游），必须算进去。
      // ⚠️ 不能靠下面的「未知 part 序列化兜底」—— `JSON.stringify(part)` 会把
      //    id 等元数据也算进来，偏高。ThinkingPart.value 可能是 string 或 string[]。
      const v = part.value;
      if (typeof v === 'string') total += estimateTokens(v);
      else if (Array.isArray(v)) for (const s of v) total += estimateTokens(String(s ?? ''));
    } else {
      // 未知 part（含 PromptTsxPart 等）：用序列化长度粗略兜底
      total += estimateTokens(safeJson(part));
    }
  }
  return total;
}

// ── 上下文用量上报 ────────────────────────────────────────────────
// Copilot Chat 的「上下文窗口 0/1M」进度条靠 provider 上报的 usage 数据驱动。
// 格式由 Copilot 自己约定（mime = "usage"），参照
// vizards.deepseek-v4-for-copilot 的 stream.js → reportCopilotContextUsage()：
//
//   progress.report(new LanguageModelDataPart(
//     new TextEncoder().encode(JSON.stringify({
//       prompt_tokens, completion_tokens, total_tokens,
//       prompt_tokens_details: { cached_tokens },
//     })),
//     'usage',
//   ));
//
// 不报的话界面永远显示 0/1M（实测 WorkBuddy 上游是**会**返回 usage 的，
// 只是本扩展一直没解析，属于漏做，不是上游限制）。
const USAGE_MIME = 'usage';

function reportUsage(progress, usage) {
  if (!usage || typeof usage !== 'object') return;
  const prompt = Number(usage.prompt_tokens);
  const completion = Number(usage.completion_tokens);
  if (!Number.isFinite(prompt) && !Number.isFinite(completion)) return;

  const data = {
    prompt_tokens: Number.isFinite(prompt) ? prompt : 0,
    completion_tokens: Number.isFinite(completion) ? completion : 0,
    total_tokens: Number.isFinite(Number(usage.total_tokens))
      ? Number(usage.total_tokens)
      : (Number.isFinite(prompt) ? prompt : 0) + (Number.isFinite(completion) ? completion : 0),
    prompt_tokens_details: {
      cached_tokens: Number(usage.prompt_tokens_details?.cached_tokens
        ?? usage.prompt_cache_hit_tokens ?? 0) || 0,
    },
  };

  try {
    const Ctor = vscode.LanguageModelDataPart;
    if (typeof Ctor !== 'function') return; // 旧版 VS Code 没有这个 API
    progress.report(new Ctor(new TextEncoder().encode(JSON.stringify(data)), USAGE_MIME));
    log(`上下文用量：prompt=${data.prompt_tokens} completion=${data.completion_tokens}`);
  } catch (e) {
    log('上报上下文用量失败：', e?.message || e);
  }
}

// ── 思考内容（LanguageModelThinkingPart） ─────────────────────────
// 用途：把上游 delta.reasoning_content 显示成 Copilot Chat 里可折叠的「思考」块。
// 参考实现：vizards.deepseek-v4-for-copilot 的 provider/stream.js → handleThinking()。
//
// 两条硬要求（2026-11-05 与官方 API 对照实测，缺任一条界面上就是一串
// 「Thought for 1s」碎片而不是一整块）：
//   1. 同一轮连续思考的所有 part 必须带**同一个 id**（正文 / 工具调用打断后清空，
//      下一段思考才另起一块）。参照做法：
//        state.reasoningRunId ??= randomUUID();
//        progress.report(new LanguageModelThinkingPart(text, state.reasoningRunId));
//   2. 上游把 reasoning_content 拆成 1~4 字符的碎片，攒到几十字符再上报，
//      否则一次回答会生成几十个 part。
let thinkingSupported = null;

function reportThinking(progress, text, runId) {
  // 兜底：只有空白的「思考」是上游噪音，别在界面上留空块
  if (!text || !text.trim()) return;
  if (thinkingSupported === null) {
    thinkingSupported = typeof vscode.LanguageModelThinkingPart === 'function';
    log('LanguageModelThinkingPart 运行时可用：', thinkingSupported);
  }
  if (!thinkingSupported) return;
  try {
    progress.report(new vscode.LanguageModelThinkingPart(text, runId));
  } catch (e) {
    thinkingSupported = false;
    log('ThinkingPart 上报失败，本次起禁用：', e?.message || e);
  }
}

// ── Provider ──────────────────────────────────────────────────────
class WorkBuddyProvider {
  constructor(context) {
    this._onDidChange = new vscode.EventEmitter();
    this.onDidChangeLanguageModelChatInformation = this._onDidChange.event;
    this._context = context;
  }

  async provideLanguageModelChatInformation(options, token) {
    // 分组：`chatLanguageModels.json` 里每个 vendor=workbuddy 的条目会被
    // VS Code 单独调用一次，`options.group` 是组名，`options.configuration`
    // 是该条目里除 vendor/name/settings 之外的字段（我们用 workbuddyAccount）。
    //
    // ⚠️ 另有一次**不带 group** 的默认调用（源码 _resolveAllLanguageModels 里
    //    `provideLanguageModelChatInfo({silent})`），结果会渲染成一个以 vendor
    //    displayName（"WorkBuddy"）为标题的组。我们已经按账号分了组，如果那次
    //    也把全部模型返回，下拉框里就会多出一个「所有账号混在一起」的重复组。
    //    所以：只要配置文件里已有我们的分组，默认调用就返回空数组。
    const groupName = typeof options?.group === 'string' ? options.group : '';
    const wantAccount = String(options?.configuration?.workbuddyAccount ?? '').trim();
    // 分组所属区域（syncAccountGroups 写入）。老配置没有这个字段 → ''，
    // 过滤时退回「只按账号匹配」的旧行为。
    const wantRegion = normRegionOrEmpty(options?.configuration?.workbuddyRegion);

    // 诊断：把每次调用都记下来（排查「启动时混组」用，2026-11-22）
    const hasGroups = hasAccountGroups(this._context);

    // ── 无组调用：绝不能返回「全部账号混在一起」 ──────────────────
    // 两条路都会走到这里：
    //   · 正常情况：配置里已有分组 → 直接返回空，让 VS Code 走分组调用
    //   · 冷启动竞态：分组还没写进去 → 等一小会儿再看，避免把混合组
    //     喂给 VS Code 并被写进 chat.cachedLanguageModels.v2 缓存
    if (!wantAccount) {
      if (hasGroups) {
        log('[provider] 无组调用 → 返回空（已有分组）');
        return [];
      }
      // 还没分组：先确认到底有没有账号，没账号就直接空
      const cnt = await checkAccountCount().catch(() => 0);
      if (cnt > 0) {
        log(`[provider] 无组调用但分组未就绪（账号 ${cnt} 个）→ 等分组…`);
        await waitGroupsReady(8000);
        if (hasAccountGroups(this._context)) {
          log('[provider] 分组已就绪 → 返回空');
          return [];
        }
        log('[provider] 等分组超时，仍无分组 → 返回空，避免混合组');
      }
      // 没账号 或 等超时：一律返回空。
      // 返回全部模型会造成混合组 + 缓存污染，代价远大于「暂时没有模型」。
      return [];
    }

    log(
      `[provider] 分组调用 rawOptions=${JSON.stringify(options)} ` +
      `groupType=${typeof options?.group} account=${wantAccount}`
    );

    let models;
    try {
      models = await fetchModels();
    } catch (e) {
      log('拉模型失败：', e?.message || e);
      // 抛错会让 VS Code 显示警告，而不是静默空列表
      throw new Error(
        '无法连接 WorkBuddy 代理：' + (e?.message || String(e)) +
        '\n可在命令面板执行「WorkBuddy: 显示日志」查看详情。'
      );
    }

    // 没登录账号 → 返回空列表，别给用户一堆点下去就报错的模型。
    // 引导提示由 activate() 负责弹（只弹一次）。
    const accountCount = await checkAccountCount();
    if (accountCount === 0) {
      log('当前没有已登录账号，返回空模型列表');
      output.appendLine('尚未登录任何 WorkBuddy 账号（命令面板 → WorkBuddy: 登录账号）');
      return [];
    }

    let chat = models.filter((m) => m.is_media !== true);

    // 带账号的分组：只保留该账号的模型（workbuddyAccount 可以填 id 或昵称）
    if (wantAccount) {
      // ⚠️ 必须连区域一起匹配。`workbuddyAccountId()` 不看区域，同一个 uin
      //    在国内站和国际站算出来的 id 完全相同 —— 只按 id 过滤会让
      //    「国内 · 初見」组里出现国际站的模型（反之亦然），用户根本分不清
      //    哪个模型花哪个区的积分（issue #1）。
      //    `wantRegion` 为空 = 老配置（没有 workbuddyRegion 字段），退回只按账号匹配。
      const hit = chat.filter((m) => {
        const byAccount = m.account_id === wantAccount || m.account_name === wantAccount;
        if (!byAccount) return false;
        if (!wantRegion) return true;
        // 老代理没有 account_region 字段 → 视为与分组同区（保持旧行为）
        return !m.account_region || m.account_region === wantRegion;
      });
      if (hit.length) {
        chat = hit;
      } else {
        // 账号没了（退登/改名）→ 不要把整组清空，退回全部，避免下拉框里凭空少东西
        log(`分组「${groupName || '?'}」指定的账号 ${wantAccount} 不存在，本组退回全部模型`);
      }
    }

    return chat.map((m) => {
      const ctx = Number(m.context_length) || 128000;
      const maxOut = Number(m.max_output_tokens) || 32000;
      // base_name 是代理给的「不带账号后缀」的干净模型名；老版本代理没有这个
      // 字段，用 base_id / id 兜底。分组里组名已标明账号，名字里不再重复。
      const clean = m.base_name || m.base_id || m.id;

      // ── 名字后缀：倍率 + 预设的真实模型 ──────────────────────────────
      //
      // 为什么放在**名字**里而不是 `detail` 里（2026-12-12 用户要求）：
      //   VS Code 模型下拉框的 tooltip 渲染的是
      //     `名称 · <configurationSchema 当前值> · <上下文>`，
      //   其中「标准」是思考档位的当前选中值（high 的 label），
      //   `detail` 只被用来取上下文那一小段。所以把倍率塞进 `detail`
      //   在 tooltip 里根本看不到 —— 只有放进 `name` 才两处都可见。
      //
      // 免费写「×0」而不是「免费」：用户明确要求，且「×0」和 ×0.11 / ×1.62
      // 是同一套量纲，一眼能比大小。
      //
      // ⚠️ 预设（快速/均衡/极致…）的倍率是「档位名义价」——实测国内「快速」标
      //    ×0.15 实际走免费的 hy4-flash-free。所以加「≈」表明不是精确值。
      const mult = typeof m.credit_multiplier === 'number' ? m.credit_multiplier : null;
      const isPreset = m.is_preset === true;
      const multTag = mult === null ? '' : `${isPreset ? '≈' : ''}×${mult}`;
      // 预设别名：括号里补真实模型。`preset_observed` 由代理按**区域**给出
      // （只有国内站有 —— 国际站的 fast/balanced/primary/max 是独立模型，
      //  不是别名，不能标「真实模型」）。
      const realTag = isPreset && typeof m.preset_observed === 'string' && m.preset_observed
        ? m.preset_observed
        : '';

      const tags = [realTag, multTag].filter(Boolean);
      const baseName = tags.length ? `${clean}（${tags.join(' · ')}）` : clean;
      const name = wantAccount
        ? baseName
        : `${baseName} · ${m.account_name || ''}`.replace(/ · $/, '');

      // 思考档位面板：只对「上游声明了 reasoning 能力」的模型出现。
      // 旧版 VS Code 会忽略这个字段，行为退回默认档。
      const thinkSchema = buildThinkingSchema(m);
      const thinkHint = thinkSchema
        ? `\n思考档位：${thinkSchema.properties.reasoningEffort.enum.length} 档可选`
        : '';
      // 积分倍率：同一次对话 kimi-k3-1（×1.62）花的是 deepseek-v4.1-flash
      // （×0.11）的 15 倍。名字里已经带 ×N，这里只补充说明。
      const rateHint = modelRateHint(m);
      return {
        id: m.id,
        name,
        family: 'workbuddy',
        version: '1.0.0',
        detail: `${Math.round(ctx / 1000)}k 上下文 · WorkBuddy`,
        tooltip:
          `${baseName}\n${ctx} 上下文 / ${maxOut} 输出\nWorkBuddy 积分计费` +
          rateHint +
          (m.account_name ? `\n账号：${m.account_name}${m.account_current ? '（桌面端当前选中）' : ''}` : '') +
          (groupName ? `\n分组：${groupName}` : '') +
          thinkHint,
        maxInputTokens: ctx,
        maxOutputTokens: maxOut,
        isUserSelectable: true,
        capabilities: {
          toolCalling: m.supports_tool_call !== false,
          imageInput: m.supports_images === true,
        },
        // 可选字段：新版 VS Code 渲染成「思考模式」按钮组，旧版忽略
        ...(thinkSchema ? { configurationSchema: thinkSchema } : {}),
      };
    });
  }

  async provideLanguageModelChatResponse(model, messages, options, progress, token) {
    const url = getProxyUrl() + '/chat/completions';
    const tools = toOpenAITools(options?.tools);

    // 模型 id 可能带账号前缀 `@<accountId>|<model>`：
    // 用户在下拉框里选了哪个账号的模型，状态栏就显示那个账号的余额。
    const parsed = parseAccountModelId(model.id);

    const body = {
      model: model.id,
      messages: toOpenAIMessages(messages),
      stream: true,
      stream_options: { include_usage: true },
    };
    if (tools) body.tools = tools;
    if (model.maxOutputTokens) body.max_tokens = Math.min(model.maxOutputTokens, 32000);

    // 用户选的思考档位（模型详情页的「思考模式」按钮组）。
    //
    // ⚠️ 这是**省钱的主要开关**：上游默认档多为 high，思考 token 与正文一样计费。
    //    'none' = 完全关闭思考 → 不传 reasoning_effort（代理会套默认档，
    //    所以还需要一个显式标记让它跳过）。
    //    没选过（undefined）就不传，保持旧行为。
    const effort = readConfiguredEffort(options);
    if (effort && effort !== 'none') {
      body.reasoning_effort = effort;
      log('思考档位：' + effort);
    } else if (effort === 'none') {
      // 用内部标记告诉代理「别套默认档」，代理会把它删掉再发上游
      body.__disable_reasoning = true;
      log('思考档位：停用');
    }

    log('POST', url, 'model=' + model.id, 'tools=' + (tools?.length ?? 0));

    // 跟上用户实际选的账号（不阻塞请求，失败也不影响对话）。
    // 区域取模型 id 前缀里的那个 —— 同 uin 两区同 id 时，
    // 只有前缀能区分这是国际站的模型还是国内站的模型。
    if (parsed) {
      trackAccount(parsed.accountId, { region: parsed.region }).catch(() => {});
    }

    const ac = new AbortController();
    const sub = token.onCancellationRequested(() => ac.abort());

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer ' + getApiKey(),
        },
        body: JSON.stringify(body),
        signal: ac.signal,
      });

      if (!res.ok) {
        const txt = await res.text().catch(() => '');
        const msg = parseUpstreamError(txt);
        // 401/403 才和登录有关；其它状态码别让用户白重登一次
        const hint = res.status === 401 || res.status === 403
          ? '\n登录可能已失效：命令面板 → 「WorkBuddy: 登录账号」重新登录。'
          : '';
        throw new Error(`WorkBuddy 返回 HTTP ${res.status}: ${String(msg).slice(0, 500)}${hint}`);
      }

      // 代理发现「本要用你选的账号，但它在冷却/不可用，自动换了一个」时，
      // 会在响应头里说明。必须告诉用户 —— 换号意味着消耗另一个账号的积分。
      //
      // ⚠️ 但必须去重：用户选中的账号一旦欠费/失效，后面每一轮对话都会被换号。
      //    不去重就是「每发一条消息弹一次警告」，几轮下来全是红条。
      //    同一个「A → B」组合 10 分钟内只提醒一次。
      //
      // ⚠️ 还有一件更隐蔽的事：状态栏和钱包必须**跟着换**。
      //    他们跟的是 `trackedAccountId`（用户在下拉框里选的账号），
      //    但这次请求实际是另一个账号在花钱。不改的话用户会看到
      //    「提示说切到了 B，钱包还在显示 A 的余额」——两边对不上，比不提示更糟。
      const foFrom = res.headers.get('x-wb-failover-from');
      const foTo = res.headers.get('x-wb-failover-to');
      if (foFrom && foTo) {
        const from = safeDecode(foFrom);
        const to = safeDecode(foTo);
        const fromId = safeDecode(res.headers.get('x-wb-failover-from-id') || '');
        const toId = safeDecode(res.headers.get('x-wb-failover-to-id') || '');
        const foKind = safeDecode(res.headers.get('x-wb-failover-kind') || '');
        const foRegion = res.headers.get('x-wb-failover-region') === 'global' ? 'global' : 'cn';
        log(`[换号] ${from} → ${to}${foKind ? `（原因：${kindLabel(foKind)}）` : ''}`);

        // 让状态栏 / 钱包跟踪到真正在用的账号（force：立刻重查余额）
        if (toId) {
          trackAccount(toId, { force: true, region: foRegion }).catch(() => {});
          // 钱包快照也作废，下次点开会重新拉（否则还显示旧账号的高亮）
          poolSnapshot = { ...poolSnapshot, at: 0 };
          // 模型下拉框也跟过去 —— 否则它仍指着 A，下一轮又要重走一次
          // 「A 失败 → 换 B」，而且用户看到的和实际在用的对不上。
          // 只换账号段，模型名不变（这是用户选的东西，不能替他改）。
          try {
            if (followModelSelection(context, toId, foRegion)) {
              // 我们自己写的库，别让监听器当成用户操作再跟一遍
              trackedAccountId = toId;
              trackedRegion = normRegion(foRegion);
              selectedModelSig = '';
            }
          } catch { /* 改不动就只提醒，不影响本轮对话 */ }
        }

        const pair = `${from}\u0000${to}`;
        if (pair !== lastFailoverNotice.pair || Date.now() - lastFailoverNotice.at > FAILOVER_NOTICE_TTL_MS) {
          lastFailoverNotice = { pair, at: Date.now() };
          // 原因必须说清楚：用户要能分清「额度用尽」和「账号被封」
          const why = foKind ? `（${kindLabel(foKind)}）` : '';
          const hint = foKind && /credit/i.test(foKind) ? '\n充值时注意：切回来的账号可能已欠费。' : '';
          void vscode.window.showWarningMessage(
            `WorkBuddy：「${from}」暂时不可用${why}，已自动改用「${to}」继续（消耗的是后者的积分）${hint}`
          );
        }
      }

      const pendingToolCalls = new Map();
      let reasoningChars = 0;
      let contentChars = 0;
      // 上游在最后一个 chunk 里给 usage（请求已带 include_usage: true），
      // 记下来在收尾时上报给 Copilot Chat 用于绘制上下文占用。
      let usageReported = null;

      const { feedThinking, endThinkingRun } = createThinkingReporter(progress);

      for await (const chunk of readSSE(res.body)) {
        if (token.isCancellationRequested) break;

        // usage 出现在最后一个 chunk（此时 choices 里通常只有一个空 delta）
        if (chunk.usage) {
          usageReported = chunk.usage;
          // 见到 usage 就说明这一轮彻底结束了，下一轮思考必须另起一块
          // （参考插件在 onUsage 里也做同样的事）
          endThinkingRun();
        }

        const choice = chunk.choices?.[0];
        if (choice) {
          const delta = choice.delta || {};

          // 思考内容：逐 delta 直接上报，runId 在连续思考期间保持不变。
          // 只有正文 / 工具调用 / finish_reason 才会打断当前这一块。
          if (delta.reasoning_content) {
            reasoningChars += delta.reasoning_content.length;
            feedThinking(delta.reasoning_content);
          }

          if (delta.content) {
            endThinkingRun();
            contentChars += delta.content.length;
            progress.report(new vscode.LanguageModelTextPart(delta.content));
          }

          // ⚠️ 必须判 length：上游每个 chunk 都带 `tool_calls: []`，
          //    只判 isArray 会在每个 delta 触发 endThinkingRun()，
          //    把思考流切成 1~10 字符的碎片（2026-11-05 取证日志确认）。
          if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) {
            endThinkingRun();
            for (const tc of delta.tool_calls) {
              const idx = tc.index ?? 0;
              let cur = pendingToolCalls.get(idx);
              if (!cur) {
                cur = { id: tc.id || '', name: '', args: '' };
                pendingToolCalls.set(idx, cur);
              }
              if (tc.id) cur.id = tc.id;
              if (tc.function?.name) cur.name += tc.function.name;
              if (tc.function?.arguments) cur.args += tc.function.arguments;
            }
          }

          if (choice.finish_reason) {
            endThinkingRun();
            // 收尾时把累积的工具调用一次性发出
            for (const [idx, tc] of pendingToolCalls) {
              let input = {};
              try { input = tc.args ? JSON.parse(tc.args) : {}; } catch { input = { _raw: tc.args }; }
              progress.report(new vscode.LanguageModelToolCallPart(
                tc.id || `call_${idx}_${Date.now()}`,
                tc.name,
                input,
              ));
            }
            pendingToolCalls.clear();
          }
        }
      }

      endThinkingRun();

      // 收尾上报上下文用量（必须在所有 part 之后，Copilot 按顺序消费）
      reportUsage(progress, usageReported);

      if (token.isCancellationRequested) log('已取消');
      else log(`完成：正文 ${contentChars} 字符，思考 ${reasoningChars} 字符`);
    } finally {
      sub.dispose();
    }
  }

  async provideTokenCount(model, text, token) {
    // ⚠️ `model` 在这里是**模型 id 字符串**，不是对象 ——
    //    workbench 的 computeTokenLength(o,e,t) 直接把 id 传下来。
    //    早先写 `model?.id` 导致这段逻辑从未生效（见上面的长注释）。
    //    主路径现在是监听 state.vscdb，这里只作为「对端调用时顺手对齐」。
    const idStr = typeof model === 'string' ? model : (model?.id ?? '');
    const parsed = parseAccountModelId(idStr);
    if (parsed) {
      const wantRegion = parsed.region || regionOfAccount(parsed.accountId);
      if (parsed.accountId !== trackedAccountId || wantRegion !== trackedRegion) {
        trackAccount(parsed.accountId, { force: false, region: wantRegion }).catch(() => {});
      }
    }

    if (typeof text === 'string') return estimateTokens(text);
    let total = 0;
    try {
      total = estimateContentTokens(text?.content);
    } catch { /* ignore */ }
    return Math.max(1, total);
  }
}

// ── 自动更新（GitHub Release）─────────────────────────────────────
// 为什么必须自己做：VS Code 自带的「自动更新」勾选框对 vsix 装的扩展**无效**。
// 源码里 `get outdated()` 第一个条件就是 `if (!this.gallery || !this.local) return false;`
// —— 从 vsix 装的扩展没有 gallery 元数据，永远不算 outdated，自动更新器不看它。
// （2026-11-23 查 workbench.desktop.main.js 确认。）

/** 版本号比较：a > b 返回正数，a < b 返回负数，相等返回 0。忽略前缀 v。 */
function compareVersions(a, b) {
  const parse = (v) => String(v || '').replace(/^v/i, '').split('-')[0].split('.').map((n) => Number(n) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

/** 当前扩展版本。优先问 VS Code（权威），其次读随包的 package.json。 */
function currentVersion() {
  try {
    const fromHost = extensionContext?.extension?.packageJSON?.version;
    if (fromHost) return String(fromHost);
  } catch { /* 继续 */ }
  try {
    return String(require('./package.json').version || '0.0.0');
  } catch {
    return '0.0.0';
  }
}

// ── 更新用的网络层 ────────────────────────────────────────────────
// 底层的 http/https / SOCKS5 / CONNECT 隧道都在 update-net.js
// （不依赖 vscode，可以用 Node 直接跑测试）。这里只保留
// 「跟 VS Code 配置/日志打交道」的那层薄封装。
//
// ⚠️ 不能用内置 fetch：扩展宿主里的 fetch（undici）不经过 @vscode/proxy-agent
//    给 http/https 打的补丁，不读 http.proxy，也不读系统代理。
//    国内用户不开 TUN 时直连 api.github.com 必然超时（2026-11-23 实测）。

const { parseProxy, normalizeProxyUrl, systemProxy, httpGet, readStreamAll } = require('./update-net');
const { parseReleaseAtom, parseExpandedAssets } = require('./release-parse');

/** 读某个配置节里的 proxy 字段（string） */
function configProxyOf(section) {
  try {
    const v = vscode.workspace.getConfiguration(section).get('proxy');
    return typeof v === 'string' ? v.trim() : '';
  } catch {
    return '';
  }
}

/** 跟随 VS Code 的 http.proxyStrictSSL（公司自签证书代理需要关掉校验） */
function strictSSLSetting() {
  try {
    return vscode.workspace.getConfiguration('http').get('proxyStrictSSL') !== false;
  } catch {
    return true;
  }
}

let cachedDetectedProxy; // undefined = 还没探测过

/** 探测可用代理。返回 '' 表示直连。 */
function detectProxyUrl() {
  if (cachedDetectedProxy !== undefined) return cachedDetectedProxy;

  // http.proxy 若是 PAC 脚本地址，我们**不支持**，跳过它继续往下找系统代理。
  const fromVSCode = configProxyOf('http');
  const vsCodeUsable = fromVSCode && parseProxy(fromVSCode).type !== 'pac' ? normalizeProxyUrl(fromVSCode) : '';

  const fromEnv =
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    process.env.ALL_PROXY ||
    process.env.all_proxy ||
    '';

  // 系统代理探测要跑子进程（reg/scutil/gsettings），只跑一次
  const fromSystem = systemProxy();
  cachedDetectedProxy = vsCodeUsable || normalizeProxyUrl(fromEnv) || fromSystem;

  // 把探测依据整个记下来 —— 用户报「连不上」时，这几行就能定位问题
  ulog(
    `代理探测：http.proxy=${JSON.stringify(fromVSCode)} env=${JSON.stringify(fromEnv)} ` +
      `system=${JSON.stringify(fromSystem)} → 采用 ${JSON.stringify(cachedDetectedProxy || '（直连）')}`
  );
  return cachedDetectedProxy;
}

/** 直连失败一次后记忆「本机需要代理」，后续请求直接走隧道 */
let preferProxy = false;

/** 清掉探测缓存（用户改了代理设置后手动重查用） */
function invalidateProxyCache() {
  cachedDetectedProxy = undefined;
  preferProxy = false;
}

/**
 * 带代理兜底的 GET。
 *
 * 顺序：
 *   1. 用户显式配了 `connect-workbuddy.proxy` → 直接走隧道（用户说了算）
 *   2. 没有显式配置 → **先直连**。VS Code 的 proxy-agent 若已生效，
 *      直连其实已经走了系统代理，不会走到第 3 步
 *   3. 直连失败且探测到代理 → 走隧道重试，并记住这次教训
 */
async function httpGetSmart(url, opts = {}) {
  const strictSSL = strictSSLSetting();
  const explicit = normalizeProxyUrl(configProxyOf(SECTION));
  const host = safeHost(url);

  if (explicit) {
    ulog(`GET ${host} → 走显式代理 ${explicit}（strictSSL=${strictSSL}）`);
    return httpGet(url, { ...opts, proxy: explicit, strictSSL });
  }

  if (preferProxy) {
    const detected = detectProxyUrl();
    if (detected) {
      ulog(`GET ${host} → 走已探测代理 ${detected}（strictSSL=${strictSSL}）`);
      return httpGet(url, { ...opts, proxy: detected, strictSSL });
    }
  }

  try {
    ulog(`GET ${host} → 尝试直连（strictSSL=${strictSSL}）`);
    const r = await httpGet(url, { ...opts, proxy: '', strictSSL });
    ulog(`GET ${host} → 直连成功 HTTP ${r.status}`);
    return r;
  } catch (e) {
    const msg = e?.message || String(e);
    ulog(`GET ${host} → 直连失败：${msg}`);
    const detected = detectProxyUrl();
    if (!detected) {
      ulog(`GET ${host} → 没有探测到可用的代理，放弃`);
      throw e;
    }
    ulog(`GET ${host} → 改走代理 ${detected} 重试`);
    preferProxy = true;
    const r = await httpGet(url, { ...opts, proxy: detected, strictSSL });
    ulog(`GET ${host} → 代理重试成功 HTTP ${r.status}`);
    return r;
  }
}

/** 从 URL 里取 host（解析失败就原样返回，日志用） */
function safeHost(url) {
  try {
    return new URL(url).host;
  } catch {
    return String(url);
  }
}

/**
 * 兜底：GitHub API 被限流时，改用**静态端点**查最新版本和资产。
 *
 * 为什么要这个：
 *   GitHub API 的未认证配额是 **按出口 IP** 算的（60 次/小时），
 *   机场 / 公司 NAT / 校园网的出口 IP 都是共享的，很容易被别人用光
 *   → 403 "API rate limit exceeded"，而且一限就是一小时。
 *
 * 用两个**不消耗 API 配额**的端点（2026-11-23 实测，三平台行为一致）：
 *
 *   1. `/<repo>/releases.atom`                  → 最新 tag + 发布说明
 *   2. `/<repo>/releases/expanded_assets/<tag>` → 资产列表（含 .vsix 文件名）
 *
 * 为什么不直接抓 Release 页面 HTML：
 *   页面里的资产列表是 JS 动态插入的，静态 HTML **一个 .vsix 都没有**
 *   （实测 149 KB 的页面里搜不到）。
 *
 * 解析逻辑放在 release-parse.js（纯函数，可离线单测）。
 *
 * 代价：拿不到 digest（atom/HTML 里都没有），只能靠 HTTPS 保护。
 *       这一点会在弹窗里如实告诉用户，不假装有校验。
 */
async function fetchLatestReleaseFallback() {
  const headers = { 'user-agent': 'Mozilla/5.0 (compatible; vscode-connect-workbuddy-updater)' };

  // ── 第 1 步：atom feed → 版本号 ──────────────────────────────
  const atomUrl = `https://github.com/${RELEASE_REPO}/releases.atom`;
  ulog(`API 不可用，改用静态 atom feed：${atomUrl}`);

  let parsed;
  try {
    const res = await httpGetSmart(atomUrl, { headers, timeout: 20_000 });
    if (res.status !== 200) {
      res.stream.resume();
      ulog(`atom feed 失败：HTTP ${res.status}`);
      return null;
    }
    const xml = (await readStreamAll(res.stream, 4 * 1024 * 1024)).toString('utf8');
    parsed = parseReleaseAtom(xml);
  } catch (e) {
    ulog('atom feed 异常：' + (e?.message || e));
    return null;
  }

  if (!parsed) {
    ulog('atom feed 里没解析出 tag');
    return null;
  }
  const { tag, version, notes, htmlUrl } = parsed;
  ulog(`atom feed 解析成功：${tag}`);

  // ── 第 2 步：expanded_assets → vsix 文件名 ──────────────────
  const assetsUrl = `https://github.com/${RELEASE_REPO}/releases/expanded_assets/${tag}`;
  ulog(`取资产列表：${assetsUrl}`);

  let vsixName = '';
  try {
    const res = await httpGetSmart(assetsUrl, { headers, timeout: 20_000 });
    if (res.status === 200) {
      const html = (await readStreamAll(res.stream, 4 * 1024 * 1024)).toString('utf8');
      vsixName = parseExpandedAssets(html, version);
      ulog(`资产列表解析结果：${vsixName || '（未找到 .vsix）'}`);
    } else {
      res.stream.resume();
      ulog(`expanded_assets 失败：HTTP ${res.status}`);
    }
  } catch (e) {
    ulog('expanded_assets 异常：' + (e?.message || e));
  }

  // 兜底：我们一直用 vscode-connect-workbuddy-<version>.vsix 这个命名
  if (!vsixName) {
    vsixName = `vscode-connect-workbuddy-${version}.vsix`;
    ulog(`按命名规则推断文件名：${vsixName}`);
  }

  // ⚠️ 用 /releases/latest/download/<name>（不是 /releases/download/<tag>/<name>）：
  //    tag 有的带 v 有的不带，latest 别名能绕开这个差异。
  const vsixUrl = `https://github.com/${RELEASE_REPO}/releases/latest/download/${vsixName}`;

  return {
    version,
    vsixUrl,
    vsixName,
    size: 0,
    digest: '',
    notes: notes || '（GitHub API 限流，改从 atom feed 读取，无发布说明）',
    htmlUrl: htmlUrl || `https://github.com/${RELEASE_REPO}/releases/tag/v${version}`,
    // 标记来源，供 UI 提示「为什么没有 SHA256」
    source: 'static',
  };
}



/**
 * 查最新 Release。返回 { version, vsixUrl, digest, notes, htmlUrl } 或 null。
 * 网络失败/没有 Release 都返回 null（调用方静默处理，不打扰用户）。
 */
async function fetchLatestRelease() {
  const url = `https://api.github.com/repos/${RELEASE_REPO}/releases/latest`;
  try {
    const res = await httpGetSmart(url, {
      headers: {
        accept: 'application/vnd.github+json',
        'user-agent': 'vscode-connect-workbuddy-updater',
      },
      timeout: 15_000,
    });
    if (res.status !== 200) {
      const body = (await readStreamAll(res.stream).catch(() => Buffer.alloc(0))).toString('utf8').slice(0, 300);
      ulog(`查 Release 失败：HTTP ${res.status} body=${body}`);
      lastUpdateError = `HTTP ${res.status}`;

      // 403/429 基本都是「未认证请求按出口 IP 限流」（机场节点是共享 IP，很容易撞上）。
      // 这种情况 API 一天都好不了，但 Release 页面还能访问 → 换成页面解析。
      if (res.status === 403 || res.status === 429) {
        const rateLimited = /rate limit|too many requests/i.test(body);
        lastUpdateError = rateLimited ? 'GitHub API 限流（共享出口 IP 用完了）' : `HTTP ${res.status}`;
        ulog(`判定为限流=${rateLimited}，尝试 Release 页面兜底`);
        const fallback = await fetchLatestReleaseFallback();
        if (fallback) {
          lastUpdateError = '';
          return fallback;
        }
        lastUpdateError += '，且 Release 页面也无法解析';
      }
      return null;
    }
    const text = (await readStreamAll(res.stream)).toString('utf8');
    ulog(`查 Release 成功：${text.length} 字节`);
    const j = JSON.parse(text);
    const version = String(j.tag_name || j.name || '').replace(/^v/i, '').trim();
    if (!version) return null;

    // 找 vsix 附件（优先名字里带当前版本号的）
    const assets = Array.isArray(j.assets) ? j.assets : [];
    const vsix = assets.find((a) => /\.vsix$/i.test(a.name || ''))
      || assets.find((a) => /\.vsix$/i.test(a.browser_download_url || ''));
    if (!vsix) {
      log('最新 Release 里没有 .vsix 附件');
      return null;
    }

    // GitHub 会自己算 sha256，格式 "sha256:..."。有就用来校验，没有就只走 HTTPS。
    let digest = '';
    if (typeof vsix.digest === 'string' && vsix.digest.startsWith('sha256:')) {
      digest = vsix.digest.slice(7).toLowerCase();
    } else if (typeof j.body === 'string') {
      // 兜底：允许在 Release 说明里写 `sha256: <64 位 hex>`（老版本 API 没有 digest）
      const m = /sha256[:=]\s*([0-9a-f]{64})/i.exec(j.body);
      if (m) digest = m[1].toLowerCase();
    }

    return {
      version,
      vsixUrl: vsix.browser_download_url,
      vsixName: vsix.name || `vscode-connect-workbuddy-${version}.vsix`,
      size: typeof vsix.size === 'number' ? vsix.size : 0,
      digest,
      notes: typeof j.body === 'string' ? j.body.slice(0, 1200) : '',
      htmlUrl: j.html_url || `https://github.com/${RELEASE_REPO}/releases`,
    };
  } catch (e) {
    const raw = String(e?.message || e);
    // 证书类错误单独给提示：公司代理带自签证书时很常见，用户不知道要关 proxyStrictSSL
    const isCert = /UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT|CERT_|unable to verify|depth zero|certificate/i.test(raw);
    lastUpdateError = isCert
      ? `${raw}\n（证书校验失败。若是公司代理的自签证书，可把 VS Code 设置 http.proxyStrictSSL 设为 false）`
      : raw;
    ulog('查更新异常：' + raw);
    return null;
  }
}

/** 下载 vsix 到临时目录，顺带校验 sha256。返回本地路径。 */
async function downloadVsix(release, progress) {
  const dir = path.join(os.tmpdir(), 'vscode-connect-workbuddy-update');
  fs.mkdirSync(dir, { recursive: true });
  // 清掉上次遗留的 vsix，免得临时目录越积越多
  try {
    for (const f of fs.readdirSync(dir)) {
      if (/\.vsix$/i.test(f)) fs.rmSync(path.join(dir, f), { force: true });
    }
  } catch { /* 清理失败不影响下载 */ }
  const target = path.join(dir, release.vsixName);

  progress?.report({ message: '正在下载…' });
  ulog(`下载开始：${release.vsixUrl}（期望 ${release.size} 字节，digest=${release.digest || '无'}）`);
  const res = await httpGetSmart(release.vsixUrl, {
    headers: { 'user-agent': 'vscode-connect-workbuddy-updater' },
    timeout: 120_000,
  });
  ulog(`下载响应：HTTP ${res.status} content-length=${res.headers['content-length']}`);
  if (res.status !== 200) {
    res.stream.resume();
    throw new Error(`下载失败：HTTP ${res.status}`);
  }

  const total = Number(res.headers['content-length']) || release.size || 0;
  const chunks = [];
  let received = 0;
  for await (const chunk of res.stream) {
    chunks.push(chunk);
    received += chunk.length;
    if (total > 0) {
      const pct = Math.min(100, Math.round((received / total) * 100));
      progress?.report({ message: `正在下载… ${pct}%` });
    }
  }
  const buf = Buffer.concat(chunks);

  // Ⱑ 大小校验只在「没有 sha256 可校」时才当硬错。
  //    有 digest 时它才是权威 —— content-length 在压缩传输/重定向下
  //    可能和实际字节数不一致，拿它当硬错会误报。
  if (!release.digest && release.size && buf.length !== release.size) {
    throw new Error(`下载大小不符（期望 ${release.size}，实际 ${buf.length}）`);
  }

  if (release.digest) {
    progress?.report({ message: '正在校验 SHA256…' });
    const actual = crypto.createHash('sha256').update(buf).digest('hex');
    if (actual !== release.digest) {
      throw new Error(
        `SHA256 校验失败，已中止安装。\n期望：${release.digest}\n实际：${actual}\n` +
        '如果你刚换了网络环境（代理/镜像），请重试；否则请到 GitHub 手动确认。'
      );
    }
    log('SHA256 校验通过');
  } else {
    log('⚠ Release 未提供 sha256，跳过校验（仅靠 HTTPS 保护）');
  }

  fs.writeFileSync(target, buf);
  ulog(`下载完成：${target}（${buf.length} 字节）`);
  return target;
}

/**
 * 完整更新流程：查 → 问 → 下载 → 装 → 提示重载。
 * @param {{silent?:boolean, force?:boolean}} opts
 *   silent=不弹「已是最新/检查失败」；force=忽略「跳过此版本」
 *   （有新版本时即使 silent 也会弹窗问，否则自动检查就毫无意义了）
 */
async function checkForUpdates({ silent = false, force = false } = {}) {
  const cur = currentVersion();
  ulog(`开始检查更新：当前 ${cur}`);
  const latest = await fetchLatestRelease();
  if (!latest) {
    ulog(`检查更新失败：${lastUpdateError || '未知原因'}`);
    if (!silent) {
      const detected = detectProxyUrl();
      const why = lastUpdateError || '未知原因';
      const hint = detected
        ? `已探测到代理 ${detected} 但仍失败，可在设置里显式指定 \`connect-workbuddy.proxy\`。`
        : '如果你访问 GitHub 需要代理，请在设置里填 `connect-workbuddy.proxy`（如 http://127.0.0.1:7897）。';
      const logPath = path.join(os.tmpdir(), 'workbuddy-update.log');
      void vscode.window
        .showWarningMessage(`WorkBuddy：检查更新失败 — ${why}`, '查看日志', '打开设置', '打开日志文件')
        .then((pick) => {
          if (pick === '查看日志') vscode.commands.executeCommand(`${SECTION}.showLogs`);
          else if (pick === '打开设置') {
            vscode.commands.executeCommand('workbench.action.openSettings', 'connect-workbuddy.proxy');
          } else if (pick === '打开日志文件') {
            vscode.commands.executeCommand('vscode.open', vscode.Uri.file(logPath));
          }
        });
      output.appendLine(`[更新] 检查失败：${why}`);
      output.appendLine(`[更新] ${hint}`);
      output.appendLine(`[更新] 排查日志：${logPath}`);
    }
    return { status: 'error', error: lastUpdateError };
  }

  if (compareVersions(latest.version, cur) <= 0) {
    log(`已是最新：${cur}（远端 ${latest.version}）`);
    pendingUpdateVersion = null;
    renderStatusBarForUpdate();
    if (!silent) vscode.window.showInformationMessage(`WorkBuddy 已是最新版本（${cur}）`);
    return { status: 'current', version: cur };
  }

  log(`发现新版本：${cur} → ${latest.version}`);

  // 用户点过「跳过这个版本」就不再问（除非 force）
  const skipped = extensionContext?.globalState.get(UPDATE_SKIP_KEY);
  if (!force && skipped === latest.version) {
    log(`用户跳过 ${latest.version}`);
    pendingUpdateVersion = latest.version;
    renderStatusBarForUpdate();
    return { status: 'skipped', version: latest.version };
  }

  // 先记住有新版本，状态栏可以显示
  pendingUpdateVersion = latest.version;
  renderStatusBarForUpdate();
  const detail = [
    `当前版本：${cur}`,
    `最新版本：${latest.version}`,
    latest.digest
      ? '安装前会校验 SHA256'
      : latest.source === 'static'
        ? '⚠ GitHub API 限流，信息来自静态页面，无法校验 SHA256（仅靠 HTTPS）'
        : '⚠ 该 Release 未提供 SHA256，仅靠 HTTPS 保护',
    '',
    latest.notes ? latest.notes.slice(0, 800) : '（无发布说明）',
  ].join('\n');
  const pick = await vscode.window.showInformationMessage(
    `WorkBuddy 有新版本 ${latest.version}`,
    { modal: true, detail },
    '立即更新',
    '前往 Release 页面',
    `跳过 ${latest.version}`,
  );
  if (!pick) return { status: 'dismissed' };

  if (pick === '前往 Release 页面') {
    await vscode.env.openExternal(vscode.Uri.parse(latest.htmlUrl));
    return { status: 'opened-page' };
  }
  if (pick.startsWith('跳过')) {
    await extensionContext?.globalState.update(UPDATE_SKIP_KEY, latest.version);
    return { status: 'skipped', version: latest.version };
  }

  // ── 下载并安装 ────────────────────────────────────────────────
  try {
    const file = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `WorkBuddy ${latest.version}`, cancellable: false },
      (progress) => downloadVsix(latest, progress)
    );

    output.appendLine(`新版本已下载：${file}`);

    // 调 VS Code 内置命令装本地 vsix（这是唯一受支持的扩展自更新途径）
    await vscode.commands.executeCommand(
      'workbench.extensions.installExtension',
      vscode.Uri.file(file),
    );

    const reload = await vscode.window.showInformationMessage(
      `WorkBuddy ${latest.version} 已安装`,
      { modal: true, detail: '新版本的代码需要重载窗口才会生效。' },
      '立即重载',
      '稍后'
    );
    if (reload === '立即重载') {
      await vscode.commands.executeCommand('workbench.action.reloadWindow');
    }
    return { status: 'installed', version: latest.version, file };
  } catch (e) {
    const msg = String(e?.message || e);
    output.appendLine('自动更新失败：' + msg);
    const pick2 = await vscode.window.showErrorMessage(
      'WorkBuddy：自动更新失败 — ' + msg.split('\n')[0],
      { modal: true, detail: msg },
      '打开 Release 页面',
    );
    if (pick2 === '打开 Release 页面') {
      await vscode.env.openExternal(vscode.Uri.parse(latest.htmlUrl));
    }
    return { status: 'failed', error: msg };
  }
}

/**
 * 启动时的自动检查：每天最多一次，且只在用户没关掉这功能时。
 *
 * ⚠️ 时间戳只在**检查成功**（拿到 Release 且完成版本比较）后才写。
 *    早先是无条件先写，后果是：启动时网络不通 → 检查失败 → 也记了时间戳
 *    → 接下来 24 小时不再重试，哪怕网络早就恢复了。
 *    现在失败就留空，下次启动继续试。
 */
async function maybeAutoCheckUpdates(context) {
  if (vscode.workspace.getConfiguration(SECTION).get('autoUpdate') === false) {
    log('用户关闭了自动检查更新');
    return;
  }
  const last = Number(context.globalState.get(UPDATE_LAST_CHECK_KEY)) || 0;
  const elapsed = Date.now() - last;
  if (elapsed < UPDATE_CHECK_INTERVAL_MS) {
    log(`距上次检查 ${Math.round(elapsed / 60000)} 分钟，跳过（阈值 ${UPDATE_CHECK_INTERVAL_MS / 60000} 分钟）`);
    return;
  }
  log('开始自动检查更新');
  const r = await checkForUpdates({ silent: true }).catch((e) => {
    log('自动检查更新异常：' + (e?.message || e));
    return null;
  });
  if (r && r.status !== 'error') {
    await context.globalState.update(UPDATE_LAST_CHECK_KEY, Date.now());
    log(`自动检查完成（${r.status}），已记录时间戳`);
  } else {
    log('自动检查失败，不记录时间戳（下次启动会重试）');
  }
}

// ── 旧版本共存检测 ────────────────────────────────────────────────
// 0.7.9 起 publisher 从 `local` 改成了 `connect-workbuddy`，扩展 ID 跟着变。
// VS Code 把不同 ID 当成两个**不同扩展**，所以「装新版」不会顶掉旧版 ——
// 两个会同时激活，各自：
//   · registerLanguageModelChatProvider('workbuddy') 注册同一个 vendor
//     → 模型下拉框出现两份 WorkBuddy 模型
//   · 各自拉起一个代理进程 → 两个进程同时刷新同一账号的 token
//     → 互相让对方的 refreshToken 失效，表现为「登录反复失效」
// 所以检测到旧版还在时，直接不激活自己，让用户先卸载。
const LEGACY_EXTENSION_IDS = ['local.vscode-connect-workbuddy'];

function findInstalledLegacyExtension() {
  for (const id of LEGACY_EXTENSION_IDS) {
    try {
      const ext = vscode.extensions.getExtension(id);
      if (ext) return ext;
    } catch { /* 旧版 VS Code 上该 API 行为可能不同，忽略 */ }
  }
  return null;
}

/**
 * 注册一条命令，并把「异常 → 可读报错 + 显示日志按钮」这套模板收敛到一处。
 *
 * 为什么需要：11 条命令原本各写一遍
 *     context.subscriptions.push(vscode.commands.registerCommand(id, async () => {
 *       try { … } catch (e) { showErrorMessage(…'显示日志') }
 *     }))
 * 于是同样的错误处理散落在 300 多行里，任何一条改文案都要翻半天。
 *
 * @param {object} context 扩展上下文（用来登记 disposable）
 * @param {string} id      命令 id（含 `connect-workbuddy.` 前缀）
 * @param {string} label   失败时提示里用的中文名，如「刷新模型」
 * @param {Function} fn    命令实现，可以是 async
 */
function registerCommand(context, id, label, fn) {
  const disposable = vscode.commands.registerCommand(id, async (...args) => {
    try {
      return await fn(...args);
    } catch (e) {
      log(`命令 ${id} 失败：`, e?.stack || e);
      const pick = await vscode.window.showErrorMessage(
        `WorkBuddy：${label}失败 — ${e?.message || e}`,
        '显示日志'
      );
      if (pick === '显示日志') output.show();
      return undefined;
    }
  });
  context.subscriptions.push(disposable);
  return disposable;
}

// ── 激活 / 停用 ───────────────────────────────────────────────────
async function activate(context) {
  output = vscode.window.createOutputChannel('WorkBuddy for Copilot');
  context.subscriptions.push(output);
  extensionContext = context;

  // ⚠️ 必须在拉代理之前判断：否则已经多起了一个进程，credentials 冲突照样发生
  const legacyExt = findInstalledLegacyExtension();
  if (legacyExt) {
    const msg =
      '检测到旧版 Connect WorkBuddy（' + legacyExt.id + '）仍处于安装状态。\n' +
      '两个版本会同时注册模型、同时刷新凭据，可能导致登录反复失效。\n' +
      '请先卸载旧版，然后重载窗口。';
    output.appendLine('⚠ ' + msg.replace(/\n/g, ' '));
    vscode.window
      .showErrorMessage('WorkBuddy：请先卸载旧版本扩展', '立即卸载', '查看说明')
      .then(async (pick) => {
        if (pick === '立即卸载') {
          await vscode.commands.executeCommand(
            'workbench.extensions.uninstallExtension',
            legacyExt.id,
          );
          vscode.window.showInformationMessage('已发出卸载请求，请重载窗口后使用。');
        } else if (pick === '查看说明') {
          await vscode.env.openExternal(vscode.Uri.parse(
            'https://github.com/a2689307431/vscode-connect-workbuddy#从-078-及更早版本升级',
          ));
        }
      }, () => { /* 用户关掉提示，不处理 */ });
    // 不注册 provider、不拉代理、不建状态栏 —— 让旧版继续工作，避免两个都半死不活
    return;
  }

  // 先把代理准备好（要么复用，要么自己拉起），失败不阻塞激活
  log('=== activate 开始 ===');
  try {
    await ensureProxy(context);
    log('ensureProxy 完成, url=' + proxyState.url);
  } catch (e) {
    output.appendLine('⚠ 自动拉起代理失败：' + (e?.message || e));
    // 不要写死 .bat —— Linux / macOS 上没有这个文件
    output.appendLine('  排查：确认 node 可用（设置 connect-workbuddy.nodePath），或查看 README 的故障排查。');
    proxyState.url = DEFAULT_PROXY_URL;
    proxyState.child = null;
  }

  // ── 同步账号分组（必须在注册 provider 之前）───────────────────────
  //
  // VS Code 的 _resolveAllLanguageModels 会先调一次「无组」的
  // provideLanguageModelChatInfo({ silent })，再为 chatLanguageModels.json
  // 里的每个组各调一次。
  //
  // ① package.json 的 activationEvents 现在包含
  //    `onLanguageModelChatProvider:workbuddy` —— VS Code 要模型时会用它
  //    立即激活扩展。之前只有 `onStartupFinished`，所以「刚 reload 就点开
  //    下拉框」时扩展还没激活，VS Code 拿 chat.cachedLanguageModels.v2 里的
  //    旧缓存渲染 → 混合组；十几秒后 onStartupFinished 才触发。
  //    （2026-11-22 实测：provider 注册后 17 秒才被第一次调用。）
  //
  // ② 即使激活提前了，分组也可能还没写进配置文件。所以这里先同步，
  //    并 markGroupsReady() 放行 provider 的等待逻辑。
  //
  // 失败不阻塞激活 —— 没有分组时退化成「暂无模型」，比混合组容易恢复。
  try {
    const early = await fetchPool();
    log(`提前同步分组：账号数=${early.length}`);
    if (early.length) {
      const r = syncAccountGroups(context, early);
      log(`分组写入 changed=${r.changed} +${r.added.length} -${r.removed.length} 共${early.length}组`);
      if (r.changed) {
        output.appendLine(
          `分组已同步（+${r.added.length} -${r.removed.length}，共 ${early.length} 组）`
        );
      }
    }
  } catch (e) {
    log('提前同步分组失败：' + (e?.message || e));
    log('提前同步分组失败（不影响使用，稍后会重试）：' + (e?.message || e));
  }
  // 无论成功与否都要放行 provider，否则它的无组调用会一直等到超时
  markGroupsReady();

  const provider = new WorkBuddyProvider(context);
  context.subscriptions.push(
    vscode.lm.registerLanguageModelChatProvider(VENDOR, provider)
  );
  log('provider 已注册');

  // ── 主动催一次首轮解析 ────────────────────────────────────────────
  // 这是「刚 reload 点开下拉框是混合组」的真正修复点。
  //
  // VS Code 的首屏模型列表来自 computeMergedModels()，它优先读
  // chat.cachedLanguageModels.v2 缓存；只有 _resolveAllLanguageModels()
  // 跑过之后 live 数据才会覆盖缓存。而那个函数**不由首屏渲染触发**，
  // 只在这些时机跑：
  //   · provider 的 onDidChange 事件（registerLanguageModelProvider 里挂的）
  //   · 扩展主动调 lm.selectChatModels()
  //   · 用户在配置里增删组
  //   · 点下拉框里的「+」（这才是用户发现「点了就恢复」的原因）
  //
  // 所以我们注册完 provider 后主动 fire 一次，把首轮解析提前到激活阶段。
  // 实测（2026-11-22）：不 fire 时首次调用在 15~17 秒后；fire 后 3 毫秒内
  // 就完成 4 个分组的解析。
  //
  // 只 fire 一次：早先加了 800ms 的第二次，会让 VS Code 完整重解析两轮，
  // 反而拖慢首屏并可能触发二次重绘。
  try {
    provider._onDidChange.fire();
    log('已 fire onDidChange 催首轮解析');
  } catch (e) {
    log('fire onDidChange 失败：' + (e?.message || e));
  }

  // ── 状态栏：当前账号剩余积分 ──────────────────────────────────────
  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  context.subscriptions.push(statusBar);
  setStatusBar('idle', '$(credit-card) WorkBuddy …', '正在读取 WorkBuddy 积分…');

  // ── 命令注册 ──────────────────────────────────────────────────────
  // 命令实现都在 cmdXxx() 里（见上方「命令实现（与注册分离）」一节），
  // 这里只做注册。错误处理由 registerCommand() 统一接管。
  registerCommand(context, 'connect-workbuddy.refresh', '刷新模型', () => cmdRefreshModels(provider));
  registerCommand(context, 'connect-workbuddy.checkin', '签到', () => cmdCheckin());
  registerCommand(context, 'connect-workbuddy.showLogs', '显示日志', () => output.show());
  registerCommand(context, 'connect-workbuddy.checkUpdates', '检查更新', () => cmdCheckUpdates());
  registerCommand(context, 'connect-workbuddy.resetUpdateCheck', '重置更新检查计时', () =>
    cmdResetUpdateCheck(context));
  registerCommand(context, 'connect-workbuddy.showCredits', '打开钱包', () => showWallet(context));
  registerCommand(context, 'connect-workbuddy.syncGroups', '同步模型分组', () =>
    cmdSyncGroups(context, provider));
  registerCommand(context, 'connect-workbuddy.login', '登录', () => cmdLogin(context, provider));
  registerCommand(context, 'connect-workbuddy.switchAccount', '切换账号', () =>
    cmdSwitchAccount(provider));

  log('已激活，vendor=' + VENDOR + '，代理=' + getProxyUrl());
  output.appendLine('WorkBuddy provider 已注册（vendor=' + VENDOR + '，代理=' + getProxyUrl() + '）');

  // ── 启动后初始化 ─────────────────────────────────────────────────
  // ⚠️ 别再用 `setTimeout(…, 6000)` 包住这里。
  //
  //    以前等 6 秒才做分组同步/账号池/积分，理由写的是「等代理把凭据扫完」。
  //    但那 6 秒正好覆盖了「用户刚打开窗口、第一次点开模型下拉框」的窗口期：
  //      · 分组同步还没跑，provider 的 hasAccountGroups() 读到「无组」
  //      · 于是 VSCode 的 _resolveAllLanguageModels 第一步（无组调用）拿到
  //        全部模型 → 渲染成一个混合组（2026-11-22 截图里的现象）
  //      · 用户点一下「+」会强制重解析，于是立刻恢复成按账号分组
  //
  //    现在：代理一就绪就立刻跑。代理侧的 WB_PROXY_READY 已经保证账号池
  //    和模型目录都预热完毕（见 workbuddy-proxy.mjs 的 listen 回调）。
  const runStartup = async () => {
    const n = await checkAccountCount(true);

    // 定时刷新：**不管当下有没有账号都装上**。
    // 早先只在「启动时已经有账号」的分支里装，结果后来才登录的用户
    // 状态栏再也不会自动刷新（只有发请求或手动刷新才更新）。
    const startTimer = () => {
      if (creditsTimer) clearInterval(creditsTimer);
      creditsTimer = setInterval(() => {
        refreshCreditsStatus({ quiet: true }).catch(() => {});
        // 顺带把账号池也刷一遍，状态栏 tooltip 里的合计才不会是启动时的旧值
        refreshPoolSnapshot().catch(() => {});
      }, creditsRefreshMs());
      if (typeof creditsTimer.unref === 'function') creditsTimer.unref();
    };

    if (n === 0) {
      output.appendLine('检测到 0 个账号 → 触发登录引导');
      await promptLoginOnce(context);
    } else if (n > 0) {
      output.appendLine(`已发现 ${n} 个 WorkBuddy 账号`);
      // 有账号了，重置标记，以便账号被删光后还能再弹一次
      await context.globalState.update(PROMPT_KEY, false);
      // 每个账号一个模型分组（写了新组才提示重载，平时静默）
      const groupResult = await autoSyncGroups(context, { silent: true });
      if (groupResult && groupResult.added.length) {
        const pick = await vscode.window.showInformationMessage(
          `WorkBuddy：已为 ${n} 个账号生成模型分组，重载窗口后生效`,
          '立即重载',
          '稍后'
        );
        if (pick === '立即重载') {
          vscode.commands.executeCommand('workbench.action.reloadWindow');
          return;
        }
      }
      // 账号池先读一遍：状态栏 tooltip 和默认区域都依赖它
      await refreshPoolSnapshot({ force: true });

      // ⚠️ 必须在 refreshCreditsStatus 之前：首屏余额要显示「用户真正选中的账号」，
      //    而不是代理侧那个默认账号。详见 seedTrackedAccountFromSelection()。
      seedTrackedAccountFromSelection(context);

      await refreshCreditsStatus();
      // 自动签到默认关闭；开启后每天最多一次，不阻塞激活流程
      maybeAutoCheckin(context).catch((e) => output.appendLine('自动签到异常：' + (e?.message || e)));
    } else {
      output.appendLine('⚠ 无法读取账号列表（代理可能没起来）');
    }

    startTimer();
    context.subscriptions.push({ dispose: () => { if (creditsTimer) clearInterval(creditsTimer); } });

    // 监听「用户在模型下拉框里选了哪个模型」→ 状态栏立刻跟着换
    // （这是唯一能感知切模型的途径，详见 startSelectedModelWatch 上的注释）
    try {
      startSelectedModelWatch(context);
    } catch (e) {
      log('启动模型选择监听失败：' + (e?.message || e));
    }
    // 设置改了（间隔或开关）→ 重设定时器
    context.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration(SECTION + '.creditsRefreshSeconds')) startTimer();
        // ⚠️ 必须 catch：这是个事件回调，没人 await 它。代理没起来 / 网络抖动时
        //    refreshCreditsStatus 会 reject，未捕获的 rejection 在扩展宿主里
        //    只会打印一行警告，用户侧表现为「勾了开关但状态栏没变化」且毫无提示。
        if (e.affectsConfiguration(SECTION + '.showCreditsInStatusBar')) {
          refreshCreditsStatus({ quiet: true }).catch((err) => {
            log('切换状态栏积分显示失败：' + (err?.message || err));
          });
        }
      })
    );

    // 自动检查更新：每天最多一次，不阻塞启动。
    // 单独放在这里而不是 runStartup 开头 —— 让代理/模型/积分先就绪，
    // 更新检查（一次网络请求）排到后面，不抢首屏。
    maybeAutoCheckUpdates(context).catch((e) => log('自动检查更新异常：' + (e?.message || e)));
  };

  // 立刻跑，不等定时器。用 void 是为了让激活流程不被它卡住
  // （activate() 早于 provider 注册完成也不会阻塞模型下拉框）。
  void runStartup().catch((e) => output.appendLine('启动初始化异常：' + (e?.message || e)));
}

function deactivate() {
  // 先停掉所有定时器/监听：它们都 unref() 过，不会阻止进程退出，
  // 但在「禁用扩展但窗口不关」的场景下会继续跑（空转 + 拿着 context 闭包）。
  // 这里做一次确定性清理，不依赖 subscriptions 的 dispose 顺序。
  try { if (creditsTimer) { clearInterval(creditsTimer); creditsTimer = null; } } catch { /* ignore */ }
  try { if (selectedModelTimer) { clearInterval(selectedModelTimer); selectedModelTimer = null; } } catch { /* ignore */ }
  try { if (selectedModelWatcher) { selectedModelWatcher.close(); selectedModelWatcher = null; } } catch { /* ignore */ }
  try { clearTimeout(global.__wbSelDeb); } catch { /* ignore */ }

  // 只杀自己拉起的那个；复用外部代理时 child 为 null，不动它
  if (proxyState.child) {
    const child = proxyState.child;
    proxyState.child = null;
    try {
      if (process.platform === 'win32' && child.pid) {
        // Windows 上 child.kill() 不保证结束整棵进程树，会留下僵尸代理
        execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
          windowsHide: true, stdio: 'ignore', timeout: 3000,
        });
      } else {
        child.kill();
      }
    } catch {
      try { child.kill(); } catch { /* ignore */ }
    }
  }
  proxyState.url = '';
  proxyState.token = '';
}

module.exports = { activate, deactivate };
