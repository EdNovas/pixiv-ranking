// Pixiv 每日排行榜小挂件（pixiv.ednovas.xyz，博客侧边栏的 iframe 用）
//
// 以前是 VPS 上的 mokeyjay/Pixiv-daily-ranking-widget，2022 年起就不更新了，图片还挂在百度的图床上，经常加载不出来。
// 现在改成一个 Cloudflare Worker：
// - 定时（见 wrangler.jsonc 的 crons）从 Pixiv 官方拉每日排行榜，过滤后存进 KV；
// - 页面是纯 HTML + 几行 JS 的轮播，不依赖 jQuery / bootstrap；
// - 缩略图由 Worker 带上 Pixiv 要求的 Referer 从 i.pximg.net 代取（不带会 403），缓存在 Cloudflare 边缘。
//
// 地址：
//   /?limit=N            轮播页（N 默认 50，最多 500）
//   /api/ranking.json    排行榜数据（JSON）
//   /img/<path>          缩略图代理（只放行排行榜缩略图的路径格式）

const RANKING_URL = 'https://www.pixiv.net/ranking.php?mode=daily&content=illust&format=json&p='
const MAX_PAGES = 10 // 每页 50 个，最多 500 个
const KV_KEY = 'ranking'
const THUMB_SIZE = 'c/240x480_80' // 卡片约 240px 宽；这个尺寸每张二三十 KB（480x960 要四百多 KB）
const DEFAULT_LIMIT = 50
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36'
const PIXIV_HEADERS = {
  'User-Agent': UA,
  Referer: 'https://www.pixiv.net/',
  'Accept-Language': 'zh-CN,zh;q=0.9,ja;q=0.8'
}

// 排行榜里的缩略图地址，例如
// https://i.pximg.net/c/480x960/img-master/img/2026/11/27/00/00/27/152526309_p0_master1200.jpg
const RANKING_URL_RE = /^https:\/\/i\.pximg\.net\/c\/[0-9a-z_]+\/(img-master\/img\/\d{4}\/\d{2}\/\d{2}\/\d{2}\/\d{2}\/\d{2}\/\d+_p0_master1200\.jpg)$/
const IMG_ROUTE_RE = /^\/img\/(img-master\/img\/\d{4}\/\d{2}\/\d{2}\/\d{2}\/\d{2}\/\d{2}\/\d+_p0_master1200\.jpg)$/

// ============================================================
// 拉排行榜
// ============================================================

// 博客侧边栏用，只留全年龄、Pixiv 不对未登录访客打码的作品
function isSafe (item) {
  const t = item.illust_content_type
  if (!t || Array.isArray(t)) return false
  if (t.sexual !== 0 || t.lo || t.grotesque || t.violent || t.drug) return false
  if (item.is_masked) return false
  return true
}

function formatDate (d) {
  const s = String(d || '')
  return /^\d{8}$/.test(s) ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6)}` : s
}

async function fetchRanking () {
  const items = []
  let date = ''
  for (let p = 1; p <= MAX_PAGES; p++) {
    const res = await fetch(RANKING_URL + p, { headers: { ...PIXIV_HEADERS, Accept: 'application/json' } })
    if (!res.ok) {
      if (p === 1) throw new Error(`Pixiv ranking page 1: HTTP ${res.status}`)
      break // 后面的页拿不到就用已经拿到的
    }
    let data
    try {
      data = await res.json()
    } catch {
      if (p === 1) throw new Error('Pixiv ranking page 1 is not JSON')
      break
    }
    if (!data || !Array.isArray(data.contents)) {
      if (p === 1) throw new Error('Pixiv ranking page 1 has no contents')
      break
    }
    if (!date) date = formatDate(data.date)
    for (const x of data.contents) {
      if (!isSafe(x)) continue
      const m = RANKING_URL_RE.exec(x.url || '')
      if (!m) continue // 受限作品的占位图之类
      items.push({
        id: Number(x.illust_id),
        rank: Number(x.rank),
        title: String(x.title || ''),
        user: String(x.user_name || ''),
        path: m[1]
      })
    }
    if (!data.next) break
  }
  if (!items.length) throw new Error('Pixiv ranking is empty after filtering')
  return { date, updated: new Date().toISOString(), items }
}

// 定时任务：拉新榜单，有变化才写 KV（同一天的榜单不重复写）
async function refresh (env) {
  const ranking = await fetchRanking()
  const old = await env.PIXIV_KV.get(KV_KEY, 'json')
  if (old && old.date === ranking.date && Array.isArray(old.items) && old.items.length === ranking.items.length) {
    return { changed: false, date: ranking.date, count: ranking.items.length }
  }
  await env.PIXIV_KV.put(KV_KEY, JSON.stringify(ranking))
  return { changed: true, date: ranking.date, count: ranking.items.length }
}

// 请求里读榜单。KV 里还没有（刚部署）就当场拉一次。
// 注意不在模块作用域缓存 Promise：一个请求里创建、另一个请求里等待的 Promise 会被 Workers 丢弃。
async function getRanking (env, ctx) {
  const stored = await env.PIXIV_KV.get(KV_KEY, 'json')
  if (stored && Array.isArray(stored.items) && stored.items.length) return stored
  const ranking = await fetchRanking()
  ctx.waitUntil(env.PIXIV_KV.put(KV_KEY, JSON.stringify(ranking)))
  return ranking
}

// ============================================================
// 缩略图代理
// ============================================================
async function proxyImage (path, request, ctx) {
  const cache = caches.default
  const cacheKey = new Request(new URL(request.url).origin + '/img/' + path)
  const hit = await cache.match(cacheKey)
  if (hit) return request.method === 'HEAD' ? new Response(null, hit) : hit

  const upstream = await fetch(`https://i.pximg.net/${THUMB_SIZE}/${path}`, {
    headers: PIXIV_HEADERS,
    cf: { cacheEverything: true, cacheTtlByStatus: { '200-299': 2592000, '404': 3600, '500-599': 0 } }
  })
  const type = upstream.headers.get('Content-Type') || ''
  if (!upstream.ok || !type.startsWith('image/')) {
    return new Response(`upstream ${upstream.status}`, {
      status: upstream.status === 404 ? 404 : 502,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }
    })
  }
  const res = new Response(upstream.body, {
    headers: {
      'Content-Type': type,
      // 缩略图地址里带着上传时间和作品 ID，内容不会变
      'Cache-Control': 'public, max-age=31536000, immutable',
      'Access-Control-Allow-Origin': '*',
      'X-Content-Type-Options': 'nosniff'
    }
  })
  ctx.waitUntil(cache.put(cacheKey, res.clone()))
  return request.method === 'HEAD' ? new Response(null, res) : res
}

