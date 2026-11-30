# pixiv-ranking

博客侧边栏"Pixiv Top 500"卡片（`https://pixiv.ednovas.xyz/?limit=500`）用的 Cloudflare Worker。

以前这个地址是 VPS（208.87.130.11）上的 mokeyjay/Pixiv-daily-ranking-widget，2022 年 2 月起就没再更新，图片转存在百度的 `pic.rmb.bdstatic.com`，经常加载不出来。现在改成这个 Worker：

- 排行榜由这个仓库的 GitHub Actions（`.github/workflows/ranking.yml`）每天 UTC 05:17 从 Pixiv 官方拉一次（公开仓库不占 Actions 额度）（`ranking.php?mode=daily&content=illust&format=json`，不用登录），有变化才提交 `data/ranking.json`。不在 Worker 里拉，是因为 `www.pixiv.net` 在 Cloudflare 后面，从 Worker 发过去的请求一律 403。
- Worker 每小时读一次这个文件（`raw.githubusercontent.com`），有变化才写进 KV（`PIXIV_KV`，键 `ranking`）。
- 只留全年龄、Pixiv 不对未登录访客打码的作品（`illust_content_type.sexual === 0` 且 `is_masked` 为 false），500 个里大约留下 300 个。
- 页面是纯 HTML 加几行 JS 的轮播，五秒换一张，鼠标移上去暂停，手机上可以左右滑。
- 缩略图走 `/img/...`，由 Worker 带上 `Referer: https://www.pixiv.net/` 从 `i.pximg.net` 代取 `c/240x480_80` 尺寸（每张二三十 KB），缓存在 Cloudflare 边缘。

## 地址

- `/?limit=N`：轮播页，N 默认 50，最多是榜单里的数量
- `/api/ranking.json`：排行榜数据
- `/img/img-master/img/.../<id>_p0_master1200.jpg`：缩略图代理，只放行当前和前一天榜单里的作品

## 本地试

```
node scripts/fetch-ranking.mjs
cd data && python -m http.server 8811
npx wrangler@4.169.1 dev --var DATA_URL:http://127.0.0.1:8811/ranking.json
```

## 部署

```
npx wrangler@4.169.1 deploy
```

wrangler 已经用 OAuth 登录过。`cf workers versions create` 在 Windows 上会报 `spawn EFTYPE`，所以这里用 wrangler。

回滚：`npx wrangler@4.169.1 versions list` 找到上一个版本，再 `npx wrangler@4.169.1 versions deploy <id>@100% -y`。

`pixiv.ednovas.xyz` 是这个 Worker 的自定义域名（`wrangler.jsonc` 的 `routes`），DNS 记录和证书由 Cloudflare 自动管理。原来指向 VPS 208.87.130.11 的 A 记录 2026-11-29 已经在后台删掉；真要回到旧的 PHP 小挂件，得先从 `routes` 删掉这个域名再部署，然后在 DNS 里重新加一条指向 VPS 的代理 A 记录。
