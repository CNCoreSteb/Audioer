"""运行配置：全部来自环境变量，便于由 Electron 主进程启动时注入。"""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path


def _default_data_dir() -> Path:
    # Windows 下放到 %LOCALAPPDATA%\Audioer\backend，其它平台放到 ~/.local/share/audioer
    base = os.environ.get("LOCALAPPDATA")
    if base:
        return Path(base) / "Audioer" / "backend"
    return Path.home() / ".local" / "share" / "audioer"


@dataclass(frozen=True)
class Settings:
    host: str = field(default_factory=lambda: os.environ.get("AUDIOER_HOST", "127.0.0.1"))
    port: int = field(default_factory=lambda: int(os.environ.get("AUDIOER_PORT", "8765")))
    data_dir: Path = field(default_factory=lambda: Path(os.environ.get("AUDIOER_DATA_DIR") or _default_data_dir()))
    # 推理设备：cuda / cpu；auto 表示有 CUDA 就用
    device: str = field(default_factory=lambda: os.environ.get("AUDIOER_DEVICE", "auto"))
    # 同时驻留显存的模型数量上限（显存有限时设为 1）
    max_loaded_models: int = field(default_factory=lambda: int(os.environ.get("AUDIOER_MAX_LOADED_MODELS", "2")))

    @property
    def models_dir(self) -> Path:
        return self.data_dir / "models"

    @property
    def tasks_file(self) -> Path:
        return self.data_dir / "tasks.json"


HF_ENDPOINTS = {
    "huggingface": "https://huggingface.co",
    "hf-mirror": "https://hf-mirror.com",
}
