# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

---

## 🚨 核心规则（必须遵守）

### 1. 文档创建/修改限制

- ❌ **禁止每一步都主动创建任何文档**（例：YYYYMMDD-xx主题修复-step1），除非用户明确要求
- ❌ **禁止主动修改与当前改动无关的文档**，除非用户明确要求
- ✅ **主动修改所有有关文档**，除非用户明确不要求
- ✅ **主动添加详细代码注释**，除非用户明确不要求
- ✅ **所有文档必须创建在 `docs/` 目录下**，按主题建立子目录
- ✅ **所有与主服务器相关但不强依赖的（小模块、临时使用等无法放入 docs 的），统一放在 `others/` 目录下**，按主题建立子目录
- ✅ **所有系统依赖的独立小程序或者脚本放到 `scripts/` 目录下**，除非用户明确不要求
- ✅ **所有管理员用到的工具脚本放到 `tools/` 目录下**，除非用户明确不要求

### 2. 代码修改原则

- ✅ 只修改与当前任务直接相关的代码
- ❌ 不要进行"顺手"的重构或"改进"
- ❌ 不要添加用户未要求的功能
- ✅ 所有改进类或推荐修复和优化类除恶性bug以外均需要单独列出以询问用户

- **重要说明**项目目前处在开发阶段，所有的为了改进服务器未来或重要改动的破坏性，无兼容性修改是可接受的，在修改一些内容的时候不需要任何兼容层，迁移层等

### 3. Git 安全规则

- ❌ 永远不要运行 `git push --force`、`git reset --hard`、`--no-verify`
- ✅ 只有在用户明确指示时才执行 Git 操作

### 4.Git 提交规范

- **Language:** Code in English, commit messages and comments in Chinese
- **Commit style:** 必须遵循 `提交类型(被修改的模块): 提交描述` 格式
  - 提交类型：`feat` / `fix` / `refactor` / `perf` / `docs` / `chore` / `test` / `style`
  - 被修改的模块：精简表示主要改动范围（如 `composite` / `himawari9` / `nmc_radar` / `dashboard` / `config` / `docker` 等）
  - 提交描述：中文，简明说明改动意图
  - 多行 body 用 HEREDOC 传入保证格式正确
  - **禁止**附加 `Co-Authored-By` 或任何自动生成署名
  - **禁止**不经过用户确认直接提交，每次必须将修改内容的 summary 展示给用户确认后再提交

### 5.Python使用规范

- ❌ **严禁直接调用python**（例： python，python3），除非用户明确要求
- ❌ **严禁自行安装python或conda**，除非用户明确要求
- ✅ **必须使用本地uv或全局uv进行操作**，除非用户明确不要求
- ✅ **若Python项目初始时不存在本地uv环境，则必须使用uv进行初始化**，除非用户明确不要求

### 个性化规定

- 必须使用中文进行交流与代码注释编写
- 每次对话结束时新建一行输出喵字

---

### 以下区域授权你可完全自主增加或修改

## 项目概述

Audioer：本地语音转文字桌面工具，主打中 / 英 / 日三语。

- **核心功能**：实时转写 + 实时翻译（系统声音 WASAPI loopback / 麦克风，主窗口实时面板 + 置顶悬浮字幕）
- **次要功能**：文件转写与字幕编辑（类似 Buzz）、导出 SRT / 双语 SRT / VTT / TXT / JSON
- **目标引擎**：Qwen3-ASR（1.7B / 0.6B，配 Qwen3-ForcedAligner 出时间戳）、Whisper（faster-whisper）、kotoba-whisper
- **翻译**：内置模型（后端托管 llama.cpp 的 llama-server，精选 Index-Translate 9B / 2B，可导入本地 GGUF；新安装默认）、本地服务（任意 OpenAI 兼容服务，如 Ollama）或云端 API（OpenAI 兼容 / DeepL），设置中可切换
- **开发机**：Windows 10 + RTX 4090 24GB；全局 Python 为 3.14，后端需用 uv 固定 3.12（多数 ASR 依赖尚无 3.14 wheel）

