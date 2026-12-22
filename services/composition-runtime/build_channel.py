"""Stream one isolated build result over a dedicated host/guest VSOCK tunnel."""

import json
import os
from pathlib import Path
import re
import selectors
import socket
import stat
import subprocess
import tarfile
import time

import build_guest


JOB_ROOT = Path("/etc/lixpi-build-guest")
SOURCE_ROOT = Path("/mnt/LIXPISRC")
WORK_ROOT = Path("/var/lib/lixpi-build-guest/run")
BUILDKIT_SOCKET = "/run/buildkit/buildkitd.sock"
PORT = 4317
TICKET = re.compile(r"[a-f0-9]{64}\Z")
CHUNK = 64 * 1024


def require(condition):
    if not condition:
        raise ValueError("Invalid build channel message")


def unique_object(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs))
    return result


def encode(value):
    data = json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False).encode()
    require(len(data) <= build_guest.MAX_METADATA)
    return data


def decode(data):
    value = json.loads(data, object_pairs_hook=unique_object)
    encode(value)
    return value


def response_header(ticket_id, result):
    if result is None:
        return {"ticketId": ticket_id, "state": "failed"}
    return {"ticketId": ticket_id, "state": "built", "result": result,
            "archiveBytes": result["provenance"]["archiveBytes"]}


def send_result(channel, ticket_id, result, work):
    channel.settimeout(30)
    with channel.makefile("rb") as reader:
        request = reader.readline(256)
    require(request.endswith(b"\n") and decode(request) == {"action": "result", "ticketId": ticket_id})
    header = response_header(ticket_id, result)
    channel.sendall(encode(header) + b"\n")
    if result is not None:
        image = work / "image.tar"
        build_guest.no_symlinks(image, stat.S_ISREG)
        require(image.stat().st_size == header["archiveBytes"])
        with image.open("rb") as handle:
            for block in iter(lambda: handle.read(CHUNK), b""):
                channel.sendall(block)
    channel.shutdown(socket.SHUT_WR)


def serve(job, work=WORK_ROOT):
    """The provisioned root service is single-use. Retries only read its result."""
    provisioning = job["provisioning"]
    ticket_id = provisioning["ticketId"]
    require(TICKET.fullmatch(ticket_id))
    require(provisioning["bareRepository"] == str(SOURCE_ROOT / "repository.git"))
    require(provisioning["buildkitSocket"] == BUILDKIT_SOCKET)
    require(JOB_ROOT.is_mount() and SOURCE_ROOT.is_mount())
    result = None
    try:
        result = build_guest.build(job["request"], provisioning, work)
    except (ValueError, KeyError, TypeError, RuntimeError, OSError, subprocess.SubprocessError, tarfile.TarError):
        # No build output or log is returned on failure. A process crash is
        # indistinguishable from a failed build and is handled by the host timeout.
        pass
    with socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM) as listener:
        listener.bind((socket.VMADDR_CID_ANY, PORT))
        listener.listen(4)
        while True:
            channel, address = listener.accept()
            with channel:
                if address[0] != socket.VMADDR_CID_HOST:
                    continue
                try:
                    send_result(channel, ticket_id, result, work)
                except (ValueError, KeyError, TypeError, RuntimeError, OSError):
                    continue


def fetch(command, ticket_id, destination, maximum, timeout):
    """Receive at most one verified-length archive into private host staging.

    Application-provided bytes never become a host command or path. The
    caller must verify the completed OCI layout before publishing the result.
    """
    require(TICKET.fullmatch(ticket_id) and type(maximum) is int and maximum > 0 and timeout > 0)
    child = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                             cwd="/", env={"HOME": "/nonexistent", "PATH": "/usr/bin:/bin"})
    output = None
    try:
        request = encode({"action": "result", "ticketId": ticket_id}) + b"\n"
        child.stdin.write(request)
        child.stdin.flush()
        os.set_blocking(child.stdout.fileno(), False)
        header_buffer = bytearray()
        header = None
        size = 0
        deadline = time.monotonic() + timeout
        with selectors.DefaultSelector() as selector:
            selector.register(child.stdout, selectors.EVENT_READ)
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise RuntimeError("Build result transfer exceeded its deadline")
                if not selector.select(remaining):
                    raise RuntimeError("Build result transfer exceeded its deadline")
                data = os.read(child.stdout.fileno(), CHUNK)
                if not data:
                    break
                if header is None:
                    header_buffer.extend(data)
                    line, separator, data = header_buffer.partition(b"\n")
                    if not separator:
                        require(len(header_buffer) <= build_guest.MAX_METADATA)
                        continue
                    require(len(line) <= build_guest.MAX_METADATA)
                    header = decode(line)
                    require(header.get("ticketId") == ticket_id)
                    if header.get("state") == "built":
                        require(set(header) == {"ticketId", "state", "result", "archiveBytes"})
                        expected = header["archiveBytes"]
                        require(type(expected) is int and 0 < expected <= maximum)
                        require(header["result"]["provenance"]["archiveBytes"] == expected)
                        output = (destination / "image.tar").open("xb")
                    else:
                        require(header == {"ticketId": ticket_id, "state": "failed"})
                        expected = 0
                size += len(data)
                require(size <= expected)
                if data:
                    require(output is not None)
                    output.write(data)
        if header is None:
            raise RuntimeError("No build result is available yet")
        require(size == expected)
        if output is not None:
            output.flush()
            os.fsync(output.fileno())
            with (destination / "result.json").open("xb") as handle:
                handle.write(encode(header["result"]))
                handle.flush()
                os.fsync(handle.fileno())
        return header["state"]
    except OSError as error:
        raise RuntimeError("Build result transfer is unavailable") from error
    finally:
        if output is not None:
            output.close()
        child.kill()
        child.wait(timeout=2)
        child.stdin.close()
        child.stdout.close()


def main():
    job_file = JOB_ROOT / "job.json"
    build_guest.no_symlinks(job_file, stat.S_ISREG)
    metadata = job_file.stat()
    require(metadata.st_uid == 0 and not metadata.st_mode & 0o022 and metadata.st_size <= build_guest.MAX_METADATA)
    job = decode(job_file.read_bytes())
    serve(job)


if __name__ == "__main__":
    main()
