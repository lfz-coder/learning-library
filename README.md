# 阅格 Koma（Learning Library）

> **当前版本：`v0.9.3`**（Android `versionCode 25` · `applicationId: com.lfzcoder.learninglibrary` · 公开开源仓库）

**阅格 Koma** 是一款本地优先、双端全功能的个人离线学习资料库与深度学习工作台。桌面端与 Android 端均具备完整离线能力，覆盖网页/视频/多格式文档入库、沉浸精读、批注便利贴、挖空复习、学习计划、双模写作、离线词典与局域网跨设备快传。

- **品牌焕新**：应用名称升级为 **「阅格 Koma」**（桌面浏览器标签页显示「阅格 Koma」，Android 桌面图标显示「阅格」），配备柔和漫画风自适应图标 **「柔页书签」**（支持 Android 自适应图标、单色图标与启动页）。
- **无损覆盖升级**：Android 版保留原有包名 `com.lfzcoder.learninglibrary` 与正式签名证书，老版本用户可直接覆盖安装，本地资料、批注、笔记、复习进度与媒体资产完整保留。
- **直接下载 Android 最新签名 APK**：前往 [GitHub Releases Latest](https://github.com/lfz-coder/learning-library/releases/latest) 下载 `learning-library-0.9.3-release.apk`。

---

## v0.9.3 更新

- 每本资料可单独切换章节正序或倒序，翻页跟随目录方向，备份可携带排序偏好。
- 移除点击控件时的系统蓝色高亮块，保留按压反馈、文本选择和键盘焦点。
- 优化移动端资料卡片边框与阴影，去除重复的继续阅读入口和媒体流探测提示。

## 双端全功能定位

| 平台 | 技术栈 | 运行模式与定位 |
|---|---|---|
| **PC 桌面端** | Vue 3 + Vite + TypeScript + Python 后端 (`127.0.0.1:8787`) | 完整桌面知识库工作台，内置 SQLite FTS5、Filee 文档转换、Playwright/Scrapling 抓取、视频导入、局域网快传服务端与本地 MCP 服务（`/mcp`） |
| **Android 满血版** | Capacitor 8 + 端侧 SQLite (SQLCipher / FTS5) + App 私有存储 + 原生 Java 插件 | **纯本地独立运行**，无需连接电脑后端，功能不缩水；内置原生网页嗅探、音视频混流、前台导入服务、离线词典、局域网快传与应用内更新 |

---

## 柔和漫画风 UI 体系（移动端体验升级）

在保留 12 套经典浅/暗阅读主题的基础上，阅格 Koma 推出了全新的**柔和漫画风主题体系**，支持一键无跳动切换，并通过原生 `SystemUiPlugin` 自动同步 Android 状态栏与导航栏配色：

- **治愈轻漫**（`koma-paper`）：治愈轻漫纸本风，暖奶油纸张质感与柔绿/珊瑚点缀。
- **清透轻漫**（`koma-sky`）：清透都市轻漫风，晴空雾蓝底色与轻盈靛蓝描边。
- **漫格杂志**（`koma-grid`）：现代漫格杂志风，温润漫纸白与俐落漫格层次。
- **午夜轻漫**（`koma-night`）：暖墨暗色适配，夜间长时间阅读舒适护眼。

移动端交互全面重构为单手友好布局，并在 `v0.8.0` 完成全端（PC + Android）产品质感跃升：
- **轻量顶级 Vue 3 无头开源底座（`v0.8.0` 全端重构）**：按需引入 `reka-ui`（Popover / DropdownMenu / Switch / Tooltip 自动碰撞防裁切与洁净 Portal 分层）、`vaul-vue`（移动端 iOS 级丝滑多档位底部抽屉）、`vue-sonner`（可手势划掉的堆叠轻漫 Toast）与 `lucide-vue-next`（全站统一精细线宽矢量图标），外观 100% 保留阅格 Koma 轻漫风、磁吸动效与交互音效。
- **彻底「去 AI 味」极简文案与空间边界重整（`v0.8.0`）**：全端裁剪冗长说明句与教程式空态，回归「图标 + 短标题 + 留白」自解释体验；消除嵌套套娃边框，采用单层边界 + 柔和纸色微差分组 + 同心圆角阶梯（`20px -> 14px -> 10px -> 999px`），所有轻漫与经典主题切换零跳动。
- **柔和轻漫交互音效（`v0.7.1` 全端新增）**：基于纯本地 Web Audio API 实时合成（零外部音频文件、零网络请求），涵盖轻点（tap）、磁吸切页/主题切换（snap）、开关升降调（toggle）、抽屉/切章轻柔纸感（sheet/page）与完成/记住/保存轻叮（chime）；内置 35ms 节流防重、视频/音频播放期间自动静默、尊重 `prefers-reduced-motion`，可在「阅读设置 → 交互音效」一键开关。
- **自动收起沉浸顶栏**：下滑阅读自动隐藏顶栏，扩大正文视野。
- **单手悬浮胶囊底栏 + 磁吸滑块**：GPU 加速弹簧滑动指示器，支持点击磁吸滑移与手指横滑跟手切页，配合 Android 原生轻微触觉反馈。
- **全站统一弹性 Bottom Sheet**：目录、阅读设置、伴读面板、复习与管理弹层支持多档位磁吸、橡皮筋阻尼、遮罩渐隐联动与顶部下滑无缝接管。
- **清爽资料管理与文字降噪**：手机端精简为「资料 / 任务 / 更多（快传与更新 · 存储与清理）」，移除冗余装饰与长篇说明，首屏即见干净资料列表。
- **竖屏精简视频播放器**：专为手机竖屏优化的极简控件与支持 `scroll-snap` 吸附的快捷操作胶囊坞，支持全屏自适应。

---

## 核心学习与内容能力

### 1. 多格式入库与沉浸精读
- 支持网页离线快照、**PDF / DOCX / EPUB / HWPX / Markdown / HTML** 本地文档导入与格式转换，以及在线/本地视频课程入库。
- 支持章节阅读进度续读、目录树拖拽排序、明确章节链接优先定位与跨设备进度保持。

### 2. 批注、划词、便利贴与挖空复习
- **划词高亮与多色便利贴**：支持纯标记高亮（纯标记不进入便利贴列表，保持笔记区整洁）与带批注的彩色便利贴，配合模糊重锚定保证内容微调后标注不丢失。
- **挖空自测与复习中心**：一键将重点内容转为挖空题进行间隔复习，回收站内章节的批注自动隔离，恢复后再回归检索与复习。
- **学习计划**：内置学习计划卡片，支持自定义任务目标、可选折叠打卡记录与图片证据归档。

### 3. 全端三层智能网址识别与通用媒体抓取
PC 端（`server/media_inspect.py`）与 Android 端（`mobileMediaInspect.ts` + `WebScraperPlugin`）共用统一的三层网址探测管线：
1. **直链检测**：快速识别图片、音频、视频直链与 MIME 信息。
2. **静态 HTML 解析**：解析页面正文、OpenGraph 元数据、内嵌媒体与结构化资源。
3. **动态网络嗅探**：借助 Playwright（PC）或原生 WebView 网络拦截（Android）捕获动态加载的视频流与异步资源。
- **站点深度增强**：支持 **B 站（Bilibili）** 多 P 分集识别、清晰度选择与降级状态机、字幕抓取、登录态复用及原生音视频混流（`MediaMuxerHelper`）；支持 **CSDN** 登录墙与全文权限等待/跳过策略。

### 4. 四大编辑器统一媒体插入与离线托管
- 覆盖 **Markdown 源码**（CodeMirror，支持 LaTeX / Mermaid / 代码高亮）与 **TipTap 富文本** 双模写作，支持原地无跳顶编辑。
- 在 **章节正文编辑器、章节编辑弹窗、页面笔记编辑器、划词笔记编辑器** 四大编辑器中统一接入媒体插入浮层（`MediaInsertPopover`）：
  - 支持直接上传本地图片/音视频文件；
  - 支持粘贴任意网址自动触发三层媒体识别，并可一键抓取到本地目录实现**完全离线托管**。

### 5. 增强视频播放器
- 内置学习型视频播放器：支持 **时间戳笔记**、一键 **截帧** 入笔记、**A-B 区间循环**、**字幕全文检索与点击跳转**、倍速与进度记忆。
- **双端真实首帧封面提取**：PC 端与 Android 端在视频导入/上传时自动提取真实首帧作为 `poster` 封面，并彻底消除 Android WebView 默认的灰色播放图标占位。

### 6. 全库搜索、离线词典与数据安全
- **FTS5 全库倒排搜索**：按 `Cmd+K` / `Ctrl+K` 秒搜章节正文、学习笔记、便利贴、字幕并执行快捷命令。
- **离线英文词典**：基于 `ecdict.db` 提供划词查词、音标释义与发音；Android 端支持通过局域网一键流式同步词典库至端侧离线查询。
- **章节编辑历史快照**：每次实质性编辑或 MCP 改写自动留存快照（单章保留最近 20 版，首次编辑导入章节保留原版基线），支持预览与可撤销回滚。
- **整库流式 ZIP 备份与孤立媒体治理**：支持完整 `.zip` 备份（含核心数据库表、离线 HTML 快照、字幕与图片/视频媒体，向后兼容 `.json` 轻量备份），内置孤立媒体扫描与安全清理。
- **本地 MCP 服务**：内置 Streamable HTTP MCP 服务端（`/mcp`），支持 AI 客户端读写资料库章节、检索与批注。

---

## 跨设备协作与发版升级

- **电脑 ↔ 手机按需局域网安全快传**：
  - 默认关闭，需在「资料管理」中按需手动开启；采用 **6 位一次性配对码** 鉴权，仅在局域网内点对点传输。
  - 支持 PC 与 Android **双向资料互导**、**一键流式同步离线词典（`ecdict.db`）**，以及从电脑直接向手机 **局域网推送新版 APK**。
- **Android 应用内检查更新与覆盖安装**：
  - 支持在线检测 **GitHub Releases** 新版本（带资产筛选与 SHA-256 摘要校验）或接收局域网推送包。
  - 下载完成后调用系统安装器完成**同签名无损覆盖安装**。
- **直接获取最新版 APK**：
  - [https://github.com/lfz-coder/learning-library/releases/latest](https://github.com/lfz-coder/learning-library/releases/latest)

---

## 快速启动（PC 桌面端）

### 环境要求

- **Node.js** 20+（含 npm）
- **Python** 3.10+

### 安装依赖

```bash
# 1. 安装前端依赖
npm install

# 2. 安装 Python 后端依赖
python3 -m pip install -r requirements.txt

# 3. （可选）安装 Playwright Chromium，用于需要浏览器渲染/登录/嗅探的网页抓取
python3 -m playwright install chromium

# 4. （可选）初始化离线英文词典（ECDICT）
python3 scripts/setup_ecdict.py
```

### 一键启停与常用命令

默认前端运行于 `http://localhost:5178`，后端服务运行于 `http://127.0.0.1:8787`（可通过 `VITE_PORT` / `LEARNING_PORT` 覆盖）。

```bash
# 一键启动前后端（幂等，自动健康检查）
npm run start:all
# 或 bash scripts/dev.sh start

# 查看前后端运行状态、PID 与日志路径
npm run status:all

# 重启 / 停止前后端
npm run restart:all
npm run stop:all
```

PID 与运行日志默认存放在 `server/data/.run/`（已被 `.gitignore` 忽略）。也可单独运行 `npm run dev`（仅前端）或 `npm run import-server`（仅 Python 后端）。

---

## 本地构建（PC 与 Android APK）

### PC 生产构建

```bash
# TypeScript 类型检查 + Vite 生产打包
npm run build

# 本地预览构建产物
npm run preview
```

### Android 签名 APK 构建

完整工具链配置、版本递增与数据库迁移规范请参阅 [docs/android.md](docs/android.md)。

```bash
# 1. 加载本地 JDK 21 与 Android SDK 环境
source .android-env.sh

# 2. 构建前端并同步到 Android 工程（自动排除桌面端 public/content/ 私有内容）
npm run android:sync

# 3. 编译 Debug 与已签名的 Release APK
cd android && ./gradlew assembleDebug assembleRelease

# 4. 校验 Release APK 签名
apksigner verify --verbose app/build/outputs/apk/release/app-release.apk
```

产物路径：
- Debug APK：`android/app/build/outputs/apk/debug/app-debug.apk`
- Release APK：`android/app/build/outputs/apk/release/app-release.apk`

> **正式签名 Keystore 备份提醒**：正式发布签名配置默认读取 `~/.learning-library-android/signing.properties`（可通过环境变量 `ANDROID_SIGNING_PROPERTIES` 覆盖）及其指向的 `release.keystore`。**请务必妥善异地备份 `~/.learning-library-android/` 目录**——Android 强制要求覆盖升级的 APK 使用完全一致的签名证书，keystore 丢失将导致无法无损覆盖升级。

---

## 自动化测试

```bash
# 1. 后端 Python 全量单元测试
npm test

# 2. 端侧 Node 单元测试（SQLite / FTS5 / 移动端抓取与媒体识别 / 局域网快传与更新校验）
npm run test:local-backend

# 3. 前端类型检查与生产构建校验
npm run build

# 4. 浏览器运行环境自检
npm run check:browser

# 5. Playwright 端到端测试（包含浏览器自检与前端构建）
npm run test:browser
```

---

## 目录结构与数据说明

### 项目目录概览

```text
learning-library/
├── src/                    # Vue 3 + TypeScript 前端应用（含柔和漫画风主题、编辑器、播放器与端侧 local backend）
│   ├── components/         # 阅读器、四大编辑器、MediaInsertPopover、VideoPlayer、LanTransferCard、AppUpdateCard 等
│   ├── composables/        # 主题管理（useTheme）、状态与交互逻辑
│   └── lib/backend/        # 统一后端适配层（http 桌面模式 / local 安卓 SQLite & 私有文件模式）
├── server/                 # Python 后端服务（导入队列、三层媒体识别、视频抓取、Filee 转换、局域网快传、MCP 服务）
├── android/                # Capacitor 8 Android 原生工程与自定义 Java 插件（嗅探、混流、离线词典、快传、更新、系统栏）
├── scripts/                # 启停脚本（dev.sh）、Android 同步脚本（android-sync.sh）、词典初始化与浏览器自检
├── tests/                  # Python 单元测试、Node 端侧测试与 Playwright 浏览器端到端测试
└── docs/                   # Android 构建与升级指南等项目文档
```

### 数据目录与备份安全

| 路径 | 内容说明 |
|---|---|
| `server/data/tasks.sqlite` | 资料源、书架分组、章节编辑、编辑历史、笔记、便利贴、学习计划、阅读状态与 FTS5 索引 |
| `public/content/<sourceId>/` | 各资料源的 `manifest.json`、离线 HTML 快照、字幕与 `assets/` 媒体 |
| `public/content/_media/` | 笔记与全局上传图片/视频（含自动提取的首帧封面） |
| `server/data/ecdict.db` | 离线词典库（不打入常规备份，可重新初始化或经局域网同步至手机） |
| `server/data/browser-profiles/` | 浏览器抓取登录态缓存（不打入备份） |

在界面「资料管理 → 资料源 → 数据备份」中可随时导出完整 `.zip` 备份或轻量 `.json` 备份并一键恢复；在「资料管理 → 回收站」中可扫描并安全清理孤立媒体文件。

---

## 更多文档

- Android 离线版架构、版本递增与签名构建指南：[docs/android.md](docs/android.md)
- Python 后端导入服务、抓取策略、媒体识别与 Filee 转换说明：[server/README.md](server/README.md)
