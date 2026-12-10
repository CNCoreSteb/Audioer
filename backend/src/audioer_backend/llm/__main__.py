"""命令行安装 llama.cpp 推理程序（生成预装目录：放到 Audioer.exe 旁的 llama.cpp/ 即可离线使用，测试脚本 smoke-llm --llama-dir 也用它）：

    python -m audioer_backend.llm install <目标目录> [--github-proxy <代理前缀>]

--github-proxy 经 GitHub 加速代理下载（如 https://gh-proxy.com/），内容仍校验 SHA-256。
安装成功退出码为 0；失败打印原因并以 1 退出。
"""

from __future__ import annotations

import sys
from pathlib import Path

from ..net import use_system_certificates
from .runtime import LLAMA_CPP_BUILD, install_to


def main(argv: list[str]) -> int:
    proxy: str | None = None
    if "--github-proxy" in argv:
        i = argv.index("--github-proxy")
        if i + 1 >= len(argv):
            print("--github-proxy 需要一个代理前缀", file=sys.stderr)
            return 2
        proxy = argv[i + 1]
        argv = argv[:i] + argv[i + 2 :]
    if len(argv) != 2 or argv[0] != "install":
        print("usage: python -m audioer_backend.llm install <target-dir> [--github-proxy <prefix>]", file=sys.stderr)
        return 2
    target = Path(argv[1]).resolve()
    use_system_certificates()  # 与后端一致：兼容做 HTTPS 检查的代理 / 安全软件
    via = f"（经代理 {proxy}）" if proxy else ""
    print(f"[audioer] 安装 llama.cpp {LLAMA_CPP_BUILD} 到 {target}{via}", flush=True)
    try:
        install_to(
            target,
            lambda done, total: print(f"[progress] llama.cpp {done >> 20}/{total >> 20} MB", flush=True),
            github_proxy=proxy,
        )
    except Exception as exc:  # noqa: BLE001 - 命令行入口：任何失败都报告原因并以非 0 退出
        print(f"[audioer] llama.cpp 安装失败：{exc}", flush=True)
        return 1
    print("[audioer] llama.cpp 已安装", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
