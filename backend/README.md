# Audioer Backend

FastAPI 推理后端：文件转写、实时转写（WebSocket）、实时翻译、模型下载管理。

**仅限本机访问**（暂无鉴权）：`AUDIOER_HOST` 只能是回环地址（默认 `127.0.0.1`，设为 `0.0.0.0` 等会拒绝启动）；
`LocalOnlyMiddleware` 还会按连接来源拒绝非本机的 HTTP 请求（403）与 WebSocket 握手。

## 运行

```bash
uv sync --extra qwen          # 首次：安装依赖（torch 2.14.1+cu126，含 Qwen3-ASR）
uv run audioer-backend        # 手动启动（平时由桌面应用自动托管，无需手动运行）
uv run pytest                 # 单元 / 接口测试（不需要 GPU 与模型）
uv run python scripts/e2e_real.py <语音目录> [--translator-url URL --translator-model NAME]
                              # 真实模型验证：需后端已启动、模型已下载
```

环境变量：`AUDIOER_PORT`（8765）、`AUDIOER_DATA_DIR`（默认为运行目录下的 `data/`，存放模型、tasks.json；桌面应用会显式传入）、
`AUDIOER_INSTANCE`（托管实例标识，经 /v1/health 回报）、`AUDIOER_DEVICE`（auto / cuda / cpu）、`AUDIOER_MAX_LOADED_MODELS`（同时驻留显存的模型数，默认 2）。

## 模块

| 文件 | 说明 |
|---|---|
| `schemas.py` | 与前端 `app/src/shared/*.ts` 一一对应的 Pydantic 模型（JSON 为 camelCase） |
| `app.py` | REST + WebSocket 路由（`/v1/health`、`/v1/models`、`/v1/tasks`、`/v1/events`、`/v1/realtime`、`/v1/secrets`） |
| `live.py` | 实时会话：流式 VAD 断句 → 每 0.5 s 中间结果 → 停顿后定稿 → 异步翻译 |
| `tasks.py` | 文件任务队列：解码 → VAD 切块（≤28 s）→ 逐块识别 → 合并，持久化到 tasks.json；取消处理中的任务时先置 `cancelRequested` 并立即推送，解码中 / 模型加载后 / 等待 GPU / 块之间都会检查并停止；每个任务可单独改设置重新转写、重命名、整份翻译（事件循环中 3 路并发逐句翻译，附前 3 句原文作上下文，单句失败重试 2 次） |
| `engines/` | `faster_whisper_engine.py`（Whisper / kotoba）、`qwen_engine.py`（Qwen3-ASR + 对齐器）、`manager.py`（加载 / LRU 卸载 / GPU 优先级锁：实时优先于文件任务） |
| `models/` | `catalog.py` 模型目录与必需文件规则；`store.py` 安装 / 下载 / 手动校验与导入；`downloader.py` 多线程分段下载（每段独立文件、断点续传、签名地址过期自动刷新、小文件免探测并行下载） |
| `translate/` | OpenAI 兼容接口（Ollama / LM Studio / vLLM / 云端）与 DeepL |
| `chunking.py` | 推理块合并、断句、时间戳对齐（保证逐字 `words` 拼接后与原句完全一致） |
| `media/` | 音视频格式兼容层：`MediaHandler`（声明 name / priority / formats，实现 decode）+ 注册表（按优先级挑选，失败自动换下一个，支持取消）；默认 `PyAVHandler`（FFmpeg，兜底处理任意文件）。挂载新格式：实现 handler 后 `register_handler(...)`，其声明的格式经 `GET /v1/media/formats` 告知前端 |
| `audio.py` / `vad.py` | 内部音频格式（16 kHz 单声道 float32）与 PCM 工具；Silero VAD（离线 + 流式） |

## 注意

- 手动下载：`GET /v1/models/{id}/manual` 返回仓库页面与目标目录，`POST .../verify` 校验，`POST .../import` 登记外部目录（写入 `.audioer-link`，删除模型时不会删除外部文件）。
- 文件任务接口：`POST /v1/tasks/{id}/retry`（请求体可带 `options`，只改该任务的设置）、`PATCH /v1/tasks/{id}`（重命名）、`POST /v1/tasks/{id}/translate`（覆盖已有译文，进度经 `/v1/events` 推送）、`POST /v1/tasks/{id}/translate/cancel`（已翻译的句子保留）。翻译进行中保存字幕返回 409（译文逐句写入，整体替换会丢失）；退出时未完成的翻译下次启动记为已取消。
- HTTPS 校验使用系统证书库（`truststore`），以兼容做 HTTPS 检查的代理 / 安全软件。
- `faster_whisper.audio.decode_audio` 与 PyAV 19 不兼容，解码由 `audio.decode_file` 自行实现。
- Whisper 无上文时容易输出无标点小写文本，引擎会按语种加入风格提示（自动模式先检测语种）。
- kotoba-whisper v2.2（transformers 说话人分离流程）尚未接入，模型列表中显示为不可用。
