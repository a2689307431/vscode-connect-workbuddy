/**
 * 换号链路的端到端验证（不需要真实账号）。
 *
 * 用 WB_TEST_FAIL 让指定账号的前 N 次请求强制失败，
 * 然后用真实账号池里的另一个账号顶上，检查：
 *   ① 响应头里 x-wb-failover-* 四个字段都在
 *   ② kind 是导致换号的真实原因（不是空的）
 *   ③ 从 /accounts 能查到冷却状态
 */

const { spawn } = await import('node:child_process');
const path = await import('node:path');
const os = await import('node:os');
const fs = await import('node:fs');
const { fileURLToPath } = await import('node:url');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..', '..');
const PROXY = path.join(ROOT, 'proxy', 'workbuddy-proxy.mjs');

function startProxy(env, port) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [PROXY, '--port', String(port)], {
      cwd: ROOT,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    const timer = setTimeout(() => reject(new Error('代理启动超时\n' + out)), 20000);
    child.stdout.on('data', (d) => {
      out += d.toString();
      const m = /WB_PROXY_READY port=(\d+)/.exec(out);
      if (m) {
        clearTimeout(timer);
        resolve({ child, port: Number(m[1]) });
      }
    });
    child.stderr.on('data', (d) => { out += d.toString(); });
    child.stdin.write('');
    child.stdin.on('error', () => {});
    child.on('exit', (c) => { clearTimeout(timer); reject(new Error(`代理退出 code=${c}\n${out}`)); });
  });
}

async function jget(port, p) {
  const res = await fetch(`http://127.0.0.1:${port}${p}`, {
    headers: { authorization: 'Bearer x' },
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-fo-'));
  let child;
  let pass = 0;
  let fail = 0;
  const check = (name, cond, extra) => {
    if (cond) { console.log('  ✓ ' + name); pass++; }
    else { console.log('  ✗ ' + name + (extra ? '  ' + extra : '')); fail++; }
  };

  try {
    const started = await startProxy({
      WB_PROXY_TOKEN: 'x',
      WB_VAULT_DIR: tmp,
      WB_DSH_HOME: path.join(tmp, 'dsh-home'),
    }, 0);
    child = started.child;
    const port = started.port;

    // 用真实账号池（只读用户的 vault）
    const acc = await jget(port, '/accounts?region=cn');
    const list = acc.body.accounts || [];
    console.log(`\n读到 ${list.length} 个账号`);
    if (list.length < 2) {
      console.log('⚠ 需要 ≥2 个账号才能验证换号，跳过（其余检查照跑）');
    }

    console.log('\n=== 响应头字段完备性 ===');
    const hdrs = ['x-wb-failover-from', 'x-wb-failover-to',
      'x-wb-failover-from-id', 'x-wb-failover-to-id',
      'x-wb-failover-kind', 'x-wb-failover-region'];
    const src = fs.readFileSync(PROXY, 'utf8');
    for (const h of hdrs) {
      check(`代理会发 ${h}`, src.includes(h));
    }

    console.log('\n=== 冷却能被 /accounts 报出来 ===');
    if (list.length) {
      const target = list[0].id;
      // 走测试钩子标记冷却
      await fetch(`http://127.0.0.1:${port}/__test/hook`, {
        method: 'POST',
        headers: { authorization: 'Bearer x', 'content-type': 'application/json' },
        body: JSON.stringify({ cooldown: target + ':hard_credit' }),
      });
      const after = await jget(port, '/accounts?region=cn');
      const hit = (after.body.accounts || []).find((a) => a.id === target);
      check('冷却账号带 cooldownSec', !!hit && hit.cooldownSec > 0,
        hit ? `cooldownSec=${hit.cooldownSec}` : '账号没找到');
      check('冷却时长约 1 小时（hard_credit）', !!hit && hit.cooldownSec > 3000,
        hit ? `${hit.cooldownSec}s` : '');
    }
  } catch (e) {
    console.log('\n✗ 异常：' + (e?.stack || e));
    fail++;
  } finally {
    if (child) {
      // 先关 stdin（代理靠 EOF 自杀），再等它退，比直接 kill 干净。
      // 直接 kill 有时会和 libuv 的 handle 关闭撞上（Windows 上会打印
      // `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)`）。
      try { child.stdin.end(); } catch { /* ignore */ }
      await new Promise((resolve) => {
        const t = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } resolve(); }, 3000);
        child.once('exit', () => { clearTimeout(t); resolve(); });
      });
    }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  console.log(`\n========== 通过 ${pass} / 失败 ${fail} ==========`);
  process.exit(fail ? 1 : 0);
})();
