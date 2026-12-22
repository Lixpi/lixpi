"""Scoped file interface between the runtime broker and trusted VM provisioner."""

import hashlib
import json
import os
import re
import shutil
import stat
import tempfile
from pathlib import Path

import build_guest


def canonical(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode()


def fingerprint(value):
    return hashlib.sha256(canonical(value)).hexdigest()


def require(condition):
    if not condition:
        raise ValueError("Build queue data does not match its immutable ticket")


def unique_object(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs))
    return result


def read_json(path, maximum=build_guest.MAX_METADATA):
    with open_regular(path, maximum) as handle:
        data = handle.read(maximum + 1)
    require(len(data) <= maximum)
    result = json.loads(data, object_pairs_hook=unique_object)
    canonical(result)  # Reject non-finite JSON numbers.
    return result


def open_regular(path, maximum):
    # Open every path component relative to an already-open directory so a
    # substituted symlink cannot move the read outside the operator's queue.
    require(path.is_absolute() and ".." not in path.parts)
    directory = os.open(path.anchor, os.O_RDONLY | os.O_DIRECTORY)
    try:
        for component in path.parts[1:-1]:
            child = os.open(component, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory)
            os.close(directory)
            directory = child
        descriptor = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        try:
            metadata = os.fstat(descriptor)
            require(stat.S_ISREG(metadata.st_mode) and metadata.st_nlink == 1 and metadata.st_size <= maximum)
            return os.fdopen(descriptor, "rb")
        except Exception:
            os.close(descriptor)
            raise
    finally:
        os.close(directory)


def fixed_directory(root, *parts):
    require(root.is_absolute())
    build_guest.no_symlinks(root, stat.S_ISDIR)
    for component in parts:
        require(re.fullmatch(r"[a-f0-9]{64}", component))
        root /= component
        root.mkdir(mode=0o750, exist_ok=True)
        build_guest.no_symlinks(root, stat.S_ISDIR)
    return root


def publish_ticket(path, ticket):
    # A provisioner will only observe the final name after the complete
    # immutable JSON has been written and synced. Concurrent retries cannot
    # replace an already-published request.
    if not os.path.lexists(path):
        with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".ticket-", delete=False) as handle:
            temporary = Path(handle.name)
            handle.write(canonical(ticket))
            handle.flush()
            os.fsync(handle.fileno())
        try:
            try:
                os.link(temporary, path)
            except FileExistsError:
                pass
        finally:
            temporary.unlink()
    require(read_json(path) == ticket)


def copy_snapshot(source, destination, maximum):
    digest = hashlib.sha256()
    size = 0
    with open_regular(source, maximum) as reader, destination.open("xb") as writer:
        while data := reader.read(1024 * 1024):
            size += len(data)
            require(size <= maximum)
            digest.update(data)
            writer.write(data)
        writer.flush()
        os.fsync(writer.fileno())
    return "sha256:" + digest.hexdigest(), size


def verified_result(path, ticket, snapshot):
    request = ticket["request"]
    result = read_json(path / "result.json")
    require(set(result) == {"state", "scope", "pin", "artifact", "boundary", "image", "provenance"})
    require(result["state"] == "built" and result["boundary"] == ticket["boundary"])
    require(all(result[field] == request[field] for field in ("scope", "pin", "artifact")))
    provenance = result["provenance"]
    require(set(provenance) == {"recipeDigest", "lockfilePath", "archiveDigest", "archiveBytes", "ticketId"})
    require(provenance["ticketId"] == fingerprint(ticket))
    require(provenance["lockfilePath"] == ticket["lockfilePath"] and build_guest.DIGEST.fullmatch(provenance["recipeDigest"]))
    digest, size = copy_snapshot(path / "image.tar", snapshot, ticket["maxImageBytes"])
    require(digest == provenance["archiveDigest"] and size == provenance["archiveBytes"])
    manifest, architectures = build_guest.archive_image(snapshot, request["architectures"], ticket["maxImageBytes"])
    image = {"repository": ticket["retainedRepository"], "digest": manifest, "architectures": architectures}
    require(result["image"] == image)
    return {"state": "built", "scope": request["scope"], "pin": request["pin"], "artifact": request["artifact"],
            "boundary": ticket["boundary"], "image": image, "provenance": provenance}


