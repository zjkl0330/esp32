// 节点准入 + 假离线回归测试。
//
// 为什么单独写一个而不是跑 e2e：仓库里的 test/e2e.mjs 依赖 manager-node.mjs，
// 那个文件没提交进仓库，e2e 起不来。这份测试直接 import 真实的 Manager.ts
// （它 import 时就带 .ts 扩展名，本来就是为 Node 直跑准备的），
// 只替换 DurableObjectState 的存储，逻辑一行没改。
//
//   node --experimental-strip-types test/manager-admission.mjs
import assert from 'node:assert/strict';
import { Manager } from '../worker/src/Manager.ts';

const now = Date.now();
const DAY = 86_400_000;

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

function node(over = {}) {
  return {
    nodeId: 'c6-dead',
    tunnel: 'exit',
    model: 'ESP32-C6',
    fw: '2.2.0',
    tools: ['https_fetch', 'net_info'],
    ip: '192.168.10.50',
    capacity: 1,
    firstSeen: now - 20 * DAY,
    lastSeen: now - 17 * DAY,
    heap: 200000,
    rssi: -50,
    uptime: 100,
    conns: 0,
    totalCalls: 0,
    totalErrors: 0,
    ...over,
  };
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

console.log('\n[1] 假离线回归：离线 17 天的节点不能被恢复宽限救活');
{
  const ctx = fakeCtx({ nodes: { 'c6-dead': node() }, allow: ['c6-dead'] });
  const m = new Manager(ctx, ENV);
  await ctx.ready;

  ok(m.revivedAt > 0, 'DO 重建时记录 revivedAt（说明确实走了恢复分支）');
  eq(m.isOnline(m.nodes.get('c6-dead')), false, 'lastSeen 17 天前 → 判离线');
  eq(m.pickNode('https_fetch'), null, '死节点不参与调度（这就是 503 的根因）');
}

console.log('\n[2] 准入：新设备默认 pending，可见但不可调度');
{
  const ctx = fakeCtx({ nodes: { 'c6-dead': node() }, allow: ['c6-dead'] });
  const m = new Manager(ctx, ENV);
  await ctx.ready;

  await m.fetch(
    new Request('https://m/hello', {
      method: 'POST',
      body: JSON.stringify({
        nodeId: 'c6-new',
        tunnel: 'exit',
        model: 'ESP32-C6',
        fw: '2.2.0',
        tools: ['https_fetch'],
        capacity: 1,
      }),
    })
  );

  const snap = await (await m.fetch(new Request('https://m/snapshot'))).json();
  const fresh = snap.nodes.find((n) => n.nodeId === 'c6-new');
  eq(fresh.state, 'pending', '新节点在快照里是 pending');
  eq(fresh.online, true, 'pending 节点仍显示在线（面板要能看见它在等）');
  eq(snap.stats.nodesPending, 1, 'stats 里单独统计待批准数量');
  eq(m.pickNode('https_fetch'), null, 'pending 不接活');
}

console.log('\n[3] 批准后进池子，撤销后立刻退出');
{
  const ctx = fakeCtx({ nodes: {}, allow: [] });
  const m = new Manager(ctx, ENV);
  await ctx.ready;

  const r = await m.fetch(
    new Request('https://m/hello', {
      method: 'POST',
      body: JSON.stringify({ nodeId: 'c6-a', tunnel: 'exit', tools: ['https_fetch'], capacity: 1 }),
    })
  );
  eq(r.status, 200, 'hello 老接口行为不变，仍回 200');

  await m.fetch(new Request('https://m/nodes/c6-a/approve', { method: 'POST' }));
  eq(m.pickNode('https_fetch')?.nodeId, 'c6-a', '批准后可被调度');

  await m.fetch(new Request('https://m/nodes/c6-a/revoke', { method: 'POST' }));
  eq(m.pickNode('https_fetch'), null, '撤销后立即不可调度');
  ok(m.nodes.has('c6-a'), '撤销只删授权，节点记录保留（方便再批回来）');
}

console.log('\n[4] 清理僵尸记录不误伤授权');
{
  const ctx = fakeCtx({
    nodes: { z: node({ nodeId: 'z', lastSeen: now - 2 * 3600_000 }) },
    allow: ['z'],
  });
  const m = new Manager(ctx, ENV);
  await ctx.ready;

  m.lastPruneAt = 0;
  eq(m.pruneStale(now), true, '2 小时无心跳的节点被清掉');
  eq(m.nodes.has('z'), false, '节点记录已删除');
  eq(m.allowList.has('z'), true, '授权仍在：设备回来免批准');
}

console.log('\n[5] 老数据升级：没有 allow 键时用现有节点做种子');
{
  const ctx = fakeCtx({ nodes: { legacy: node({ nodeId: 'legacy', lastSeen: now }) } });
  const m = new Manager(ctx, ENV);
  await ctx.ready;

  eq(m.stateOf(m.nodes.get('legacy')), 'allowed', '老节点默认已批准，升级不影响线上');
}

console.log(`\n全部通过：${pass} 项\n`);
