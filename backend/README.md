# Audioer Backend

FastAPI 推理后端：文件转写、实时转写（WebSocket）、实时翻译、模型下载管理，以及内置翻译大模型运行环境（托管 llama.cpp 的 llama-server）。

**仅限本机访问**：`AUDIOER_HOST` 只能是回环地址（默认 `127.0.0.1`，设为 `0.0.0.0` 等会拒绝启动）；
`LocalOnlyMiddleware` 还会按连接来源拒绝非本机的 HTTP 请求（403）与 WebSocket 握手，并要求 `Host` 为本机地址（防 DNS 重绑定）。

**网页访问需要令牌**：用户浏览器里的任何网站都能向 `127.0.0.1` 发请求，因此带 `Origin` 的请求必须携带令牌——HTTP 用请求头
`X-Audioer-Token`，WebSocket 用子协议 `['audioer', <令牌>]`（不放在地址里，避免进入日志）。不带 `Origin` 的本机程序（脚本、curl）不受影响。
桌面应用每次启动后端时随机生成令牌并经 `AUDIOER_TOKEN` 传入；手动启动时后端自己生成并写入 `<数据目录>/.audioer-token`（桌面应用复用该后端时读取），
同时放行浏览器调试界面的地址（`pnpm dev:web`，5199 端口）。

## 运行

```bash
uv sync --extra qwen          # 首次：安装依赖（torch 2.14.1+cu126，含 Qwen3-ASR）
uv run audioer-backend        # 手动启动（平时由桌面应用自动托管，无需手动运行）
uv run pytest                 # 单元 / 接口测试（不需要 GPU 与模型）
uv run python scripts/e2e_real.py <语音目录> [--translator-url URL --translator-model NAME]
                              # 真实模型验证：需后端已启动、模型已下载
```

环境变量：`AUDIOER_PORT`（8765）、`AUDIOER_DATA_DIR`（默认为运行目录下的 `data/`，存放模型、tasks.json；桌面应用会显式传入）、
`AUDIOER_INSTANCE`（托管实例标识，经 /v1/health 回报）、`AUDIOER_TOKEN`（网页访问令牌，见上）、`AUDIOER_DEVICE`（auto / cuda / cpu）、`AUDIOER_MAX_LOADED_MODELS`（同时驻留显存的模型数，默认 2）、
`AUDIOER_LLAMA_CPP_DIR`（预装的 llama.cpp 目录，桌面应用发现 exe 旁的 `llama.cpp/` 时传入）、`AUDIOER_LLAMA_CPP_URL`（替换 llama.cpp 安装包下载地址，如镜像）、
`AUDIOER_RUNTIME_DIR` / `AUDIOER_UV` / `AUDIOER_COMPONENTS_DIR`（打包版由桌面应用传入：运行环境目录、附带的 uv、运行组件清单目录，用于按需安装运行组件）。

## 模块

