// 公网出口 IP 采集 + 登录页不预填用户名。
//
// 为什么需要测：设备的公网 IP 不是设备自己报的，是 Relay 在 WS 升级时从
// cf-connecting-ip 取下来，随 hello / hb 送到 Manager。这条链路一旦在哪一段
// 掉字段（attachment 重建、hb 覆盖、hello 拿旧值抹掉新值），面板就会一直是「—」，
// 而且不会报错 —— 只能靠测试盯住。
//
//   node --experimental-strip-types test/node-peer.mjs
import assert from 'node:assert/strict';
import { Manager } from '../worker/src/Manager.ts';
import { loginPage } from '../worker/src/panel.ts';

const ENV = { CLIENT_KEYS: '', TUNNEL_TOKEN: 't', ADMIN_TOKEN: 'a' };

function fakeCtx(seed = {}) {
  const store = new Map(Object.entries(seed));
  const ctx = {
    storage: {
      async get(k) {
        return store.has(k) ? structuredClone(store.get(k)) : undefined;
      },
      async put(k, v) {
        store.set(k, structuredClone(v));
      },
      async delete(k) {
        store.delete(k);
      },
      async list() {
        return new Map(store);
      },
    },
    blockConcurrencyWhile(fn) {
      ctx.ready = fn();
    },
    acceptWebSocket() {},
    getWebSockets() {
      return [];
    },
    _store: store,
  };
  ctx.ready = Promise.resolve();
  return ctx;
}

