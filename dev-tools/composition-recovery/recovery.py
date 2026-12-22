import argparse
import hashlib
import json
import os
import re
import shutil
import stat
import sys
from decimal import InvalidOperation
from pathlib import Path


FORMAT = 1
STORE_KINDS = {"dynamodb", "jetstream", "oci", "runtime", "workload", "blob-export"}
REQUIRED_KINDS = STORE_KINDS - {"workload"}
STATE_KEYS = {"registry", "permissions", "workspaces", "deployments", "runtime", "metering", "configuration"}
DIGEST = re.compile(r"[a-f0-9]{64}\Z")
IDENTIFIER = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}\Z")


class RecoveryError(Exception):
    pass


def require(condition, message):
    if not condition:
        raise RecoveryError(message)


def read_json(path):
    require(path.is_file() and not path.is_symlink(), f"Missing regular file {path}")
    return json.loads(path.read_text(encoding="utf-8"))


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()


def sha256(path):
    require(path.is_file() and not path.is_symlink(), f"Missing regular file {path}")
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def write_record(path, data):
    with path.open("xb") as stream:
        stream.write(canonical(data))
        stream.flush()
        os.fsync(stream.fileno())
    os.chmod(path, 0o600)
    sync_directory(path.parent)


def sync_directory(path):
    descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def directory(path):
    require(path.is_dir() and not path.is_symlink(), f"Missing regular directory {path}")


def identifier(value):
    require(isinstance(value, str) and IDENTIFIER.fullmatch(value), "Invalid store or recovery-point identifier")
    return value


def digest(value):
    require(isinstance(value, str) and DIGEST.fullmatch(value), "Invalid SHA-256 digest")
    return value


def pin(value):
    require(isinstance(value["entryId"], str) and value["entryId"], "Missing entry ID")
    require(type(value["revision"]) is int and value["revision"] > 0, "Invalid revision")
    return value["entryId"], value["revision"]


def deletion_sets(value):
    return set(value["deletedEntries"]), {pin(item) for item in value["deletedPins"]}


def check_inventory(inventory):
    require(inventory["format"] == FORMAT, "Unsupported recovery inventory format")
    require(isinstance(inventory["installationId"], str) and inventory["installationId"], "Missing installation identity")
    identifier(inventory["recoveryPoint"])
    require(inventory["quiesced"] is True, "All writers and workload execution must be quiesced")
    stores = {}
    for store in inventory["stores"]:
        store_id = identifier(store["id"])
        require(store_id not in stores and store["kind"] in STORE_KINDS, "Duplicate store ID or unknown store kind")
        require(isinstance(store["identity"], str) and store["identity"], "Missing store identity")
        stores[store_id] = store["kind"]
    require(REQUIRED_KINDS <= set(stores.values()), "Inventory omits a required storage kind")
    require(len({store["identity"] for store in inventory["stores"]}) == len(stores), "Store identities are duplicated")

    state = inventory["state"]
    require(set(state["digests"]) == STATE_KEYS, "Authoritative state digest coverage is incomplete")
    for value in state["digests"].values():
        digest(value)
    retained = {pin(item): item for item in state["retainedPins"]}
    require(len(retained) == len(state["retainedPins"]), "Duplicate retained pin")
    deleted_entries, deleted_pins = deletion_sets(state)
    require(not (retained.keys() & deleted_pins), "A pruned revision is marked retained")
    require(not any(entry in deleted_entries for entry, _ in retained), "A deleted entry contains retained revisions")
    for revision in [{"dependencies": [], "blobs": state.get("blobs", []), "images": []}, *retained.values()]:
        for dependency in revision["dependencies"]:
            key = pin(dependency)
            require(key in retained or key in deleted_pins or key[0] in deleted_entries, "Unknown dependency pin")
        for blob in revision["blobs"]:
            require(stores.get(blob["exportStore"]) == "blob-export", "Missing Blob export store")
            require(isinstance(blob["bucket"], str) and blob["bucket"], "Missing Blob bucket")
            require(isinstance(blob["object"], str) and blob["object"], "Missing Blob object key")
            digest(blob["sha256"])
            if blob.get("coordinateExport"):
                require(Path(blob["bucket"]).name == blob["bucket"] and blob["bucket"] not in {".", ".."}, "Invalid Blob bucket path")
                require(blob["object"] == f"sha256/{blob['sha256'][:2]}/{blob['sha256']}", "Invalid content-addressed Blob object path")
        for image in revision["images"]:
            require(stores.get(image["store"]) == "oci", "Missing OCI store")
            require(isinstance(image["repository"], str) and image["repository"], "Missing OCI repository")
            require(image["digest"].startswith("sha256:"), "Unsupported OCI digest algorithm")
            digest(image["digest"][7:])
    for deployment in state["deployments"]:
        require(pin(deployment["pin"]) in retained, "Runtime deployment refers to absent or pruned pin")
        for volume in deployment["volumes"]:
            require(stores.get(volume) == "workload", "Runtime deployment volume missing from inventory")
    return stores


