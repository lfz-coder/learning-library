# 导入与本地后端服务（阅格 Koma）

在 `learning-library` 目录执行 `python3 -m server.import_server`（或通过根目录 `npm run start:all` 一键启动），服务默认监听 `127.0.0.1:8787`。Vite 开发服务器会把 `/api` 与 `/mcp` 代理到该服务。

`POST /api/import` 接收资料源配置，输出到 `public/content/<source-id>/manifest.json`、`pages/` 和 `assets/`。通用适配器抓取同域页面，D2L、MkDocs 与 CSDN 专栏/文章有专用适配器；视频课程导入与媒体抓取支持 B 站（多 P / 画质 / 字幕 / 登录态）及三层通用媒体网址识别（直链 / 静态 HTML / 动态网络嗅探），并自动提取视频真实首帧封面。

此外，后端内置按需开启的 **局域网安全快传服务**（`server/lan_transfer.py`，6 位配对码鉴权，支持电脑 ↔ Android 双向资料互导、流式同步 `ecdict.db` 词典与推送 APK）及 **本地 Streamable HTTP MCP 服务端**（`/mcp`，`server/mcp_server.py`）。

## 文件导入与格式转换（Filee）

上传文档由外部 Filee CLI 转换（`FILEE_CLI` 可覆盖，默认 `.tools/filee/Filee-2.6.0-osx-arm64/Filee.app/Contents/MacOS/filee-cli`）。找不到 CLI 时能力接口退回静态表，转换请求会返回可读的错误。

- `GET /api/convert/formats` 返回可导入的扩展名、入库目标与下载目标；`?ext=docx` 返回该格式的目标列表（`mode` 为 `ingest` 或 `download`）。
- `POST /api/import/file` 请求体 `{"name"?, "filename", "data": "<base64 或 data URL>", "target"?: "html"|"md"}`，上限 50MB，支持 `.docx`、`.pdf`、`.epub`、`.hwpx`、`.md`、`.html`。入库会按 `kind=file` 新建资料源并写入同样的 manifest、`pages/` 和 `assets/`；`target: "md"` 还会把原始 Markdown 存成可编辑正文。返回 202 和任务对象，用 `GET /api/import` 或 `GET /api/import/<taskId>` 轮询；服务重启后未完成的上传任务会标记为失败，需要重新上传。
- `POST /api/convert/file` 请求体 `{"target", "files": [{"filename", "data"}]}` 只转换并下载，不创建资料源；用 `GET /api/convert/<id>` 轮询、`GET /api/convert/<id>/download` 下载、`DELETE /api/convert/<id>` 取消。任务保存在内存里，约 15 分钟后过期。
- `POST /api/export/convert` 请求体 `{"sourceId", "pageId"|null, "format": "pdf"|"docx"|"epub"|"hwpx"|"txt"|"html"}` 把已有资料源或章节导出成其他格式，任务接口同上。`md` 与 `zip` 仍走 `GET /api/sources/<id>/export` 和章节导出路由。

DOCX 与 HWPX 会丢标题层级和列表，PDF、EPUB 与 Markdown 保留结构；读不到的图片会被丢弃并记 `file_asset_missing` 诊断。

## 浏览器会话

安装依赖后运行服务。浏览器模式需要图形桌面。

```sh
python3 -m pip install -r server/requirements.txt
python3 -m playwright install chromium
python3 -m server.import_server
```

在「资料源 → 抓取高级设置」选择导入方式。自动模式先直接请求，遇到访问验证或动态正文时切换到 Chromium。浏览器模式从预览开始就使用专用会话，直接请求模式仅使用 HTTP。

默认会话按资料源存放在 `LEARNING_DATA_DIR/browser-profiles/<source-id>`，本地默认根目录为 `server/data`。同一个会话目录同时由一个导入或预览使用。遇到登录或验证码时，在「开始在线导入」弹出的 Chromium 窗口完成验证。任务会自动继续，后续可复用这个窗口保存的登录状态。需要全文权限的文章会等到正文可读再保存。

阅读页和任务列表都能查看登录提示或取消任务。登录期间不会自动刷新页面：在弹出的 Chrome 里完成登录后，点击「我已登录，继续导入」；没有权限的文章可点「跳过此篇，继续后续」。每页登录等待上限为 5 分钟，超时后点击「继续导入」，服务会重新检查目录，校验并复用同一任务已保存的章节和资源。

## 抓取层级与可选的隐身抓取（Scrapling）

自动模式的回退顺序：直接 HTTP（有 `curl_cffi` 时模拟 Chrome 的 TLS 指纹）→ 隐身抓取（可选，Scrapling）→ 交互式浏览器（优先使用本机 Google Chrome，没有则用 Playwright Chromium）。

隐身抓取用于自动通过 Cloudflare 等无需登录的验证，通过后无需弹出窗口。它不能代替登录：仍然是登录页或 HTTP 错误时，会交给交互式浏览器处理。默认不安装，安装后自动启用：

```sh
python3 -m pip install -r server/requirements-stealth.txt
scrapling install
```

设置 `LEARNING_LIBRARY_STEALTH=off` 可强制关闭。浏览器文件缺失等环境问题会在本次导入内停用隐身抓取并回退到交互式浏览器，诊断记录里有 `stealth_fetch` 条目。

运行 `npm run check:browser` 可离线检查导入服务依赖、Chromium 启动和正文读取。运行 `npm test` 验证后端，缺少 Chromium 时会跳过依赖它的用例。`npm run test:browser` 会先运行浏览器自检，再构建前端并验证阅读及资料管理界面。
