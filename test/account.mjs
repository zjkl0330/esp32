/**
 * 面板账号测试：改用户名 / 改密码 / 兼容老记录。
 *
 * 直接跑真实的 Worker fetch（worker/src/index.ts），只换掉 env 和 KV，
 * 不打桩任何鉴权逻辑 —— 要验的就是鉴权本身。
 *
 * 跑法（index.ts 的相对导入没带扩展名，Node 直接解析不了，先打一次包）：
 *   cd worker && ./node_modules/.bin/esbuild src/index.ts --bundle --format=esm \
 *     --platform=neutral --external:cloudflare:workers --outfile=../test/.build/index.mjs
 *   node test/account.mjs
 */
const mod = await import(process.env.WBUNDLE || new URL('./.build/index.mjs', import.meta.url).pathname);
const worker = mod.default;

const BASE = 'https://exit.test';

let pass = 0;
let fail = 0;
function check(name, cond, extra) {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.log(`  ✗ ${name}${extra ? ' → ' + extra : ''}`);
  }
}

function makeEnv(seed = {}) {
  const kv = new Map(Object.entries(seed));
  return {
    kv,
    env: {
      ADMIN_TOKEN: 'testpass1234',
      ADMIN_USER: 'testadmin',
      TUNNEL_TOKEN: 'tunnel-token',
      FW_KV: {
        get: async (k) => (kv.has(k) ? kv.get(k) : null),
        put: async (k, v) => void kv.set(k, v),
      },
      Manager: {
        idFromName: () => 'singleton',
        get: () => ({ fetch: async () => new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } }) }),
      },
    },
  };
}

async function login(env, user, token) {
  const fd = new URLSearchParams({ user, token });
  return worker.fetch(
    new Request(`${BASE}/admin/login`, {
      method: 'POST',
      body: fd,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    }),
    env
  );
}

function cookieOf(res) {
  const raw = res.headers.get('set-cookie') || '';
  const m = raw.match(/adm=([^;]+)/);
  return m ? `adm=${m[1]}` : '';
}

async function getAdmin(env, cookie) {
  return worker.fetch(
    new Request(`${BASE}/admin`, { headers: cookie ? { Cookie: cookie } : {} }),
    env
  );
}

async function account(env, body, cookie) {
  return worker.fetch(
    new Request(`${BASE}/admin/api/account`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: JSON.stringify(body),
    }),
    env
  );
}

// ── 场景 1：默认凭据登录，然后只改用户名 ────────────────────────────────
console.log('场景 1：只改用户名，密码保持不变');
{
  const { env, kv } = makeEnv();

  const r1 = await login(env, 'testadmin', 'testpass1234');
  const ck1 = cookieOf(r1);
  check('testadmin / 原密码可登录', r1.status === 303 && !!ck1, `status=${r1.status}`);
  check('登录后 /admin 可访问', (await getAdmin(env, ck1)).status === 200);

  const r2 = await account(env, { old: 'testpass1234', user: 'zkl' }, ck1);
  const d2 = await r2.json();
  check('改用户名成功', r2.status === 200 && d2.ok === true && d2.user === 'zkl', JSON.stringify(d2));
  check('KV 里写入了 user 字段', JSON.parse(kv.get('_admin/auth')).user === 'zkl');
  check('没改密码时沿用原 hash', !!JSON.parse(kv.get('_admin/auth')).hash);

  const ck2 = cookieOf(r2);
  check('改完下发了新 Cookie', !!ck2);
  check('新 Cookie 立刻可用（不掉线）', (await getAdmin(env, ck2)).status === 200, '旧 Cookie 应失效');
  check('旧 Cookie 已失效', (await getAdmin(env, ck1)).status === 401);

  const r3 = await login(env, 'zkl', 'testpass1234');
  check('新用户名 + 原密码可登录', r3.status === 303, `status=${r3.status}`);

  const r4 = await login(env, 'testadmin', 'testpass1234');
  check('旧用户名已不可用', r4.status === 401, `status=${r4.status}`);
}