def file_tree(root):
    directory(root)
    result = {}

    def visit(path, name):
        info = path.lstat()
        require(stat.S_ISREG(info.st_mode) or stat.S_ISDIR(info.st_mode), f"Unsupported file type at {path}")
        if stat.S_ISREG(info.st_mode):
            require(not info.st_mode & (stat.S_ISUID | stat.S_ISGID), f"Unsupported set-ID mode at {path}")
        # ACLs, xattrs and hard links require a filesystem-specific snapshot mechanism.
        require(not os.listxattr(path, follow_symlinks=False), f"Extended attributes are unsupported at {path}")
        record = {"mode": stat.S_IMODE(info.st_mode), "uid": info.st_uid, "gid": info.st_gid, "mtimeNs": info.st_mtime_ns}
        if stat.S_ISDIR(info.st_mode):
            result[name] = {"kind": "directory", **record}
            for child in sorted(path.iterdir()):
                visit(child, str(child.relative_to(root)))
        else:
            require(info.st_nlink == 1, f"Hard-linked file is unsupported at {path}")
            result[name] = {"kind": "file", "sha256": sha256(path), "bytes": info.st_size, **record}

    visit(root, ".")
    return result


def bytes_only(tree):
    return {path: {key: value for key, value in item.items() if key in {"kind", "sha256", "bytes"}} for path, item in tree.items()}


def copy_store(source, target, tree, restore=False):
    # File paths always come from a freshly scanned and validated source tree.
    target.mkdir(mode=0o700)
    for path, item in tree.items():
        if path == ".":
            continue
        destination = target / path
        if item["kind"] == "directory":
            destination.mkdir(mode=0o700)
        else:
            with (source / path).open("rb") as input_stream, destination.open("xb") as output_stream:
                shutil.copyfileobj(input_stream, output_stream)
                output_stream.flush()
                os.fsync(output_stream.fileno())
            os.chmod(destination, 0o600)
    require(bytes_only(file_tree(target)) == bytes_only(tree), "Copied store bytes disagree with inventory")
    if restore:
        for path, item in reversed(list(tree.items())):
            destination = target / path
            os.chown(destination, item["uid"], item["gid"])
            os.chmod(destination, item["mode"])
            os.utime(destination, ns=(item["mtimeNs"], item["mtimeNs"]))
        require(file_tree(target) == tree, "Restored file metadata disagrees with archive")
    for path, item in reversed(list(tree.items())):
        if item["kind"] == "directory":
            sync_directory(target / path)
    sync_directory(target.parent)


def oci_path(root, image_digest):
    require(image_digest.startswith("sha256:"), "Unsupported OCI descriptor digest algorithm")
    value = digest(image_digest[7:])
    path = root / "blobs" / "sha256" / value
    if not path.exists():
        path = root / "docker" / "registry" / "v2" / "blobs" / "sha256" / value[:2] / value / "data"
    require(sha256(path) == value, "OCI artifact digest mismatch")
    return path


def verify_oci(root, image_digest, seen, expected_size=None):
    path = oci_path(root, image_digest)
    require(path.stat().st_size > 0, "Empty OCI artifact")
    if expected_size is not None:
        require(path.stat().st_size == expected_size, "OCI manifest descriptor size mismatch")
    if image_digest in seen:
        return
    seen.add(image_digest)
    manifest = read_json(path)
    require(manifest.get("schemaVersion") == 2, "Unsupported OCI manifest version")
    descriptors = manifest.get("manifests")
    if descriptors is not None:
        require(isinstance(descriptors, list) and descriptors, "Empty OCI index")
        for descriptor in descriptors:
            verify_oci(root, descriptor["digest"], seen, descriptor["size"])
    else:
        descriptors = [manifest["config"], *manifest["layers"]]
        for descriptor in descriptors:
            layer_path = oci_path(root, descriptor["digest"])
            require(layer_path.stat().st_size == descriptor["size"], "OCI layer size mismatch")