// ============================================================
// 轮播页
// ============================================================
function parseLimit (url, max) {
  const n = parseInt(url.searchParams.get('limit') || '', 10)
  if (!Number.isFinite(n) || n < 1) return Math.min(DEFAULT_LIMIT, max)
  return Math.min(n, max)
}

// 嵌进 <script> 的 JSON：把 < 转义，防止标题里出现 </script> 之类（U+2028/2029 从 ES2019 起在字符串里本来就合法）
function safeJson (value) {
  return JSON.stringify(value).replace(/</g, '\\u003c')
}

const PAGE_CSS = `
html,body{margin:0;height:100%;background:transparent;overflow:hidden;font:12px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
#w{position:relative;height:100%;overflow:hidden;border-radius:6px;background:#e9ecef}
.s{position:absolute;inset:0;display:block;opacity:0;visibility:hidden;transition:opacity .6s,visibility .6s;color:#fff;text-decoration:none}
.s.on{opacity:1;visibility:visible;z-index:1}
.s img{display:block;width:100%;height:100%;object-fit:cover}
.cap{position:absolute;left:0;right:0;bottom:0;padding:32px 10px 8px;background:linear-gradient(transparent,rgba(0,0,0,.72))}
.cap b{display:block;overflow:hidden;font-size:13px;font-weight:600;white-space:nowrap;text-overflow:ellipsis}
.cap span{display:block;overflow:hidden;opacity:.85;white-space:nowrap;text-overflow:ellipsis}
.nav{position:absolute;top:50%;z-index:2;width:28px;height:44px;margin-top:-22px;padding:0;border:0;background:rgba(0,0,0,.28);color:#fff;font-size:20px;line-height:44px;cursor:pointer;opacity:0;transition:opacity .2s}
#w:hover .nav,.nav:focus-visible{opacity:1}
#p{left:0;border-radius:0 6px 6px 0}
#n{right:0;border-radius:6px 0 0 6px}
@media (hover:none){.nav{opacity:.7}}
.msg{display:flex;align-items:center;justify-content:center;height:100%;padding:0 16px;color:#777;text-align:center}
`

