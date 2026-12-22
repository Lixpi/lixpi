"""Operator-side mTLS relay to a single guest over KubeVirt's VSOCK service."""

import hashlib
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import selectors
import socket
import ssl
import subprocess
import threading
import time

from vm_driver import COMMAND, STATE, VMDriver, run_name


MAX_BYTES = 1024 * 1024
RUN_PATH = re.compile(r"/v1/runs/(run-[a-f0-9]{40})/(status|invoke|stop)\Z")
CERT_DIGEST = re.compile(r"[a-f0-9]{64}\Z")
RUN_FIELDS = {"tenantId", "workspaceId", "runtimeId", "epoch", "targetId", "identityGeneration"}
ACTION_FIELDS = {"status": set(), "invoke": {"operationId", "input", "idempotencyKey"}, "stop": {"graceMs"}}


def reject_duplicate_keys(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("Duplicate JSON key")
    return result


def reject_nonfinite(value):
    raise ValueError("Non-finite JSON number")


def decode(data):
    return json.loads(data.decode(), object_pairs_hook=reject_duplicate_keys, parse_constant=reject_nonfinite)


def encode(value):
    data = json.dumps(value, allow_nan=False, separators=(",", ":")).encode()
    if len(data) > MAX_BYTES:
        raise ValueError("Message exceeds relay limit")
    return data


def certificate_workspace(config, certificate, payload):
    if not certificate:
        raise ValueError("Client certificate is required")
    fingerprint = hashlib.sha256(certificate).hexdigest()
    scope = {key: payload[key] for key in ("tenantId", "workspaceId")}
    matches = [item for item in config["workspaces"]
               if any(isinstance(pin, str) and CERT_DIGEST.fullmatch(pin) and hmac.compare_digest(pin, fingerprint)
                      for pin in item["clientCertificateSha256"])]
    if len(matches) != 1 or matches[0]["scope"] != scope:
        raise ValueError("Client certificate is not registered for this workspace")
    return matches[0]


def virtctl_command(workspace, name):
    operator = workspace["virtctl"]
    vm = workspace["vm"]
    binary = Path(operator["path"])
    kubeconfig = Path(operator["kubeconfig"])
    if not binary.is_absolute() or not kubeconfig.is_absolute() or not CERT_DIGEST.fullmatch(operator["sha256"]):
        raise ValueError("A fixed virtctl binary and kubeconfig are required")
    hasher = hashlib.sha256()
    with binary.open("rb") as source:
        for block in iter(lambda: source.read(1024 * 1024), b""):
            hasher.update(block)
    if not hmac.compare_digest(hasher.hexdigest(), operator["sha256"]):
        raise RuntimeError("virtctl binary does not match its operator-approved digest")
    # The operator kubeconfig is scoped to the namespace and VSOCK subresource.
    # The API TLS connection protects this tunnel, so the guest's dedicated
    # VSOCK port speaks the framed JSON protocol directly.
    return [str(binary), "--kubeconfig=" + str(kubeconfig), "--server=" + vm["apiOrigin"],
            "--certificate-authority=" + vm["caFile"], "--insecure-skip-tls-verify=false",
            "port-forward", "vmi/" + name + "/" + vm["namespace"], "4317",
            "--stdio=true", "--vsock=true", "--vsock-tls=false"]


def exchange(command, message, timeout=8):
    """Forward one bounded JSON line without buffering arbitrary guest output."""
    request = encode(message) + b"\n"
    child = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                             stderr=subprocess.DEVNULL, cwd="/", env={"HOME": "/nonexistent", "PATH": "/usr/bin:/bin"})
    response = bytearray()
    try:
        deadline = time.monotonic() + timeout
        with selectors.DefaultSelector() as selector:
            os.set_blocking(child.stdin.fileno(), False)
            os.set_blocking(child.stdout.fileno(), False)
            selector.register(child.stdin, selectors.EVENT_WRITE)
            selector.register(child.stdout, selectors.EVENT_READ)
            offset = 0
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise RuntimeError("Guest request timed out")
                for key, _ in selector.select(remaining):
                    if key.fileobj is child.stdin:
                        offset += os.write(key.fd, request[offset:offset + 65536])
                        if offset == len(request):
                            # Keep the stream open until a response arrives.
                            selector.unregister(child.stdin)
                    else:
                        chunk = os.read(key.fd, 65536)
                        if not chunk:
                            raise RuntimeError("Guest connection closed before acknowledgment")
                        response.extend(chunk)
                        if len(response) > MAX_BYTES + 1:
                            raise RuntimeError("Guest response exceeds relay limit")
                        if b"\n" in response:
                            line, _, trailing = response.partition(b"\n")
                            if trailing or offset != len(request):
                                raise RuntimeError("Malformed guest response")
                            try:
                                return decode(line)
                            except (UnicodeError, ValueError) as error:
                                raise RuntimeError("Malformed guest response") from error
    except OSError as error:
        raise RuntimeError("Guest connection outcome is unknown") from error
    finally:
        child.kill()
        child.wait(timeout=2)
        child.stdin.close()
        child.stdout.close()


