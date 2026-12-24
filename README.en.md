<div align="center">

<img src="app/resources/icon.svg" width="88" alt="Audioer">

# Audioer

A desktop speech-to-text app that runs entirely on your PC: live captions, live translation, file transcription and subtitle editing — built for Chinese, English and Japanese.

[![CI](https://github.com/CNCoreSteb/Audioer/actions/workflows/ci.yml/badge.svg?branch=dev)](https://github.com/CNCoreSteb/Audioer/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/CNCoreSteb/Audioer?include_prereleases&label=release)](https://github.com/CNCoreSteb/Audioer/releases)
[![License: GPL-3.0](https://img.shields.io/badge/license-GPL--3.0-blue)](LICENSE)
![Platform](https://img.shields.io/badge/platform-Windows%2010%20%2F%2011%20x64-0078D6)

[简体中文](README.md) · **English**

</div>

![Live transcription and translation](docs/images/live.png)

## Features

- **Live transcription** — capture whatever your PC is playing (lectures, meetings, videos, streams) or your microphone, with captions as people speak; record at the same time and save the session as a task to edit later
- **Live translation** — translate each sentence into Chinese / English / Japanese; an always-on-top caption overlay with adjustable font size, opacity and line count, click-through when locked
- **File transcription** — drop in audio or video files to queue them; cancel, retry or re-run with different settings at any time; word-level timestamps; optionally translate into Chinese / English / Japanese automatically once transcription finishes
- **Subtitle editor** — edit source text and translation side by side with the player and waveform: split, merge, retime, find & replace, undo / redo
- **Export** — SRT, bilingual SRT, WebVTT, plain text (optionally timed), JSON with word timestamps
- **Local by default** — recognition and built-in translation run on your PC and audio is never uploaded, unless you connect an external speech recognition service yourself and choose to use it; the backend only accepts connections from this machine
- **Built-in translation model** — ships with a llama.cpp inference service: download a curated Index-Translate model in one click or import your own GGUF; or connect a local server (Ollama, LM Studio…) or a cloud API (OpenAI-compatible / DeepL)
- **Mirror friendly** — switch every download to mainland-China mirrors (ModelScope, TUNA, Aliyun…) in one click, with a speed test to pick the fastest

<table>
  <tr>
    <td><img src="docs/images/editor.png" alt="Subtitle editor"></td>
    <td><img src="docs/images/models.png" alt="Model manager"></td>
  </tr>
</table>

## Download

Get the latest version from [Releases](https://github.com/CNCoreSteb/Audioer/releases). Each release comes in four packages:

| | Installer | Portable (unzip and run) |
|---|---|---|
| **Lite** — installs the runtime on first launch (about 3 GB download) | `*-lite-setup.exe` (~130 MB) | `*-lite-portable.zip` (~190 MB) |
| **Full** — runtime included, ready to use | `*-full-setup.exe` (~1.6 GB) | `*-full-portable.7z` (~1.6 GB) |

- Pick Lite on a good connection for the smallest download; pick Full for machines with restricted network access, or to skip the first-run setup
- The installer installs for all users (by default to `C:\Program Files\Audioer`, which you can change; admin rights are required to install) and keeps data in `data\` inside the install folder, which survives uninstalling and upgrading; the portable versions keep data in `data\` next to the app. Neither version writes to `%LOCALAPPDATA%`
- The full portable package is a 7z archive: Windows 11 File Explorer can extract it; on Windows 10 use [7-Zip](https://www.7-zip.org/) or a similar tool
- Neither version includes models; the llama.cpp inference program and the Qwen3-ASR runtime component are also downloaded the first time they are needed
- The packages are not code-signed, so Windows SmartScreen will warn on first launch: click "More info → Run anyway"

### Updates

Audioer checks for a new version at startup and every 6 hours (turn this off or check manually in Settings → Updates).
When one is out, it first shows the version, release date and what's new, then lets you choose:

- **Update automatically** (installer version): downloads the Lite installer (about 130 MB, through the GitHub source in Settings → Downloads) and verifies its SHA-256;
  once you confirm, Audioer closes, asks for administrator permission, installs the update and reopens. Your data folder and the runtime bundled with the Full version are kept.
  If the new version changes dependencies, the runtime is updated in place when Audioer reopens, downloading only what changed (including the Qwen3-ASR runtime component if you installed it); a new version of the llama.cpp inference program is also installed automatically and the old one removed
- **Update manually**: opens the download page in your browser
- **Later**: no more reminders until the next launch; Settings → Updates still shows the new version

The portable versions cannot update themselves: extract the new version to a new folder, then move `data\` (and `runtime\` for the Full version) over from the old one.
The downloaded installer is kept in `%APPDATA%\Audioer\updates` and deleted after a successful update. In-app updates are available from 1.0.2; for older versions, download and install the new version manually.

### System requirements

- Windows 10 / 11 x64
- An NVIDIA GPU is recommended (4 GB+ VRAM, driver with CUDA 12 support); without one, Audioer falls back to the CPU, which is slower
- Disk space: about 5 GB for the runtime, plus the models you use

## Getting started

1. Launch Audioer. On first launch the Lite version shows a setup wizard that tests the download sources and recommends the faster one — click Install and wait
2. Open **Models** and download a speech recognition model (suggested: Qwen3-ASR for Chinese, kotoba-whisper for Japanese, Whisper turbo for English)
3. **Live**: pick a source (system audio / microphone / both) and press Start; turn on live translation and the caption overlay if you need them
4. **Files**: drop audio or video files on the Transcribe page, then edit the subtitles and export; to get a translation, pick a language under “Then translate to” (or use Translate… in the task menu later)
5. **Translation**: download Index-Translate under Models → Translation (the inference program is installed automatically), or connect another service in Settings → Translation

## Models

Every model is downloaded inside the app; sizes and VRAM are approximate.

| Speech recognition | Languages | Size | VRAM | Notes |
|---|---|---|---|---|
| Qwen3-ASR 1.7B | zh / en / ja | 6.1 GB | ~7 GB | Best for Chinese; Qwen3-ForcedAligner provides word timestamps |
| Qwen3-ASR 0.6B | zh / en / ja | 3.5 GB | ~4 GB | Faster, less VRAM |
| Whisper large-v3 turbo | zh / en / ja | 1.5 GB | ~2.2 GB | Best for English, fastest (faster-whisper) |
| Whisper large-v3 | zh / en / ja | 2.9 GB | ~4 GB | Can translate directly into English |
| kotoba-whisper v2.0 | ja | 1.4 GB | ~2.2 GB | Best for Japanese |

| Translation | Size | VRAM | Notes |
|---|---|---|---|
| Index-Translate 9B (Q4_K_M) | 5.4 GB | ~5.5 GB | Recommended with 12 GB+ VRAM |
| Index-Translate 2B (Q4_K_M) | 1.2 GB | ~1.7 GB | Recommended for smaller GPUs |
| Local GGUF | — | — | Import a GGUF file you already have (registered in place, not copied) |

The Qwen3-ASR dependencies (about 180 MB) are not part of the runtime; they are installed automatically the first time you download a Qwen3-ASR model.

**Using your own speech recognition model**

Under Models → Speech recognition, click “Add your own model”, then enter a repository name (or paste a Hugging Face / ModelScope URL) or choose a local folder:

| Format | Notes |
| --- | --- |
| Whisper (faster-whisper / CTranslate2 format) | Used as is |
| Whisper (original transformers format) | Converted automatically; converting needs the Qwen3-ASR dependencies (about 180 MB, installed automatically) |
| Qwen3-ASR | Used as is, sharing the timestamp aligner with the built-in Qwen3-ASR models |

- Fine-tuned models work in all three formats; merge LoRA adapters into the base model first. Other architectures (wav2vec2, Parakeet…) cannot be loaded directly; run them in other software and connect it as described below
- Local folders are used in place: never copied, changed, or deleted when you remove the model. For repositories that require signing in, download the files yourself and choose the folder
- Your own models are never picked by “Auto”; select them in the transcription options

**Connecting an external speech recognition service**

Models of any architecture, run by other software or in the cloud, can be used if they offer an OpenAI-compatible transcription endpoint (`/v1/audio/transcriptions`) — vLLM, speaches, whisper.cpp's whisper-server and OpenAI, for example. Under Models → Speech recognition, click “Connect a service”, then enter the API address (usually ending in `/v1`), the model name and an API key if needed. Pick it like any other model:

- Your audio is sent to the service when you use it. The API key is stored encrypted on your PC and only sent to that address
- Timestamps are used when the service returns them; otherwise (OpenAI's gpt-transcribe, for example) subtitle times are estimated from text length and there is no word highlighting
- In live transcription, “Show text while you speak” sends about 2 requests per second. It is off by default for addresses outside your local network; when off, text appears after each sentence
- whisper-server needs the options `--inference-path /v1/audio/transcriptions -l auto` (without `-l auto`, automatic language detection falls back to English)

## Download sources

Settings → Downloads switches between **Direct** (official sources: Hugging Face, PyPI, PyTorch, GitHub) and **China mirrors** (the default for the Chinese UI) with one click.
The choice applies to model downloads, the first-run runtime installation, the Qwen3-ASR runtime component, the llama.cpp inference program and app updates.
With mirrors, each kind of download can use its own mirror, and a speed test can switch everything to the fastest:

| Download | Mirrors |
|---|---|
| Models | ModelScope (default; models it lacks — Whisper large-v3 turbo, kotoba — fall back to hf-mirror), hf-mirror.com |
| Python packages | TUNA (default), Aliyun, Tencent Cloud, Huawei Cloud, USTC, BFSU, NJU, SJTU |
| PyTorch | Aliyun (default), NJU, SJTU |
| GitHub (inference program, app updates) | gh-proxy.com (default), ghfast.top, ghproxy.net, or a custom proxy prefix (third-party services; the download is still SHA-256 verified) |

## Keyboard shortcuts

| Keys | Action |
|---|---|
| `Ctrl+Shift+R` | Start / stop live transcription |
| `Ctrl+O` | Add files |
| `Space` | Play / pause |
| `←` / `→` | Back / forward 5 s (1 s with `Shift`) |
| `↑` / `↓` | Previous / next sentence |
| `Enter` | Edit the current sentence |
| `Ctrl+Enter` (while editing) | Split at the cursor |
| `Tab` | Edit the next sentence |
| `Ctrl+Z` / `Ctrl+Y` | Undo / redo |
| `Ctrl+F` | Find & replace |

## FAQ

**Downloads are slow or fail to connect?**
Switch to China mirrors in Settings → Downloads if you are in mainland China, run the speed test and pick the fastest mirror.

**Out of GPU memory, or recognition is slow?**
Use a smaller model (Qwen3-ASR 0.6B, Whisper turbo); the Models page lists the VRAM each model needs. Without an NVIDIA GPU, models run on the CPU. If there isn't enough free GPU memory when the translation model loads, the part that doesn't fit runs on the CPU (you'll see “Low GPU memory: translation will be slower”); close programs using GPU memory, then stop and reload the translation model on the Models page, or switch to Index-Translate 2B.

**Where are models and recordings stored?**
In the data folder — `data\` inside the install folder for the installer, `data\` next to the app for the portable versions. You can change it in Settings → Backend (not to another place inside the app folder, which is deleted on upgrade; move downloaded models yourself, the runtime stays where it is). After uninstalling, delete the remaining `data\` in the install folder if you no longer need it.

**Can it capture system audio?**
Yes. "System audio" captures everything your PC plays (WASAPI loopback) without a virtual audio device.

## Building from source

You need Windows, Node.js 24, pnpm 12 and [uv](https://docs.astral.sh/uv/):

```bash
git clone https://github.com/CNCoreSteb/Audioer.git
cd Audioer/app
pnpm install
pnpm dev          # development mode; the backend is set up and started with uv automatically
pnpm dist         # build the Lite packages (pnpm dist:full also builds the Full packages)
```

See the [development guide](docs/development/README.md) (Chinese) for the project layout, tests, packaging and releases, and [backend/README.md](backend/README.md) for the backend API.

## Acknowledgements

Audioer is built on these excellent open-source projects and models:

- Speech recognition: [Qwen3-ASR](https://github.com/QwenLM/Qwen3-ASR), [faster-whisper](https://github.com/SYSTRAN/faster-whisper) ([CTranslate2](https://github.com/OpenNMT/CTranslate2)), [Whisper](https://github.com/openai/whisper), [kotoba-whisper](https://huggingface.co/kotoba-tech), [Silero VAD](https://github.com/snakers4/silero-vad)
- Translation: [llama.cpp](https://github.com/ggml-org/llama.cpp), [Index-Translate](https://huggingface.co/IndexTeam)
- App: [Electron](https://www.electronjs.org/), [React](https://react.dev/), [shadcn/ui](https://ui.shadcn.com/), [wavesurfer.js](https://wavesurfer.xyz/), [FastAPI](https://fastapi.tiangolo.com/), [PyTorch](https://pytorch.org/), [PyAV](https://github.com/PyAV-Org/PyAV) (FFmpeg), [uv](https://github.com/astral-sh/uv)

## License

Audioer is released under the [GNU General Public License v3.0](LICENSE). Each model downloaded in the app is subject to its own license.
