"""网络相关的进程级设置与本机访问限制。"""

from __future__ import annotations

import hmac
import ipaddress
import secrets
from pathlib import Path

from starlette.datastructures import Headers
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


# ---------------------------------------------------------------- 网页访问限制（令牌）

# HTTP 请求携带令牌的请求头
TOKEN_HEADER = "x-audioer-token"
# 浏览器的 WebSocket 不能自定义请求头：客户端把 [WS_PROTOCOL, 令牌] 作为子协议列表传入，服务端选用 WS_PROTOCOL。
# 不放在地址里，避免令牌出现在访问日志中
WS_PROTOCOL = "audioer"
# 手动启动后端（没有 AUDIOER_TOKEN）时令牌写入数据目录的这个文件，桌面应用复用该后端时读取
TOKEN_FILE = ".audioer-token"
# 手动启动时额外放行的网页来源：浏览器中调试界面（pnpm dev:web）
DEV_ORIGINS = frozenset({"http://localhost:5199", "http://127.0.0.1:5199"})


def prepare_token(data_dir: Path, token: str) -> str:
    """返回本次运行使用的令牌：由 Electron 启动时用它给出的；手动启动时随机生成并写入数据目录。"""
    file = data_dir / TOKEN_FILE
    if token:
        file.unlink(missing_ok=True)  # 之前手动启动时留下的，已失效
        return token
    token = secrets.token_hex(24)
    file.write_text(token, encoding="utf-8")
    return token


def _host_name(host: str) -> str:
    """Host 请求头去掉端口：127.0.0.1:8765 -> 127.0.0.1，[::1]:8765 -> ::1。"""
    if host.startswith("["):
        return host[1:].partition("]")[0]
    return host.rpartition(":")[0] if ":" in host else host


class LocalOnlyMiddleware:
    """访问限制，不满足的 HTTP 请求返回 403、WebSocket 拒绝握手：

    1. 连接来源必须是本机。监听地址已强制为回环地址，这里再校验一次，防止经端口转发、代理等方式被外部访问。
    2. Host 必须是本机地址，防止恶意网站把自己的域名解析到 127.0.0.1（DNS 重绑定）后以同源身份访问。
    3. 网页发来的请求（带 Origin）必须携带令牌。用户浏览器里打开的任何网站都能向 127.0.0.1 发请求，来源地址同样是
       本机，没有这一条就能读走字幕、借已保存的 API Key 调用任意服务器。不能靠 Origin 白名单放行打包后的界面：
       file:// 页面的 Origin 是 null，恶意网页用沙箱 iframe 也能发出 null。
    不带 Origin 的请求来自本机程序（主进程、脚本），不受第 3 条限制。
    """

    def __init__(
        self,
        app: ASGIApp,
        extra_allowed: frozenset[str] = frozenset(),
        token: str = "",
        allowed_origins: frozenset[str] = frozenset(),
    ) -> None:
        self.app = app
        # 额外放行的来源（仅测试使用：TestClient 的来源为 "testclient"）
        self.extra_allowed = extra_allowed
        self.token = token  # 为空时不接受任何网页请求（allowed_origins 除外）
        self.allowed_origins = allowed_origins

    def _token_ok(self, scope: Scope, headers: Headers) -> bool:
        offered = [headers.get(TOKEN_HEADER, "")] if scope["type"] == "http" else scope.get("subprotocols", [])
        return bool(self.token) and any(hmac.compare_digest(o.encode(), self.token.encode()) for o in offered)

    def _denied(self, scope: Scope) -> str | None:
        """不允许访问时返回原因。"""
        client = scope.get("client")
        host = client[0] if client else None
        if host in self.extra_allowed:
            pass
        elif not is_loopback(host):
            return "仅允许本机访问"
        headers = Headers(scope=scope)
        if host not in self.extra_allowed and not is_loopback(_host_name(headers.get("host", ""))):
            return "仅允许以本机地址访问"
        origin = headers.get("origin")
        if origin is None or origin in self.allowed_origins:
            return None
        # 预检请求不能携带自定义请求头，也不会执行任何操作：交给 CORS 中间件应答，真正的请求仍要带令牌
        if scope["type"] == "http" and scope["method"] == "OPTIONS":
            return None
        return None if self._token_ok(scope, headers) else "缺少访问令牌"

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] in ("http", "websocket"):
            reason = self._denied(scope)
            if reason is not None:
                if scope["type"] == "http":
                    await PlainTextResponse(reason, status_code=403)(scope, receive, send)
                else:
                    # 在 accept 之前关闭即拒绝握手（客户端收到 403）
                    await send({"type": "websocket.close", "code": 1008, "reason": "local access only"})
                return
        await self.app(scope, receive, send)