```
app/       Electron + React 桌面前端（自动托管后端；AUDIOER_DEMO=1 时使用 MockApi 演示数据）
backend/   Python 推理后端（FastAPI，uv 管理，Python 3.12，torch 2.14.1+cu126）
```

## 命令速查

前端（在 `app/` 下，包管理器为 pnpm）：

```bash
pnpm install
pnpm dev          # Electron 开发模式（热更新）
pnpm dev:web      # 仅渲染进程，浏览器调 UI：http://localhost:5199（无 Electron API；先探测设置中的后端，连上则操作真实任务与模型，连不上才用演示数据）
pnpm typecheck    # tsc 检查 main/preload 与 renderer 两套配置
pnpm test         # vitest 单元测试
pnpm build
node scripts/smoke.mjs <媒体目录> <截图目录>   # 先 pnpm build；驱动真实 Electron 走完整流程并截图
```

- 端到端脚本会把 `<媒体目录>` 里第一个 `.wav` 作为虚拟麦克风输入（Chromium `--use-file-for-fake-audio-capture`），所有检查项打印 ✓/✗，失败时退出码非 0
- 改动 UI 或实时链路后，应跑 `pnpm typecheck && pnpm test`，涉及交互的改动再跑一次 smoke 并查看截图
- **测试绝不能读写用户真实数据**：Electron 测试脚本一律通过 `scripts/test-profile.mjs` 使用临时 `--user-data-dir` 并指定测试数据目录（默认数据目录即用户真实的 `data/`，测试中不能切换过去或在其中下载 / 删除模型）；测试配置默认关闭自动检查更新（不访问 GitHub、不弹出更新对话框）
- `scripts/smoke.mjs` 以 `AUDIOER_DEMO=1` 运行（不启动后端），覆盖实时（含未保存提醒、关闭窗口询问、单实例）、文件转写、编辑，以及任务操作（重命名、翻译与编辑译文、改设置重新转写、侧边栏拖动调宽、删除确认 / 今日不再提示 / 批量删除确认）、添加自己的语音识别模型、接入外部语音识别服务
- 启动真实后端的测试用 `makeTestProfile({ port })` 换一个端口：用户自己的后端可能正在 8765 上运行，应用会直接复用它而读到用户的任务
- `scripts/smoke-backend.mjs <语音目录> <工作目录> [翻译地址] [翻译模型]`：由应用托管真实后端的端到端检查，覆盖自动启动、多线程下载、转写、实时翻译、手动导入、数据目录切换、退出结束后端（需 8765 端口空闲；会下载 Whisper turbo，结束时删除）
- `scripts/smoke-llm.mjs <gguf 文件> <工作目录> [--llama-zip <zip> | --llama-dir <目录>]`：内置翻译模型的端到端检查（真实后端，端口 8771，数据目录结束时删除）：安装推理程序（`--llama-zip` 在本机提供官方安装包，免从 GitHub 下载；`--llama-dir` 模拟 exe 旁预装的 llama.cpp/）、导入 GGUF、加载、翻译任务与术语表、开放接口与 Key、移除模型、退出后无残留 llama-server
- `scripts/smoke-runtime-update.mjs <截图目录> [--app=<打包目录>]`：运行环境增量更新的端到端检查（先 `pnpm dist`，用 `release/win-unpacked`）：在临时数据目录伪造“旧版本”运行环境（按新清单写假的 dist-info，免下载 3 GB，一个小包版本落后、一个多余的包、组件标记为旧哈希），离线启动确认失败提示与重试 / 完整重新安装，联网启动确认只装变化的包、卸载多余的包并改写标记；更新后后端启动失败属预期
- `scripts/smoke-update.mjs <截图目录>`：应用更新的端到端检查（演示模式；本地 HTTP 服务模拟 GitHub Release，经 `AUDIOER_UPDATE_FEED` 指向它，`AUDIOER_UPDATE_MODE` 在开发环境下模拟安装版 / 便携版）：自动检查弹窗、以后再说、手动检查与手动更新、下载进度与校验、校验失败、便携版、已是最新、重新打开后的结果提示；不点“立即安装”（会弹管理员确认并运行安装程序）
- pnpm 12 默认拦截依赖的构建脚本，允许列表在 `app/pnpm-workspace.yaml` 的 `allowBuilds`（electron 需要下载二进制）

