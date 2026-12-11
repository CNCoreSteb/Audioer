"""测试用的假 llama-server：接受与真实程序相同的命令行参数，提供 /health 与 /v1/chat/completions。

环境变量：
    FAKE_LLAMA_FAIL=1       打印错误后以退出码 3 退出（模拟模型加载失败）
    FAKE_LLAMA_LOAD_SECONDS 启动后这么多秒内 /health 返回 503（模拟加载中）
    FAKE_LLAMA_RECORD       把每次请求体与命令行参数追加写入该文件（JSON Lines），供测试断言
    FAKE_LLAMA_NOISE=1      启动时打印几行“unused tensor”警告（真实程序加载带多 token 预测层的模型时会这样）
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("-m")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int)
    parser.add_argument("--api-key", default="")
    parser.add_argument("--alias", default="model")
    # 真实 llama-server 把选项后的下一个参数原样当作取值；argparse 却会把以 "-" 开头的取值当成选项而报错，
    # 随机生成的 Key（token_urlsafe 的字符集含 "-"）偶尔就以 "-" 开头，这里先合并成 "--api-key=<值>"
    argv = sys.argv[1:]
    if "--api-key" in argv[:-1]:
        i = argv.index("--api-key")
        argv[i : i + 2] = [f"--api-key={argv[i + 1]}"]
    args, _unknown = parser.parse_known_args(argv)

    if os.environ.get("FAKE_LLAMA_FAIL"):
        print("error: failed to load model '%s'" % args.m, flush=True)
        sys.exit(3)

    if os.environ.get("FAKE_LLAMA_NOISE"):
        print("I cmn init: llama threadpool init, n_threads = 16", flush=True)
        for i in range(8):
            print(f"W model has unused tensor blk.32.nextn.t{i}.weight (size = 16384 bytes) -- ignoring", flush=True)

    record = os.environ.get("FAKE_LLAMA_RECORD")
    ready_at = time.monotonic() + float(os.environ.get("FAKE_LLAMA_LOAD_SECONDS", "0"))

    def log_request(body: dict) -> None:
        if record:
            with open(record, "a", encoding="utf-8") as f:
                f.write(json.dumps({"argv": sys.argv[1:], "body": body}, ensure_ascii=False) + "\n")

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *a) -> None:  # 安静
            pass

        def _json(self, code: int, obj: dict) -> None:
            data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self) -> None:
            if self.path == "/health":
                if time.monotonic() < ready_at:
                    self._json(503, {"error": {"message": "Loading model"}})
                else:
                    self._json(200, {"status": "ok"})
            else:
                self._json(404, {})

        def do_POST(self) -> None:
            if self.headers.get("Authorization") != f"Bearer {args.api_key}":
                self._json(401, {"error": {"message": "Invalid API Key"}})
                return
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or b"{}")
            log_request(body)
            text = body["messages"][-1]["content"].splitlines()[-1]
            self._json(200, {"choices": [{"message": {"content": f"<{args.alias}>{text}"}}]})

    print(f"listening on http://{args.host}:{args.port}", flush=True)
    ThreadingHTTPServer((args.host, args.port), Handler).serve_forever()


if __name__ == "__main__":
    main()
