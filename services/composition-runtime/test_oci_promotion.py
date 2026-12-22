import copy
import hashlib
import io
import json
import tempfile
import unittest
import urllib.parse
from pathlib import Path

import build_guest
import build_queue
import oci_promotion
from test_build_guest import archive_fixture


class Reply(io.BytesIO):
    def __init__(self, code, headers=None, body=b""):
        super().__init__(body)
        self.code = code
        self.headers = headers or {}


class RegistryFixture:
    def __init__(self, test):
        self.test = test
        self.blobs = {}
        self.manifests = {}
        self.calls = []
        self.retained = False
        self.retention_architectures = ["amd64", "arm64"]
        self.upload_location = None

    def request(self, method, url, token, *, body=None, headers=None):
        parsed = urllib.parse.urlsplit(url)
        self.calls.append((method, url))
        if parsed.hostname == "retention.test":
            self.test.assertEqual(token, "retention-token")
            self.test.assertEqual(method, "POST")
            value = json.loads(body)
            self.test.assertIn(value["digest"], self.manifests)
            return Reply(200, body=json.dumps({**value, "retained": self.retained,
                                             "retention": "until-explicit-release",
                                             "architectures": self.retention_architectures}).encode())
        self.test.assertEqual(token, "registry-token")
        self.test.assertEqual(parsed.hostname, "oci.test")
        path = parsed.path
        if method == "HEAD" and "/blobs/sha256:" in path:
            digest = path.split("/")[-1]
            if digest not in self.blobs:
                return Reply(404)
            return Reply(200, {"Docker-Content-Digest": digest, "Content-Length": str(len(self.blobs[digest]))})
        if method == "POST" and path.endswith("/blobs/uploads/"):
            self.test.assertEqual(body, b"")
            return Reply(202, {"Location": self.upload_location or path + "upload-1?_state=opaque"})
        if method == "PUT" and "/blobs/uploads/" in path:
            digest = urllib.parse.parse_qs(parsed.query)["digest"][0]
            data = body.read()
            self.test.assertEqual(build_guest.digest_bytes(data), digest)
            self.test.assertEqual(headers["Content-Length"], str(len(data)))
            self.blobs[digest] = data
            return Reply(201, {"Docker-Content-Digest": digest})
        if "/manifests/" in path:
            digest = path.split("/")[-1]
            self.test.assertTrue(build_guest.DIGEST.fullmatch(digest))
            if method == "GET":
                return Reply(200, body=self.manifests[digest]) if digest in self.manifests else Reply(404)
            if method == "PUT":
                self.test.assertEqual(build_guest.digest_bytes(body), digest)
                manifest = json.loads(body)
                if "manifests" in manifest:
                    self.test.assertTrue(all(child["digest"] in self.manifests for child in manifest["manifests"]))
                else:
                    self.test.assertTrue(all(blob["digest"] in self.blobs for blob in [manifest["config"], *manifest["layers"]]))
                self.manifests[digest] = body
                return Reply(201, {"Docker-Content-Digest": digest})
        raise AssertionError("Unexpected OCI request")


class OciPromotionTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        queue = self.root / "queue"
        queue.mkdir()
        exports = self.root / "exports"
        exports.mkdir()
        self.scope = {"tenantId": "tenant", "workspaceId": "workspace"}
        namespace = hashlib.sha256(self.scope["tenantId"].encode()).hexdigest()
        self.repository = f"oci.test/compositions/{namespace}/image"
        self.request = {"scope": self.scope, "pin": {"entryId": "example/build", "revision": 1},
                        "artifact": {"kind": "source", "repository": "https://source.test/repo", "commit": "a" * 40,
                                     "recipePath": "Dockerfile", "lockfileDigest": "sha256:" + "b" * 64},
                        "architectures": ["amd64", "arm64"]}
        self.config = {"scope": self.scope, "builder": {"queueRoot": str(queue), "exportRoot": str(exports),
                       "boundary": "vm", "isolated": True, "lockfilePath": "requirements.lock", "generation": "generation",
                       "repositories": [self.request["artifact"]["repository"]], "retainedRepository": self.repository,
                       "maxImageBytes": 1024 * 1024}, "images": [],
                       "promotion": {"registryOrigin": "https://oci.test", "repositoryPrefix": "compositions",
                                     "retentionUrl": "https://retention.test/verify"}}
        self.assertEqual(build_queue.resolve(self.config, self.request), {"state": "pending"})
        ticket = next(queue.glob("*/*/ticket.json"))
        self.ticket_id = ticket.parent.name
        self.run = ticket.parent / "run"
        self.run.mkdir()
        archive = self.run / "image.tar"
        self.digest = archive_fixture(archive, self.request["architectures"])
        result = {"state": "built", "scope": self.scope, "pin": self.request["pin"], "artifact": self.request["artifact"],
                  "boundary": "vm", "image": {"repository": self.repository, "digest": self.digest,
                  "architectures": self.request["architectures"]}, "provenance": {
                      "recipeDigest": "sha256:" + "c" * 64, "lockfilePath": self.config["builder"]["lockfilePath"],
                      "archiveDigest": build_guest.digest_bytes(archive.read_bytes()),
                      "archiveBytes": archive.stat().st_size, "ticketId": self.ticket_id}}
        (self.run / "result.json").write_text(json.dumps(result))
        self.assertEqual(build_queue.resolve(self.config, self.request), {"state": "pending"})
        self.export = exports / ticket.parent.parent.name / self.ticket_id
        self.transport = RegistryFixture(self)

    def tearDown(self):
        self.temporary.cleanup()

    def promote(self):
        return oci_promotion.promote(self.config, self.ticket_id, "registry-token", "retention-token", self.transport)

    def test_uploads_verified_layers_and_manifests_by_digest_without_releasing_unretained_image(self):
        self.assertEqual(self.promote()["state"], "awaiting-retention")
        self.assertEqual(len(self.transport.blobs), 3)
        self.assertEqual(len(self.transport.manifests), 3)
        self.assertIn(self.digest, self.transport.manifests)
        self.assertEqual(self.config["images"], [])
        self.assertEqual(build_queue.resolve(self.config, self.request), {"state": "pending"})
        pushes = len([call for call in self.transport.calls if call[0] == "PUT"])
        self.transport.retained = True
        self.transport.retention_architectures = ["amd64"]
        self.assertEqual(self.promote()["state"], "awaiting-retention")
        self.transport.retention_architectures = ["amd64", "arm64"]
        result = self.promote()
        self.assertEqual(result["state"], "retained")
        self.assertEqual(result["retentionReceipt"]["digest"], self.digest)
        self.assertEqual(len([call for call in self.transport.calls if call[0] == "PUT"]), pushes)
        self.assertEqual(self.config["images"], [])

    def test_rejects_unapproved_tenant_origin_or_export_tampering_before_network(self):
        original = copy.deepcopy(self.config)
        self.config["scope"]["workspaceId"] = "other-workspace"
        with self.assertRaises((ValueError, OSError)):
            self.promote()
        self.config = original
        self.config["promotion"]["registryOrigin"] = "https://foreign.test"
        with self.assertRaises(ValueError):
            self.promote()
        self.config["promotion"]["registryOrigin"] = "https://oci.test"
        with (self.export / "image.tar").open("ab") as handle:
            handle.write(b"tampered")
        with self.assertRaises(ValueError):
            self.promote()
        self.assertEqual(self.transport.calls, [])

    def test_refuses_foreign_redirect_and_unsafe_upload_location(self):
        self.transport.upload_location = "https://foreign.test/upload"
        with self.assertRaises(ValueError):
            self.promote()
        self.assertFalse(any(method == "PUT" for method, _ in self.transport.calls))
        self.transport.calls.clear()
        self.transport.upload_location = f"https://oci.test/v2/{self.repository.split('/', 1)[1]}/blobs/uploads/../../secret"
        with self.assertRaises(ValueError):
            self.promote()
        self.assertFalse(any(method == "PUT" for method, _ in self.transport.calls))


if __name__ == "__main__":
    unittest.main()
