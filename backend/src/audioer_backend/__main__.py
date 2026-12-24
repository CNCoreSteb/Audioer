"""命令行入口：uv run audioer-backend"""

from __future__ import annotations

import logging
import sys
from dataclasses import replace

import uvicorn

from .app import build_state, create_app
from .config import Settings
from .net import DEV_ORIGINS, is_loopback, prepare_token, use_system_certificates


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    use_system_certificates()
    settings = Settings()
    # 强制只监听回环地址，拒绝 0.0.0.0、局域网 IP 等配置
    if not is_loopback(settings.host):
        sys.exit(f"AUDIOER_HOST={settings.host} 不是本机回环地址；后端只允许本机访问（127.0.0.1 / ::1 / localhost）")
    settings.data_dir.mkdir(parents=True, exist_ok=True)
    # 网页访问需携带令牌（见 net.LocalOnlyMiddleware）；手动启动时另放行浏览器调试界面的地址
    origins = settings.allowed_origins if settings.token else DEV_ORIGINS
    settings = replace(settings, token=prepare_token(settings.data_dir, settings.token), allowed_origins=origins)
    app = create_app(build_state(settings))
    uvicorn.run(app, host=settings.host, port=settings.port, log_level="info", ws_max_size=4 * 2**20)


if __name__ == "__main__":
    main()
