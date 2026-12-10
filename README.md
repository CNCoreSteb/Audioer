# Audioer

本地语音转文字桌面工具，主打中 / 英 / 日三语：**实时转写 + 实时翻译**（系统声音 / 麦克风，悬浮字幕），以及文件转写与字幕编辑。计划支持 Qwen3-ASR、Whisper（faster-whisper）、kotoba-whisper。
翻译可用内置模型（应用自带 llama.cpp 运行环境，模型下载与管理一站完成，精选 Index-Translate 9B / 2B，也可导入本地 GGUF），或接入 Ollama / LM Studio 等本地服务、云端 API。

```
app/       Electron + React 桌面前端
backend/   Python 推理后端（FastAPI + faster-whisper + Qwen3-ASR），见 backend/README.md
```

## 前端

```bash
cd app
pnpm install
pnpm dev        # Electron 开发模式（热更新）
pnpm dev:web    # 仅渲染进程，在浏览器里调 UI（http://localhost:5199）
pnpm test       # 单元测试（字幕导出 / 片段编辑 / Range 解析）
pnpm typecheck
pnpm build
pnpm test:e2e <媒体目录> <截图目录>   # 构建后以演示模式驱动 Electron 走一遍界面流程并截图
node scripts/smoke-backend.mjs <语音目录> <工作目录> [翻译地址] [翻译模型]   # 托管真实后端的端到端检查
node scripts/smoke-llm.mjs <gguf 文件> <工作目录> [--llama-zip <zip> | --llama-dir <目录>]   # 内置翻译模型的端到端检查（真实后端）
```

