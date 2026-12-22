import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from recovery import RecoveryError, reconcile, restore, snapshot, verify
from inventory import TABLE_KEYS, fences as inventory_fences, generate


def attribute(value):
    if value is None:
        return {"NULL": True}
    if isinstance(value, bool):
        return {"BOOL": value}
    if isinstance(value, int):
        return {"N": str(value)}
    if isinstance(value, str):
        return {"S": value}
    if isinstance(value, list):
        return {"L": [attribute(item) for item in value]}
    return {"M": {key: attribute(item) for key, item in value.items()}}


class RecoveryTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.source = self.root / "source"
        self.archive = self.root / "archive"
        self.target = self.root / "target"
        self.observed = self.root / "observed"
        self.installation = "local-project-id"
        self.pin = {"entryId": "tenant/training", "revision": 2}
        self.pruned = {"entryId": "tenant/training", "revision": 1}
        names = {"dynamo": "dynamodb", "nats-1": "jetstream", "nats-2": "jetstream", "nats-3": "jetstream", "registry": "oci", "runtime": "runtime", "dataset": "workload", "exports": "blob-export"}
        stores = [{"id": name, "kind": kind, "identity": f"lixpi_{name}_fixture"} for name, kind in names.items()]
        self.identities = {"installationId": self.installation, "stores": {store["id"]: store["identity"] for store in stores}}
        self.fences = {"installationId": self.installation, "deletedEntries": ["tenant/deleted"], "deletedPins": [self.pruned]}
        self.fences["permissionsSha256"] = hashlib.sha256(b"permissions").hexdigest()
        for name in names:
            (self.source / "stores" / name).mkdir(parents=True)
        for name in ("dynamo", "nats-1", "nats-2", "nats-3", "runtime", "dataset"):
            self.write(self.source / "stores" / name / "data", name.encode())
        blob_hash = hashlib.sha256(b"extension source").hexdigest()
        self.write(self.source / "stores" / "exports" / blob_hash, b"extension source")
        self.write(self.source / "stores" / "nats-1" / blob_hash, b"extension source")
        config = self.write_oci(b"{}")
        layer = self.write_oci(b"layer bytes")
        image = self.write_oci(json.dumps({"schemaVersion": 2, "config": config, "layers": [layer]}).encode())
        index = self.write_oci(json.dumps({"schemaVersion": 2, "manifests": [image]}).encode())
        self.inventory = {
            "format": 1,
            "installationId": self.installation,
            "recoveryPoint": "point-1",
            "quiesced": True,
            "stores": stores,
            "state": {
                "digests": {name: hashlib.sha256(name.encode()).hexdigest() for name in ("registry", "permissions", "workspaces", "deployments", "runtime", "metering", "configuration")},
                "retainedPins": [
                    {
                        **self.pin,
                        "dependencies": [self.pruned],
                        "blobs": [{"exportStore": "exports", "bucket": "tenant-bucket", "object": "source", "sha256": blob_hash}],
                        "images": [{"store": "registry", "repository": "tenant/image", "digest": index["digest"]}],
                    },
                    {
                        "entryId": "tenant/inference",
                        "revision": 1,
                        "dependencies": [self.pin],
                        "blobs": [{"exportStore": "exports", "bucket": "tenant-bucket", "object": "source", "sha256": blob_hash}],
                        "images": [],
                    },
                ],
                "deletedPins": [self.pruned],
                "deletedEntries": ["tenant/deleted"],
                "deployments": [{"id": "runtime-1", "pin": self.pin, "volumes": ["dataset"]}],
            },
        }
        (self.source / "stores" / "dynamo" / "authoritative-records").mkdir()
        for name in self.inventory["state"]["digests"]:
            self.write(self.source / "stores" / "dynamo" / "authoritative-records" / name, name.encode())
        self.write_inventory()
        self.write(self.source / "stores" / "dynamo" / "fixture-inventory.json", json.dumps(self.inventory).encode())

    def write(self, path, value):
        path.write_bytes(value)
        return path

    def write_oci(self, contents):
        value = hashlib.sha256(contents).hexdigest()
        path = self.source / "stores" / "registry" / "blobs" / "sha256" / value
        path.parent.mkdir(parents=True, exist_ok=True)
        self.write(path, contents)
        return {"digest": f"sha256:{value}", "size": len(contents)}

    def write_inventory(self):
        self.write(self.source / "inventory.json", json.dumps(self.inventory).encode())

    def create_snapshot(self):
        return snapshot(self.source, self.archive, self.installation, self.identities, self.fences)

    def restore_snapshot(self, receipt):
        restore(self.archive, self.target, self.installation, self.identities, self.fences, receipt)

    def export_restored_fixture_state(self):
        # Simulate a fresh logical export from restored stores. Production uses
        # authoritative DynamoDB and JetStream reads, not this fixture format.
        restored_stores = self.target / "stores"
        inventory = json.loads((restored_stores / "dynamo" / "fixture-inventory.json").read_text())
        for name in inventory["state"]["digests"]:
            data = (restored_stores / "dynamo" / "authoritative-records" / name).read_bytes()
            inventory["state"]["digests"][name] = hashlib.sha256(data).hexdigest()
        (self.observed / "stores" / "exports").mkdir(parents=True)
        for revision in inventory["state"]["retainedPins"]:
            for blob in revision["blobs"]:
                value = blob["sha256"]
                shutil.copyfile(restored_stores / "nats-1" / value, self.observed / "stores" / "exports" / value)
        shutil.copytree(restored_stores / "registry", self.observed / "stores" / "registry")
        self.write(self.observed / "inventory.json", json.dumps(inventory).encode())

    def test_round_trip_and_isolated_reconciliation(self):
        empty = self.source / "stores" / "dataset" / "empty"
        empty.mkdir(mode=0o750)
        data = self.source / "stores" / "dataset" / "data"
        data.chmod(0o640)
        os.utime(data, ns=(1234567000, 1234567000))
        receipt = self.create_snapshot()
        self.restore_snapshot(receipt)
        restored = self.target / "stores" / "dataset" / "data"
        self.assertEqual(restored.read_bytes(), data.read_bytes())
        self.assertEqual(restored.stat().st_mode, data.stat().st_mode)
        self.assertEqual(restored.stat().st_mtime_ns, data.stat().st_mtime_ns)
        self.assertTrue((self.target / "stores" / "dataset" / "empty").is_dir())
        self.assertFalse((self.target / "reconciliation-receipt.json").exists())
        self.export_restored_fixture_state()
        reconcile(self.archive, self.target, self.observed, self.installation, self.identities, self.fences, receipt)
        verified = json.loads((self.target / "reconciliation-receipt.json").read_text())
        self.assertEqual(verified["status"], "reconciled-offline")

    def test_corrupt_store_refused(self):
        receipt = self.create_snapshot()
        (self.archive / "stores" / "nats-2" / "data").write_bytes(b"corrupt")
        with self.assertRaisesRegex(RecoveryError, "corrupt"):
            self.restore_snapshot(receipt)
        self.assertFalse(self.target.exists())

    def test_incomplete_archive_refused(self):
        receipt = self.create_snapshot()
        (self.archive / "complete.json").unlink()
        with self.assertRaises(RecoveryError):
            self.restore_snapshot(receipt)
        self.assertFalse(self.target.exists())

    def test_identity_and_receipt_mismatches_refused(self):
        receipt = self.create_snapshot()
        with self.assertRaisesRegex(RecoveryError, "identity"):
            verify(self.archive, "wrong", self.identities, self.fences, receipt)
        with self.assertRaisesRegex(RecoveryError, "receipt"):
            verify(self.archive, self.installation, self.identities, self.fences, "0" * 64)

    def test_later_deletions_block_restore(self):
        receipt = self.create_snapshot()
        self.fences["deletedPins"].append(self.pin)
        with self.assertRaisesRegex(RecoveryError, "predates recorded deletions"):
            self.restore_snapshot(receipt)
        self.assertFalse(self.target.exists())

    def test_existing_target_refused(self):
        receipt = self.create_snapshot()
        self.target.mkdir()
        marker = self.write(self.target / "existing", b"keep")
        with self.assertRaises(FileExistsError):
            self.restore_snapshot(receipt)
        self.assertEqual(marker.read_bytes(), b"keep")

    def test_missing_store_and_blob_refused(self):
        self.inventory["stores"] = [store for store in self.inventory["stores"] if store["id"] != "nats-3"]
        self.write_inventory()
        with self.assertRaisesRegex(RecoveryError, "identity"):
            self.create_snapshot()
        self.assertFalse(self.archive.exists())

        self.inventory["stores"].append({"id": "nats-3", "kind": "jetstream", "identity": "lixpi_nats-3_fixture"})
        self.write_inventory()
        for path in (self.source / "stores" / "exports").iterdir():
            path.unlink()
        with self.assertRaises(RecoveryError):
            self.create_snapshot()
        self.assertFalse(self.archive.exists())

    def test_missing_oci_layer_refused(self):
        value = hashlib.sha256(b"layer bytes").hexdigest()
        (self.source / "stores" / "registry" / "blobs" / "sha256" / value).unlink()
        with self.assertRaises(RecoveryError):
            self.create_snapshot()

    def test_logical_permission_drift_blocks_reconciliation(self):
        receipt = self.create_snapshot()
        self.restore_snapshot(receipt)
        self.write(self.target / "stores" / "dynamo" / "authoritative-records" / "permissions", b"permission drift")
        self.export_restored_fixture_state()
        with self.assertRaisesRegex(RecoveryError, "current access rules"):
            reconcile(self.archive, self.target, self.observed, self.installation, self.identities, self.fences, receipt)
        self.assertFalse((self.target / "reconciliation-receipt.json").exists())

    def test_missing_jetstream_blob_blocks_reconciliation(self):
        receipt = self.create_snapshot()
        self.restore_snapshot(receipt)
        value = hashlib.sha256(b"extension source").hexdigest()
        self.write(self.target / "stores" / "nats-1" / value, b"corrupt logical object")
        self.export_restored_fixture_state()
        with self.assertRaisesRegex(RecoveryError, "Referenced Blob export digest mismatch"):
            reconcile(self.archive, self.target, self.observed, self.installation, self.identities, self.fences, receipt)
        self.assertFalse((self.target / "reconciliation-receipt.json").exists())

    def test_changed_runtime_records_block_reconciliation(self):
        receipt = self.create_snapshot()
        self.restore_snapshot(receipt)
        self.write(self.target / "stores" / "dynamo" / "authoritative-records" / "runtime", b"runtime drift")
        self.export_restored_fixture_state()
        with self.assertRaisesRegex(RecoveryError, "authoritative inventory differs"):
            reconcile(self.archive, self.target, self.observed, self.installation, self.identities, self.fences, receipt)
        self.assertFalse((self.target / "reconciliation-receipt.json").exists())

    def test_symlink_refused(self):
        (self.source / "stores" / "dataset" / "alias").symlink_to(self.root)
        with self.assertRaisesRegex(RecoveryError, "Unsupported file type"):
            self.create_snapshot()

    def test_deployment_volume_coverage_required(self):
        self.inventory["state"]["deployments"][0]["volumes"] = ["absent"]
        self.write_inventory()
        with self.assertRaisesRegex(RecoveryError, "volume missing"):
            self.create_snapshot()

    def write_scan(self, table, rows):
        items = [{key: attribute(value) for key, value in row.items()} for row in rows]
        self.write(self.source / "scans" / f"{table}.json", json.dumps({"Items": items, "Count": len(items), "ScannedCount": len(items)}).encode())

    def prepare_scans(self):
        (self.source / "scans").mkdir()
        for table in TABLE_KEYS:
            self.write_scan(table, [])
        self.write(self.source / "configuration.json", b'{"stage":"local","deployment":"fixture"}')
        file_hash = hashlib.sha256(b"extension source").hexdigest()
        blob_key = f"tenant#{file_hash}"
        bucket = "blobs-tenant-files"
        object_key = f"sha256/{file_hash[:2]}/{file_hash}"
        location = self.source / "stores" / "exports" / bucket / object_key
        location.parent.mkdir(parents=True)
        self.write(location, b"extension source")
        entry_id = self.pin["entryId"]
        pk = f"ENTRY#{entry_id}"
        revision = self.pin["revision"]
        image = self.inventory["state"]["retainedPins"][0]["images"][0]
        self.write_scan("COMPOSITIONS", [
            {"pk": pk, "sk": "HEAD", "entryId": entry_id, "organizationId": "tenant", "workspaceId": "workspace", "ownerUserId": "owner", "audience": {"kind": "workspace"}, "status": "active", "permissionVersion": 1},
            {"pk": pk, "sk": "REVISION#000000000001", **self.pruned, "status": "pruned"},
            {"pk": pk, "sk": "REVISION#000000000002", **self.pin, "status": "published", "contentId": "content", "dependencies": [self.pruned]},
            {"pk": pk, "sk": "CONTENT#content", "contentJson": json.dumps({"dependencies": [self.pruned]})},
            {"pk": pk, "sk": "FILE#content#hash", "sha256": file_hash, "byteSize": len(b"extension source"), "organizationId": "tenant", "referenceKey": "composition:content:file"},
            {"pk": pk, "sk": "IMAGE#content#hash", "repository": image["repository"], "digest": image["digest"]},
            {"pk": "RUNTIME#WORKLOADS", "sk": "WORKLOAD#scope#runtime-1", "value": {"tenantId": "tenant", "workspaceId": "workspace", "runtimeId": "runtime-1", "pin": self.pin, "phase": "stopped", "descriptor": {"mounts": [{"mountId": "persistent", "persistent": True}]}, "startPrepared": True, "resourcesReleased": True, "retainedMountIds": ["persistent"]}},
        ])
        self.write_scan("BLOBS", [{"blobKey": blob_key, "blobHash": file_hash, "organizationId": "tenant", "bucketName": bucket, "objectKey": object_key, "byteSize": len(b"extension source"), "status": "active", "referenceCount": 2}])
        self.write_scan("BLOB_REFERENCES", [
            {"blobKey": blob_key, "blobHash": file_hash, "organizationId": "tenant", "ownerType": "composition", "ownerId": f"{entry_id}#{revision:012d}", "referenceKey": "composition:content:file"},
            {"blobKey": blob_key, "blobHash": file_hash, "organizationId": "tenant", "ownerType": "asset", "ownerId": "asset-1", "referenceKey": "asset:original"},
        ])
        capture = {key: self.inventory[key] for key in ("installationId", "recoveryPoint", "quiesced", "stores")}
        capture.update({"blobExportStore": "exports", "imageRepositories": {image["repository"]: "registry"}, "volumeBindings": [{"tenantId": "tenant", "workspaceId": "workspace", "runtimeId": "runtime-1", "mountId": "persistent", "store": "dataset"}]})
        return capture, location

    def test_actual_dynamodb_attribute_scan_inventory(self):
        capture, _ = self.prepare_scans()
        generated = generate(self.source, capture)
        self.assertEqual(generated["state"]["retainedPins"][0]["revision"], self.pin["revision"])
        self.assertTrue(generated["state"]["retainedPins"][0]["blobs"][0]["coordinateExport"])
        self.assertEqual(generated["state"]["deletedPins"], [self.pruned])
        self.assertEqual(generated["state"]["deployments"][0]["volumes"], ["dataset"])
        self.assertEqual(len(generated["state"]["blobs"]), 1)
        self.write(self.source / "capture.json", json.dumps(capture).encode())
        process = subprocess.run([sys.executable, "-E", "-B", str(Path(__file__).parent / "recovery.py"), "inventory", "--source", str(self.source), "--capture", str(self.source / "capture.json")], check=True, capture_output=True, text=True)
        self.assertEqual(json.loads(process.stdout), generated)
        self.fences = inventory_fences(generated)
        self.inventory = generated
        self.write_inventory()
        receipt = self.create_snapshot()
        self.restore_snapshot(receipt)
        self.assertTrue((self.target / "restore-receipt.json").exists())
        self.assertEqual(json.loads((self.target / "configuration.json").read_text()), generated["deploymentConfiguration"])

    def test_partial_dynamodb_scan_refused(self):
        capture, _ = self.prepare_scans()
        path = self.source / "scans" / "WORKSPACES.json"
        response = json.loads(path.read_text())
        response["LastEvaluatedKey"] = {"workspaceId": {"S": "missing"}}
        path.write_text(json.dumps(response))
        with self.assertRaisesRegex(RecoveryError, "Scan is incomplete"):
            generate(self.source, capture)

    def test_blob_requires_exact_bucket_and_object_export(self):
        capture, location = self.prepare_scans()
        location.unlink()
        with self.assertRaisesRegex(RecoveryError, "Missing regular file"):
            generate(self.source, capture)

    def test_corrupt_shared_blob_reference_counter_refused(self):
        capture, _ = self.prepare_scans()
        path = self.source / "scans" / "BLOBS.json"
        response = json.loads(path.read_text())
        response["Items"][0]["referenceCount"] = {"N": "1"}
        path.write_text(json.dumps(response))
        with self.assertRaisesRegex(RecoveryError, "reference counter"):
            generate(self.source, capture)

    def test_missing_runtime_volume_binding_refused(self):
        capture, _ = self.prepare_scans()
        capture["volumeBindings"] = []
        with self.assertRaisesRegex(RecoveryError, "persistent runtime mount|Persistent runtime mount"):
            generate(self.source, capture)


if __name__ == "__main__":
    unittest.main()
