[English](README.md) | 简体中文

# 101Movies

轻量级影视浏览与 HLS 播放器，纯原生 TypeScript 和 CSS 编写，无任何 UI 框架。适配手机、电脑以及老旧智能电视浏览器。

![101Movies Preview](docs/preview.png)

## 功能特点

* 通过 TMDB 浏览热门影视、年度榜单与搜索
* 支持 HLS 视频流播放，完整适配键盘与电视遥控器操作（兼容 Samsung Tizen 4.0 / Chromium 56）
* 直接去除 HLS 视频流中插播的切片广告（为防止上游源修改规则绕过，过滤逻辑已闭源，在演示网站上可以直接体验）
* 通过临时 4 位同步码跨设备同步观看记录和收藏列表，无需注册账号
* 桌面端支持可选的全屏 AI 超分画质增强（WebGPU / WebGL2）
* 无弹窗，无统计，无追踪

![101Movies Social Preview](public/og-image.png)

## 本地运行

需要 Node.js 20+ 以及一个免费的 [TMDB API 密钥](https://www.themoviedb.org/settings/api)。

```bash
npm install
```

创建 `.env` 文件，填入你自己的 TMDB 密钥和 VOD 视频源 JSON：

```env
TMDB_API_KEY=your_tmdb_api_key
VOD_SITES_JSON='[{"id":"example","name":"Server 1","api":"https://example.com/api.php/provide/vod","enabled":true,"tier":3}]'
```

```bash
npm run dev
```

## Cloudflare Pages 更新说明

搜索和首页筛选直接读取 TMDB。打开影片时再查找播放源，因此能搜到的影片可能暂时没有可用线路。

1. 在 Pages 的生产环境添加加密变量 `VOD_PROXY_SECRET`。本地开发使用 `.env`。生成独立随机值的命令见下方。请勿使用 `VITE_` 前缀或复用 TMDB 密钥。缺少密钥或不足 32 个字符时代理关闭，依赖代理的线路可能无法播放。
2. 如需启用资源索引，在现有 `DB` 绑定的 D1 数据库 `101movies-sync` 中执行一次 [建表 SQL](docs/vod-catalog.sql)，然后在 Pages 生产环境添加普通变量 `VOD_CATALOG_ENABLED=1`。无需新增数据库或定时任务。
3. 部署新版本后刷新已打开的页面，旧标签页的同步和代理请求格式已变。保留现有的 TMDB、KV 和同步库配置。

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

索引按需建立，只存影片类型、TMDB ID、各站对应的资源 ID 和更新时间。首次解析成功后写入，24 小时内至少有 3 个当前源可用时优先按 ID 查询，结果不足或读取失败会回退到按片名查源。关闭索引只需移除 `VOD_CATALOG_ENABLED` 并重新部署。详细步骤见[部署指南](deploy-guide.html)。

## 免责声明

本仓库仅包含前端界面以及元数据与播放工具代码，不托管、不存储也不内置任何视频文件或第三方播放源。自行部署时请提供你自己的 API 密钥与接口地址。

## 开源协议

[AGPL-3.0](LICENSE)