const post = (m, path, body) =>
  m.fetch(
    new Request(`https://manager.invalid${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  );

async function nodes(m) {
  const r = await m.fetch(new Request('https://manager.invalid/nodes'));
  return await r.json();
}

let pass = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  pass++;
  console.log(`  ✓ ${msg}`);
}
function eq(a, b, msg) {
  assert.equal(a, b, `${msg}（实际 ${JSON.stringify(a)}，期望 ${JSON.stringify(b)}）`);
  pass++;
  console.log(`  ✓ ${msg}`);
}

const BASE = {
  nodeId: 'c6-peer',
  tunnel: 'exit',
  model: 'ESP32-C6 8MB',
  fw: '2.2.0',
  tools: ['https_fetch'],
  capacity: 1,
  ip: '192.168.10.119',
};

console.log('\n[1] hello 带上边缘采到的公网地址');
{
  const m = new Manager(fakeCtx(), ENV);
  await post(m, '/hello', {
    ...BASE,
    pubIp: '203.0.113.8',
    asOrg: 'China Mobile',
    asn: 9808,
    geo: 'CN Zhejiang Hangzhou',
  });
  const n = (await nodes(m))[0];
  eq(n.pubIp, '203.0.113.8', '公网 IP 落到节点记录');
  eq(n.ip, '192.168.10.119', '内网 IP 仍在（两者并存，不互相覆盖）');
  eq(n.asOrg, 'China Mobile', '运营商一并保存');
  eq(n.asn, 9808, 'ASN 一并保存');
  eq(n.geo, 'CN Zhejiang Hangzhou', '归属地一并保存');
  ok(typeof n.pubIpAt === 'number' && Date.now() - n.pubIpAt < 5000, '记录采集时刻');
}

console.log('\n[2] 旧 Relay / 本地 dev：拿不到公网 IP 时不能抹掉已有值');
{
  const ctx = fakeCtx();
  const m = new Manager(ctx, ENV);
  await post(m, '/hello', { ...BASE, pubIp: '203.0.113.8', asOrg: 'China Mobile', asn: 9808 });
  const before = (await nodes(m))[0].pubIpAt;

  // 第二次 hello 没带 pubIp（比如回滚到旧 Relay，或本机 wrangler dev）
  await post(m, '/hello', { ...BASE });
  const n = (await nodes(m))[0];
  eq(n.pubIp, '203.0.113.8', '已有的公网 IP 被保留');
  eq(n.pubIpAt, before, '采集时刻不被空值刷新');
}

console.log('\n[3] 心跳能补上公网 IP（部署后不必等设备重连）');
{
  const m = new Manager(fakeCtx(), ENV);
  await post(m, '/hello', { ...BASE }); // 老连接，升级时还没有这个字段
  eq((await nodes(m))[0].pubIp, undefined, '初始没有公网 IP');

  await post(m, '/hb', { nodeId: BASE.nodeId, heap: 250000, rssi: -40, up: 60, pubIp: '203.0.113.8', asOrg: 'China Mobile' });
  const n = (await nodes(m))[0];
  eq(n.pubIp, '203.0.113.8', '下一拍心跳就补上了');
  eq(n.asOrg, 'China Mobile', '运营商随心跳补齐');
}

console.log('\n[4] 重播号换了公网 IP：跟着变，采集时刻也更新');
{
  const m = new Manager(fakeCtx(), ENV);
  await post(m, '/hello', { ...BASE, pubIp: '203.0.113.8' });
  const first = (await nodes(m))[0];

  // 同一 IP 的一拍：时刻不许动，否则面板永远显示「刚采集」
  await new Promise((r) => setTimeout(r, 15));
  await post(m, '/hb', { nodeId: BASE.nodeId, heap: 250000, pubIp: '203.0.113.8' });
  const same = (await nodes(m))[0];
  eq(same.pubIpAt, first.pubIpAt, 'IP 未变时采集时刻不动');

  await new Promise((r) => setTimeout(r, 15));
  await post(m, '/hb', { nodeId: BASE.nodeId, heap: 250000, pubIp: '198.51.100.71' });
  const changed = (await nodes(m))[0];
  eq(changed.pubIp, '198.51.100.71', 'IP 变化后立即刷新');
  ok(changed.pubIpAt > first.pubIpAt, '采集时刻随 IP 变化更新');
}

console.log('\n[5] 公网 IP 落盘：DO 被回收重建后仍在');
{
  const ctx = fakeCtx();
  const m1 = new Manager(ctx, ENV);
  await post(m1, '/hello', { ...BASE, pubIp: '203.0.113.8', asOrg: 'China Mobile', asn: 9808 });

  const m2 = new Manager(ctx, ENV); // 同一个 storage，模拟 DO 驱逐后重建
  await m2.ready;
  const n = (await nodes(m2))[0];
  eq(n.pubIp, '203.0.113.8', '重建后公网 IP 还在');
  eq(n.asOrg, 'China Mobile', '运营商也在');
}

console.log('\n[6] 登录页不预填用户名');
{
  const html = loginPage();
  ok(!/name="user"[^>]*value=/.test(html), '用户名输入框没有 value 属性');
  ok(!html.includes('testadmin'), '页面里不含任何账号名');
  ok(/name="user"[^>]*autofocus/.test(html), '焦点给用户名（口令不再抢焦点）');
  ok(/name="token"[^>]*autocomplete="current-password"/.test(html), '口令框保留密码管理器语义');

  // 带错误提示时也不能把用户名带出来
  const err = loginPage('用户名不对，再试一次');
  ok(!/name="user"[^>]*value=/.test(err), '报错回显也不预填');
  ok(err.includes('用户名不对'), '错误提示正常显示');
}

console.log('\n[7] 重连按钮只对已批准且在线的节点生效');
{
  const kicked = [];
  const env = {
    ...ENV,
    Relay: {
      idFromName: (x) => x,
      get: () => ({
        fetch: async (req) => {
          kicked.push(new URL(req.url).searchParams.get('node'));
          return new Response(JSON.stringify({ ok: true, kicked: 1 }), {
            headers: { 'content-type': 'application/json' },
          });
        },
      }),
    },
  };
  const m = new Manager(fakeCtx(), env);
  eq((await post(m, '/reconnect', {})).status, 503, '一个节点都没有时明确拒绝');

  await post(m, '/hello', { ...BASE });
  eq((await post(m, '/reconnect', {})).status, 503, '待批准的节点不给断（它本来也没接活）');

  await post(m, '/nodes/c6-peer/approve', {});
  const r = await post(m, '/reconnect', { nodeId: 'c6-peer' });
  eq(r.status, 200, '已批准 + 在线 → 接受');
  const j = await r.json();
  eq(j.ok, true, '返回 ok');
  eq(kicked.length, 1, '只断一次，不重复连打 Relay');
  eq(kicked[0], 'c6-peer', '断的是指定节点');
}

console.log(`\n全部通过：${pass} 项`);
