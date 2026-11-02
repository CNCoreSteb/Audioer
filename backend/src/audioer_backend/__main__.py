"""命令行入口：uv run audioer-backend"""

from __future__ import annotations

import logging

import uvicorn

from .app import build_state, create_app
from .config import Settings
from .net import use_system_certificates


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    use_system_certificates()
    settings = Settings()
    settings.data_dir.mkdir(parents=True, exist_ok=True)
    app = create_app(build_state(settings))
    # 只监听回环地址：后端没有鉴权，不应暴露到局域网
    uvicorn.run(app, host=settings.host, port=settings.port, log_level="info", ws_max_size=4 * 2**20)


if __name__ == "__main__":
    main()
