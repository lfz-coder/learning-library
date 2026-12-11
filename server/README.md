# 导入服务

在 `learning-library` 目录执行 `python3 -m server.import_server`，服务监听 `127.0.0.1:8787`。Vite 开发服务器会把 `/api` 代理到该服务。

`POST /api/import` 接收资料源配置，输出到 `public/content/<source-id>/manifest.json`、`pages/` 和 `assets/`。通用适配器抓取同域页面，D2L、MkDocs 与 CSDN 专栏和文章有专用适配器。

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