// ── 场景 2：同时改用户名和密码 ──────────────────────────────────────────
console.log('场景 2：用户名和密码一起改');
{
  const { env } = makeEnv();
  const ck = cookieOf(await login(env, 'testadmin', 'testpass1234'));
  check('登录成功', !!ck);
  const r1 = await account(env, { old: 'testpass1234', user: 'zkl', pass: 'newpass123' }, ck);
  check('一次改两项成功', r1.status === 200);
  check('新用户名 + 新密码可登录', (await login(env, 'zkl', 'newpass123')).status === 303);
  check('新用户名 + 旧密码被拒', (await login(env, 'zkl', 'testpass1234')).status === 401);
  check('旧用户名被拒', (await login(env, 'testadmin', 'newpass123')).status === 401);
}

// ── 场景 3：非法输入 ────────────────────────────────────────────────────
console.log('场景 3：非法输入与鉴权边界');
{
  const { env } = makeEnv();
  const ck = cookieOf(await login(env, 'testadmin', 'testpass1234'));
  const weak = await account(env, { old: 'testpass1234', user: 'zkl', pass: 'short' }, ck);
  check('短密码被拒 weak', weak.status === 400 && (await weak.json()).error === 'weak');

  const badUser = await account(env, { old: 'testpass1234', user: 'a b', pass: '' }, ck);
  check('含空格的用户名被拒', badUser.status === 400 && (await badUser.json()).error === 'bad_user');

  const tooShort = await account(env, { old: 'testpass1234', user: 'ab', pass: '' }, ck);
  check('过短用户名被拒', tooShort.status === 400);

  const startBad = await account(env, { old: 'testpass1234', user: '.abc', pass: '' }, ck);
  check('以符号开头被拒', startBad.status === 400);

  const wrongOld = await account(env, { old: 'nope', user: 'zkl', pass: '' }, ck);
  check('旧密码错误被拒 bad_old', wrongOld.status === 403 && (await wrongOld.json()).error === 'bad_old');

  const noCookie = await worker.fetch(
    new Request(`${BASE}/admin/api/account`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ old: 'testpass1234', user: 'zkl' }),
    }),
    env
  );
  check('未登录改账号被拒 401', noCookie.status === 401);
}

// ── 场景 4：兼容老 KV 记录（只有 salt/hash，没有 user）────────────────────
console.log('场景 4：老记录兼容（没有 user 字段）');
{
  const salt = 'abcdef0123456789';
  const enc = new TextEncoder().encode(`${salt}:oldpass123`);
  const buf = await crypto.subtle.digest('SHA-256', enc);
  const hash = [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
  const { env } = makeEnv({ '_admin/auth': JSON.stringify({ salt, hash, at: 1 }) });

  check('老记录仍可用该密码登录', (await login(env, 'testadmin', 'oldpass123')).status === 303);
  check('用户名仍回落到 ADMIN_USER', (await login(env, 'testadmin', 'testpass1234')).status === 401);

  const ck = cookieOf(await login(env, 'testadmin', 'oldpass123'));
  const r = await account(env, { old: 'oldpass123', user: 'zkl' }, ck);
  check('老记录上升级用户名成功', r.status === 200);
  check('升级后新用户名可登录', (await login(env, 'zkl', 'oldpass123')).status === 303);
}

// ── 场景 5：密码接口别名向后兼容 ────────────────────────────────────────
console.log('场景 5：/password 老接口仍可用');
{
  const { env } = makeEnv();
  const ck = cookieOf(await login(env, 'testadmin', 'testpass1234'));
  const r = await worker.fetch(
    new Request(`${BASE}/admin/api/password`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Cookie: ck },
      body: JSON.stringify({ old: 'testpass1234', new: 'another123' }),
    }),
    env
  );
  check('老接口改密成功', r.status === 200);
  check('新密码生效', (await login(env, 'testadmin', 'another123')).status === 303);
  check('旧密码失效', (await login(env, 'testadmin', 'testpass1234')).status === 401);
}

console.log(`\n${fail === 0 ? 'ALL PASS' : 'FAILED'}  pass=${pass} fail=${fail}`);
process.exitCode = fail ? 1 : 0;
