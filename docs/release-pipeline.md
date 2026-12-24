# 四端协同发版流水线与 GitHub Secrets 配置指南

本文档说明 `learning-library`（阅格 Koma）在 GitHub Actions 中统一构建 **Windows / macOS (arm64 & x64) / Linux / Android** 产物的流程与必需配置。

## 1. 版本号单一数据源

所有端（前端、Tauri 桌面壳、Rust Cargo、Android Gradle、更新元数据）以根目录 `package.json` 的 `version` 为唯一版本源：

```bash
# 检查 5 处版本声明是否完全一致（CI verify 阶段自动执行）
node scripts/bump-version.mjs --check

# 预览升版改动（不写入文件）
node scripts/bump-version.mjs 0.9.4 --dry-run

# 同步升版（自动递增 Android versionCode）
node scripts/bump-version.mjs 0.9.4
```

## 2. 触发方式

流水线定义位于 [`.github/workflows/release.yml`](../.github/workflows/release.yml)：

1. **推送版本 Tag**：推送匹配 `v*.*.*` 的 Tag（例如 `v0.9.4`），自动校验 Tag 与 `package.json` 一致后执行全量测试、四端构建并发布统一 GitHub Release。
2. **手动触发（`workflow_dispatch`）**：可在 GitHub Actions 页面手动运行；勾选 `dry_run` 时仅构建与校验产物，不发布 Release。

## 3. GitHub 仓库 Secrets 配置（Android 签名）

为了使 CI 产出的 Android APK 能够与既有安装保持**同签名无损覆盖升级**，请在 GitHub 仓库的 **Settings → Secrets and variables → Actions** 中配置以下 4 个 Repository Secrets（切勿将任何密钥、Keystore 或密码写入代码库）：

| Secret 名称 | 说明 |
| --- | --- |
| `ANDROID_KEYSTORE_BASE64` | 签名 Keystore 文件的 Base64 编码内容（例如本机执行 `base64 -i release.keystore \| tr -d '\n'` 生成，仅粘贴到 GitHub Secrets） |
| `ANDROID_KEYSTORE_PASSWORD` | Keystore 存储库密码 |
| `ANDROID_KEY_ALIAS` | 签名密钥别名（Alias） |
| `ANDROID_KEY_PASSWORD` | 签名密钥密码 |

> 若未配置上述 Secrets，`build-android` 仍可执行测试并产出 `-unsigned.apk`，但未签名 APK 无法直接覆盖升级已安装版本。

## 4. 统一 Release 产出清单

每次正式发版会在同一 GitHub Release 下产出：

- **Windows (x64)**：`-win-x64-setup.exe`、`-win-x64-portable.zip`、`-win-x64-portable-full.zip`
- **macOS (arm64 / x64)**：`-macos-{arm64,x64}.dmg`、`-macos-{arm64,x64}-portable.zip`、`-macos-{arm64,x64}-portable-full.zip`
- **Linux (x64)**：`-linux-x64.AppImage`、`-linux-x64.deb`、`-linux-x64-portable.tar.gz`、`-linux-x64-portable-full.tar.gz`
- **Android**：`-android.apk`
- **校验与更新清单**：`SHA256SUMS.txt`、`latest.json`