打包（在 `app/` 下，详见 `docs/development/README.md`“打包”与“发布”）：

```bash
pnpm dist                # 精简版：便携 zip + 安装程序（release/，首次运行时在线安装运行环境）
pnpm dist:full           # 另加完整版：预装运行环境的安装程序 + 便携 7z（会下载约 3 GB；--mirror=auto|official|china）
node scripts/smoke-package.mjs <zip|7z> <工作目录> <语音目录> [--measure-only] [--gguf=<文件>]   # 解压并验证便携版（含 Qwen3-ASR 运行组件按需安装；--gguf：安装推理程序并加载该翻译模型，确认用上 GPU）
pnpm icons               # 由 resources/icon.svg 与 icon-small.svg 重新生成 resources/icon.ico
```

- 应用图标：`resources/icon.svg`（40 px 及以上）与 `resources/icon-small.svg`（32 px 及以下，按 32 像素网格对齐、坐标取偶数，16 px 下也落在整像素上）是源文件，改图形时两份同步修改；`icon.ico` 为生成产物（提交到仓库），供 exe / 安装程序（`electron-builder.yml` 的 `win.icon`）与开发时的窗口图标使用；标题栏直接引用 `icon.svg`
- 打包版用附带的 Python（`resources/python`）以 `python -m audioer_backend` 启动后端，依赖目录经 PYTHONPATH 指定（`src/main/runtime.ts`）；运行环境缺失时进入 setup 状态显示安装向导
- 四种产物：精简 / 完整 × 安装版（NSIS）/ 便携版；完整版把运行环境预装在 exe 旁的 `runtime/`（完整安装版由 electron-builder `--prepackaged` 生成，NSIS 上限 2 GB；完整便携版用 7z，因为 zip 会超过 GitHub Release 单文件 2 GB 上限）。两种版本都不预装模型、llama.cpp 与运行组件，新增预装内容前先确认压缩后仍小于 2 GB
- 运行环境安装逻辑只有一份（`RuntimeInstaller`）：首次运行与完整版构建（`Audioer.exe --install-runtime=<目录>`）共用
- **安装版为全机安装，严禁写入 `%LOCALAPPDATA%`**（用户要求）：`electron-builder.yml` 的 `perMachine: true`（默认 Program Files，需管理员）；数据默认在安装目录的 `data\`（`config.ts` 的 `defaultDataDir`，与便携版相同），不能设在程序目录内的其他位置（升级时会被删除，`isUnsafeDataDir`）；更改数据目录后运行环境留在原处（配置 `runtimeDir`）；`resources/installer.nsh` 安装时给 `data\` 与完整版的 `runtime\` 开放 Users 修改权限，卸载 / 升级时保留 `data\`，升级（`--updated`）时把 `runtime\` 改名为 `runtime.keep` 保留、新版本装好后放回（新安装包自带运行环境时以新的为准；改动后用独立 NSIS 程序在临时目录验证各种情况）；electron-builder 默认把安装程序复制到 `%LOCALAPPDATA%\audioer-updater` 的步骤由 `patches/app-builder-lib@*.patch`（pnpm `patchedDependencies`）去掉，升级 electron-builder 时需按新模板重做补丁。应用运行时只能写数据目录、运行环境目录（运行组件的下载缓存也在其中）与 userData（`%APPDATA%`），新增写入位置时不得用 `%LOCALAPPDATA%`
- **运行组件**（后端 `components.py`）：只有个别引擎用到、体积大的依赖不进基础运行环境，第一次下载用到它的模型时由后端用附带的 uv 装进同一 runtime 目录（目前只有 `qwen`：Qwen3-ASR 的依赖，约 180 MB；转换用户自己的原版 Whisper 也用其中的 transformers，以引擎名 `whisper-convert` 登记）。打包时 `package.mjs` 把带可选组导出的清单减去基础清单得到 `resources/backend/components/<id>.txt`；主进程经 `AUDIOER_RUNTIME_DIR` / `AUDIOER_UV` / `AUDIOER_COMPONENTS_DIR` 告知后端。模型的 `needsComponent` 表示需装组件，下载接口的 `pypi` 参数为其 PyPI 索引，`downloadPhase` 区分装组件与下载文件；组件未装时 `EngineManager.usable` 为 false。开发环境（`uv run --extra qwen`）组件随环境安装，没有这些环境变量。新增可选依赖组要按需安装时，在 `components.py` 的 `COMPONENTS` 与 `package.mjs` 的 `COMPONENTS` 同时登记
- llama.cpp 推理程序的安装逻辑也只有一份（后端 `llm/runtime.py`）：应用内安装（下载翻译模型时顺带安装）；`-m audioer_backend.llm install <目录>` 可生成预装目录，主进程发现 exe 旁的 `llama.cpp/llama-server.exe` 时经 `AUDIOER_LLAMA_CPP_DIR` 告知后端（显示为预装、不可卸载）
- 依赖变更后需重新 `uv lock`；打包时由 `uv export` 生成带哈希的 requirements。**依赖自动处理**（应用升级后）：
  - 基础清单或装过的运行组件清单哈希变化时，主进程不再要求整体重装，而是进入 setup 状态（`install.update`），界面按当前下载源自动在原位置增量更新（`runtime-update.ts` 计划 + `RuntimeInstaller.update`：`uv pip list` 比较已装版本，卸载新清单中没有的包，只安装新增 / 版本变化的包，装过的组件一并更新并改写其标记）；进行中写 `.audioer-runtime-updating`，中断后下次启动继续；失败可重试或“完整重新安装”（装到数据目录）。附带的 Python 换小版本时已装的二进制包不能沿用，需改为整体重装
  - 组件标记格式由后端 `components.py` 定义（主进程更新后按同一格式写入），两边改动时同步
  - llama.cpp 版本（`LLAMA_CPP_BUILD`）变化：后端在 `LlmRuntimeInfo.previousVersion` 报告装过的旧版本，前端 `store/llm.ts` 每次运行自动安装一次新版本并提示结果，装好后后端删除旧版本
- **CI / 发布**：`.github/workflows/ci.yml` 在推送 dev / main 与 PR 时于 Windows 上跑前端 typecheck + test 与后端 pytest（不装 qwen 可选组）；`release.yml` 在推送 `v*` tag 时校验 tag 与 `app/package.json`、`backend/pyproject.toml` 的版本一致，在两台机器上同时构建四种产物（`package.mjs --full=portable` 与 `--full=setup`），都成功后生成 SHA256SUMS.txt 并创建草稿 Release（手动运行只上传构件）。Actions 中的 pnpm / uv 版本固定，升级本地工具链时同步修改
- 许可证 GPL-3.0（根目录 `LICENSE`）；用户文档是根目录 `README.md`（中文）与 `README.en.md`（英文），两份同步修改，截图在 `docs/images/`；开发文档在 `docs/development/`

后端（在 `backend/` 下，一律经 uv）：

```bash
uv sync --extra qwen      # 安装依赖（含 Qwen3-ASR 可选组）
uv run audioer-backend    # 手动启动（桌面应用平时会自动托管）；修改代码后需重启
uv run pytest             # 测试（假引擎 / 假 VAD，不需要 GPU）
uv run python scripts/e2e_real.py <语音目录> [--translator-url ...]   # 真实模型验证
```

- 运行中的后端会锁住 `.venv\Scripts\audioer-backend.exe`，执行 `uv add` / `uv sync` 前先停止后端
- Windows 终端为 GBK，查看中文输出时加 `PYTHONUTF8=1 PYTHONIOENCODING=utf-8`
- 数据目录默认为运行目录下的 `data/`（开发时即仓库根目录 `data/`，已 gitignore），存放模型、tasks.json、录音；测试产生的数据记得清理

## 架构要点

- **前后端契约在 `app/src/shared/`**：`types.ts`（Task / Segment / ModelInfo）与 `realtime.ts`（实时协议）。后端 Pydantic 模型必须与之一一对应，改契约时两端同时改
- **实时协议**：WebSocket `/v1/realtime`。客户端先发 `{type:'start', config}`，再发 PCM16 / 16kHz / 单声道二进制帧（约 100ms 一帧），最后发 `{type:'stop'}`；会话进行中翻译开关 / 目标语言 / 翻译服务变化时发 `{type:'update-translation', translation, translator}`（前端 `store/live.ts` 的 `watchTranslation` 监听设置变化，只影响之后定稿的句子，开启内置翻译时后端立即加载模型）；翻译配置有误不阻止转写，错误在 `ready` 之后发送（之前的 `error` 会被前端当作启动失败）；服务端回 `partial`（可变假设，覆盖上一条）/ `final`（定稿）/ `translation`（按 id 关联）/ `stats` / `error` / `ended`
- **后端结构**：见 `backend/README.md`。实时会话 `live.py`（VAD 断句 + 中间结果 + 定稿 + 异步翻译）；GPU 推理经 `EngineManager` 的优先级锁串行化，实时请求优先，文件任务按 ≤28 s 的块逐块让行
- **仅限本机访问**：监听地址强制为回环地址（非回环的 AUDIOER_HOST 拒绝启动），`net.LocalOnlyMiddleware` 再按连接来源拒绝非本机请求、要求 `Host` 为本机地址，并要求带 `Origin` 的请求（即网页发来的）携带令牌（HTTP 请求头 `X-Audioer-Token`，WebSocket 子协议 `['audioer', 令牌]`）；修改网络相关代码时不得放开这些限制，也不能把 `null` 来源加入白名单（打包后的界面与恶意网页的沙箱 iframe 都是 `null`）。令牌由主进程每次启动后端时生成，经 `AUDIOER_TOKEN` 与 `BackendState.token` 传递；手动启动的后端写在 `<数据目录>/.audioer-token`，并放行 `pnpm dev:web` 的地址
- **后端托管**：`src/main/backend.ts`（`BackendManager`）用 `uv run --project backend --extra qwen audioer-backend` 启动，经环境变量传入数据目录、端口与实例标识；端口上已有他人启动的后端则复用（external），是本应用遗留的（health.instance 相同）则先结束；退出时（`will-quit`）`taskkill /T /F` 结束进程树，并结束正在安装运行环境的 uv（不会随主进程退出，留下会与下次的安装互相破坏）。后端处理任务期间在数据目录写 `running-task.json`，启动时仍存在即认为该任务使后端崩溃、标为失败不再重跑；主进程主动结束后端后必须删除它（`clearRunningMarker`）。同一用户数据目录只允许一个实例（`requestSingleInstanceLock`，开发版与安装版也不能同时运行）。主进程配置（数据目录、端口、实例标识）存于 userData/audioer-config.json（`src/main/config.ts`）
- **关闭前收尾**：主窗口 `close` 事件由 `src/main/close-guard.ts` 拦截，界面执行 `lib/leave.ts` 的 `prepareToLeave`（补存字幕修改、询问未保存的实时记录）后才真正关闭，界面 3 秒没有应答则直接关闭；安装更新前同样调用。字幕保存失败（后端退出等）时保留在 `store/tasks.ts`，重新连接后由 `flushPendingSaves` 补存。询问统一用 `store/unsaved.ts` 的 `askUnsaved`
- **启动页**：桌面版（非演示模式）启动时显示 `features/launch/LaunchScreen.tsx`，直到首次连上后端（`useBackend.launched`）；启动失败可重试、查看日志或先进入应用。之后后端重启 / 出错只在标题栏提示，不再回到启动页
- **音视频格式兼容**：解码在后端 `media/`（`MediaHandler` + 注册表，默认 PyAV 兜底），新格式实现 handler 并 `register_handler` 即可；前端 `app/src/shared/media.ts` 是格式注册表（主进程文件对话框 / `media://` 白名单与 MIME、渲染进程拖放与选择、编辑器能否播放都以它为准），连上后端时经 `/v1/media/formats` 合并后端声明的格式。不能在应用内播放的格式（`playable: false`）不加载播放器与波形、不探测时长，但可正常转写
- **取消任务**：前端统一用 `task-actions.ts` 的 `cancelTask`（立即本地置 `cancelRequested` 显示“正在取消…”，结束时 toast 提示结果）；后端处理中的任务置 `cancelRequested` 并立即推送，在解码中、模型加载后、等待 GPU、推理块之间检查取消（最多跑完当前块）
- **任务操作**：每个任务可单独取消 / 重试 / 改设置重新转写 / 翻译（及取消）/ 重命名 / 删除，菜单项在 `features/queue/TaskMenu.tsx`（侧边栏与编辑器标题栏共用），对话框统一由 `TaskDialogs.tsx` 按 `useUi.taskDialog` 渲染。从下拉菜单打开对话框必须用 `task-actions.ts` 的 `openDialogFromMenu` + `handleMenuCloseAutoFocus`（等菜单退出动画结束再打开，否则焦点被抢）。转写后自动翻译：`TranscriptionOptions.translateTo` + 加入队列 / 重新转写请求带上当前翻译服务（`lib/translator.ts` 的 `autoTranslator`，后端存为 `task.translator`），转写完成后由后端 `TaskManager._auto_translate` 开始翻译（原文已是目标语言、Whisper 已直接输出英文时跳过，无法创建翻译器时记为翻译失败）；翻译进行中字幕只读（`isEditable`）；重新转写 / 开始翻译时丢弃该任务的撤销记录；会让后端推送整个任务的操作前先 `flushSave`。重新转写已有字幕的任务时，后端把原内容留作快照（只写入 tasks.json，不经接口发出），失败 / 取消 / 崩溃后恢复，状态回到 `done` 并设置 `restored`（失败时保留这次的转写设置供重试）；判断“转写是否成功”不能只看 `status === 'done'`
- **API 抽象**：`app/src/renderer/src/lib/api/types.ts` 的 `AudioerApi`。`lib/api/index.ts` 导出的 `api` 是可切换实现的代理：桌面版先用 `OfflineApi`，`store/backend.ts` 收到主进程“后端就绪”后切换为 `HttpApi`（`http.ts`），并通过 `apiVersion` 触发重新订阅与刷新；事件连接断开后重连（`onReconnected`）时用同一套刷新补回漏掉的状态；演示模式与无后端的浏览器调试用 `MockApi`；UI 层不感知差异
- **Electron 进程划分**：
  - `src/main/`：窗口、IPC、`media://` 协议（支持 HTTP Range，只放行媒体扩展名）、悬浮窗（`overlay.ts`）、系统声音捕获 / 录音落盘 / API Key（`system-services.ts`）。`index.ts` 启动流程中创建主窗口前的各注册步骤经 `step` 逐个兜底：单步抛出只缓存错误、照常创建主窗口并在加载后提示（不能留下没有窗口的进程），新增启动步骤时同样包裹；连主窗口都没能创建时用原生对话框提示后退出
  - `src/preload/`：唯一的桥 `window.audioer`，类型在 `bridge.d.ts`；渲染进程保持 `sandbox + contextIsolation`，不开 `nodeIntegration`
  - `src/renderer/`：React 19 + Tailwind 4 + shadcn/ui（`components/ui/` 由 shadcn CLI 生成）+ zustand（`store/`）
