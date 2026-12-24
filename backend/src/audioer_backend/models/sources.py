"""模型下载源：HuggingFace 官方、hf-mirror（HuggingFace 的国内镜像，接口相同）与魔搭 ModelScope（接口不同）。

每个源只需提供两件事：列出仓库文件（路径与大小，用于计算总进度与校验）、给出单个文件的下载地址
（会重定向到 CDN，且必须支持 Range：多线程分段下载依赖它）。
魔搭上没有的模型（目录中 modelscope_repo 为 None）自动改用 hf-mirror。
"""

from __future__ import annotations

from pathlib import PureWindowsPath
from urllib.parse import quote

import httpx

from .catalog import CatalogEntry
from .downloader import resolve_url

# 可选的下载源（前端设置“下载源”解析后传入的 id，见 app/src/shared/download.ts）
SOURCES = ("huggingface", "hf-mirror", "modelscope")

HF_ENDPOINTS = {
    "huggingface": "https://huggingface.co",
    "hf-mirror": "https://hf-mirror.com",
}
# 魔搭的接口地址（测试中替换为本地假服务）
MODELSCOPE_ENDPOINTS = {"modelscope": "https://www.modelscope.cn"}
# 魔搭缺少某个模型时改用的源
MODELSCOPE_FALLBACK = "hf-mirror"


def resolve_source(entry: CatalogEntry, source: str) -> tuple[str, str]:
    """该条目实际使用的（下载源, 仓库名）：选了魔搭但魔搭上没有该模型时退回 hf-mirror。"""
    if source in MODELSCOPE_ENDPOINTS:
        if entry.modelscope_repo:
            return source, entry.modelscope_repo
        return MODELSCOPE_FALLBACK, entry.repo
    return source, entry.repo


def source_for_host(host: str, source: str) -> str:
    """用户自己指定的仓库实际使用的下载源：给出魔搭网址的总是从魔搭下载；其余是 Hugging Face 上的仓库
    （魔搭上的同名仓库未必是同一个模型），选了魔搭时改用 hf-mirror。"""
    on_modelscope = source in MODELSCOPE_ENDPOINTS
    if host == "modelscope":
        return source if on_modelscope else "modelscope"
    return MODELSCOPE_FALLBACK if on_modelscope else source


def is_known(source: str) -> bool:
    return source in HF_ENDPOINTS or source in MODELSCOPE_ENDPOINTS


def _checked(path: str) -> str:
    """校验下载源返回的文件路径：只允许仓库内的相对路径，防止恶意或被劫持的镜像把文件写到模型目录之外。"""
    # PureWindowsPath 同时识别 / 与 \\ 分隔；":" 还可用于盘符与 NTFS 备用数据流
    p = PureWindowsPath(path)
    if not p.parts or p.anchor or ".." in p.parts or ":" in path:
        raise RuntimeError(f"下载源返回了不安全的文件路径：{path!r}，请更换下载源")
    return path


async def list_files(client: httpx.AsyncClient, source: str, repo: str) -> list[tuple[str, int]]:
    """仓库中的文件（路径, 字节数）；大小未知时为 -1。"""
    if source in MODELSCOPE_ENDPOINTS:
        resp = await client.get(
            f"{MODELSCOPE_ENDPOINTS[source]}/api/v1/models/{repo}/repo/files",
            params={"Recursive": "true", "Revision": "master"},
        )
        resp.raise_for_status()
        data = resp.json()
        if data.get("Success") is False:
            raise RuntimeError(f"魔搭返回错误：{data.get('Message') or data.get('Code')}")
        files = (data.get("Data") or {}).get("Files") or []
        # Type 为 tree 的是目录；Recursive 已展开子目录中的文件
        return [(_checked(f["Path"]), int(f["Size"]) if f.get("Size") is not None else -1) for f in files if f.get("Type") == "blob"]

    resp = await client.get(f"{HF_ENDPOINTS[source]}/api/models/{repo}", params={"blobs": "true"})
    resp.raise_for_status()
    return [
        (_checked(s["rfilename"]), int(s["size"]) if s.get("size") is not None else -1)
        for s in resp.json().get("siblings", [])
    ]


async def fetch_json(client: httpx.AsyncClient, source: str, repo: str, path: str) -> object:
    """读取仓库中的一个小 JSON 文件（如 config.json）；内容不是 JSON 时抛出 ValueError。"""
    resp = await client.get(file_url(source, repo, path))
    resp.raise_for_status()
    return resp.json()


def file_url(source: str, repo: str, path: str) -> str:
    """单个文件的下载地址。"""
    if source in MODELSCOPE_ENDPOINTS:
        return f"{MODELSCOPE_ENDPOINTS[source]}/models/{repo}/resolve/master/{quote(path)}"
    return resolve_url(HF_ENDPOINTS[source], repo, path)


def page_urls(entry: CatalogEntry) -> dict[str, str | None]:
    """手动下载时可打开的仓库页面：HuggingFace、hf-mirror，以及魔搭（有该模型时）。"""
    return {
        "pageUrl": f"https://huggingface.co/{entry.repo}/tree/main",
        "mirrorUrl": f"https://hf-mirror.com/{entry.repo}/tree/main",
        "modelscopeUrl": f"https://www.modelscope.cn/models/{entry.modelscope_repo}/files" if entry.modelscope_repo else None,
    }
