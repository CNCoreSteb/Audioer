<div align="center">

<img src="app/resources/icon.svg" width="88" alt="Audioer">

# Audioer

在本机运行的语音转文字桌面工具：实时字幕、实时翻译、文件转写与字幕编辑，主打中文 / English / 日本語。

[![CI](https://github.com/CNCoreSteb/Audioer/actions/workflows/ci.yml/badge.svg?branch=dev)](https://github.com/CNCoreSteb/Audioer/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/CNCoreSteb/Audioer?include_prereleases&label=release)](https://github.com/CNCoreSteb/Audioer/releases)
[![License: GPL-3.0](https://img.shields.io/badge/license-GPL--3.0-blue)](LICENSE)
![Platform](https://img.shields.io/badge/platform-Windows%2010%20%2F%2011%20x64-0078D6)

**简体中文** · [English](README.en.md)

</div>

![实时转写与翻译](docs/images/live.png)

## 功能

- **实时转写**：捕获电脑正在播放的声音（网课、会议、视频、直播）或麦克风，边说边出字幕；可同时录音，结束后保存为任务继续编辑
- **实时翻译**：字幕逐句翻译成中 / 英 / 日；置顶的悬浮字幕窗可调字号、透明度与行数，锁定后鼠标穿透
- **文件转写**：拖入音视频文件排队转写，可随时取消、重试或改设置重新转写；支持字级时间戳；可选“转写后翻译”，转写完成后自动翻译成中 / 英 / 日
- **字幕编辑**：播放器与波形对照逐句编辑原文和译文，拆分 / 合并 / 调整时间 / 查找替换 / 撤销重做
- **导出**：SRT、双语 SRT、WebVTT、纯文本（可带时间戳）、JSON（含字级时间戳）
- **默认完全本地**：识别与内置翻译都在本机运行，音频不会上传；只有你自己接入并选用外部语音识别服务时，录音才会发送给它。后端只接受本机连接
- **内置翻译模型**：应用自带 llama.cpp 推理服务，一键下载精选的 Index-Translate 翻译模型，也可导入本地 GGUF；还能接入 Ollama、LM Studio 等本地服务或 OpenAI 兼容 / DeepL 云端 API
- **国内网络友好**：一键切换国内镜像（魔搭、清华、阿里云等），可测速选择最快的

<table>
  <tr>
    <td><img src="docs/images/editor.png" alt="字幕编辑"></td>
    <td><img src="docs/images/models.png" alt="模型管理"></td>
  </tr>
</table>

## 下载

从 [Releases](https://github.com/CNCoreSteb/Audioer/releases) 下载最新版本。每个版本提供四种安装包：

| | 安装版 | 便携版（解压即用） |
|---|---|---|
| **精简版**：首次运行时在线安装运行环境（下载约 3 GB） | `*-lite-setup.exe`（约 130 MB） | `*-lite-portable.zip`（约 190 MB） |
| **完整版**：预装运行环境，安装后直接使用 | `*-full-setup.exe`（约 1.6 GB） | `*-full-portable.7z`（约 1.6 GB） |

- 网络通畅时选精简版，下载量更小；需要在网络受限的电脑上使用，或不想等首次安装时选完整版
- 安装版为全机安装（默认装到 `C:\Program Files\Audioer`，可更改，安装时需要管理员权限），数据保存在安装目录的 `data\`，卸载、升级都不会删除；便携版的数据保存在解压目录的 `data\`。两种版本都不往 `%LOCALAPPDATA%` 写东西
- 完整便携版是 7z 格式：Windows 11 可直接在资源管理器中解压，Windows 10 需用 [7-Zip](https://www.7-zip.org/) 等工具
- 两种版本都不预装模型；llama.cpp 推理程序与 Qwen3-ASR 运行组件也在第一次用到时自动下载
- 安装包未做代码签名，首次运行时 Windows SmartScreen 会提示“已保护你的电脑”，点击“更多信息 → 仍要运行”

### 更新

Audioer 启动时与每隔 6 小时检查一次新版本（可在“设置 → 更新”中关闭自动检查，或随时手动检查）。
发现新版本时先显示版本号、发布日期与更新内容，再由你选择：

- **自动更新**（安装版）：下载精简安装程序（约 130 MB，经“设置 → 下载”中的 GitHub 下载源）并校验 SHA-256，
  确认后关闭 Audioer、请求管理员权限并安装，装完自动重新打开。数据目录与完整版预装的运行环境都会保留。
  新版本的依赖有变化时，重新打开后自动在原位置更新运行环境，只下载有变化的部分（装过的 Qwen3-ASR 运行组件一并更新）；llama.cpp 推理程序换了版本时也会自动安装新版本并删除旧版本
- **手动更新**：在浏览器中打开下载页面
- **以后再说**：本次运行中不再提示，可在“设置 → 更新”中再次查看

便携版不能自动更新：把新版本解压到新目录，再把旧目录中的 `data\`（完整版还有 `runtime\`）移过去。
下载的安装程序临时保存在 `%APPDATA%\Audioer\updates`，更新完成后自动删除。应用内更新从 1.0.2 开始提供，更早的版本请手动下载安装。

### 系统要求

- Windows 10 / 11 x64
- 推荐 NVIDIA 显卡（显存 4 GB 以上，驱动支持 CUDA 12）；没有显卡时自动使用 CPU，速度较慢
- 磁盘空间：运行环境约 5 GB，另加所用模型的大小

## 快速上手

1. 启动 Audioer。精简版首次运行会显示安装向导，自动测速并推荐下载源，点击“开始安装”等待完成即可
2. 打开“模型”页，下载一个语音识别模型（推荐：中文用 Qwen3-ASR，日语用 kotoba-whisper，英语用 Whisper turbo）
3. **实时**：选择音源（系统声音 / 麦克风 / 两者混合），点击“开始”，需要时打开“实时翻译”和“悬浮字幕”
4. **文件**：在“转写”页拖入音视频文件，转写完成后可编辑字幕并导出；需要译文时在“转写后翻译”中选择目标语言（或之后在任务菜单中点“翻译…”）
5. **翻译**：在“模型 → 翻译模型”中下载 Index-Translate（会自动安装推理程序），或在“设置 → 翻译”中接入其他服务

## 模型

所有模型都在应用内下载，大小与显存为大致数值。

| 语音识别 | 语言 | 大小 | 显存 | 说明 |
|---|---|---|---|---|
| Qwen3-ASR 1.7B | 中 / 英 / 日 | 6.1 GB | ~7 GB | 中文首选，配 Qwen3-ForcedAligner 输出字级时间戳 |
| Qwen3-ASR 0.6B | 中 / 英 / 日 | 3.5 GB | ~4 GB | 更快、更省显存 |
| Whisper large-v3 turbo | 中 / 英 / 日 | 1.5 GB | ~2.2 GB | 英语首选，速度最快（faster-whisper） |
| Whisper large-v3 | 中 / 英 / 日 | 2.9 GB | ~4 GB | 支持直接翻译成英文 |
| kotoba-whisper v2.0 | 日 | 1.4 GB | ~2.2 GB | 日语首选 |

| 翻译 | 大小 | 显存 | 说明 |
|---|---|---|---|
| Index-Translate 9B（Q4_K_M） | 5.4 GB | ~5.5 GB | 显存 12 GB 以上推荐 |
| Index-Translate 2B（Q4_K_M） | 1.2 GB | ~1.7 GB | 显存较小时推荐 |
| 本地 GGUF | — | — | 导入已有的 GGUF 文件（只登记路径，不复制） |

Qwen3-ASR 的依赖（约 180 MB）不随运行环境预装，第一次下载 Qwen3-ASR 模型时自动安装。

**使用自己的语音识别模型**

在“模型 → 语音识别”中点“添加自己的模型”，填写仓库名（或粘贴 Hugging Face / 魔搭的模型网址），或选择本地文件夹：

| 格式 | 说明 |
| --- | --- |
| Whisper（faster-whisper / CTranslate2 格式） | 直接使用 |
| Whisper（原版 transformers 格式） | 自动转换后使用，转换需要 Qwen3-ASR 的依赖（约 180 MB，自动安装） |
| Qwen3-ASR | 直接使用，与内置的 Qwen3-ASR 共用时间戳对齐器 |

- 三种格式都包括微调模型；LoRA 适配器需先与原模型合并。其他架构（如 wav2vec2、Parakeet）不能直接加载，可以用其他软件运行后按下面的方式接入
- 本地文件夹原地使用，不会复制或修改，移除时也不会删除；需要登录的仓库请自行下载后选择文件夹
- 自己的模型不参与“自动选择”，请在转写设置中指定

**接入外部语音识别服务**

其他软件运行的、或云端的模型，只要提供 OpenAI 兼容的转写接口（`/v1/audio/transcriptions`）就能使用，不限架构，例如 vLLM、speaches、whisper.cpp 的 whisper-server 与 OpenAI。在“模型 → 语音识别”中点“接入外部服务”，填写接口地址（通常以 `/v1` 结尾）、模型名和 API Key（需要时），之后像其他模型一样选用：

- 使用时录音会发送到该服务；API Key 加密保存在本机，只发送给对应的地址
- 服务提供时间戳时直接采用；不提供时（如 OpenAI 的 gpt-transcribe）字幕时间按字数估算，也没有逐字高亮
- 实时转写时“边说边显示文字”每秒约发送 2 次请求，非内网地址默认关闭，关闭后每说完一句显示一次
- whisper-server 需加上参数 `--inference-path /v1/audio/transcriptions -l auto`（不加 `-l auto` 时，语言选“自动检测”也会按英语识别）

## 下载源（国内镜像）

“设置 → 下载”中一键切换**直连**（官方源：HuggingFace、PyPI、PyTorch、GitHub）与**国内镜像**（中文界面默认），
作用于模型下载、首次运行安装运行环境、Qwen3-ASR 运行组件、llama.cpp 推理程序与应用更新。国内镜像下每类资源可单独选择，并可测速后一键改用最快的：

| 资源 | 可选镜像 |
|---|---|
| 模型 | 魔搭 ModelScope（默认；魔搭没有的 Whisper large-v3 turbo、kotoba 自动改用 hf-mirror）、hf-mirror.com |
| Python 依赖 | 清华 TUNA（默认）、阿里云、腾讯云、华为云、中科大、北外、南大、上交 |
| PyTorch | 阿里云（默认）、南大、上交 |
| GitHub（推理程序、应用更新） | gh-proxy.com（默认）、ghfast.top、ghproxy.net、自定义代理前缀（第三方服务，下载后仍校验 SHA-256） |

## 快捷键

| 按键 | 功能 |
|---|---|
| `Ctrl+Shift+R` | 开始 / 停止实时转写 |
| `Ctrl+O` | 添加文件 |
| `Space` | 播放 / 暂停 |
| `←` / `→` | 后退 / 前进 5 秒（按住 `Shift` 为 1 秒） |
| `↑` / `↓` | 上一句 / 下一句 |
| `Enter` | 编辑当前句 |
| `Ctrl+Enter`（编辑中） | 在光标处拆分 |
| `Tab` | 编辑下一句 |
| `Ctrl+Z` / `Ctrl+Y` | 撤销 / 重做 |
| `Ctrl+F` | 查找替换 |

## 常见问题

**下载很慢或连不上？**
在“设置 → 下载”中切换到“国内镜像”，点击“测速”后选择最快的镜像。

**提示显存不足，或识别很慢？**
换用更小的模型（Qwen3-ASR 0.6B、Whisper turbo），或在“模型”页查看各模型的显存需求。没有 NVIDIA 显卡时会使用 CPU 运行。加载翻译模型时空闲显存不够，放不下的部分会在 CPU 上运行（会提示“显存不足，翻译会变慢”），关闭占用显存的程序后，在“模型”页停止再重新加载翻译模型即可，也可以改用 Index-Translate 2B。

**模型和录音保存在哪里？**
默认在数据目录（安装版为安装目录下的 `data\`，便携版为解压目录下的 `data\`），可在“设置 → 后端”中更改（不能选程序目录内的其他位置，升级时会被删除；已下载的模型需自行移动，运行环境留在原处继续使用）。卸载安装版后如不再需要，可手动删除安装目录下剩余的 `data\`。

**能捕获系统声音吗？**
可以，“系统声音”会捕获电脑正在播放的所有声音（WASAPI loopback），不需要安装虚拟声卡。

## 从源码构建

需要 Windows、Node.js 24、pnpm 12 与 [uv](https://docs.astral.sh/uv/)：

```bash
git clone https://github.com/CNCoreSteb/Audioer.git
cd Audioer/app
pnpm install
pnpm dev          # 开发模式，会自动用 uv 准备并启动后端
pnpm dist         # 打包精简版（pnpm dist:full 另外打包完整版）
```

目录结构、测试、打包与发布流程见[开发指南](docs/development/README.md)，后端接口见 [backend/README.md](backend/README.md)。

## 致谢

Audioer 建立在这些优秀的开源项目与模型之上：

- 语音识别：[Qwen3-ASR](https://github.com/QwenLM/Qwen3-ASR)、[faster-whisper](https://github.com/SYSTRAN/faster-whisper)（[CTranslate2](https://github.com/OpenNMT/CTranslate2)）、[Whisper](https://github.com/openai/whisper)、[kotoba-whisper](https://huggingface.co/kotoba-tech)、[Silero VAD](https://github.com/snakers4/silero-vad)
- 翻译：[llama.cpp](https://github.com/ggml-org/llama.cpp)、[Index-Translate](https://huggingface.co/IndexTeam)
- 应用：[Electron](https://www.electronjs.org/)、[React](https://react.dev/)、[shadcn/ui](https://ui.shadcn.com/)、[wavesurfer.js](https://wavesurfer.xyz/)、[FastAPI](https://fastapi.tiangolo.com/)、[PyTorch](https://pytorch.org/)、[PyAV](https://github.com/PyAV-Org/PyAV)（FFmpeg）、[uv](https://github.com/astral-sh/uv)

## 许可证

Audioer 以 [GNU General Public License v3.0](LICENSE) 发布。应用内下载的各个模型遵循其各自的许可证。