const PAGE_JS = `
(function () {
  var D = window.__RANKING__ || [];
  var w = document.getElementById('w');
  if (!D.length) return;
  var slides = {};
  var cur = -1;
  var timer = null;
  var paused = false;

  function slide (i) {
    if (slides[i]) return slides[i];
    var d = D[i];
    var a = document.createElement('a');
    a.className = 's';
    a.href = 'https://www.pixiv.net/artworks/' + d[0];
    a.target = '_blank';
    a.rel = 'noopener';
    a.setAttribute('aria-label', '#' + d[1] + ' ' + d[2] + ' / ' + d[3]);
    var img = document.createElement('img');
    img.alt = d[2];
    img.decoding = 'async';
    img.src = '/img/' + d[4];
    var cap = document.createElement('div');
    cap.className = 'cap';
    var b = document.createElement('b');
    b.textContent = '#' + d[1] + ' ' + d[2];
    var u = document.createElement('span');
    u.textContent = d[3];
    cap.appendChild(b);
    cap.appendChild(u);
    a.appendChild(img);
    a.appendChild(cap);
    w.insertBefore(a, w.firstChild);
    slides[i] = a;
    return a;
  }

  function preload (i) {
    var img = new Image();
    img.src = '/img/' + D[i][4];
  }

  function show (i) {
    i = (i + D.length) % D.length;
    if (i === cur) return;
    var next = slide(i);
    if (cur >= 0 && slides[cur]) {
      slides[cur].classList.remove('on');
      slides[cur].tabIndex = -1;
    }
    next.classList.add('on');
    next.tabIndex = 0;
    cur = i;
    if (D.length > 1) preload((i + 1) % D.length);
  }

  function schedule () {
    clearTimeout(timer);
    if (paused || document.hidden || D.length < 2) return;
    timer = setTimeout(function () { show(cur + 1); schedule(); }, 5000);
  }

  function go (step) { show(cur + step); schedule(); }

  document.getElementById('p').onclick = function () { go(-1); };
  document.getElementById('n').onclick = function () { go(1); };
  w.addEventListener('mouseenter', function () { paused = true; schedule(); });
  w.addEventListener('mouseleave', function () { paused = false; schedule(); });
  document.addEventListener('visibilitychange', schedule);
  document.addEventListener('keydown', function (e) {
    if (e.key === 'ArrowLeft') go(-1);
    if (e.key === 'ArrowRight') go(1);
  });

  var sx = null;
  w.addEventListener('touchstart', function (e) { sx = e.touches[0].clientX; }, { passive: true });
  w.addEventListener('touchend', function (e) {
    if (sx === null) return;
    var dx = e.changedTouches[0].clientX - sx;
    sx = null;
    if (Math.abs(dx) > 40) go(dx < 0 ? 1 : -1);
  }, { passive: true });

  show(0);
  schedule();
})();
`

const PAGE_CSP = [
  "default-src 'none'",
  "img-src 'self'",
  "style-src 'unsafe-inline'",
  "script-src 'unsafe-inline'",
  "base-uri 'none'",
  "form-action 'none'"
].join('; ')

function pageResponse (bodyInner, status, cacheControl) {
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>Pixiv 每日排行榜</title>
<style>${PAGE_CSS}</style>
</head>
<body>
${bodyInner}
</body>
</html>`
  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': cacheControl,
      'Content-Security-Policy': PAGE_CSP,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin'
    }
  })
}

function renderPage (ranking, limit) {
  const data = ranking.items.slice(0, limit).map(x => [x.id, x.rank, x.title, x.user, x.path])
  const body = `<div id="w" role="region" aria-label="Pixiv 每日排行榜 ${ranking.date}">
<button id="p" class="nav" type="button" aria-label="上一张">&#8249;</button>
<button id="n" class="nav" type="button" aria-label="下一张">&#8250;</button>
</div>
<script>window.__RANKING__=${safeJson(data)};</script>
<script>${PAGE_JS}</script>`
  return pageResponse(body, 200, 'public, max-age=600')
}

function errorPage () {
  return pageResponse('<div id="w"><div class="msg">Pixiv 排行榜暂时取不到，稍后再来看看</div></div>', 503, 'no-store')
}

// ============================================================
// 入口
// ============================================================
async function handleRequest (request, env, ctx) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET, HEAD' } })
  }
  const url = new URL(request.url)

  const img = IMG_ROUTE_RE.exec(url.pathname)
  if (img) return proxyImage(img[1], request, ctx)

  if (url.pathname === '/' || url.pathname === '/index.html') {
    try {
      const ranking = await getRanking(env, ctx)
      return renderPage(ranking, parseLimit(url, ranking.items.length))
    } catch (e) {
      console.error('ranking failed:', e && e.message)
      return errorPage()
    }
  }

  if (url.pathname === '/api/ranking.json') {
    try {
      const ranking = await getRanking(env, ctx)
      const items = ranking.items.map(x => ({
        id: x.id,
        rank: x.rank,
        title: x.title,
        user: x.user,
        url: `https://www.pixiv.net/artworks/${x.id}`,
        thumb: `${url.origin}/img/${x.path}`
      }))
      return new Response(JSON.stringify({ date: ranking.date, updated: ranking.updated, count: items.length, items }), {
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=600',
          'Access-Control-Allow-Origin': '*'
        }
      })
    } catch (e) {
      console.error('ranking failed:', e && e.message)
      return new Response(JSON.stringify({ error: 'ranking unavailable' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
      })
    }
  }

  if (url.pathname === '/favicon.ico') return new Response(null, { status: 204 })
  return new Response('Not Found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
}

export default {
  fetch: handleRequest,
  async scheduled (event, env, ctx) {
    const result = await refresh(env)
    console.log(`ranking refresh: ${JSON.stringify(result)}`)
  }
}
