"""Trusted init service inside the dedicated, networkless workload VM only."""

import hashlib
import http.client
import hmac
import json
from pathlib import Path
import re
import socket
import subprocess
import sys

ROOT = Path("/run/lixpi-guest")
MAX_BODY = 1024 * 1024
IDENTITY = ("tenantId", "workspaceId", "runtimeId", "epoch", "targetId", "identityGeneration")


def run_id(command):
    raw = json.dumps([command[k] for k in IDENTITY], ensure_ascii=False, separators=(",", ":"))
    return "run-" + hashlib.sha256(raw.encode()).hexdigest()[:40]


def prepare_image(command, root):
    delivery = command["imageDelivery"]
    image = command["image"]["repository"] + "@" + command["image"]["digest"]
    if delivery["image"] != image:
        raise ValueError("Wrong image")
    if delivery["mode"] == "archive":
        disk = root / "LIXPIIMAGE"
        archive = disk / "image.oci.tar"
        if not disk.is_mount() or disk.is_symlink() or archive.is_symlink() or not archive.is_file():
            raise ValueError("Missing archive disk")
        with archive.open("rb") as stream:
            digest = hashlib.file_digest(stream, "sha256").hexdigest()
        if not hmac.compare_digest(digest, delivery["archiveSha256"]):
            raise ValueError("Wrong archive")
        subprocess.run(["skopeo", "copy", "--preserve-digests", "oci-archive:" + str(archive),
                        "containers-storage:" + image], timeout=300, check=True, capture_output=True)
    elif delivery["mode"] != "preloaded":
        raise ValueError("Unknown image delivery")
    info = json.loads(podman("image", "inspect", "--format", "{{json .RepoDigests}}", image))
    if image not in info:
        raise ValueError("Image is not pinned")


def launch_args(command, root):
    image = command["image"]["repository"] + "@" + command["image"]["digest"]
    if (not re.fullmatch(r"[a-z0-9][a-z0-9._/-]*(:[0-9]+)?[a-z0-9._/-]*@sha256:[0-9a-f]{64}", image)
            or command["network"] or command["secrets"] or not command["entryPoint"]):
        raise ValueError("Unsupported guest command")
    args = ["podman", "run", "--detach", "--name", run_id(command), "--pull=never",
            "--network=none", "--cap-drop=all", "--security-opt=no-new-privileges",
            "--read-only", "--pids-limit=256", "--log-driver=none"]
    gpu = command["resources"].get("gpu")
    if gpu:
        if type(gpu["count"]) is not int or not 1 <= gpu["count"] <= 64:
            raise ValueError("Invalid allocated devices")
        for index in range(gpu["count"]):
            args += ["--device", f"nvidia.com/gpu={index}"]
    for index, mount in enumerate(command["mounts"]):
        path = mount["path"]
        source = root / f"LIXPIVOL{index}"
        if (not re.fullmatch("/[a-zA-Z0-9._/-]+", path) or set(path[1:].split("/")) & {"", ".", ".."}
                or not source.is_mount() or source.is_symlink()):
            raise ValueError("Missing or invalid disk")
        access = "ro" if mount["access"] == "read-only" else "rw"
        args += ["--volume", f"{source}:{path}:{access},nosuid,nodev"]
    return args + ["--entrypoint", json.dumps(command["entryPoint"]), image]


def rpc_http(request):
    # This helper enters only the workload's network namespace. No application
    # executable, path, argument or environment is run by the control channel.
    connection = http.client.HTTPConnection("127.0.0.1", request["port"], timeout=request["timeout"])
    try:
        if request["method"] == "GET":
            connection.request("GET", request["path"])
        else:
            connection.request("POST", request["path"], json.dumps(request["input"]).encode(),
                               {"Content-Type": "application/json", "Idempotency-Key": request["key"]})
        response = connection.getresponse()
        if not 200 <= response.status < 300:
            raise RuntimeError("Guest endpoint unavailable")
        if request["method"] == "GET":
            return True
        body = response.read(MAX_BODY + 1)
        if len(body) > MAX_BODY or response.headers.get_content_type() != "application/json":
            raise RuntimeError("Guest response invalid")
        return json.loads(body)
    finally:
        connection.close()