def verify_artifacts(root, inventory):
    state = inventory["state"]
    groups = [{"blobs": state.get("blobs", []), "images": []}, *state["retainedPins"]]
    checked_blobs = set()
    checked_images = set()
    for revision in groups:
        for blob in revision["blobs"]:
            blob_hash = blob["sha256"]
            path = root / blob["exportStore"]
            if blob.get("coordinateExport"):
                require(Path(blob["bucket"]).name == blob["bucket"] and blob["bucket"] not in {".", ".."}, "Invalid Blob bucket path")
                require(blob["object"] == f"sha256/{blob_hash[:2]}/{blob_hash}", "Invalid content-addressed Blob object path")
                path = path / blob["bucket"] / blob["object"]
            else:
                path = path / blob_hash
            if path not in checked_blobs:
                require(sha256(path) == blob_hash, "Referenced Blob export digest mismatch")
                checked_blobs.add(path)
        for image in revision["images"]:
            artifact = (image["store"], image["digest"])
            if artifact not in checked_images:
                verify_oci(root / image["store"], image["digest"], set())
                checked_images.add(artifact)


def check_fences(inventory, fences):
    require(fences["installationId"] == inventory["installationId"], "Deletion fence belongs to another installation")
    expected_entries, expected_pins = deletion_sets(inventory["state"])
    current_entries, current_pins = deletion_sets(fences)
    require(expected_entries <= current_entries and expected_pins <= current_pins, "Deletion fence inventory is stale or incomplete")
    require(expected_entries == current_entries and expected_pins == current_pins, "Snapshot predates recorded deletions; restore blocked")
    require(fences["permissionsSha256"] == inventory["state"]["digests"]["permissions"], "Snapshot predates current access rules; restore blocked")


def check_identity(inventory, installation, identities):
    require(inventory["installationId"] == installation, "Installation identity mismatch")
    require(identities["installationId"] == installation, "Store inventory belongs to another installation")
    expected = {store["id"]: store["identity"] for store in inventory["stores"]}
    require(expected == identities["stores"], "Persistent store identity mismatch")


def snapshot(source, destination, installation, identities, fences):
    inventory = read_json(source / "inventory.json")
    stores = check_inventory(inventory)
    check_identity(inventory, installation, identities)
    check_fences(inventory, fences)
    directory(source / "stores")
    require({item.name for item in (source / "stores").iterdir()} == stores.keys(), "Missing or uninventoried stores")
    trees = {store: file_tree(source / "stores" / store) for store in stores}
    for store, kind in stores.items():
        if kind in {"dynamodb", "jetstream", "runtime"}:
            require(any(item["kind"] == "file" for item in trees[store].values()), f"Required store {store} is empty")
    verify_artifacts(source / "stores", inventory)
    require(not destination.is_relative_to(source), "Backup destination overlaps its source")
    destination.mkdir(mode=0o700)
    sync_directory(destination.parent)
    (destination / "stores").mkdir(mode=0o700)
    for store, tree in trees.items():
        copy_store(source / "stores" / store, destination / "stores" / store, tree)
    for store, tree in trees.items():
        require(file_tree(source / "stores" / store) == tree, f"Store {store} changed during snapshot")
    require(read_json(source / "inventory.json") == inventory, "Recovery inventory changed during snapshot")
    write_record(destination / "manifest.json", {"inventory": inventory, "trees": trees})
    manifest_hash = sha256(destination / "manifest.json")
    write_record(destination / "complete.json", {"manifestSha256": manifest_hash})
    return manifest_hash


def verify(archive, installation, identities, fences, expected_manifest):
    directory(archive)
    manifest_hash = sha256(archive / "manifest.json")
    require(manifest_hash == digest(expected_manifest), "Manifest does not match independent recovery receipt")
    require(read_json(archive / "complete.json") == {"manifestSha256": manifest_hash}, "Archive is incomplete")
    manifest = read_json(archive / "manifest.json")
    inventory = manifest["inventory"]
    stores = check_inventory(inventory)
    check_identity(inventory, installation, identities)
    check_fences(inventory, fences)
    directory(archive / "stores")
    require({item.name for item in (archive / "stores").iterdir()} == stores.keys() == manifest["trees"].keys(), "Backup store set disagrees with inventory")
    for store in stores:
        require(bytes_only(file_tree(archive / "stores" / store)) == bytes_only(manifest["trees"][store]), f"Store {store} is incomplete or corrupt")
    verify_artifacts(archive / "stores", inventory)
    return manifest


