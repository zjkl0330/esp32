/**
 * /api/fetch 边缘缓存测试。
 *
 * 覆盖两类东西：
 *   1. 判定逻辑（cachePlanFor）：哪些请求允许进缓存 —— 这是安全边界，写错就是串号。
 *   2. 真实链路：通过 Worker fetch 打一次 miss、再打一次看是否 hit。
 *
 * Cache API 在 Node 里不存在，这里用内存 Map 顶替，行为与 caches.default 对齐
 * （match 返回副本，put 存副本）。
 *
 * 跑法：
 *   cd worker && ./node_modules/.bin/esbuild src/index.ts --bundle --format=esm \
 *     --platform=neutral --external:cloudflare:workers --outfile=../test/.build/index.mjs
 *   node --experimental-strip-types test/cache.mjs
 */
import { cachePlanFor } from '../worker/src/cache.ts';

const bundle = await import(process.env.WBUNDLE || new URL('./.build/index.mjs', import.meta.url).pathname);
const worker = bundle.default;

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

// ── Cache API 替身 ─────────────────────────────────────────────────────
const cacheStore = new Map();
globalThis.caches = {
  default: {
    async match(req) {
      const hit = cacheStore.get(typeof req === 'string' ? req : req.url);
      return hit ? hit.clone() : undefined;
    },
    async put(req, resp) {
      cacheStore.set(typeof req === 'string' ? req : req.url, resp.clone());
    },
  },
};

// ── 1. 判定逻辑 ────────────────────────────────────────────────────────
console.log('判定逻辑：什么请求允许进缓存');
{
  const base = {
    origin: 'https://exit.test',
    url: 'https://example.com/page',
    method: 'GET',
    hasBody: false,
    json: false,
    ttl: 60,
  };

  check('默认 ttl=0 不缓存', (await cachePlanFor({ ...base, ttl: 0 })) === null);
  check('负数 ttl 不缓存', (await cachePlanFor({ ...base, ttl: -5 })) === null);
  check('NaN ttl 不缓存', (await cachePlanFor({ ...base, ttl: NaN })) === null);

  const p = await cachePlanFor(base);
  check('GET + 无认证 + ttl>0 可以缓存', p !== null);
  check('缓存 key 落在本域', p && p.key.url.startsWith('https://exit.test/_exit_cache/'), p?.key.url);

  check(
    '带 Cookie 的请求不缓存（防串号）',
    (await cachePlanFor({ ...base, headers: { Cookie: 'a=1' } })) === null
  );
  check(
    '带 Authorization 的请求不缓存',
    (await cachePlanFor({ ...base, headers: { Authorization: 'Bearer x' } })) === null
  );
  check(
    'header 名大小写不影响判断',
    (await cachePlanFor({ ...base, headers: { cOoKiE: 'a=1' } })) === null
  );

  check('POST 不缓存', (await cachePlanFor({ ...base, method: 'POST' })) === null);
  check('带 body 不缓存', (await cachePlanFor({ ...base, hasBody: true })) === null);

  const a = await cachePlanFor(base);
  const b = await cachePlanFor({ ...base, url: 'https://example.com/other' });
  const c = await cachePlanFor({ ...base, json: true });
  const d = await cachePlanFor({ ...base, headers: { accept: 'application/json' } });
  check('不同 URL → 不同 key', a.key.url !== b.key.url);
  check('json 与裸响应分开缓存', a.key.url !== c.key.url);
  check('accept 进 key（防格式串味）', a.key.url !== d.key.url);
  check('同输入两次算出同一 key', (await cachePlanFor(base)).key.url === a.key.url);

  const capped = await cachePlanFor({ ...base, ttl: 999999 });
  check('ttl 被压到 86400 上限', capped.ttl === 86400, String(capped.ttl));
}

