"""外部语音识别服务：用户自己运行的、或云端的 OpenAI 兼容接口（``POST <地址>/audio/transcriptions``）。

服务登记为一个“模型”，与用户自己的其他模型共用 ``custom-`` 前缀的 id 与登记文件（见 custom.py），
因此文件转写、实时转写中选择模型的地方不需要区分。实际请求由 engines/openai_engine.py 发出。

登记信息中不含 API Key：Key 由 Electron 主进程加密保存，经 /v1/secrets 下发到内存，名称见 secret_name。
"""

from __future__ import annotations

import hashlib
import ipaddress
from urllib.parse import urlsplit

from .custom import CUSTOM_PREFIX, CustomModelError

REMOTE_FORMAT = "openai-api"
_ENDPOINT = "/audio/transcriptions"


def normalize_base_url(text: str) -> str:
    """整理用户填写的接口地址（通常以 /v1 结尾）。粘贴了完整的转写接口地址时去掉末尾的接口路径。"""
    value = text.strip().rstrip("/")
    try:
        url = urlsplit(value)
        host, _port = url.hostname, url.port  # 端口不是数字时在这里抛出 ValueError
    except ValueError as exc:
        raise CustomModelError(f"接口地址无效：{exc}") from exc
    if url.scheme not in ("http", "https") or not host:
        raise CustomModelError("接口地址要以 http:// 或 https:// 开头，例如 http://127.0.0.1:8000/v1")
    if url.username or url.password:
        # 地址以明文保存并显示在界面上，不能带密码
        raise CustomModelError("接口地址中不能包含用户名或密码，请把密钥填在 API Key 中")
    if url.query or url.fragment:
        raise CustomModelError("接口地址中不能包含 ? 或 # 之后的内容")
    return value.removesuffix(_ENDPOINT).rstrip("/")


def model_id(base_url: str, model: str) -> str:
    """同一地址的同一模型总是得到同一个 id。

    API Key 按 id 保存，所以换了地址就不会带上原来的 Key：Key 不会被发送到另一个服务。
    """
    return CUSTOM_PREFIX + hashlib.sha1(f"api:{base_url}|{model}".encode()).hexdigest()[:12]


def secret_name(model_id: str) -> str:
    """API Key 的名称，与前端 lib/remote-asr.ts 的 remoteSecretKey 一致。"""
    return f"asr.{model_id}.apiKey"


def is_local_network(base_url: str) -> bool:
    """服务是否在本机或内网：不经过系统代理（代理通常访问不到内网；httpx 也不读取 Windows 的代理例外列表）。"""
    host = urlsplit(base_url).hostname or ""
    try:
        return ipaddress.ip_address(host).is_private  # 含 127.0.0.0/8 与 ::1
    except ValueError:
        return "." not in host or host.endswith((".local", ".lan"))  # localhost、内网计算机名