| 文件 | 说明 |
|---|---|
| `schemas.py` | 与前端 `app/src/shared/*.ts` 一一对应的 Pydantic 模型（JSON 为 camelCase） |
| `app.py` | REST + WebSocket 路由（`/v1/health`、`/v1/models`、`/v1/llm`、`/v1/tasks`、`/v1/events`、`/v1/realtime`、`/v1/secrets`） |
| `live.py` | 实时会话：流式 VAD 断句 → 每 0.5 s 中间结果 → 停顿后定稿 → 异步翻译。使用外部服务时最多同时识别 3 句，仍按说话顺序输出 |
| `tasks.py` | 文件任务队列：解码 → VAD 切块（≤28 s）→ 逐块识别（外部服务在语言确定后最多 3 块同时进行，限流时退回逐块）→ 合并，持久化到 tasks.json；取消处理中的任务时先置 `cancelRequested` 并立即推送，解码中 / 模型加载后 / 等待 GPU / 块之间都会检查并停止；每个任务可单独改设置重新转写、重命名、整份翻译（事件循环中 3 路并发逐句翻译，附前 3 句原文作上下文，单句失败重试 2 次）；设置了 `options.translateTo` 的任务转写完成后自动翻译（用 `task.translator`）。重新转写已有字幕时把原内容快照只写入 tasks.json，失败 / 取消后恢复并设置 `restored`；翻译开始与进行中每隔几秒落盘部分进度。读取 tasks.json 时跳过无效的记录并先备份原文件（`tasks.backup-<时间>.json`）；处理期间把任务 id 写入 `running-task.json`，启动时它仍存在说明上次处理该任务时后端崩溃，标为失败而不再自动重跑（桌面应用主动结束后端时会删除它）。原文件没能读入也没能备份时不覆盖它，保存会失败直到备份成功；由桌面应用启动时，队列等第一次 `PUT /v1/secrets`（最多 30 秒）后才开始，否则上次没做完的任务会因为没有 API Key 而失败 |
| `engines/` | `faster_whisper_engine.py`（Whisper / kotoba，加载前核对配置与权重是否相符）、`qwen_engine.py`（Qwen3-ASR + 对齐器）、`openai_engine.py`（外部语音识别服务：OpenAI 兼容接口，按“词级 → 句级 → 只有文字”自动降级返回格式，错误说明提到返回格式或连续 3 段被拒绝时才记住不支持；出错重试与取消）、`manager.py`（加载 / LRU 卸载 / GPU 优先级锁：实时优先于文件任务；使用中的模型被删除或更新时，用完再卸载；加载本机模型不阻塞外部服务与已加载的模型） |
| `models/` | `catalog.py` 模型目录（语音识别 `CATALOG` + 精选翻译大模型 `LLM_CATALOG`，后者只下载指定的 GGUF 文件并绑定翻译档案）与必需文件规则；`store.py` 安装 / 下载 / 手动校验与导入，以及导入本地 GGUF（`gguf-` 开头的 id，原地引用，按文件名与元数据识别名称、量化方式、翻译档案；分片的须齐全，登记第一片）；删除时先整体改名（`files.remove_dir`），文件被占用则报错且模型保持完整；`custom.py` 用户自己的语音识别模型（`custom-` 开头的 id，登记在 `.audioer-custom.json`）：识别格式、选择要下载的文件、把原版 Whisper 转换为 faster-whisper 格式（登记时记下本地权重的大小与修改时间，更新后重新添加会重新转换）；`remote.py` 外部语音识别服务的地址整理与 id（登记文件与 `custom.py` 共用）；`ct2.py` 读取 `model.bin` 的变量名与形状（不读权重）；`sources.py` 下载源（`huggingface` / `hf-mirror` / `modelscope`：文件列表接口与下载地址，魔搭缺少的条目——目录中 `modelscope_repo` 为空——改用 hf-mirror）；`downloader.py` 多线程分段下载（每段独立文件、断点续传、签名地址过期自动刷新、小文件免探测并行下载） |
| `translate/` | `__init__.py` 翻译器：内置 llama-server（`BuiltinTranslator`，按需启动 / 切换模型）、外部 OpenAI 兼容接口（Ollama / LM Studio / vLLM / 云端）与 DeepL；本机与内网地址不走系统代理，云端 Key 每次请求时读取（实时会话缺 Key 开始后，补上下发即可翻译后续句子），不跟随跳转；`profiles.py` 翻译档案（`generic` 同声传译风格 system 提示词；`index-translate` 按官方模板的中文 user 指令、温度 0、关闭思考），外部服务按模型名自动识别，术语只带原文中出现的 |
| `llm/` | 内置推理服务：`runtime.py` 下载并校验固定版本的 llama.cpp Windows CUDA 构建（复用 torch 自带的 CUDA 运行库，不另下 cudart 包）；`server.py` 托管 llama-server 进程（只监听 127.0.0.1 + API Key，空闲休眠释放显存，可开放给其他程序：固定端口与 Key；停止或删除能打断正在进行的加载，删除前等进行中的翻译请求结束）；`process.py` 作业对象保证后端崩溃时子进程随之结束；`gguf.py` GGUF 元数据读取；`service.py` 组合并推送 `llm` 事件；`python -m audioer_backend.llm install <目录>` 把推理程序装到指定目录（生成预装目录，与应用内安装同一套逻辑） |
| `components.py` | 按需安装的运行组件：只有个别引擎用到、体积较大的依赖（目前为 `qwen`：Qwen3-ASR 的 57 个包，下载约 180 MB）不进基础运行环境，第一次下载用到它的模型（或转换原版 Whisper，要用其中的 transformers）时用附带的 uv 按带哈希的组件清单装进运行环境目录（`--no-deps` 叠加，写入 `.audioer-component-<id>.json` 记录清单哈希）；开发环境只按能否导入判断，缺失时提示 `uv sync --extra qwen` |
| `chunking.py` | 推理块合并、断句、时间戳对齐（保证逐字 `words` 拼接后与原句完全一致） |
| `media/` | 音视频格式兼容层：`MediaHandler`（声明 name / priority / formats，实现 decode）+ 注册表（按优先级挑选，失败自动换下一个，支持取消）；默认 `PyAVHandler`（FFmpeg，兜底处理任意文件，多音轨时按 disposition 选默认音轨，没有默认标记则用第一条）。挂载新格式：实现 handler 后 `register_handler(...)`，其声明的格式经 `GET /v1/media/formats` 告知前端 |
| `audio.py` / `vad.py` | 内部音频格式（16 kHz 单声道 float32）与 PCM 工具；Silero VAD（离线 + 流式） |

## 注意