桌面应用启动时会自动用 uv 拉起后端（需已安装 [uv](https://docs.astral.sh/uv/)，首次启动会同步依赖），启动页等后端就绪后再进入主界面，退出时一并结束；若 8765 端口上已有手动启动的后端则直接复用。数据（模型、任务、录音）默认存放在运行目录下的 `data/`，可在“设置 → 后端”中更改。

### 内置翻译模型

- “模型 → 翻译模型”中下载精选模型（显存 ≥ 12 GB 推荐 9B，约 5.5 GB 显存；否则推荐 2B，约 1.7 GB），首次下载时自动安装 llama.cpp 推理程序（官方 Windows CUDA 构建，约 360 MB，校验 SHA-256）；也可导入本地 GGUF（只登记路径，移除不删文件）
- 推理服务由后端托管、按需加载：只监听本机并使用随机 API Key，空闲一段时间后释放显存（设置中可调），后端退出或崩溃时一并结束
- 精选模型自动套用专用的“翻译档案”（Index-Translate 官方提示词格式、温度 0）；外部服务按模型名识别，也可在设置中手动指定
- 设置中可维护术语表（每行“原文 = 译文”，只发送当前句子中出现的术语），并可“允许其他程序使用”：以固定端口与 Key 提供 OpenAI 兼容接口

### 下载源

“设置 → 下载”中一键切换**直连**（官方源：HuggingFace、PyPI、PyTorch、GitHub）与**国内镜像**（中文界面默认），作用于模型下载、首次运行安装运行环境与 llama.cpp 推理程序。国内镜像下每类资源可单独选择，并可测速后一键改用最快的：

| 资源 | 可选镜像 |
|---|---|
| 模型 | 魔搭 ModelScope（默认；魔搭没有的 Whisper large-v3 turbo、kotoba 自动改用 hf-mirror）、hf-mirror.com |
| Python 依赖 | 清华 TUNA（默认）、阿里云、腾讯云、华为云、中科大、北外、南大、上交 |
| PyTorch | 阿里云（默认）、南大、上交 |
| GitHub（推理程序） | gh-proxy.com（默认）、ghfast.top、ghproxy.net、自定义代理前缀（第三方服务，下载后仍校验 SHA-256） |

## 打包（Windows）

```bash
cd app
pnpm dist            # 便携 zip + 安装程序（首次运行时在线安装运行环境）
pnpm dist:offline    # 另外生成离线完整包（预装运行环境与 llama.cpp 推理程序，约 3.3 GB；--mirror=auto|official|china，默认测速选择）
node scripts/smoke-package.mjs <zip> <工作目录> <语音目录> [--measure-only] [--gguf=<文件>]   # 解压并验证打包产物（--gguf：离线包中加载该翻译模型，确认用上 GPU）
```

产物在 `app/release/`：

| 文件 | 说明 |
|---|---|
| `Audioer-<版本>-win-x64-portable.zip`（约 190 MB） | 便携版，解压即用；数据默认在解压目录的 `data/` |
| `Audioer-<版本>-win-x64-setup.exe`（约 140 MB） | 安装版（按用户安装，无需管理员）；数据默认在 `%LOCALAPPDATA%\Audioer\data`，卸载 / 升级不会删除 |
| `Audioer-<版本>-win-x64-offline.zip`（约 3.3 GB，解压后约 6 GB） | 离线完整包，运行环境与 llama.cpp 推理程序已预装在 `runtime/`、`llama.cpp/`，无需联网（翻译模型仍需下载或导入） |

安装包附带独立 Python 3.12、uv 与后端源码，依赖清单由 `backend/uv.lock` 导出（带哈希校验）。
在线版首次运行时显示安装向导：自动测速官方源（PyPI + PyTorch）与国内镜像（默认清华 + 阿里云，向导中可更换）并推荐更快的一个，选择会保存为全局下载源，
把 PyTorch 等依赖（约 3 GB 下载、5 GB 磁盘）安装到 `<数据目录>/runtime/`，之后可离线使用，应用升级也无需重装。
未配置代码签名证书，Windows 首次运行会出现 SmartScreen 提示。

应用图标的源文件是 `app/resources/icon.svg`（大尺寸）与 `icon-small.svg`（32 px 及以下，按像素网格对齐），
修改后在 `app/` 下运行 `pnpm icons` 重新生成 `icon.ico`（16–256 px 多尺寸）。

以 `AUDIOER_DEMO=1` 启动则不运行后端，使用 `MockApi` 演示数据（标题栏显示“演示模式”）：识别与翻译的文字为模拟数据，但音频采集（含系统声音）、音量检测断句、悬浮字幕、录音、播放、波形、编辑、撤销、查找替换、导出都是真实功能。实时模拟引擎会根据真实音量判断“有人在说话”。

### 结构

| 路径 | 说明 |
|---|---|
| `src/main/` | Electron 主进程：窗口、IPC、`media://` 协议（支持 Range）、悬浮字幕窗（`overlay.ts`）、系统声音 loopback 捕获 / 录音保存 / API Key 加密存储（`system-services.ts`） |
| `src/preload/` | `window.audioer` 桥接（沙箱 + contextIsolation） |
| `src/shared/realtime.ts` | 实时协议：WebSocket `/v1/realtime`，客户端发 `start` 配置 + PCM16 16kHz 单声道二进制帧，服务端回 `partial` / `final` / `translation` 事件 |
| `src/shared/types.ts` | 前后端共享数据结构（Task / Segment / ModelInfo …），后端 Pydantic 模型照此定义 |
| `src/shared/media.ts` | 音视频格式注册表：可添加的扩展名、音频 / 视频、内置播放器能否播放；连上后端时合并后端格式处理器声明的格式 |
| `src/renderer/src/lib/api/` | `AudioerApi` 接口；`http.ts` 连接真实后端，`mock.ts` 为演示实现（后端不在线时自动使用） |
| `src/renderer/src/lib/audio/` | 采集：麦克风 + 系统声音混音，AudioWorklet 输出 100ms PCM16 块，MediaRecorder 同时录音 |
| `src/renderer/src/lib/segments.ts` | 片段拆分 / 合并 / 调时 / 查找替换（纯函数，有测试） |
| `src/renderer/src/lib/subtitle.ts` | SRT / VTT / TXT / JSON 导出，中日文按字宽折行 |
| `src/renderer/src/features/` | 界面：启动页（`launch/`）、实时（`live/`）、悬浮字幕（`overlay/`，同一 bundle 的 `#/overlay`）、任务队列（每个任务可单独重命名、改设置重新转写、翻译）、编辑器（原文与译文都可逐句编辑）、模型（语音识别 / 翻译模型分组，推理程序卡片与导入 GGUF 在 `models/llm-parts.tsx`）、设置（翻译引擎 / 档案 / 术语表，内置推理服务在 `settings/LlmSettings.tsx`） |

### 快捷键

`Ctrl+Shift+R` 开始/停止实时转写 · `Space` 播放/暂停 · `←/→` 后退/前进 5 秒（`Shift` 为 1 秒）· `↑/↓` 上一段/下一段 · `Enter` 编辑当前段 · `Ctrl+Enter`（编辑中）在光标处拆分 · `Tab` 编辑下一段 · `Ctrl+Z / Ctrl+Y` 撤销/重做 · `Ctrl+F` 查找替换 · `Ctrl+O` 添加文件
