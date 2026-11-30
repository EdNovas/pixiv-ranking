// 拉 Pixiv 官方每日排行榜，过滤后写到 data/ranking.json（GitHub Actions 每天跑一次）。
//
// 为什么不在 Worker 里直接拉：www.pixiv.net 在 Cloudflare 后面，从 Cloudflare Worker 发过去的请求一律 403。
// 所以排行榜在这里拉，Worker 只读这个文件、代理缩略图。
//
// 用法：node scripts/fetch-ranking.mjs
// 任何一页重试三次还拿不到就报错退出（Actions 里会显示失败），不会覆盖已有的数据。

import { readFile, writeFile, mkdir } from 'node:fs/promises'

const RANKING_URL = 'https://www.pixiv.net/ranking.php?mode=daily&content=illust&format=json&p='
const MAX_PAGES = 10 // 每页 50 个
const OUT = new URL('../data/ranking.json', import.meta.url)
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36',
  Referer: 'https://www.pixiv.net/',
  Accept: 'application/json',
  'Accept-Language': 'zh-CN,zh;q=0.9,ja;q=0.8'
}
// https://i.pximg.net/c/480x960/img-master/img/2026/11/27/00/00/27/152526309_p0_master1200.jpg
const URL_RE = /^https:\/\/i\.pximg\.net\/c\/[0-9a-z_]+\/(img-master\/img\/\d{4}\/\d{2}\/\d{2}\/\d{2}\/\d{2}\/\d{2}\/\d+_p0_master1200\.jpg)$/

// 博客侧边栏用，只留全年龄、Pixiv 不对未登录访客打码的作品
function isSafe (item) {
  const t = item.illust_content_type
  if (!t || Array.isArray(t)) return false
  if (t.sexual !== 0 || t.lo || t.grotesque || t.violent || t.drug) return false
  return !item.is_masked
}

function formatDate (d) {
  const s = String(d || '')
  return /^\d{8}$/.test(s) ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6)}` : s
}

async function fetchPage (p) {
  const res = await fetch(RANKING_URL + p, { headers: HEADERS, signal: AbortSignal.timeout(20000) })
  if (!res.ok) throw new Error(`page ${p}: HTTP ${res.status}`)
  const data = await res.json()
  if (!data || !Array.isArray(data.contents)) throw new Error(`page ${p}: no contents`)
  return data
}

async function main () {
  const items = []
  let date = ''
  let total = 0
  for (let p = 1; p <= MAX_PAGES; p++) {
    let data
    for (let attempt = 1; ; attempt++) {
      try {
        data = await fetchPage(p)
        break
      } catch (e) {
        // 任何一页重试三次还拿不到都算失败：不写文件，Actions 显示失败，不会用半截榜单覆盖已有数据
        if (attempt >= 3) throw e
        console.warn(`${e.message}, retry ${attempt}`)
        await new Promise(r => setTimeout(r, 5000 * attempt))
      }
    }
    if (!date) date = formatDate(data.date)
    for (const x of data.contents) {
      total++
      if (!isSafe(x)) continue
      const m = URL_RE.exec(x.url || '')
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
  if (!items.length) throw new Error('nothing left after filtering')

  let old = null
  try {
    old = JSON.parse(await readFile(OUT, 'utf8'))
  } catch {}
  if (old && old.date === date && JSON.stringify(old.items) === JSON.stringify(items)) {
    console.log(`unchanged: ${date}, ${items.length}/${total} kept`)
    return
  }
  await mkdir(new URL('../data/', import.meta.url), { recursive: true })
  await writeFile(OUT, JSON.stringify({ date, updated: new Date().toISOString(), items }) + '\n')
  console.log(`updated: ${date}, ${items.length}/${total} kept`)
}

main().catch(e => {
  console.error(e)
  process.exit(1)
})
