# 导入服务

在 `learning-library` 目录执行 `python3 -m server.import_server`，服务监听 `127.0.0.1:8787`。Vite 开发服务器会把 `/api` 代理到该服务。

`POST /api/import` 接收资料源配置，输出到 `public/content/<source-id>/manifest.json`、`pages/` 和 `assets/`。通用适配器抓取同域页面，D2L、MkDocs 与 CSDN 专栏和文章有专用适配器。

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

阅读页和任务列表都能查看登录提示或取消任务。每页登录等待上限为 5 分钟，验证后的页面刷新也计入这个时限。超时后点击「继续导入」，服务会重新检查目录，校验并复用同一任务已保存的章节和资源。

运行 `npm run check:browser` 可离线检查导入服务依赖、Chromium 启动和正文读取。运行 `npm test` 验证后端，缺少 Chromium 时会跳过依赖它的用例。`npm run test:browser` 会先运行浏览器自检，再构建前端并验证阅读及资料管理界面。
