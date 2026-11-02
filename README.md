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
pnpm test:e2e <媒体目录> <截图目录>   # 构建后驱动真实 Electron 跑一遍主流程并截图（目录中第一个 .wav 会作为虚拟麦克风输入）
```

启动时前端会探测 `http://127.0.0.1:8765`：后端在线则使用真实识别（先 `cd backend && uv run audioer-backend`），否则使用 `MockApi`（标题栏显示“演示模式”）：识别与翻译的文字为模拟数据，但音频采集（含系统声音）、音量检测断句、悬浮字幕、录音、播放、波形、编辑、撤销、查找替换、导出都是真实功能。实时模拟引擎会根据真实音量判断“有人在说话”。

### 结构

| 路径 | 说明 |
|---|---|
| `src/main/` | Electron 主进程：窗口、IPC、`media://` 协议（支持 Range）、悬浮字幕窗（`overlay.ts`）、系统声音 loopback 捕获 / 录音保存 / API Key 加密存储（`system-services.ts`） |
| `src/preload/` | `window.audioer` 桥接（沙箱 + contextIsolation） |
| `src/shared/realtime.ts` | 实时协议：WebSocket `/v1/realtime`，客户端发 `start` 配置 + PCM16 16kHz 单声道二进制帧，服务端回 `partial` / `final` / `translation` 事件 |
| `src/shared/types.ts` | 前后端共享数据结构（Task / Segment / ModelInfo …），后端 Pydantic 模型照此定义 |
| `src/renderer/src/lib/api/` | `AudioerApi` 接口；`http.ts` 连接真实后端，`mock.ts` 为演示实现（后端不在线时自动使用） |
| `src/renderer/src/lib/audio/` | 采集：麦克风 + 系统声音混音，AudioWorklet 输出 100ms PCM16 块，MediaRecorder 同时录音 |
| `src/renderer/src/lib/segments.ts` | 片段拆分 / 合并 / 调时 / 查找替换（纯函数，有测试） |
| `src/renderer/src/lib/subtitle.ts` | SRT / VTT / TXT / JSON 导出，中日文按字宽折行 |
| `src/renderer/src/features/` | 界面：实时（`live/`）、悬浮字幕（`overlay/`，同一 bundle 的 `#/overlay`）、任务队列、编辑器、模型、设置 |

### 快捷键

`Ctrl+Shift+R` 开始/停止实时转写 · `Space` 播放/暂停 · `←/→` 后退/前进 5 秒（`Shift` 为 1 秒）· `↑/↓` 上一段/下一段 · `Enter` 编辑当前段 · `Ctrl+Enter`（编辑中）在光标处拆分 · `Tab` 编辑下一段 · `Ctrl+Z / Ctrl+Y` 撤销/重做 · `Ctrl+F` 查找替换 · `Ctrl+O` 添加文件
