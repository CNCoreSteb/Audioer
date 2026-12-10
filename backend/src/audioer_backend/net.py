"""网络相关的进程级设置与本机访问限制。"""

from __future__ import annotations

import ipaddress

from starlette.responses import PlainTextResponse
from starlette.types import ASGIApp, Receive, Scope, Send

_injected = False


def use_system_certificates() -> None:
    """让 Python 的 HTTPS 校验使用操作系统证书库（Windows 证书存储）而非 certifi。

    用户网络中常有代理软件或安全软件做 HTTPS 检查，其根证书只导入了系统证书库；
    不这样处理会出现 ``CERTIFICATE_VERIFY_FAILED: self-signed certificate in certificate chain``。
    这仍然是完整的证书校验，只是信任来源与浏览器、curl 一致。
    每个进程调用一次即可（下载子进程也需要单独调用）。
    """
    global _injected
    if _injected:
        return
    try:
        import truststore

        truststore.inject_into_ssl()
        _injected = True
    except Exception:  # noqa: BLE001 - 失败时退回默认证书库
        pass


# ---------------------------------------------------------------- 仅限本机访问


def is_loopback(host: str | None) -> bool:
    """host 是否为回环地址（127.0.0.0/8、::1、IPv4 映射的 ::ffff:127.x、localhost）。"""
    if not host:
        return False
    if host.lower() == "localhost":
        return True
    try:
        ip = ipaddress.ip_address(host.strip("[]"))
    except ValueError:
        return False
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    return ip.is_loopback


class LocalOnlyMiddleware:
    """拒绝来自非本机地址的 HTTP 请求（403）与 WebSocket 握手。

    后端暂无鉴权，必须只对本机开放。监听地址已强制为回环地址，这里再按连接来源校验一次，
    防止经端口转发、代理等方式被外部访问。
    """

    def __init__(self, app: ASGIApp, extra_allowed: frozenset[str] = frozenset()) -> None:
        self.app = app
        # 额外放行的来源（仅测试使用：TestClient 的来源为 "testclient"）
        self.extra_allowed = extra_allowed

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] in ("http", "websocket"):
            client = scope.get("client")
            host = client[0] if client else None
            if not (is_loopback(host) or host in self.extra_allowed):
                if scope["type"] == "http":
                    await PlainTextResponse("仅允许本机访问", status_code=403)(scope, receive, send)
                else:
                    # 在 accept 之前关闭即拒绝握手（客户端收到 403）
                    await send({"type": "websocket.close", "code": 1008, "reason": "local access only"})
                return
        await self.app(scope, receive, send)
