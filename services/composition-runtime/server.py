"""Private HTTPS endpoint for the Lixpi composition runtime client."""

import hmac
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import re
import socket
import ssl
import sys
import threading

from broker import dispatch
from notifications import monitor

MAX_BYTES = 1024 * 1024


def unique_object(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("Duplicate key")
    return result


def invalid_number(value):
    raise ValueError("Non-finite number")


def decode(data):
    return json.loads(data.decode("utf-8"), object_pairs_hook=unique_object, parse_constant=invalid_number)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        # Never copy request data, tokens, guest output or query strings to logs.
        pass

    def reply(self, status, value):
        body = json.dumps(value, allow_nan=False, separators=(",", ":")).encode()
        if len(body) > MAX_BYTES:
            status, body = 502, b'{"error":"unavailable"}'
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        try:
            root = self.server.configuration
            token = (root / "api.token").read_bytes().strip()
            auth = self.headers.get_all("Authorization", [])
            if (not re.fullmatch("/v1/[a-z-]+/[a-z-]+", self.path)
                    or self.headers.get_content_type() != "application/json"
                    or self.headers.get("Transfer-Encoding") or len(self.headers.get_all("Content-Length", [])) != 1):
                raise ValueError("Invalid request")
            size = int(self.headers["Content-Length"])
            if not 0 < size <= MAX_BYTES:
                return self.reply(413, {"error": "invalid size"})
            raw = self.rfile.read(size)
            if len(raw) != size:
                raise ValueError("Truncated request")
            if (len(token) < 32 or len(auth) != 1
                    or not hmac.compare_digest(auth[0].encode(), b"Bearer " + token)):
                return self.reply(403, {"error": "denied"})
            body = decode(raw)
            config = decode((root / "workspaces.json").read_bytes())
            result = dispatch(self.server.state, config, self.path[4:], body)
            self.reply(200, result)
        except (KeyError, TypeError, ValueError, AttributeError, RecursionError, OverflowError):
            self.reply(403, {"error": "denied"})
        except Exception as error:
            print("Runtime request unavailable", type(error).__name__, file=sys.stderr)
            self.reply(503, {"error": "unavailable"})


class RuntimeServer(ThreadingHTTPServer):
    def __init__(self, addr, configuration, state):
        self.configuration = configuration
        self.state = state
        self.limit = threading.BoundedSemaphore(24)
        self.context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        self.context.minimum_version = ssl.TLSVersion.TLSv1_2
        self.context.load_cert_chain(configuration / "server.crt", configuration / "server.key")
        super().__init__(addr, Handler)

    def process_request(self, request, client_address):
        if not self.limit.acquire(blocking=False):
            self.shutdown_request(request)
            return
        super().process_request(request, client_address)

    def process_request_thread(self, request, client_address):
        try:
            request.settimeout(20)
            with self.context.wrap_socket(request, server_side=True) as tls:
                self.finish_request(tls, client_address)
        except (socket.timeout, OSError):
            pass
        finally:
            self.shutdown_request(request)
            self.limit.release()


if __name__ == "__main__":
    os.umask(0o077)
    with RuntimeServer(("", 8443), Path("/etc/lixpi"), Path("/state")) as server:
        stop = threading.Event()
        load = lambda: decode((server.configuration / "workspaces.json").read_bytes())
        worker = threading.Thread(target=monitor, args=(server.state, load, stop), daemon=True)
        worker.start()
        try:
            server.serve_forever()
        finally:
            stop.set()
            worker.join(timeout=15)
