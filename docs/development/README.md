# 开发指南

本文面向想从源码运行、修改或打包 Audioer 的开发者。使用说明见根目录 [README](../../README.md)。

## 环境要求

| 工具 | 版本 | 说明 |
|---|---|---|
| Windows | 10 / 11 x64 | 系统声音捕获（WASAPI loopback）、打包与端到端测试都依赖 Windows |
| Node.js | 24 | |
| pnpm | 12 | 依赖的构建脚本需在 `app/pnpm-workspace.yaml` 的 `allowBuilds` 中放行 |
| [uv](https://docs.astral.sh/uv/) | 0.12+ | 管理后端的 Python 3.12 环境；不要直接使用系统 Python |
| NVIDIA 显卡 | 可选 | 真实模型推理；单元测试与演示模式不需要 |

## 目录结构

```
app/        Electron + React 桌面前端（自动托管后端）
backend/    Python 推理后端（FastAPI，uv 管理），见 backend/README.md
docs/       文档
.github/    CI 与打包发布流程
```

前后端契约在 `app/src/shared/`（`types.ts`、`realtime.ts` 等），后端 Pydantic 模型与之一一对应，修改时两端同时改。

| 路径 | 说明 |
|---|---|
| `app/src/main/` | Electron 主进程：窗口、IPC、`media://` 协议（支持 Range）、悬浮字幕窗（`overlay.ts`）、系统声音捕获 / 录音保存 / API Key 加密存储（`system-services.ts`）、后端托管（`backend.ts`）、关闭窗口前的收尾（`close-guard.ts`）、运行环境安装（`runtime.ts`）、下载源测速（`source-probe.ts`） |
| `app/src/preload/` | `window.audioer` 桥接（沙箱 + contextIsolation） |
| `app/src/shared/realtime.ts` | 实时协议：WebSocket `/v1/realtime`，客户端发 `start` 配置 + PCM16 16kHz 单声道二进制帧（会话中途翻译设置变化时发 `update-translation`），服务端回 `partial` / `final` / `translation` 事件 |
| `app/src/shared/types.ts` | 前后端共享数据结构（Task / Segment / ModelInfo …） |
| `app/src/shared/media.ts` | 音视频格式注册表：可添加的扩展名、能否在应用内播放；连上后端时合并后端声明的格式 |
| `app/src/shared/download.ts` | 下载源（直连 / 国内镜像）登记表与解析 |
| `app/src/renderer/src/lib/api/` | `AudioerApi` 接口；`http.ts` 连接真实后端，`mock.ts` 为演示实现 |
| `app/src/renderer/src/lib/audio/` | 采集：麦克风 + 系统声音混音，AudioWorklet 输出 100 ms PCM16 块，MediaRecorder 同时录音 |
| `app/src/renderer/src/lib/segments.ts` | 片段拆分 / 合并 / 调时 / 查找替换（纯函数，有测试） |
| `app/src/renderer/src/lib/subtitle.ts` | SRT / VTT / TXT / JSON 导出，中日文按字宽折行 |
| `app/src/renderer/src/features/` | 界面：启动页、实时、悬浮字幕、任务队列、字幕编辑器、模型、设置、首次运行安装向导 |

## 从源码运行

```bash
cd app
pnpm install
pnpm dev          # Electron 开发模式（热更新）
pnpm dev:web      # 仅渲染进程，在浏览器里调 UI：http://localhost:5199（无 Electron API；先探测设置中的后端，连上则操作真实任务与模型，连不上才用演示数据）
```

开发模式下应用会用 `uv run --project backend --extra qwen audioer-backend` 自动拉起后端（首次启动会同步依赖，下载 PyTorch 等约 3 GB），
启动页等后端就绪后进入主界面，退出时一并结束；8765 端口上已有手动启动的后端则直接复用。
数据（模型、任务、录音）默认存放在仓库根目录的 `data/`（已 gitignore），可在“设置 → 后端”中更改。

单独运行后端（修改后端代码后需重启）：

```bash
cd backend
uv sync --extra qwen
uv run audioer-backend
```

### 演示模式

以 `AUDIOER_DEMO=1` 启动则不运行后端，使用 `MockApi` 演示数据（标题栏显示“演示模式”）：识别与翻译的文字为模拟数据，
但音频采集（含系统声音）、音量检测断句、悬浮字幕、录音、播放、波形、编辑、撤销、查找替换、导出都是真实功能。

## 测试

```bash
cd app
pnpm typecheck
pnpm test                                    # 单元测试（vitest）
pnpm test:e2e <媒体目录> <截图目录>            # 构建后以演示模式驱动 Electron 走一遍界面流程并截图
node scripts/smoke-update.mjs <截图目录>       # 应用更新：本地模拟 GitHub Release，检查提示、下载校验、安装版 / 便携版（先 pnpm build）
node scripts/smoke-runtime-update.mjs <截图目录>   # 运行环境增量更新：伪造旧版本运行环境，检查自动更新、失败重试（先 pnpm dist）

cd backend
uv run pytest                                # 假引擎 / 假 VAD，不需要 GPU
```

需要真实后端的端到端脚本（在 `app/` 下运行，均使用临时用户配置与独立端口，不读写真实数据）：

| 脚本 | 说明 |
|---|---|
| `node scripts/smoke-backend.mjs <语音目录> <工作目录> [翻译地址] [翻译模型]` | 应用托管真实后端：自动启动、多线程下载、转写、实时翻译、手动导入、数据目录切换、退出结束后端 |
| `node scripts/smoke-llm.mjs <gguf 文件> <工作目录> [--llama-zip <zip> \| --llama-dir <目录>]` | 内置翻译模型：安装推理程序、导入 GGUF、加载、翻译与术语表、开放接口、移除模型 |
| `node scripts/smoke-package.mjs <zip\|7z> <工作目录> <语音目录> [--measure-only] [--gguf=<文件>]` | 解压打包产物并验证：安装向导（精简版）、下载模型并转写、Qwen3-ASR 运行组件按需安装 |

推送到 `dev` / `main` 与 Pull Request 时，GitHub Actions（`.github/workflows/ci.yml`）会在 Windows 上运行前端类型检查与单元测试、后端 pytest。

## 打包

```bash
cd app
pnpm dist                          # 精简版：便携 zip + 安装程序
pnpm dist:full                     # 另外生成完整版（预装运行环境，会下载约 3 GB）
pnpm dist:full --mirror=china      # 预装时使用国内镜像；auto（默认）测速选择，official 直连官方源
pnpm dist --full=portable          # 精简版 + 完整便携版；与下一条合起来等于 dist:full
pnpm dist --full=setup             # 只生成完整安装版
```

产物在 `app/release/`：

| 文件 | 大小 | 说明 |
|---|---|---|
| `Audioer-<版本>-win-x64-lite-setup.exe` | 约 130 MB | 精简安装版：全机安装（默认 `C:\Program Files\Audioer`，需要管理员权限）；数据默认在安装目录的 `data\`，卸载 / 升级不会删除 |
| `Audioer-<版本>-win-x64-lite-portable.zip` | 约 190 MB | 精简便携版：解压即用，数据默认在解压目录的 `data/` |
| `Audioer-<版本>-win-x64-full-setup.exe` | 约 1.6 GB | 完整安装版：运行环境预装在安装目录的 `runtime/` |
| `Audioer-<版本>-win-x64-full-portable.7z` | 约 1.6 GB | 完整便携版（zip 会超过 GitHub Release 单个文件 2 GB 的上限，改用 7z） |

- 安装包附带独立 Python 3.12、uv 与后端源码；依赖清单由 `backend/uv.lock` 导出（带哈希校验），打包版用附带的 Python 以 `python -m audioer_backend` 启动后端。
- **精简版**首次运行时显示安装向导：测速官方源与国内镜像并推荐更快的一个，把 PyTorch 等基础依赖安装到 `<数据目录>/runtime/`，之后可离线使用，应用升级也无需重装（依赖变化时自动增量更新，见下文）。
- **完整版**预装同一套基础依赖，安装后直接使用。
- 两种版本都**不预装**按需下载的部分，以控制体积：
  - 语音识别 / 翻译模型；
  - llama.cpp 推理程序（下载约 360 MB，下载翻译模型时安装）；
  - **运行组件**：只有个别引擎用到、体积较大的依赖。目前只有 Qwen3-ASR（`qwen-asr` 及其连带依赖，57 个包，下载约 180 MB），
    打包时导出为 `resources/backend/components/qwen.txt`，第一次下载 Qwen3-ASR 模型，或转换用户自己的原版 Whisper 模型（要用其中的 transformers）时，由后端用附带的 uv 安装到同一运行环境目录（见 `backend/src/audioer_backend/components.py`）。
- 运行环境的安装逻辑只有一份（主进程 `RuntimeInstaller`）：首次运行与完整版构建（`Audioer.exe --install-runtime=<目录>`）共用。
- **安装版为全机安装，不使用 `%LOCALAPPDATA%`**（`electron-builder.yml` 的 `perMachine: true`）：
  - 数据默认在安装目录的 `data\`（与便携版相同，见 `app/src/main/config.ts`）；升级与卸载会清空安装目录中 `data\` 以外的内容，因此不允许把数据目录设在程序目录内的其他位置（`isUnsafeDataDir`）；
  - `app/resources/installer.nsh`：安装时给 `data\` 与完整版的 `runtime\` 开放普通用户的修改权限（Program Files 下默认只读；运行组件装进 `runtime\`，下载缓存也在其中）；卸载与升级时删除安装目录中除 `data\` 以外的内容；
    升级（新版本安装程序以 `--updated` 运行旧版本的卸载程序）时另外保留 `runtime\`：先改名为 `runtime.keep`，新版本装好后放回，新安装包自带运行环境（完整版）时以新的为准。
    保留逻辑由**旧版本**的卸载程序执行，所以 1.0.2 之前的版本升级时仍会删除 `runtime\`；
  - electron-builder 默认会把安装程序复制到 `%LOCALAPPDATA%\audioer-updater\installer.exe`（供 electron-updater 差分更新；本项目的应用内更新不用 electron-updater，见下文），由 `app/patches/app-builder-lib@<版本>.patch` 去掉。升级 electron-builder 后若补丁无法应用，`pnpm install` 会报错，需按新版模板重新生成补丁（`pnpm patch app-builder-lib@<版本>` → 修改 `templates/nsis/include/installer.nsh` → `pnpm patch-commit <目录>`）；
  - 安装过程中安装程序会把安装包临时解到 `%TEMP%`，装完即删，这是 NSIS 安装程序的固有行为。
- 依赖变更后需重新 `uv lock`。应用升级后**依赖自动处理**：
  - 基础清单或装过的运行组件清单哈希变化时，启动后自动在原位置增量更新运行环境（主进程 `app/src/main/runtime-update.ts` 与 `RuntimeInstaller.update`）：
    用 `uv pip list` 比较已装版本，卸载新清单中没有的包，只下载安装新增或版本变化的包，装过的运行组件一并更新。
    完整版就地更新 exe 旁的 `runtime\`（安装时已开放普通用户的修改权限），不会在数据目录另装一份。
    进行中写 `.audioer-runtime-updating` 标记，中断或失败后下次启动继续；反复失败时可在界面中选择“完整重新安装”（装到数据目录；更改过数据目录时装到原来的位置，见 `config.ts` 的 `runtimeDir`）；
  - 附带的 Python 若换了小版本（如 3.12 → 3.13），已装的二进制包不能沿用，届时需改为整体重装；
  - llama.cpp 推理程序换了版本（`LLAMA_CPP_BUILD`）时，装过旧版本的用户启动后自动安装新版本，装好后删除旧版本。
- 未配置代码签名证书，Windows 首次运行会出现 SmartScreen 提示。
- 网络较慢时可设置 `ELECTRON_MIRROR` / `ELECTRON_BUILDER_BINARIES_MIRROR`（如 npmmirror）。

### 发布

打包发布由 GitHub Actions（`.github/workflows/release.yml`）完成：

1. 同时修改 `app/package.json` 与 `backend/pyproject.toml` 的 `version`
2. 推送 tag：`git tag v<版本> && git push origin v<版本>`（带 `-` 的版本号如 `v0.2.0-beta.1` 标记为预发布）
3. 流程校验 tag 与版本号一致，运行类型检查与单元测试，构建四种安装包并生成 `SHA256SUMS.txt`，创建**草稿** Release。
   完整版的运行环境约 5 GB，每压缩一次约 20 分钟：完整安装版（`--full=setup`）与其余三种（`--full=portable`）在两台机器上同时构建，都成功后才汇总创建草稿
4. 在 Releases 页面检查草稿后手动发布：发布后，1.0.2 及以上版本的应用会在下次检查时（启动时或 6 小时内）提示更新

也可在 Actions 页面手动运行该流程检查打包（只作为构件上传，保留 3 天；勾选“full”才构建完整版）。

### 应用内更新

主进程 `app/src/main/updater.ts`（类型与纯逻辑在 `app/src/shared/update.ts`），界面为更新对话框与“设置 → 更新”：

- **检查**：启动 8 秒后与每 6 小时请求 `https://api.github.com/repos/CNCoreSteb/Audioer/releases/latest`（只返回已发布的正式版，草稿与预发布不会提示给用户）；
  版本号、更新说明（Release 正文，应用内隐藏“下载哪个？”与 New Contributors 小节）、发布时间、安装程序大小都取得后才弹出对话框。可在设置中关闭自动检查（存于 userData 的 `audioer-config.json`）
- **更新方式**：exe 旁有 `Uninstall Audioer.exe` 为安装版，可自动更新；便携版与开发环境只提示并打开 Release 页面
- **下载**：安装版（含完整版）都用 `Audioer-<版本>-win-x64-lite-setup.exe` 升级，经“设置 → 下载”的 GitHub 下载源（代理只用于 github.com 地址）；校验值取自检查更新时直连 GitHub 接口得到的 `digest`，没有时直连下载同一 Release 的 `SHA256SUMS.txt`。校验值不能经代理取得：代理是第三方服务，否则它可以同时替换安装程序与校验值。
  **改动 `release.yml` 的产物文件名时同步修改 `installerAssetName`**。安装程序下载到 userData 的 `updates\`：数据目录对所有用户开放写权限，放在那里会给其他本机用户在管理员确认前替换安装程序的机会；也不能用 `%TEMP%`（在 `%LOCALAPPDATA%` 下）
- **安装**：再次校验 → 结束后端（附带的 Python 与 llama-server 会占用程序文件）→ 用 PowerShell `Start-Process -Verb RunAs` 以 `--updated /S --force-run` 运行安装程序（弹出管理员确认；拒绝时恢复后端）→ 退出应用；
  安装程序装完重新打开应用。启动安装程序前在 userData 写入 `update-pending.json`（安装程序一启动就会结束旧应用，可能早于应用得知“已启动”，写在之后会丢失记录；没有启动时删除），重新打开后据此提示“已更新”或“更新没有完成”（静默安装失败时没有其他界面）。
  提示已更新后删除 `updates\`：安装程序以 `--force-run` 重新打开应用时自己往往还没退出，文件仍被占用，删除失败时每 5 秒重试，约 1 分钟后放弃（下次下载时清理）；
  这一步在主进程启动流程中，**不得抛出**（曾因此导致更新后重新打开的应用没有窗口；现在启动步骤逐个兜底，抛出时仍有窗口并提示错误，但更新功能不可用）
- **测试**：`AUDIOER_UPDATE_FEED` 指定检查接口，`AUDIOER_UPDATE_MODE=installer|portable`（仅开发环境）模拟安装版 / 便携版，见 `scripts/smoke-update.mjs`；
  `scripts/test-profile.mjs` 生成的测试配置默认关闭自动检查，其他测试不会访问 GitHub。安装程序的实际运行没有自动化测试（会写系统注册表与 Program Files），`installer.nsh` 的保留逻辑可用独立 NSIS 程序在临时目录验证。
  实机升级测试（手动，本机不能装有其他 Audioer 安装版）：打包当前版本与临时改高版本号的精简安装程序 → 先把 `%APPDATA%\Audioer` 改名备份（安装版与便携版 / 开发版共用它，重新打开的应用无法指定临时配置目录）→ 静默安装旧版本，在安装目录的 `runtime\`、`data\` 放标记文件 →
  本地 HTTP 服务模拟 `releases/latest` 提供新版本安装程序与 `SHA256SUMS.txt`，以 `AUDIOER_UPDATE_FEED` 启动已安装的应用走自动更新 → 确认新版本重新打开且有窗口、提示已更新、`updates\` 已删除、两个标记仍在 → 卸载（`"Uninstall Audioer.exe" /S _?=<安装目录>`）、删除安装目录、还原 `%APPDATA%\Audioer`

## 应用图标

源文件是 `app/resources/icon.svg`（40 px 及以上）与 `icon-small.svg`（32 px 及以下，按 32 像素网格对齐），两份同步修改；
修改后在 `app/` 下运行 `pnpm icons` 重新生成 `icon.ico`（16–256 px 多尺寸）。

## 约定

- 界面文案一律走 i18next：`app/src/renderer/src/i18n/` 下的 `zh-CN.ts`、`en.ts`、`ja.ts` 三份同时修改
- 纯逻辑放 `lib/` 并在相邻的 `__tests__/` 中配测试
- 提交信息格式：`类型(模块): 描述`，类型为 `feat` / `fix` / `refactor` / `perf` / `docs` / `chore` / `test` / `style`
- 后端只允许本机访问（监听回环地址 + 按来源拒绝），修改网络相关代码时不得放开
