// KDE 代理配置解析的离线单测（不依赖 Linux，用假文件）
const fs = require('fs');
const os = require('os');
const path = require('path');

const net = require(path.resolve('update-net.js'));

let pass = 0;
let fail = 0;
const ok = (name, cond, extra = '') => {
  (cond ? pass++ : fail++);
  console.log(`  ${cond ? '✓' : '✗'} ${name}${extra ? '  ' + extra : ''}`);
};

// 造一个假 HOME，写入 kioslaverc
function withKde(content) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kde-test-'));
  const cfg = path.join(tmp, '.config');
  fs.mkdirSync(cfg, { recursive: true });
  if (content !== null) fs.writeFileSync(path.join(cfg, 'kioslaverc'), content, 'utf8');

  // 保存所有会被改动的环境，finally 里逐个恢复（含「原本不存在」的情况）
  const saved = {};
  const KEYS = ['HOME', 'XDG_CONFIG_HOME', 'https_proxy', 'HTTPS_PROXY', 'http_proxy', 'HTTP_PROXY', 'all_proxy', 'ALL_PROXY'];
  for (const k of KEYS) saved[k] = process.env[k];
  const oldPlat = Object.getOwnPropertyDescriptor(process, 'platform');

  process.env.HOME = tmp;
  // 清掉所有可能让「环境变量优先」提前返回的键
  for (const k of ['XDG_CONFIG_HOME', 'https_proxy', 'HTTPS_PROXY', 'http_proxy', 'HTTP_PROXY', 'all_proxy', 'ALL_PROXY']) {
    delete process.env[k];
  }
  Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });

  let result;
  try {
    result = net.linuxSystemProxy();
  } finally {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    Object.defineProperty(process, 'platform', oldPlat);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return { result };
}

// 清掉可能干扰的环境变量
for (const k of ['https_proxy', 'HTTPS_PROXY', 'http_proxy', 'HTTP_PROXY', 'all_proxy', 'ALL_PROXY']) {
  delete process.env[k];
}

console.log('=== KDE kioslaverc 解析 ===');

// 1. 手动 HTTP 代理（标准格式：主机 空格 端口）
{
  const { result } = withKde(`[Proxy Settings]
ProxyType=1
httpProxy=http://127.0.0.1 7897
httpsProxy=http://127.0.0.1 7897
`);
  ok('手动 HTTP 代理', result === 'http://127.0.0.1:7897', result);
}

// 2. SOCKS5
{
  const { result } = withKde(`[Proxy Settings]
ProxyType=1
socksProxy=socks://127.0.0.1 7891
`);
  ok('SOCKS 代理', result === 'socks5://127.0.0.1:7891', result);
}

// 3. ProxyType=0（关闭）应忽略
{
  const { result } = withKde(`[Proxy Settings]
ProxyType=0
httpProxy=http://127.0.0.1 7897
`);
  ok('ProxyType=0 不生效', result === '', JSON.stringify(result));
}

// 4. PAC 模式（ProxyType=2）应忽略
{
  const { result } = withKde(`[Proxy Settings]
ProxyType=2
httpProxy=http://127.0.0.1 7897
`);
  ok('PAC 模式不生效', result === '', JSON.stringify(result));
}

// 5. 没有 kioslaverc
{
  const { result } = withKde(null);
  ok('无配置文件返回空', result === '', JSON.stringify(result));
}

// 6. 没有 [Proxy Settings] 段
{
  const { result } = withKde(`[Other]\nfoo=bar\n`);
  ok('无 Proxy Settings 段', result === '', JSON.stringify(result));
}

// 7. 已是 host:port 格式（不重复加冒号）
{
  const { result } = withKde(`[Proxy Settings]
ProxyType=1
httpProxy=http://127.0.0.1:7897
`);
  ok('已是 host:port', result === 'http://127.0.0.1:7897', result);
}

// 8. 环境变量优先级最高
{
  process.env.HTTPS_PROXY = 'http://10.0.0.5:8080';
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kde-test2-'));
  const cfg = path.join(tmp, '.config');
  fs.mkdirSync(cfg, { recursive: true });
  fs.writeFileSync(path.join(cfg, 'kioslaverc'), `[Proxy Settings]\nProxyType=1\nhttpProxy=http://127.0.0.1 7897\n`, 'utf8');

  const oldHome = process.env.HOME;
  const oldPlat = Object.getOwnPropertyDescriptor(process, 'platform');
  process.env.HOME = tmp;
  delete process.env.XDG_CONFIG_HOME;
  Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });

  const r = net.linuxSystemProxy();

  process.env.HOME = oldHome;
  Object.defineProperty(process, 'platform', oldPlat);
  delete process.env.HTTPS_PROXY;
  fs.rmSync(tmp, { recursive: true, force: true });

  ok('环境变量优先于 KDE 配置', r === 'http://10.0.0.5:8080', r);
}

console.log(`\n========== 通过 ${pass} / 失败 ${fail} ==========`);
process.exit(fail ? 1 : 0);
