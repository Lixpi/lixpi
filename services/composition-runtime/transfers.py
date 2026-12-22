"""Copy exact, operator-inventoried files into separately authorized inboxes."""

import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import tempfile
import time



def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()


def describe(config, payload):
    sources = [s for s in config["sources"] if s["source"] == payload["source"]]
    if len(sources) != 1:
        raise ValueError("Unknown source")
    source = sources[0]
    subset = payload["subset"]
    if subset == {"kind": "whole"}:
        names = sorted(source["files"])
    elif subset["kind"] == "paths":
        names = sorted(subset["paths"])
    else:
        raise ValueError("Unknown subset")
    if not names or len(names) != len(set(names)) or len(names) > 256:
        raise ValueError("Invalid inventory")
    selected = {}
    for name in names:
        if not name or set(name.split("/")) & {"", ".", ".."} or "\\" in name:
            raise ValueError("Invalid relative path")
        item = source["files"][name]
        if (not re.fullmatch("[0-9a-f]{64}", item["sha256"])
                or type(item["bytes"]) is not int or item["bytes"] < 0):
            raise ValueError("Unverified metadata")
        selected[name] = item
    return (Path(source["root"]), selected, {
        "bytes": sum(item["bytes"] for item in selected.values()),
        "digest": hashlib.sha256(canonical(selected)).hexdigest(),
    })


def copy_file(root, stage, name, item, deadline):
    # Each component is opened relative to the checked directory, even if
    # another writer changes a path while a transfer is in progress.
    directory = os.open(root, os.O_DIRECTORY | os.O_NOFOLLOW)
    parts = name.split("/")
    try:
        for part in parts[:-1]:
            child = os.open(part, os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory)
            os.close(directory)
            directory = child
        fd = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    finally:
        os.close(directory)
    with os.fdopen(fd, "rb") as source:
        metadata = os.fstat(fd)
        if not stat.S_ISREG(metadata.st_mode) or metadata.st_size != item["bytes"]:
            raise ValueError("Invalid source")
        output = stage / name
        output.parent.mkdir(parents=True, exist_ok=True)
        digest = hashlib.sha256()
        copied = 0
        with output.open("xb") as sink:
            while block := source.read(1024 * 1024):
                copied += len(block)
                if copied > item["bytes"] or time.time_ns() // 1000000 >= deadline:
                    raise ValueError("Transfer scope exceeded")
                digest.update(block)
                sink.write(block)
            sink.flush()
            os.fsync(sink.fileno())
        if copied != item["bytes"] or digest.hexdigest() != item["sha256"]:
            raise ValueError("Source changed")


def handle(db, config, scope, method, payload, now, authorize):
    db.execute("CREATE TABLE IF NOT EXISTS transfers (id TEXT PRIMARY KEY, request TEXT, result TEXT, revoked INTEGER)")
    if method == "data/describe":
        return {**scope, **describe(config, payload)[2]}
    transfer = payload["transferId"]
    if not re.fullmatch("[a-zA-Z0-9:._-]{1,256}", transfer):
        raise ValueError("Invalid transfer")
    row = db.execute("SELECT * FROM transfers WHERE id=?", (transfer,)).fetchone()
    if method == "data/revoke":
        db.execute("INSERT INTO transfers VALUES (?,NULL,NULL,1) ON CONFLICT(id) DO UPDATE SET revoked=1", (transfer,))
        return None
    if row and row["revoked"]:
        raise ValueError("Revoked")
    if method == "data/observe":
        return {"state": "completed", **json.loads(row["result"])} if row else {"state": "absent"}
    if method != "data/move":
        raise ValueError("Invalid data operation")
    root, files, result = describe(config, payload)
    subject = {k: payload[k] for k in ("source", "subset", "destination", "destinationIdentity", "purpose")}
    subject.update(result)
    deadline = payload["accessExpiresAt"]
    if (result["bytes"] != payload["maximumBytes"] or result["digest"] != payload["digest"]
            or not payload["purpose"].strip() or deadline <= now):
        raise ValueError("Transfer changed")
    for action in ("data.export", "data.import"):
        grant = authorize(action, subject)
        deadline = min(deadline, grant["expiresAt"])
    routes = [item for item in config["inboxes"] if item["destination"] == payload["destination"]
              and item["identity"] == payload["destinationIdentity"]]
    if len(routes) != 1:
        raise ValueError("No matching authorized inbox")
    request = hashlib.sha256(canonical(subject)).hexdigest()
    if row:
        if row["request"] != request:
            raise ValueError("Transfer collision")
        return result
    if "remote" in routes[0]:
        import remote_inbox
        remote_inbox.send(routes[0]["remote"], scope, transfer, subject, files, root, deadline)
        db.execute("INSERT INTO transfers VALUES (?,?,?,0)", (transfer, request, canonical(result)))
        return result
    inbox = Path(routes[0]["root"])
    output = inbox / hashlib.sha256(transfer.encode()).hexdigest()
    recovering = output.exists()
    if recovering:
        # Recover a lost database acknowledgment only after verifying every byte.
        actual = sorted(p.relative_to(output).as_posix() for p in output.rglob("*") if not p.is_dir())
        if output.is_symlink() or actual != sorted(files):
            raise ValueError("Conflicting destination")
    stage = Path(tempfile.mkdtemp(prefix=".incoming-", dir=inbox))
    try:
        for name, item in files.items():
            copy_file(output if recovering else root, stage, name, item, deadline)
        if time.time_ns() // 1000000 >= deadline:
            raise ValueError("Expired")
        if not recovering:
            if output.exists():
                raise ValueError("Destination changed")
            os.rename(stage, output)
        db.execute("INSERT INTO transfers VALUES (?,?,?,0)", (transfer, request, canonical(result)))
        return result
    finally:
        if stage.exists():
            shutil.rmtree(stage)
