# Audioer

本地语音转文字桌面工具，主打中 / 英 / 日三语：**实时转写 + 实时翻译**（系统声音 / 麦克风，悬浮字幕），以及文件转写与字幕编辑。计划支持 Qwen3-ASR、Whisper（faster-whisper）、kotoba-whisper。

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
```

桌面应用启动时会自动用 uv 拉起后端（需已安装 [uv](https://docs.astral.sh/uv/)，首次启动会同步依赖），启动页等后端就绪后再进入主界面，退出时一并结束；若 8765 端口上已有手动启动的后端则直接复用。数据（模型、任务、录音）默认存放在运行目录下的 `data/`，可在“设置 → 后端”中更改。

## 打包（Windows）

```bash
cd app
pnpm dist            # 便携 zip + 安装程序（首次运行时在线安装运行环境）
pnpm dist:offline    # 另外生成离线完整包（预装运行环境，约 5 GB；--mirror=auto|official|china，默认测速选择）
node scripts/smoke-package.mjs <zip> <工作目录> <语音目录> [--measure-only]   # 解压并验证打包产物
```

产物在 `app/release/`：

| 文件 | 说明 |
|---|---|
| `Audioer-<版本>-win-x64-portable.zip`（约 190 MB） | 便携版，解压即用；数据默认在解压目录的 `data/` |
| `Audioer-<版本>-win-x64-setup.exe`（约 140 MB） | 安装版（按用户安装，无需管理员）；数据默认在 `%LOCALAPPDATA%\Audioer\data`，卸载 / 升级不会删除 |
| `Audioer-<版本>-win-x64-offline.zip`（约 5 GB） | 离线完整包，运行环境已预装在 `runtime/`，无需联网 |

安装包附带独立 Python 3.12、uv 与后端源码，依赖清单由 `backend/uv.lock` 导出（带哈希校验）。
在线版首次运行时显示安装向导：自动测速官方源（PyPI + PyTorch）与国内镜像（清华 + 阿里云）并推荐更快的一个，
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
| `src/renderer/src/features/` | 界面：启动页（`launch/`）、实时（`live/`）、悬浮字幕（`overlay/`，同一 bundle 的 `#/overlay`）、任务队列（每个任务可单独重命名、改设置重新转写、翻译）、编辑器（原文与译文都可逐句编辑）、模型、设置 |

### 快捷键

`Ctrl+Shift+R` 开始/停止实时转写 · `Space` 播放/暂停 · `←/→` 后退/前进 5 秒（`Shift` 为 1 秒）· `↑/↓` 上一段/下一段 · `Enter` 编辑当前段 · `Ctrl+Enter`（编辑中）在光标处拆分 · `Tab` 编辑下一段 · `Ctrl+Z / Ctrl+Y` 撤销/重做 · `Ctrl+F` 查找替换 · `Ctrl+O` 添加文件
