/**
 * /api/fetch 的边缘缓存。
 *
 * 为什么用 Cache API 而不是 KV：
 *   KV 免费额度只有 1000 次写/天，而「缓存未命中」就是一次写。一天抓几千个
 *   不同 URL 就能把当日写额度烧光，之后所有写操作硬失败 —— 连面板改密码都挂。
 *   Cache API 走 zone 自身的边缘缓存，不占 KV 额度，本来就是为缓存响应设计的。
 *
 * 代价：只在本数据中心生效，不跨 colo 复制（文档明确写了 cache.put 不参与
 * 分层缓存）。对「一个人在自己的城市用」这个场景无所谓；换网络落到别的 colo
 * 时命中率会下降，但不会出错 —— 退化成直接回源。
 *
 * 安全边界（比命中率重要）：
 *   1. 只缓存 GET/HEAD，且调用方没有自带 Cookie / Authorization
 *      —— 否则 A 项目的登录态会被 B 项目直接拿去用。
 *   2. 响应带 Set-Cookie 一律不存（Cloudflare 本身也会拒，这里显式再挡一次）。
 *   3. 被 maxBytes 截断的响应不存 —— 半截内容缓存下来会变成持续性的假成功。
 *   4. 只存 200，且体积有上限。
 */

/** 一天封顶，避免有人把没变的页面缓存到天荒地老 */
const MAX_TTL = 86_400;
/** 2MB。再大的交给设备慢慢传，缓存收益抵不上存储和序列化开销 */
const MAX_CACHE_BYTES = 2 * 1024 * 1024;
/** 缓存 key 的路径前缀，必须与 Worker 同域，否则 cache.put 会被拒绝 */
const CACHE_PREFIX = '/_exit_cache/';

export interface CachePlan {
  /** 缓存 key。用同域下的虚拟路径，避免把目标站 URL 泄露到 key 里 */
  key: Request;
  /** 秒 */
  ttl: number;
}

async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export interface PlanInput {
  /** 本 Worker 的 origin，用来拼同域缓存 key */
  origin: string;
  /** 目标 URL（含 query） */
  url: string;
  method: string;
  /** 调用方要转给目标站的 headers */
  headers?: Record<string, string>;
  /** 有请求体就不算「可缓存的 GET」 */
  hasBody: boolean;
  /** json=1 与裸响应格式不同，必须分开缓存 */
  json: boolean;
  /** 调用方要的 TTL，秒 */
  ttl: number;
}

/**
 * 判断这个请求能不能缓存，并算出 key。
 * 返回 null = 不缓存，调用方按原逻辑直连设备。
 */
export async function cachePlanFor(input: PlanInput): Promise<CachePlan | null> {
  const { origin, url, method, headers, hasBody, json, ttl } = input;

  if (!Number.isFinite(ttl) || ttl <= 0) return null;
  if (method !== 'GET' && method !== 'HEAD') return null;
  if (hasBody) return null;

  // 带认证信息的请求一律绕过缓存：命中别人的响应等于串号
  for (const k of Object.keys(headers ?? {})) {
    const low = k.toLowerCase();
    if (low === 'cookie' || low === 'authorization') return null;
  }

  const accept = headers?.accept ?? headers?.Accept ?? '';
  // accept 进 key：有的站点按它返回 JSON 或 HTML，混缓存会拿到错格式
  const basis = [method, url, accept, json ? 'json' : 'raw'].join('\n');
  const keyUrl = new URL(CACHE_PREFIX + (await sha256Hex(basis)), origin).toString();

  return {
    key: new Request(keyUrl, { method: 'GET' }),
    ttl: Math.min(Math.floor(ttl), MAX_TTL),
  };
}

/** 读缓存。caches 在本地 dev / 非自定义域上可能不可用，失败就当没命中 */
export async function readCache(plan: CachePlan): Promise<Response | null> {
  try {
    const hit = await caches.default.match(plan.key);
    return hit ?? null;
  } catch {
    return null;
  }
}

export interface StoreResult {
  /** 返回给调用方的响应，已加上 x-exit-cache: miss */
  response: Response;
  /** 写入缓存的 promise，交给 ctx.waitUntil，不阻塞响应 */
  store: Promise<void>;
}

/**
 * 把响应准备成「一份给用户、一份进缓存」。
 * 不值得缓存时 store 直接 resolve，调用方照常返回。
 */
export function prepareStore(plan: CachePlan, resp: Response): StoreResult {
  if (!isCacheable(resp)) {
    return { response: resp, store: Promise.resolve() };
  }

  // 先 clone，再改造返回给用户的那份 —— 顺序反了 body 流就被消费掉了
  const copy = resp.clone();

  const store = (async () => {
    try {
      const h = new Headers(copy.headers);
      // 身份信息不该跟着内容进共享缓存
      h.delete('set-cookie');
      h.delete('x-exit-key');
      h.delete('x-exit-ms');
      h.set('cache-control', `public, max-age=${plan.ttl}`);
      h.set('x-exit-cache', 'miss');

      const body = await copy.arrayBuffer();
      if (body.byteLength > MAX_CACHE_BYTES) return;
      await caches.default.put(
        plan.key,
        new Response(body, { status: copy.status, headers: h })
      );
    } catch {
      // 缓存写失败不能影响已经成功的抓取，静默吞掉
    }
  })();

  const outHeaders = new Headers(resp.headers);
  outHeaders.set('x-exit-cache', 'miss');
  return { response: new Response(resp.body, { status: resp.status, headers: outHeaders }), store };
}

function isCacheable(resp: Response): boolean {
  if (resp.status !== 200) return false;
  if (resp.headers.has('set-cookie')) return false;
  // 被 maxBytes 截断 = 内容不完整，缓存下来会变成持续性的假成功
  if (resp.headers.get('x-exit-truncated') === '1') return false;

  const bytes = Number(resp.headers.get('x-exit-bytes') ?? '0');
  if (Number.isFinite(bytes) && bytes > MAX_CACHE_BYTES) return false;

  // 注意：不能检查这里的 cache-control。这个响应头是 Worker 自己写上的
  // no-store（防浏览器渲染目标页），不代表目标站的意愿 —— 目标站的
  // Cache-Control 压根没被透传回来。目标站是否允许缓存在生产上用 Cookie
  // 判断（见 cachePlanFor），这里是自己的封装，不该自我否决。
  return true;
}