def forward(config, certificate, path, payload, driver_factory=VMDriver, exchange_guest=exchange):
    match = RUN_PATH.fullmatch(path)
    if not match or not isinstance(payload, dict):
        raise ValueError("Invalid guest route")
    expected_run, action = match.groups()
    if set(payload) != RUN_FIELDS | ACTION_FIELDS[action]:
        raise ValueError("Invalid guest payload")
    if action == "invoke" and (not isinstance(payload["operationId"], str) or not payload["operationId"]
                               or not isinstance(payload["idempotencyKey"], str) or not payload["idempotencyKey"]):
        raise ValueError("Invalid guest invocation")
    if action == "stop" and (type(payload["graceMs"]) is not int or payload["graceMs"] < 0):
        raise ValueError("Invalid guest cancellation")
    workspace = certificate_workspace(config, certificate, payload)
    principal = workspace["scope"]
    if expected_run != run_name(principal, payload) or workspace["vm"].get("vsock") is not True:
        raise ValueError("Guest route mismatch")
    driver = driver_factory(workspace["vm"], principal, payload)
    instance = driver.instance()
    marker = driver.command()
    if not instance or not marker:
        raise RuntimeError("Guest VM is unavailable")
    metadata = instance["metadata"]
    devices = instance["spec"]["domain"]["devices"]
    marker_annotations = marker["metadata"]["annotations"]
    uid = metadata.get("uid")
    if (not uid or metadata.get("deletionTimestamp") or instance.get("status", {}).get("phase") != "Running"
            or marker_annotations.get(STATE) != "launched"
            or metadata["annotations"].get(COMMAND) != marker_annotations.get(COMMAND)
            or devices.get("autoattachVSOCK") is not True or devices.get("autoattachPodInterface") is not False
            or devices.get("interfaces")):
        raise RuntimeError("Guest VM is not an eligible running instance")
    reply = exchange_guest(virtctl_command(workspace, expected_run), {"action": action, "payload": payload})
    current = driver.instance()
    if not current or current["metadata"].get("uid") != uid or current["metadata"].get("deletionTimestamp"):
        raise RuntimeError("Guest VM changed while awaiting the response")
    if not isinstance(reply, dict) or set(reply) != {"run", "result"} or reply["run"] != expected_run:
        raise RuntimeError("Guest response belongs to a different run")
    return reply


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, status, value):
        body = encode(value)
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        try:
            if (self.headers.get_content_type() != "application/json" or self.headers.get("Transfer-Encoding")
                    or len(self.headers.get_all("Content-Length", [])) != 1):
                raise ValueError("Invalid relay request")
            size = int(self.headers["Content-Length"])
            if not 0 < size <= MAX_BYTES:
                return self.reply(413, {"error": "invalid size"})
            body = self.rfile.read(size)
            if len(body) != size:
                raise ValueError("Incomplete relay request")
            config = decode((self.server.configuration / "relay.json").read_bytes())
            result = forward(config, self.connection.getpeercert(binary_form=True), self.path, decode(body))
            self.reply(200, result)
        except (ValueError, KeyError, TypeError, AttributeError, RecursionError):
            self.reply(403, {"error": "denied"})
        except (OSError, RuntimeError, subprocess.SubprocessError):
            self.reply(503, {"error": "unavailable"})


class RelayServer(ThreadingHTTPServer):
    def __init__(self, address, configuration, handler=Handler):
        self.configuration = configuration
        self.limit = threading.BoundedSemaphore(16)
        self.context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        self.context.minimum_version = ssl.TLSVersion.TLSv1_2
        self.context.load_cert_chain(configuration / "server.crt", configuration / "server.key")
        self.context.load_verify_locations(cafile=configuration / "broker-ca.crt")
        self.context.verify_mode = ssl.CERT_REQUIRED
        super().__init__(address, handler)

    def process_request(self, request, client_address):
        if not self.limit.acquire(blocking=False):
            self.shutdown_request(request)
            return
        super().process_request(request, client_address)

    def process_request_thread(self, request, client_address):
        try:
            request.settimeout(12)
            with self.context.wrap_socket(request, server_side=True) as tls:
                self.finish_request(tls, client_address)
        except (socket.timeout, OSError):
            pass
        finally:
            self.shutdown_request(request)
            self.limit.release()


if __name__ == "__main__":
    os.umask(0o077)
    with RelayServer(("", 8443), Path("/etc/lixpi-relay")) as server:
        server.serve_forever()
