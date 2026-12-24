"""运行配置：全部来自环境变量，便于由 Electron 主进程启动时注入。"""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path


def _default_data_dir() -> Path:
    # 默认放在运行目录下的 data/（便携式）；由 Electron 启动时会通过 AUDIOER_DATA_DIR 显式指定
    return Path.cwd() / "data"


@dataclass(frozen=True)
class Settings:
    host: str = field(default_factory=lambda: os.environ.get("AUDIOER_HOST", "127.0.0.1"))
    port: int = field(default_factory=lambda: int(os.environ.get("AUDIOER_PORT", "8765")))
    data_dir: Path = field(default_factory=lambda: Path(os.environ.get("AUDIOER_DATA_DIR") or _default_data_dir()))
    # 推理设备：cuda / cpu；auto 表示有 CUDA 就用
    device: str = field(default_factory=lambda: os.environ.get("AUDIOER_DEVICE", "auto"))
    # 同时驻留显存的模型数量上限（显存有限时设为 1）
    max_loaded_models: int = field(default_factory=lambda: int(os.environ.get("AUDIOER_MAX_LOADED_MODELS", "2")))
    # 启动方（Electron）给的实例标识，通过 /v1/health 回报，用于识别上次遗留的自家进程
    instance: str = field(default_factory=lambda: os.environ.get("AUDIOER_INSTANCE", ""))
    # 界面访问后端的令牌（Electron 每次启动后端时随机生成；手动启动时由 __main__ 生成，见 net.prepare_token）
    token: str = field(default_factory=lambda: os.environ.get("AUDIOER_TOKEN", ""), repr=False)
    # 不带令牌也放行的网页来源（只在手动启动时设置，供浏览器调试界面）
    allowed_origins: frozenset[str] = frozenset()

    @property
    def models_dir(self) -> Path:
        return self.data_dir / "models"

    @property
    def tasks_file(self) -> Path:
        return self.data_dir / "tasks.json"
