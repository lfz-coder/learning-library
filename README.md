# Learning Library（个人离线学习资料库）

本地优先的深度学习与技术文档阅读、批注、笔记、写作与知识管理工作台。支持网页离线抓取、本地文档入库（PDF / DOCX / EPUB / Markdown / HTML）、FTS5 全库搜索、`Cmd+K` 命令面板、原地无跳顶编辑、章节历史版本回滚、完整 ZIP 备份恢复、孤立媒体治理与本地 MCP 接入。

## 核心特性

- **沉浸阅读与伴读**：12 套浅/暗阅读主题、划词高亮与多色便利贴、挖空自测模式、模糊重锚定、章节阅读续读记忆、离线英文词典与发音。
- **全库搜索与快捷命令**：内置 SQLite FTS5 全库倒排索引，按 `Cmd+K` / `Ctrl+K` 秒搜章节正文、学习笔记、便利贴并执行快捷命令。
- **双模写作与目录管理**：Markdown 源码（含 LaTeX / Mermaid / 代码高亮）与 TipTap 富文本双模切换，支持原地编辑不跳顶与目录树拖拽排序。
- **数据安全与资产治理**：
  - 每次实质性编辑或 MCP 改写自动留存**章节编辑历史快照**（单章保留最近 20 版，首次编辑导入章节自动保留导入原版基线），支持一键预览与可撤销回滚。
  - 支持**完整整库流式 ZIP 备份**（含数据库全部核心表、离线 HTML 快照与图片媒体，自动排除可重建 FTS5 索引、词典库与敏感 `mcp_token`），并 100% 向后兼容 `.json` 轻量备份。
  - 内置**孤立媒体扫描与清理**（自动保护回收站、历史快照、内置示例 `d2l/`、活跃导入与近 10 分钟新上传文件，清理前二次复核引用）。
- **本地 MCP 服务**：内置 Streamable HTTP MCP 服务端（`/mcp`），支持 AI 客户端读写资料库章节、检索与批注。

## 环境要求

- **Node.js** 20+（含 npm）
- **Python** 3.10+

## 安装依赖

```bash
# 1. 安装前端依赖
npm install

# 2. 安装 Python 后端依赖
python3 -m pip install -r requirements.txt

# 3. （可选）安装 Playwright Chromium，用于需要浏览器渲染/登录的网页抓取
python3 -m playwright install chromium

# 4. （可选）初始化离线英文词典（ECDICT）
python3 scripts/setup_ecdict.py
```

## 一键启停与常用命令

项目默认前端运行于 `http://localhost:5178`，后端服务运行于 `http://127.0.0.1:8787`（可通过 `VITE_PORT` / `LEARNING_PORT` 覆盖）。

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

PID 与运行日志默认存放在 `server/data/.run/`（已被 `.gitignore` 忽略）。

## 数据目录与备份安全说明

| 路径 | 内容说明 |
|---|---|
| `server/data/tasks.sqlite` | 资料源、书架分组、章节编辑、编辑历史、笔记、便利贴、阅读状态与 FTS5 索引 |
| `public/content/<sourceId>/` | 各资料源的 `manifest.json`、离线 HTML 快照与 `assets/` 媒体 |
| `public/content/_media/` | 笔记与全局上传图片 |
| `server/data/ecdict.db` | 离线词典库（不打入备份，可重新初始化） |
| `server/data/browser-profiles/` | 浏览器抓取登录态缓存（不打入备份） |

在界面「资料管理 → 资料源 → 数据备份」中可随时导出完整 `.zip` 备份或轻量 `.json` 备份，并支持一键恢复；在「资料管理 → 回收站」中可扫描并安全清理孤立媒体文件。

## 测试与构建

```bash
# 后端 Python 全量单元测试
npm test

# 前端类型检查与生产构建
npm run build

# 端侧 SQLite / FTS5 / ZIP 导入单元测试
npm run test:local-backend

# 浏览器自检与 Playwright 端到端测试
npm run test:browser
```

## Android 离线版（M1）

支持通过 Capacitor + 端侧 SQLite (FTS5) + App 私有文件存储打包为纯本地运行的 Android APK，无需连接电脑后端。详见 [docs/android.md](docs/android.md)（包含工具链配置、版本递增规则、正式签名 Keystore 备份提醒与构建步骤）。

更多导入服务、抓取策略与 Filee 文件转换说明请参阅 [server/README.md](server/README.md)。