// ── 2. 真实链路 ────────────────────────────────────────────────────────
console.log('\n真实链路：miss → hit');
{
  let calls = 0;
  let meta = { status: 200, bytes: 5, ms: 42, ctype: 'text/html' };
  const waits = [];

  const env = {
    TUNNEL_TOKEN: 't',
    Manager: {
      idFromName: () => 'singleton',
      get: () => ({
        fetch: async (req) => {
          const u = new URL(req.url);
          if (u.pathname === '/clientkeys') {
            return Response.json({ keys: [{ name: 'test', key: 'sk_test' }] });
          }
          if (u.pathname === '/call') {
            calls++;
            return Response.json({ ok: true, meta, data: btoa('hello') });
          }
          return Response.json({ ok: true });
        },
      }),
    },
  };
  const ctx = { waitUntil: (p) => waits.push(p), passThroughOnException() {} };

  const fetchIt = (qs, target = 'https://example.com/a') =>
    worker.fetch(
      new Request(
        `https://exit.test/api/fetch?key=sk_test&url=${encodeURIComponent(target)}${qs}`
      ),
      env,
      ctx
    );

  // 不传 ttl：两次都该回源
  cacheStore.clear();
  calls = 0;
  const n1 = await fetchIt('');
  const n2 = await fetchIt('');
  await Promise.all(waits);
  check('ttl 缺省时回源两次', calls === 2, `calls=${calls}`);
  check('ttl 缺省时不带缓存标记', !n1.headers.get('x-exit-cache'));

  // ttl=60：第一次 miss，第二次 hit
  cacheStore.clear();
  waits.length = 0;
  calls = 0;
  const m1 = await fetchIt('&ttl=60');
  const body1 = await m1.text();
  await Promise.all(waits);
  check('第一次是 miss', m1.headers.get('x-exit-cache') === 'miss', m1.headers.get('x-exit-cache'));
  check('miss 时回源一次', calls === 1, `calls=${calls}`);
  check('内容正确', body1 === 'hello', body1);

  const m2 = await fetchIt('&ttl=60');
  const body2 = await m2.text();
  check('第二次是 hit', m2.headers.get('x-exit-cache') === 'hit', m2.headers.get('x-exit-cache'));
  check('hit 时不再回源', calls === 1, `calls=${calls}`);
  check('hit 内容与 miss 一致', body2 === 'hello', body2);
  check('hit 不继承缓存里的耗时', m2.headers.get('x-exit-ms') === null, m2.headers.get('x-exit-ms'));
  check('hit 仍标注是哪个 key', m2.headers.get('x-exit-key') === 'test');

  // 不同目标 URL 不该命中别人的缓存
  const m3 = await fetchIt('&ttl=60', 'https://example.com/b');
  await Promise.all(waits);
  check('换目标 URL 不命中旧缓存', calls === 2, `calls=${calls}`);

  // 同一目标、json=1 与裸响应必须分开
  const j1 = await fetchIt('&ttl=60&json=1');
  await Promise.all(waits);
  check('json=1 不命中裸缓存', calls === 3, `calls=${calls}`);
  check('json=1 返回结构化', (await j1.json()).encoding === 'base64');

  // 同一目标、同样格式：应当命中
  const j2 = await fetchIt('&ttl=60&json=1');
  await Promise.all(waits);
  check('json=1 第二次命中', calls === 3, `calls=${calls}`);
}

// ── 3. 不该缓存的内容 ──────────────────────────────────────────────────
console.log('\n不该缓存的内容');
{
  let calls = 0;
  let meta = { status: 200, bytes: 5, ms: 10, ctype: 'text/html', truncated: false };
  const waits = [];
  const env = {
    TUNNEL_TOKEN: 't',
    Manager: {
      idFromName: () => 'singleton',
      get: () => ({
        fetch: async (req) => {
          const u = new URL(req.url);
          if (u.pathname === '/clientkeys') return Response.json({ keys: [{ name: 'test', key: 'sk_test' }] });
          calls++;
          return Response.json({ ok: true, meta, data: btoa('hello') });
        },
      }),
    },
  };
  const ctx = { waitUntil: (p) => waits.push(p), passThroughOnException() {} };

  const post = (body) =>
    worker.fetch(
      new Request('https://exit.test/api/fetch?key=sk_test', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
      env,
      ctx
    );

  cacheStore.clear();

  // 带 Cookie：两次都必须回源
  calls = 0;
  await post({ url: 'https://example.com/c', method: 'GET', headers: { cookie: 'sid=1' }, ttl: 60 });
  await post({ url: 'https://example.com/c', method: 'GET', headers: { cookie: 'sid=1' }, ttl: 60 });
  await Promise.all(waits);
  check('带 Cookie 的请求不缓存（回源两次）', calls === 2, `calls=${calls}`);

  // 被截断的响应：不缓存
  cacheStore.clear();
  waits.length = 0;
  calls = 0;
  meta = { status: 200, bytes: 5, ms: 10, ctype: 'text/html', truncated: true };
  await post({ url: 'https://example.com/t', ttl: 60 });
  await post({ url: 'https://example.com/t', ttl: 60 });
  await Promise.all(waits);
  check('截断的响应不缓存（回源两次）', calls === 2, `calls=${calls}`);

  // 非 200：不缓存
  cacheStore.clear();
  waits.length = 0;
  calls = 0;
  meta = { status: 404, bytes: 5, ms: 10, ctype: 'text/html', truncated: false };
  await post({ url: 'https://example.com/404', ttl: 60 });
  await post({ url: 'https://example.com/404', ttl: 60 });
  await Promise.all(waits);
  check('404 不缓存', calls === 2, `calls=${calls}`);

  // 大响应：不缓存
  cacheStore.clear();
  waits.length = 0;
  calls = 0;
  meta = { status: 200, bytes: 5 * 1024 * 1024, ms: 10, ctype: 'text/html', truncated: false };
  await post({ url: 'https://example.com/big', ttl: 60 });
  await post({ url: 'https://example.com/big', ttl: 60 });
  await Promise.all(waits);
  check('超过 2MB 的响应不缓存', calls === 2, `calls=${calls}`);

  // 有 body 的 GET（少见但要挡）
  cacheStore.clear();
  waits.length = 0;
  calls = 0;
  meta = { status: 200, bytes: 5, ms: 10, ctype: 'text/html', truncated: false };
  await post({ url: 'https://example.com/body', method: 'GET', body: 'x', ttl: 60 });
  await post({ url: 'https://example.com/body', method: 'GET', body: 'x', ttl: 60 });
  await Promise.all(waits);
  check('带 body 的请求不缓存', calls === 2, `calls=${calls}`);
}

console.log(`\n${fail === 0 ? 'ALL PASS' : 'FAILED'}  pass=${pass} fail=${fail}`);
process.exitCode = fail ? 1 : 0;
