# Android 离线版构建、版本与升级指南

学习知识库 Android 版基于 **Vue 3 + Capacitor 8 + 端侧 SQLite (SQLCipher / FTS5) + App 私有文件存储**，无需联网或连接桌面后端即可独立运行。

## 1. 架构分层

- **统一后端适配层** (`src/lib/backend/`):
  - `http` 模式（桌面版）：沿用 `/api/*` 与 `/content/*`，行为零变化。
  - `local` 模式（Android 原生）：`Capacitor.isNativePlatform()` 自动启用，读写端侧 SQLite 与 App 私有目录。
- **端侧 SQLite 与 FTS5** (`src/lib/backend/capacitorSqlite.ts`, `migrations.ts`):
  - 使用 `@capacitor-community/sqlite`（内置 `net.zetetic:sqlcipher-android`，编译包含 `SQLITE_ENABLE_FTS5`，不依赖 Android 系统精简版 SQLite）。
  - 所有表结构通过 `schema_migrations` + `PRAGMA user_version` 按版本号顺序迁移。
- **媒体与文件存储** (`src/lib/backend/capacitorFs.ts`):
  - 章节 HTML、图片、视频、字幕存于 App 私有 `Directory.Data/content/<sourceId>/`。
  - 通过 `Capacitor.convertFileSrc()` 映射到 Capacitor 本地 WebView 文件路由，原生支持 HTTP Range 拖动进度。

## 2. 版本递增与覆盖升级规则

默认版本定义在 `android/app/build.gradle`：

- `versionCode`：正整数，从 `1` 开始，**每次发版严格 +1**（例如 `1 -> 2 -> 3`），Android 覆盖安装依赖单调递增的 `versionCode`。
- `versionName`：语义化版本号，从 `0.1.0` 开始（`主版本.次版本.修订号`）：
  - 里程碑大功能（M1 → M2 → M3）：递增次版本号（如 `0.1.0 -> 0.2.0`）。
  - Bug 修复或小优化：递增修订号（如 `0.1.0 -> 0.1.1`）。
- 构建时也可通过 Gradle 参数临时覆盖（便于升级验证）：
  ```bash
  ./gradlew assembleRelease -PandroidVersionCode=2 -PandroidVersionName=0.1.1
  ```

### 数据库迁移规则

- 新增表或字段时，在 `src/lib/backend/migrations.ts` 的 `MIGRATIONS` 数组末尾追加下一个版本号（如 `version: 2`），**禁止修改已发布的旧版本迁移脚本**。
- App 升级覆盖安装后首次启动会自动按序执行未应用的迁移，原有资料、批注、笔记、生词、复习进度与媒体文件全部保留。

## 3. 正式签名与 Keystore 备份

- 正式签名 keystore 存放在仓库之外：
  - Keystore：`~/.learning-library-android/release.keystore`
  - 配置文件：`~/.learning-library-android/signing.properties`（可通过环境变量 `ANDROID_SIGNING_PROPERTIES` 覆盖）
- **重要提醒**：请务必妥善备份 `~/.learning-library-android/` 目录。Android 强制要求覆盖升级的 APK 使用与原安装包完全一致的签名证书，**keystore 丢失将导致无法覆盖升级**，用户必须卸载重装（会导致本地数据清空）。

## 4. 本地构建命令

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
- Debug APK: `android/app/build/outputs/apk/debug/app-debug.apk`
- Release APK: `android/app/build/outputs/apk/release/app-release.apk`