def podman(*args):
    return subprocess.run(["podman", *args], timeout=15, capture_output=True, check=True).stdout


def in_namespace(pid, request):
    if type(pid) is not int or pid <= 1:
        raise RuntimeError("No active guest process")
    response = subprocess.run(["nsenter", "--target", str(pid), "--net", sys.executable, "-I", "-B",
                               str(Path(__file__).resolve()), "--http"],
                              input=json.dumps(request).encode(), capture_output=True, timeout=15, check=True)
    return json.loads(response.stdout)


def handle(command, message):
    payload = message["payload"]
    if any(command[k] != payload[k] for k in IDENTITY):
        raise ValueError("Different execution")
    name = run_id(command)
    action = message["action"]
    state = json.loads(podman("inspect", "--format", "{{json .State}}", name))
    if action == "stop":
        seconds = max(0, min(10, payload["graceMs"] // 1000))
        podman("stop", "--time", str(seconds), name)
        return {"state": "stopped"}
    if not state["Running"]:
        if action != "status":
            raise RuntimeError("Guest process ended")
        ok = command["lifecycle"] == "job" and state["Status"] == "exited" and state["ExitCode"] == 0
        return {"state": "succeeded" if ok else "failed", "outputs": []}
    if command["lifecycle"] == "job" and action == "status":
        return {"state": "running"}
    health = command["health"]
    if action == "status":
        try:
            in_namespace(state["Pid"], {"method": "GET", "port": health["port"], "path": health["path"],
                                       "timeout": min(10, health["timeoutMs"] / 1000)})
            return {"state": "ready"}
        except (OSError, ValueError, subprocess.SubprocessError):
            return {"state": "starting"}
    if action != "invoke" or not re.fullmatch("[a-zA-Z0-9._-]{1,128}", payload["operationId"]) or payload["operationId"] in (".", ".."):
        raise ValueError("Invalid guest operation")
    output = in_namespace(state["Pid"], {"method": "POST", "port": health["port"], "timeout": 10,
                          "path": "/operations/" + payload["operationId"], "input": payload["input"],
                          "key": payload["idempotencyKey"]})
    return {"outcome": "completed", "output": output}


def serve(command):
    if not (ROOT / "LIXPICMD").is_mount():
        raise RuntimeError("No dedicated command disk")
    with socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM) as listener:
        listener.bind((socket.VMADDR_CID_ANY, 4317))
        listener.listen(8)
        args = launch_args(command, ROOT)
        prepare_image(command, ROOT)
        subprocess.run(args, timeout=60, capture_output=True, check=True)
        while True:
            channel, (cid, _) = listener.accept()
            with channel:
                if cid != socket.VMADDR_CID_HOST:
                    continue
                channel.settimeout(15)
                try:
                    with channel.makefile("rb") as stream:
                        line = stream.readline(MAX_BODY + 1)
                    if len(line) > MAX_BODY or not line.endswith(b"\n"):
                        continue
                    result = handle(command, json.loads(line))
                    reply = json.dumps({"run": run_id(command), "result": result}, allow_nan=False).encode()
                    if len(reply) <= MAX_BODY:
                        channel.sendall(reply + b"\n")
                except (ValueError, KeyError, TypeError, RuntimeError, OSError, subprocess.SubprocessError):
                    continue


if __name__ == "__main__":
    if sys.argv[1:] == ["--http"]:
        print(json.dumps(rpc_http(json.load(sys.stdin)), allow_nan=False))
    else:
        serve(json.loads((ROOT / "LIXPICMD/command.json").read_bytes()))
