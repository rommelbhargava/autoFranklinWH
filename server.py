"""Python LAN entrypoint on 0.0.0.0:8787 that forwards to the local Node backend on 127.0.0.1:8788."""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import os
import signal
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request

LISTEN_HOST = "0.0.0.0"
LISTEN_PORT = 8787
BACKEND_PORT = 8788
BACKEND_URL = f"http://127.0.0.1:{BACKEND_PORT}"


def get_lan_urls(port: int) -> list[str]:
    urls = [f"http://localhost:{port}"]
    try:
        hostname = socket.gethostname()
        for info in socket.getaddrinfo(hostname, None, socket.AF_INET):
            ip = info[4][0]
            if not ip.startswith("127.") and f"http://{ip}:{port}" not in urls:
                urls.append(f"http://{ip}:{port}")
    except OSError:
        pass
    return urls


class ProxyHandler(BaseHTTPRequestHandler):
    def _forward(self) -> None:
        length = int(self.headers.get("Content-Length", "0") or 0)
        body = self.rfile.read(length) if length > 0 else None
        headers = {}
        if "Content-Type" in self.headers:
            headers["Content-Type"] = self.headers["Content-Type"]
        if "Host" in self.headers:
            headers["Host"] = self.headers["Host"]

        req = urllib.request.Request(
            f"{BACKEND_URL}{self.path}",
            data=body,
            headers=headers,
            method=self.command,
        )
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                data = resp.read()
                self.send_response(resp.status)
                for k, v in resp.getheaders():
                    if k.lower() not in ("transfer-encoding", "connection", "content-length"):
                        self.send_header(k, v)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
        except urllib.error.HTTPError as err:
            data = err.read()
            self.send_response(err.code)
            self.send_header("Content-Type", err.headers.get("Content-Type", "application/json"))
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        except Exception as err:
            msg = f"Backend unavailable: {err}".encode("utf-8")
            self.send_response(502)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Content-Length", str(len(msg)))
            self.end_headers()
            self.wfile.write(msg)

    def do_GET(self) -> None:
        self._forward()

    def do_POST(self) -> None:
        self._forward()

    def log_message(self, fmt: str, *args) -> None:
        pass


def wait_for_backend(timeout_s: float = 10.0) -> None:
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"{BACKEND_URL}/api/status", timeout=1):
                return
        except Exception:
            time.sleep(0.25)


def main() -> None:
    root_dir = os.path.dirname(os.path.abspath(__file__))
    env = os.environ.copy()
    env["PORT"] = str(BACKEND_PORT)
    env["HOST"] = "127.0.0.1"

    node_proc = subprocess.Popen(
        ["node", "src/server.js"],
        cwd=root_dir,
        env=env,
    )

    def cleanup(*_args) -> None:
        if node_proc.poll() is None:
            node_proc.terminate()
        sys.exit(0)

    signal.signal(signal.SIGINT, cleanup)
    signal.signal(signal.SIGTERM, cleanup)

    try:
        wait_for_backend()
        server = ThreadingHTTPServer((LISTEN_HOST, LISTEN_PORT), ProxyHandler)
        print("\nFranklinWH Python LAN Server is running!")
        for url in get_lan_urls(LISTEN_PORT):
            print(f"  -> {url}")
        print("")
        server.serve_forever()
    finally:
        if node_proc.poll() is None:
            node_proc.terminate()


if __name__ == "__main__":
    main()