- 模型下载：`POST /v1/models/{id}/download?source=huggingface|hf-mirror|modelscope&threads=8&github_proxy=&pypi=`，下载源由前端全局设置解析后传入（后端不保存）；`github_proxy` 为翻译模型顺带安装推理程序时使用的 GitHub 加速代理前缀（如 `https://gh-proxy.com/`）；`pypi` 为模型依赖的运行组件未安装、需先安装时使用的 PyPI 索引（默认官方源）。此时模型信息的 `needsComponent` 非空，下载分两个阶段（`downloadPhase`：`component` 安装组件 → `files` 下载文件）；模型文件已在、只缺组件时同一接口只安装组件。组件装好前该模型不参与识别。
- 手动下载：`GET /v1/models/{id}/manual` 返回仓库页面（HuggingFace、hf-mirror，魔搭有该模型时另给 `modelscopeUrl`）与目标目录，`POST .../verify` 校验，`POST .../import` 登记外部目录（写入 `.audioer-link`，删除模型时不会删除外部文件；文件夹被移走时显示为不可用，放回后恢复）。两者成功后清理之前下载中断留下的分段。
- 用户自己的语音识别模型：`POST /v1/models/custom/inspect`（请求体 `path` 或 `repo` 二选一，返回格式、大小与建议的名称 / 语言 / 能否译为英文，不做改动）、`POST /v1/models/custom`（另带 `name`、`languages`、`canTranslate`，查询参数同下载接口；登记后自动开始下载 / 转换，同一来源重复添加即更新信息）。之后的下载、取消、删除与精选模型用同样的接口；`needsConversion` 表示原版 Whisper 尚未转换，转换在子进程中进行（`downloadPhase` 为 `convert`，没有进度），失败或取消后可重新“下载”继续，已下载的原始文件不会重复下载。不参与 `auto` 选择。
- 外部语音识别服务：`POST /v1/models/remote/test`（`baseUrl`、`model`、可选 `apiKey`；发送 1 秒静音，返回是否提供 `timestamps`）、`POST /v1/models/remote`（另带 `name`、`languages`、`livePartials`，只登记，不检查能否连接）。登记后是一个 `engine` 为 `openai-api`、状态恒为 `installed` 的模型，用同样的接口选用与删除。API Key 不经这些接口保存，由主进程经 `/v1/secrets` 下发（名称 `asr.<模型 id>.apiKey`，id 由地址与模型名得出，因此 Key 不会发给另一个地址）。请求不占 GPU 锁、不计入驻留上限；本机与内网地址不走系统代理；不跟随跳转。
- 文件任务接口：`POST /v1/tasks` 与 `POST /v1/tasks/{id}/retry` 可带 `translator`（当前设置中的翻译服务，不含 Key，供转写后自动翻译使用；重试时带上则替换）、`POST /v1/tasks/{id}/retry`（请求体可带 `options`，只改该任务的设置）、`PATCH /v1/tasks/{id}`（重命名）、`POST /v1/tasks/{id}/translate`（覆盖已有译文，进度经 `/v1/events` 推送）、`POST /v1/tasks/{id}/translate/cancel`（已翻译的句子保留）。翻译进行中保存字幕返回 409（译文逐句写入，整体替换会丢失）；退出时未完成的翻译下次启动记为已取消。
- 内置推理服务接口：`GET /v1/llm`（推理程序与服务状态）、`POST /v1/llm/runtime/install?github_proxy=|cancel`（代理前缀 + 原始地址，内容仍校验 SHA-256；`AUDIOER_LLAMA_CPP_URL` 优先）、`DELETE /v1/llm/runtime`、`POST /v1/llm/server/start|stop`、`PUT /v1/llm/server/config`（空闲休眠秒数、是否开放给其他程序、端口）、`POST /v1/models/import-gguf`。下载精选翻译模型时若推理程序未安装会一并安装。服务设置、开放用的 Key 与上次使用的模型保存在数据目录 `llm.json`，进程输出在 `logs/llama-server.log`。
- 内置服务固定启动参数：`-ngl auto -c 4096 --parallel 4 --reasoning off`（翻译不需要思考过程）；放到 GPU 的层数由 llama.cpp 按空闲显存决定（`--fit` 默认留 1 GB 余量）：写死全部放进显存时，显存被占用会让驱动把放不下的部分挪到共享系统内存，预热慢到启动超时；启动前按“模型文件 + 512 MB 运行开销 + 1 GB 余量”检查空闲显存，不足时状态带 `lowVram`，界面提示翻译会变慢；开放模式下后端启动时自动加载上次使用的模型。实测（RTX 4090）：Index-Translate 9B Q4_K_M 显存约 5.5 GB、每句约 0.2 s；2B 约 1.7 GB、每句约 0.08 s。
- HTTPS 校验使用系统证书库（`truststore`），以兼容做 HTTPS 检查的代理 / 安全软件。
- `faster_whisper.audio.decode_audio` 与 PyAV 19 不兼容，解码由 `audio.decode_file` 自行实现。
- Whisper 无上文时容易输出无标点小写文本，引擎会按语种加入风格提示（自动模式先检测语种）。
- kotoba-whisper v2.0 官方转换版 `config.json` 的 `alignment_heads` 照搬 large-v3，层号超出它的 2 层解码器，计算词级时间戳时 CTranslate2 越界访问、后端进程直接崩溃（退出码 3221225477）；用户自己的微调 / 蒸馏模型也常有同样的问题。引擎加载前按 `model.bin` 的真实层数核对，不符时在内存中改用最后一层（`faster_whisper_engine.py` 的 `_config_fixes`），不改磁盘上的文件。
- kotoba-whisper v2.2（transformers 说话人分离流程）尚未接入，模型列表中显示为不可用。
