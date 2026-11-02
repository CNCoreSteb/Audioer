"""网络相关的进程级设置。"""

from __future__ import annotations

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