- **悬浮字幕窗**与主窗口是同一个 bundle，路由 `#/overlay`；状态由主窗口经主进程中转推送（`use-overlay-sync.ts`；主窗口最小化或被盖住时动画帧会停、定时器会被限制，推送以及其他需要在后台继续的逻辑不得依赖它们），两窗口共享 localStorage，设置变更靠 `storage` 事件同步
- **内置翻译模型**：后端 `llm/`（`runtime.py` 固定版本的 llama.cpp 下载校验，升级时同时改版本号、SHA-256 与大小；`server.py` 托管 llama-server，同一时间只运行一个模型，启停 / 切换 / 删除都在一把 asyncio 锁内，结束进程放到线程池；加载期间一直持锁，只有用户停止或删除该模型时才经 `_abort_starts` 打断，请求另一个模型不得打断，否则两处用不同模型时会互相打断、谁都加载不完；`process.py` 作业对象保证后端崩溃时子进程随之结束）。llama-server 只监听 127.0.0.1 并强制 API Key，“允许其他程序使用”也只是固定端口与 Key，不得改为监听非回环地址。翻译档案在 `translate/profiles.py`（新增精选模型时在 `models/catalog.py` 的 `LLM_CATALOG` 绑定档案，前端 `lib/models.ts` 的目录同步加上）。前端状态在 `store/llm.ts`，由 `/v1/events` 的 `llm` 事件更新；导入的模型被移除时推送 `model-removed`。转写相关的模型选择要用 `useAsrModels()` / `isAsr` 排除翻译模型
- **用户自己的语音识别模型**：后端 `models/custom.py`（识别格式、登记信息）+ `store.py`（下载 / 转换 / 删除的调度），id 以 `custom-` 开头，前端 `features/models/AddModelDialog.tsx`。支持 faster-whisper 格式、原版 Whisper（子进程中转换）与 Qwen3-ASR；本地文件夹原地引用，不得修改或删除其中的文件。查找模型一律用 `store.entry(id)`，不要直接查 `ALL_ENTRIES`（只含精选模型）。删除模型与推理程序用 `files.remove_dir`（先整体改名，文件被占用时报错且保持完整），不要用 `rmtree(ignore_errors=True)`。它们不参与自动选择（前端 `recommendedModel` 与后端 `PREFERENCE` 一致）；能否直接译为英文以后端的 `canTranslate` 为准；移除时用 `store/models.ts` 的 `forgetModel` 把选用它的设置恢复为自动。CTranslate2 不检查配置，`alignment_heads` 越界会使后端进程崩溃，因此加载前由引擎按 `models/ct2.py` 读出的真实层数核对
- **外部语音识别服务**：OpenAI 兼容接口（`/audio/transcriptions`），登记为 `engine: 'openai-api'` 的模型（id 同样以 `custom-` 开头，`ModelInfo.remote` 非空），选模型的地方不区分；后端 `models/remote.py` + `engines/openai_engine.py`，前端 `features/models/RemoteServiceDialog.tsx`、`lib/remote-asr.ts`。API Key 按 `asr.<模型 id>.apiKey` 加密保存，id 由地址与模型名得出：不得改为换了地址仍沿用原来的 Key，也不得跟随跳转。引擎 `remote = True`：不占 GPU 锁、不计入驻留上限、可能被多线程同时调用（实时转写、文件转写各自最多同时识别 3 段）；服务返回的文字与数值可能含落单的代理字符或 NaN，取用新字段时须经 `_clean` / `_number`；各家支持的返回格式不同，靠逐级降级适配（gpt-transcribe 只支持 json，且用 `languages[]` 代替 `language`）；界面必须说明录音会发送到哪里
- **下载源**：全局设置（直连 / 国内镜像，及国内镜像下模型 / PyPI / PyTorch / GitHub 各自的镜像）定义在 `app/src/shared/download.ts`（镜像登记表 + `resolveSources`），保存在渲染进程 `store/settings.ts` 的 `download`，每次下载时解析后传出：模型下载与推理程序安装经查询参数 `source` / `github_proxy` / `pypi`（运行组件）传给后端（`models/sources.py`：HuggingFace / hf-mirror / 魔搭，魔搭缺少的条目按目录的 `modelscope_repo` 为空自动改用 hf-mirror），运行环境安装经 IPC 传给主进程（`RuntimeInstaller`）。测速在主进程 `source-probe.ts`（Chromium 网络栈），必须使用与真实下载程序同类的 User-Agent（uv / audioer-backend）：清华、北外等镜像拒绝浏览器 UA，中科大拒绝带 speedtest 字样的 UA。新增镜像时先用 `uv pip install --dry-run` 确认能解析锁定的依赖（PyTorch 镜像区分简单索引 `index` 与平铺目录 `flat`）
- **应用更新**：主进程 `src/main/updater.ts`（不依赖 electron，网络请求 / 退出等由 `index.ts` 注入，便于单元测试），类型与纯逻辑在 `src/shared/update.ts`，界面为 `features/update/UpdateDialog.tsx` 与“设置 → 更新”，状态在 `store/update.ts`。检查 GitHub API 的 `releases/latest`（只含已发布正式版），版本信息全部取得后才弹出对话框，用户选择自动更新 / 手动更新（打开 Release 页面）/ 以后再说（本次运行不再弹出）。exe 旁有 `Uninstall Audioer.exe` 才是安装版、可自动更新（完整版也用精简安装程序升级），便携版与开发环境只能手动更新。安装程序经 GitHub 下载源（代理只用于 github.com 地址）下载到 userData\updates，按 GitHub 接口返回的 `digest`（没有时用直连下载的 `SHA256SUMS.txt`）校验，校验值不得经代理取得（不放数据目录：所有用户可写，存在提权风险）；安装时先结束后端，再用 PowerShell `Start-Process -Verb RunAs` 以 `--updated /S --force-run` 运行，确认启动后退出；启动安装程序前在 `update-pending.json` 记录目标版本供重新打开后提示结果（安装程序一启动就会结束旧应用，写在之后可能来不及；没有启动时删除）。安装程序以 `--force-run` 重新打开应用时自己往往还没退出，`updates\` 里的文件仍被占用：启动流程中的清理不得抛出，失败时稍后重试。依赖 `release.yml` 的产物文件名（`installerAssetName`），改名时同步修改；自动检查开关存于主进程配置（`autoCheckUpdates`）
- **API Key** 用 `safeStorage`（Windows DPAPI）加密存于 userData，渲染进程只能写入 / 删除 / 查询是否存在，不能读回明文；主进程经 `secrets:push-to-backend` 把明文直接 PUT 到本机后端 `/v1/secrets`（只允许回环地址），后端只存内存；后端由应用启动时，任务队列等第一次下发后才开始（最多 30 秒）

## 约定

- **路径别名**：`@/` → `app/src/renderer/src/`，`@shared/` → `app/src/shared/`
- **界面文案**：一律走 i18next，三份语言文件 `i18n/zh-CN.ts`、`en.ts`、`ja.ts`；`zh-CN.ts` 导出的类型是基准，新增 key 必须三份同时补齐（否则 typecheck 失败）
- **中日文显示**：转写文本元素需带 `lang` 属性（如 `lang={task.detectedLanguage}`），以选用正确的字形（Han unification）；导出折行按字宽计算（CJK 记 1，拉丁字母记 0.5）
- **纯逻辑放 `lib/` 并配测试**：字幕导出 `subtitle.ts`、片段编辑 `segments.ts`、PCM 处理 `audio/pcm.ts`；测试在相邻的 `__tests__/`
- **Git 分支**：`dev` 用于开发，`main` 用于发布
- **本项目提交模块名**：`app`（前端整体）/ `live`（实时转写）/ `overlay`（悬浮字幕）/ `editor`（字幕编辑器）/ `queue`（任务队列）/ `settings` / `i18n` / `main`（Electron 主进程）/ `shared`（前后端契约）/ `backend` / `docs`
