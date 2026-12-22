"""Private, mutually authenticated transfer to a preauthorized destination."""

import hashlib
import http.client
import os
from pathlib import Path
import re
import shutil
import ssl
import tempfile
import time
from urllib.parse import urlsplit

from relay import Handler, RelayServer, certificate_workspace, decode, MAX_BYTES
from transfers import canonical, copy_file, describe
import transport


def require(value):
    if not value:
        raise ValueError("Transfer unavailable")


def now():
    return time.time_ns() // 1000000


def authorize(settings, certificate, message):
    scope = message["scope"]
    workspace = certificate_workspace(settings, certificate, scope)
    require(workspace["scope"] == scope and re.fullmatch("[a-f0-9]{64}", message["transferId"]))
    subject = message["subject"]
    grants = [item for item in workspace["imports"] if item["subject"] == subject]
    require(len(grants) == 1)
    deadline = min(grants[0]["expiresAt"], message["deadline"])
    require(type(deadline) is int and deadline > now() and subject["purpose"].strip())
    root = Path(workspace["root"])
    files = message["files"]
    _, selected, result = describe({"sources": [{"root": str(root), "source": subject["source"], "files": files}]}, subject)
    require(selected == files and result == {key: subject[key] for key in result})
    require(all(set(item) == {"bytes", "sha256"} for item in files.values()))
    require(root.is_absolute() and not root.is_symlink() and root.is_dir())
    identity = hashlib.sha256(canonical([scope, message["transferId"], subject])).hexdigest()
    return root, deadline, identity


def receive(load, certificate, message, source):
    root, deadline, identity = authorize(load(), certificate, message)
    destination = root / message["transferId"]
    temporary = Path(tempfile.mkdtemp(prefix=".incoming-", dir=root))
    try:
        data = temporary / "data"
        data.mkdir()
        for name, item in sorted(message["files"].items()):
            target = data / name
            target.parent.mkdir(parents=True, exist_ok=True)
            remaining = item["bytes"]
            digest = hashlib.sha256()
            with target.open("xb") as output:
                while remaining:
                    require(now() < deadline)
                    part = source.read(min(1024 * 1024, remaining))
                    require(part and len(part) <= remaining)
                    digest.update(part)
                    output.write(part)
                    remaining -= len(part)
                output.flush()
                os.fsync(output.fileno())
            require(item["sha256"] == digest.hexdigest())
        with (temporary / "receipt").open("x") as receipt:
            receipt.write(identity)
            receipt.flush()
            os.fsync(receipt.fileno())
        # An operator can revoke the exact import while bytes are in flight.
        require(now() < deadline and authorize(load(), certificate, message)[0] == root)
        if os.path.lexists(destination):
            require(destination.is_dir() and not destination.is_symlink())
            receipt = destination / "receipt"
            require(not receipt.is_symlink() and receipt.read_text() == identity)
            # Recheck a replay after a lost reply against the delivered data.
            with tempfile.TemporaryDirectory(dir=root) as check:
                for name, item in message["files"].items():
                    copy_file(destination / "data", Path(check), name, item, deadline)
        else:
            temporary.rename(destination)
            fd = os.open(root, os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        return {"delivered": identity}
    finally:
        if temporary.exists():
            shutil.rmtree(temporary)


def send(remote, scope, transfer, subject, files, root, deadline):
    message = {"scope": scope, "transferId": transfer, "deadline": deadline, "subject": subject, "files": files}
    header = canonical(message) + b"\n"
    require(len(header) <= MAX_BYTES and now() < deadline)
    require(remote["caFile"] and remote["certFile"] and remote["keyFile"])
    identity = hashlib.sha256(canonical([scope, transfer, subject])).hexdigest()
    approval = transport.request(remote, "POST", "/v1/inbox/authorize", message, identity)
    require(approval == {"authorized": identity})
    # Hash before sending, so a changed source never crosses the boundary.
    with tempfile.TemporaryDirectory(dir=remote["scratch"]) as scratch:
        for name, item in files.items():
            copy_file(root, Path(scratch), name, item, deadline)
        context = ssl.create_default_context(cafile=remote["caFile"])
        context.load_cert_chain(remote["certFile"], remote["keyFile"])
        url = urlsplit(remote["origin"])
        require(now() < deadline and url.scheme == "https" and url.hostname and not url.path)
        connection = http.client.HTTPSConnection(url.hostname, url.port, context=context, timeout=12)
        try:
            connection.putrequest("POST", "/v1/inbox/accept")
            connection.putheader("Content-Type", "application/octet-stream")
            connection.putheader("Content-Length", str(len(header) + subject["bytes"]))
            connection.endheaders()
            connection.send(header)
            for name in sorted(files):
                with (Path(scratch) / name).open("rb") as handle:
                    while block := handle.read(1024 * 1024):
                        require(now() < deadline)
                        connection.send(block)
            response = connection.getresponse()
            require(response.status == 200 and decode(response.read(512)) == {"delivered": identity})
        finally:
            connection.close()


class Inbox(Handler):
    def do_POST(self):
        def load():
            return decode((self.server.configuration / "inbox.json").read_bytes())

        try:
            require(not self.headers.get("Transfer-Encoding") and len(self.headers.get_all("Content-Length", [])) == 1)
            length = int(self.headers["Content-Length"])
            certificate = self.connection.getpeercert(binary_form=True)
            if self.path == "/v1/inbox/authorize":
                require(0 < length <= MAX_BYTES and self.headers.get_content_type() == "application/json")
                message = decode(self.rfile.read(length))
                _, _, identity = authorize(load(), certificate, message)
                return self.reply(200, {"authorized": identity})
            require(self.path == "/v1/inbox/accept" and self.headers.get_content_type() == "application/octet-stream")
            header = self.rfile.readline(MAX_BYTES + 1)
            require(len(header) <= MAX_BYTES and header.endswith(b"\n"))
            message = decode(header)
            require(length == len(header) + message["subject"]["bytes"])
            self.reply(200, receive(load, certificate, message, self.rfile))
        except (KeyError, TypeError, ValueError, AttributeError, RecursionError):
            self.reply(403, {"error": "denied"})
        except OSError:
            self.reply(503, {"error": "unavailable"})


if __name__ == "__main__":
    os.umask(0o077)
    with RelayServer(("", 8443), Path("/etc/lixpi-inbox"), Inbox) as server:
        server.serve_forever()