def stage_export(root, scope_id, ticket_id, snapshot, evidence, maximum):
    parent = fixed_directory(root, scope_id)
    destination = parent / ticket_id
    if not os.path.lexists(destination):
        temporary = Path(tempfile.mkdtemp(prefix=".export-", dir=parent))
        try:
            shutil.copyfile(snapshot, temporary / "image.tar")
            with (temporary / "result.json").open("xb") as handle:
                handle.write(canonical(evidence))
            try:
                temporary.rename(destination)
            except OSError:
                if not os.path.lexists(destination):
                    raise
        finally:
            if temporary.exists():
                shutil.rmtree(temporary)
    build_guest.no_symlinks(destination, stat.S_ISDIR)
    require(read_json(destination / "result.json") == evidence)
    with open_regular(destination / "image.tar", maximum) as handle:
        require("sha256:" + hashlib.file_digest(handle, "sha256").hexdigest() == evidence["provenance"]["archiveDigest"])


def resolve(config, request):
    builder = config["builder"]
    require(request["scope"] == config["scope"] and request["artifact"]["kind"] == "source")
    require(request["artifact"]["repository"] in builder["repositories"])
    require(builder["boundary"] in ("vm", "microvm") and builder["isolated"] is True)
    repository = builder["retainedRepository"]
    require(isinstance(repository, str) and repository and len(repository) <= 512)
    require(not any(character.isspace() or character in "@?#" for character in repository) and "://" not in repository)
    require(isinstance(builder["generation"], str) and builder["generation"])
    maximum = builder["maxImageBytes"]
    require(type(maximum) is int and maximum > 0)
    build_guest.clean_path(builder["lockfilePath"])
    ticket = {"request": request, "boundary": builder["boundary"], "generation": builder["generation"],
              "retainedRepository": repository, "lockfilePath": builder["lockfilePath"], "maxImageBytes": maximum}
    scope_id, ticket_id = fingerprint(request["scope"]), fingerprint(ticket)
    directory = fixed_directory(Path(builder["queueRoot"]), scope_id, ticket_id)
    publish_ticket(directory / "ticket.json", ticket)
    returned = directory / "run"
    if not os.path.lexists(returned):
        return {"state": "pending"}
    build_guest.no_symlinks(returned, stat.S_ISDIR)
    failure_path = returned / "failure.json"
    if os.path.lexists(failure_path):
        failure = read_json(failure_path)
        require(failure == {"state": "failed", "ticketId": ticket_id, "code": "BUILD_FAILED"})
        require(not os.path.lexists(returned / "result.json") and not os.path.lexists(returned / "image.tar"))
        return {"state": "failed", "code": "BUILD_FAILED"}
    # Never let a guest change the archive between digest verification and
    # handoff. Copy through safe file descriptors into private staging first.
    with tempfile.TemporaryDirectory(prefix="build-verify-", dir=directory) as temporary:
        snapshot = Path(temporary) / "image.tar"
        evidence = verified_result(returned, ticket, snapshot)
        if builder.get("exportRoot"):
            stage_export(Path(builder["exportRoot"]), scope_id, ticket_id, snapshot, evidence, maximum)

    retained = [entry for entry in config.get("images", []) if entry.get("repository") == repository
                and entry.get("digest") == evidence["image"]["digest"]
                and entry.get("retention") == "until-explicit-release"]
    if not retained:
        return {"state": "pending"}
    require(len(retained) == 1 and sorted(retained[0]["architectures"]) == evidence["image"]["architectures"])
    return {**evidence, "state": "ready"}
