import copy
import hashlib
import json
import shutil
import tempfile
import unittest
from pathlib import Path

import build_guest
import build_queue
from test_build_guest import archive_fixture


class BuildQueueTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        self.queue = self.root / "queue"
        self.queue.mkdir()
        self.export = self.root / "exports"
        self.export.mkdir()
        self.request = {"scope": {"tenantId": "tenant", "workspaceId": "workspace"}, "pin": {"entryId": "entry", "revision": 1},
                        "artifact": {"kind": "source", "repository": "https://example.test/repo", "commit": "a" * 40,
                                     "recipePath": "Dockerfile", "lockfileDigest": "sha256:" + "b" * 64},
                        "architectures": ["amd64", "arm64"]}
        self.config = {"scope": self.request["scope"], "builder": {"queueRoot": str(self.queue), "exportRoot": str(self.export),
                       "boundary": "vm", "isolated": True, "lockfilePath": "requirements.lock", "generation": "generation-1",
                       "repositories": [self.request["artifact"]["repository"]], "retainedRepository": "oci.test/tenant/image",
                       "maxImageBytes": 1024 * 1024}, "images": []}

    def tearDown(self):
        self.temporary.cleanup()

    def resolve(self):
        return build_queue.resolve(self.config, self.request)

    def ticket(self):
        tickets = list(self.queue.glob("*/*/ticket.json"))
        self.assertEqual(len(tickets), 1)
        return tickets[0]

    def guest_result(self):
        path = self.ticket().parent / "run"
        path.mkdir()
        archive = path / "image.tar"
        digest = archive_fixture(archive, self.request["architectures"])
        receipt = {"state": "built", "scope": self.request["scope"], "pin": self.request["pin"], "artifact": self.request["artifact"],
                   "boundary": "vm", "image": {"repository": self.config["builder"]["retainedRepository"], "digest": digest,
                   "architectures": self.request["architectures"]}, "provenance": {"recipeDigest": "sha256:" + "a" * 64,
                   "lockfilePath": self.config["builder"]["lockfilePath"], "archiveDigest": build_guest.digest_bytes(archive.read_bytes()),
                   "archiveBytes": archive.stat().st_size, "ticketId": self.ticket().parent.name}}
        self.write_result(path, receipt)
        return path, receipt

    def write_result(self, path, receipt):
        (path / "result.json").write_text(json.dumps(receipt))

    def test_ticket_is_immutable_idempotent_and_export_waits_for_retention(self):
        self.assertEqual(self.resolve(), {"state": "pending"})
        ticket = self.ticket()
        original = ticket.read_bytes()
        self.assertEqual(ticket.parent.name, hashlib.sha256(original).hexdigest())
        self.assertEqual(self.resolve(), {"state": "pending"})
        self.assertEqual(ticket.read_bytes(), original)
        path, receipt = self.guest_result()
        self.assertEqual(self.resolve(), {"state": "pending"})
        staged = self.export / ticket.parent.parent.name / ticket.parent.name
        self.assertEqual((staged / "image.tar").read_bytes(), (path / "image.tar").read_bytes())
        self.assertEqual(json.loads((staged / "result.json").read_text()), receipt)
        self.config["images"] = [{**receipt["image"], "retention": "until-explicit-release"}]
        self.assertEqual(self.resolve(), {**receipt, "state": "ready"})
        self.assertEqual(self.resolve(), {**receipt, "state": "ready"})

    def test_rejects_changed_ticket_and_unverified_result(self):
        self.resolve()
        ticket = self.ticket()
        original = ticket.read_bytes()
        ticket.write_bytes(b'{"changed":true}')
        with self.assertRaises(ValueError):
            self.resolve()
        ticket.write_bytes(original)
        path, receipt = self.guest_result()
        modified = copy.deepcopy(receipt)
        modified["pin"]["revision"] += 1
        self.write_result(path, modified)
        with self.assertRaises(ValueError):
            self.resolve()
        modified = copy.deepcopy(receipt)
        modified["image"]["repository"] = "unauthorized.test/other"
        self.write_result(path, modified)
        with self.assertRaises(ValueError):
            self.resolve()
        self.write_result(path, receipt)
        with (path / "image.tar").open("ab") as handle:
            handle.write(b"tampered")
        with self.assertRaises(ValueError):
            self.resolve()

    def test_similarly_named_workspaces_and_provisioner_generations_cannot_reuse_results(self):
        self.resolve()
        _, receipt = self.guest_result()
        self.config["images"] = [{**receipt["image"], "retention": "until-explicit-release"}]
        self.assertEqual(self.resolve()["state"], "ready")
        self.config["builder"]["generation"] = "new-generation"
        self.assertEqual(self.resolve()["state"], "pending")
        new_ticket = [path for path in self.queue.glob("*/*/ticket.json") if path.parent.name != receipt["provenance"]["ticketId"]][0]
        prior_run = next(path for path in self.queue.glob("*/*/run"))
        shutil.copytree(prior_run, new_ticket.parent / "run")
        with self.assertRaises(ValueError):
            self.resolve()
        other = copy.deepcopy(self.request)
        other["scope"]["workspaceId"] = "other-workspace"
        with self.assertRaises(ValueError):
            build_queue.resolve(self.config, other)
        self.config["scope"] = other["scope"]
        self.assertEqual(build_queue.resolve(self.config, other)["state"], "pending")

    def test_provisioner_can_report_a_bound_build_failure(self):
        self.resolve()
        ticket = self.ticket()
        run = ticket.parent / "run"
        run.mkdir()
        (run / "failure.json").write_text(json.dumps({"state": "failed", "ticketId": ticket.parent.name, "code": "BUILD_FAILED"}))
        self.assertEqual(self.resolve(), {"state": "failed", "code": "BUILD_FAILED"})
        (run / "image.tar").touch()
        with self.assertRaises(ValueError):
            self.resolve()

    def test_symlink_and_hard_link_results_rejected(self):
        self.resolve()
        path, receipt = self.guest_result()
        archive = path / "image.tar"
        other = self.root / "other.tar"
        archive.rename(other)
        archive.symlink_to(other)
        with self.assertRaises((ValueError, OSError)):
            self.resolve()
        archive.unlink()
        archive.hardlink_to(other)
        with self.assertRaises(ValueError):
            self.resolve()


if __name__ == "__main__":
    unittest.main()
