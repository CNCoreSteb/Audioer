# Audioer Backend

FastAPI 推理后端：文件转写、实时转写（WebSocket）、实时翻译、模型下载管理。只监听 `127.0.0.1:8765`。

## 运行

```bash
uv sync --extra qwen          # 首次：安装依赖（torch 2.14.1+cu126，含 Qwen3-ASR）
uv run audioer-backend        # 启动；前端在设置页点“重新连接”即可接入
uv run pytest                 # 单元 / 接口测试（不需要 GPU 与模型）
uv run python scripts/e2e_real.py <语音目录> [--translator-url URL --translator-model NAME]
                              # 真实模型验证：需后端已启动、模型已下载
```

环境变量：`AUDIOER_PORT`（8765）、`AUDIOER_DATA_DIR`（默认 `%LOCALAPPDATA%\Audioer\backend`，模型与 tasks.json 存放处）、
`AUDIOER_DEVICE`（auto / cuda / cpu）、`AUDIOER_MAX_LOADED_MODELS`（同时驻留显存的模型数，默认 2）。

## 模块

| 文件 | 说明 |
|---|---|
| `schemas.py` | 与前端 `app/src/shared/*.ts` 一一对应的 Pydantic 模型（JSON 为 camelCase） |
| `app.py` | REST + WebSocket 路由（`/v1/health`、`/v1/models`、`/v1/tasks`、`/v1/events`、`/v1/realtime`、`/v1/secrets`） |
| `live.py` | 实时会话：流式 VAD 断句 → 每 0.5 s 中间结果 → 停顿后定稿 → 异步翻译 |
| `tasks.py` | 文件任务队列：解码 → VAD 切块（≤28 s）→ 逐块识别 → 合并，持久化到 tasks.json |
| `engines/` | `faster_whisper_engine.py`（Whisper / kotoba）、`qwen_engine.py`（Qwen3-ASR + 对齐器）、`manager.py`（加载 / LRU 卸载 / GPU 优先级锁：实时优先于文件任务） |
| `models/` | 模型目录（`catalog.py`，后端为准）与下载（子进程，可取消，带进度与失败原因） |
| `translate/` | OpenAI 兼容接口（Ollama / LM Studio / vLLM / 云端）与 DeepL |
| `chunking.py` | 推理块合并、断句、时间戳对齐（保证逐字 `words` 拼接后与原句完全一致） |
| `audio.py` / `vad.py` | PyAV 解码为 16 kHz 单声道；Silero VAD（离线 + 流式） |

## 注意

- HTTPS 校验使用系统证书库（`truststore`），以兼容做 HTTPS 检查的代理 / 安全软件。
- `faster_whisper.audio.decode_audio` 与 PyAV 19 不兼容，解码由 `audio.decode_file` 自行实现。
- Whisper 无上文时容易输出无标点小写文本，引擎会按语种加入风格提示（自动模式先检测语种）。
- kotoba-whisper v2.2（transformers 说话人分离流程）尚未接入，模型列表中显示为不可用。