def restore(archive, target, installation, identities, fences, expected_manifest):
    manifest = verify(archive, installation, identities, fences, expected_manifest)
    require(not target.is_relative_to(archive), "Restore destination overlaps archive")
    target.mkdir(mode=0o700)
    sync_directory(target.parent)
    (target / "stores").mkdir(mode=0o700)
    for store, tree in manifest["trees"].items():
        actual = file_tree(archive / "stores" / store)
        ordered = {path: tree[path] for path in actual}
        copy_store(archive / "stores" / store, target / "stores" / store, ordered, restore=True)
    if "deploymentConfiguration" in manifest["inventory"]:
        write_record(target / "configuration.json", manifest["inventory"]["deploymentConfiguration"])
    write_record(target / "restore-receipt.json", {
        "manifestSha256": expected_manifest,
        "installationId": installation,
        "recoveryPoint": manifest["inventory"]["recoveryPoint"],
        "status": "awaiting-isolated-reconciliation",
    })


def reconcile(archive, target, observed, installation, identities, fences, expected_manifest):
    manifest = verify(archive, installation, identities, fences, expected_manifest)
    receipt = read_json(target / "restore-receipt.json")
    require(receipt == {
        "manifestSha256": expected_manifest,
        "installationId": installation,
        "recoveryPoint": manifest["inventory"]["recoveryPoint"],
        "status": "awaiting-isolated-reconciliation",
    }, "Target does not have the expected completed restore")
    inventory = read_json(observed / "inventory.json")
    check_inventory(inventory)
    check_identity(inventory, installation, identities)
    check_fences(inventory, fences)
    require(canonical(inventory) == canonical(manifest["inventory"]), "Restored authoritative inventory differs from snapshot")
    directory(observed / "stores")
    for store, kind in check_inventory(inventory).items():
        if kind in {"blob-export", "oci"}:
            file_tree(observed / "stores" / store)
    verify_artifacts(observed / "stores", inventory)
    write_record(target / "reconciliation-receipt.json", {**receipt, "status": "reconciled-offline"})


def main():
    parser = argparse.ArgumentParser(description="Snapshot quiesced composition stores, verify them, and restore to a new offline directory.")
    commands = parser.add_subparsers(dest="command", required=True)
    export = commands.add_parser("inventory", help="Generate logical recovery evidence from complete DynamoDB scan JSON and exact Blob exports")
    export.add_argument("--source", type=Path, required=True, help="Directory containing scans, configuration.json and stores")
    export.add_argument("--capture", type=Path, required=True, help="Quiesced installation, store, volume and OCI repository mapping JSON")
    export.add_argument("--emit", choices=("inventory", "fences"), default="inventory", help="Print inventory or independently retained current deletion/access fences")
    for command in ("snapshot", "verify", "restore", "reconcile"):
        sub = commands.add_parser(command)
        sub.add_argument("--archive", type=Path, required=True)
        sub.add_argument("--installation", required=True)
        sub.add_argument("--identities", type=Path, required=True, help="Independent expected persistent-store identity JSON")
        sub.add_argument("--fences", type=Path, required=True, help="Current authoritative deletion ledger JSON, preserved independently of backup")
        if command == "snapshot":
            sub.add_argument("--source", type=Path, required=True, help="Quiesced stores and logical inventory")
        else:
            sub.add_argument("--manifest-sha256", required=True, help="Manifest digest from independently stored snapshot receipt")
        if command in {"restore", "reconcile"}:
            sub.add_argument("--target", type=Path, required=True, help="Isolated target; restore requires a nonexistent directory")
        if command == "reconcile":
            sub.add_argument("--observed", type=Path, required=True, help="Fresh authoritative inventory and independently exported artifacts from isolated target")
    args = parser.parse_args()
    try:
        if args.command == "inventory":
            from inventory import fences, generate

            generated = generate(args.source.resolve(), read_json(args.capture))
            print(canonical(generated if args.emit == "inventory" else fences(generated)).decode())
            return 0
        identities, fences = read_json(args.identities), read_json(args.fences)
        archive = args.archive.resolve()
        common = (args.installation, identities, fences)
        if args.command == "snapshot":
            print(snapshot(args.source.resolve(), archive, *common))
        elif args.command == "verify":
            verify(archive, *common, args.manifest_sha256)
            print("Verified archive")
        elif args.command == "restore":
            restore(archive, args.target.resolve(), *common, args.manifest_sha256)
            print("Restored bytes to isolated target; reconciliation required before activation")
        else:
            reconcile(archive, args.target.resolve(), args.observed.resolve(), *common, args.manifest_sha256)
            print("Reconciled offline; workload and host activation still requires authorized operator checks")
    except (RecoveryError, OSError, ValueError, KeyError, TypeError, AttributeError, InvalidOperation) as error:
        print(f"Recovery refused: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.modules["recovery"] = sys.modules[__name__]
    sys.exit(main())
