import copy
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import build_driver
import build_guest
import build_queue
from test_build_guest import archive_fixture
from test_vm_driver import FakeKubernetes


class BuildDriverTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        root = Path(self.temporary.name)
        self.queue = root / "queue"
        self.queue.mkdir()
        scope = {"tenantId": "tenant", "workspaceId": "workspace"}
        artifact = {"kind": "source", "repository": "https://example.test/source", "commit": "a" * 40,
                    "recipePath": "Dockerfile", "lockfileDigest": "sha256:" + "c" * 64}
        self.request = {"scope": scope, "pin": {"entryId": "entry", "revision": 1}, "artifact": artifact, "architectures": ["amd64"]}
        self.workspace = {"scope": scope, "builder": {"queueRoot": str(self.queue), "boundary": "vm", "isolated": True,
                          "generation": "build-1", "repositories": [artifact["repository"]], "retainedRepository": "oci.test/tenant/build",
                          "lockfilePath": "requirements.lock", "maxImageBytes": 1024 * 1024, "timeoutSeconds": 20,
                          "transferSeconds": 8, "maxFileBytes": 1024, "maxSourceBytes": 4096, "maxFiles": 30,
                          "architectures": ["amd64"], "expiresAt": 100_000},
                          "vm": {"namespace": "qualified-builds", "guestImage": "oci.test/build@sha256:" + "b" * 64,
                                 "architecture": "amd64", "resources": {"cpuMillis": 1000, "memoryBytes": 128 * 1024 * 1024,
                                                                         "ephemeralBytes": 8 * 1024 * 1024},
                                 "sources": [{"repository": artifact["repository"], "commit": artifact["commit"],
                                              "sourceDisk": "oci.test/source@sha256:" + "d" * 64}]}}
        build_queue.resolve(self.workspace, self.request)
        self.directory = next(self.queue.glob("*/*/ticket.json")).parent
        self.api = FakeKubernetes()
        self.channel_calls = []

    def tearDown(self):
        self.temporary.cleanup()

    def vm(self, workspace=None, ticket=None, ticket_id=None):
        workspace = workspace or self.workspace
        ticket = ticket or build_queue.read_json(self.directory / "ticket.json")
        return build_driver.BuildVM(workspace, ticket, ticket_id or self.directory.name, self.api)

    def reconcile(self, now=1000, channel=None, workspace=None):
        with patch("build_driver.virtctl_command", return_value=["approved-virtctl"]):
            return build_driver.reconcile_ticket(workspace or self.workspace, self.directory, now, self.vm, channel or self.success)

    def running(self):
        self.reconcile()
        vm = self.vm()
        self.api.objects[vm.instances + "/" + vm.name]["status"] = {"phase": "Running"}

    def success(self, command, ticket_id, stage, maximum, timeout):
        self.channel_calls.append(ticket_id)
        image_path = stage / "image.tar"
        digest = archive_fixture(image_path, self.request["architectures"])
        result = {"state": "built", "scope": self.request["scope"], "pin": self.request["pin"], "artifact": self.request["artifact"],
                  "boundary": "vm", "image": {"repository": self.workspace["builder"]["retainedRepository"],
                                                "digest": digest, "architectures": self.request["architectures"]},
                  "provenance": {"recipeDigest": "sha256:" + "b" * 64, "lockfilePath": "requirements.lock",
                                 "archiveDigest": build_guest.digest_bytes(image_path.read_bytes()),
                                 "archiveBytes": image_path.stat().st_size, "ticketId": ticket_id}}
        (stage / "result.json").write_text(json.dumps(result))
        return "built"

    def test_immutable_guest_disks_and_atomic_verified_result(self):
        self.running()
        vm = self.vm()
        spec = vm.instance()["spec"]
        devices = spec["domain"]["devices"]
        self.assertFalse(devices["autoattachPodInterface"])
        self.assertFalse(devices["autoattachSerialConsole"])
        self.assertTrue(devices["autoattachVSOCK"])
        self.assertEqual(spec["volumes"][0]["containerDisk"]["image"], self.workspace["vm"]["guestImage"])
        self.assertEqual(spec["volumes"][2]["containerDisk"]["image"], self.workspace["vm"]["sources"][0]["sourceDisk"])
        self.assertTrue(devices["disks"][2]["disk"]["readOnly"])
        self.assertEqual(spec["volumes"][1]["configMap"]["volumeLabel"], "LIXPIJOB")
        job = json.loads(vm.command()["data"]["job.json"])
        self.assertTrue(job["provisioning"]["offline"])
        self.assertEqual(job["provisioning"]["bareRepository"], "/mnt/LIXPISRC/repository.git")
        self.assertEqual(job["provisioning"]["ticketId"], self.directory.name)
        self.assertEqual(self.reconcile(2000), "complete")
        self.assertIsNone(vm.instance())
        self.assertTrue((self.directory / "cleanup.json").exists())
        self.assertTrue((self.directory / "run/image.tar").exists())
        result = build_queue.read_json(self.directory / "run/result.json")
        self.assertEqual(build_queue.resolve(self.workspace, self.request), {"state": "pending"})
        self.workspace["images"] = [{**result["image"], "retention": "until-explicit-release"}]
        self.assertEqual(build_queue.resolve(self.workspace, self.request)["state"], "ready")
        self.assertEqual(self.reconcile(3000), "complete")
        self.assertEqual(self.channel_calls, [self.directory.name])

    def test_unprovisioned_source_and_mutated_ticket_cannot_allocate(self):
        self.workspace["vm"]["sources"][0]["commit"] = "b" * 40
        self.assertEqual(self.reconcile(), "pending")
        self.assertEqual(self.api.objects, {})
        ticket = self.directory / "ticket.json"
        modified = build_queue.read_json(ticket)
        modified["request"]["scope"]["workspaceId"] = "other"
        ticket.write_text(json.dumps(modified))
        with self.assertRaises(ValueError):
            self.reconcile()
        self.assertEqual(self.api.objects, {})

    def test_expired_qualification_does_not_allocate_and_tears_down_existing_vm(self):
        self.workspace["builder"]["expiresAt"] = 500
        self.assertEqual(self.reconcile(), "pending")
        self.assertEqual(self.api.objects, {})
        self.workspace["builder"]["expiresAt"] = 5000
        self.running()
        self.assertEqual(self.reconcile(6000), "complete")
        self.assertEqual(build_queue.resolve(self.workspace, self.request), {"state": "failed", "code": "BUILD_FAILED"})

    def test_lost_creation_response_does_not_spawn_second_vm(self):
        self.api.fail_after_creation = True
        with self.assertRaises(RuntimeError):
            self.reconcile()
        self.api.fail_after_creation = False
        self.assertEqual(self.reconcile(2000), "pending")
        posts = [call for call in self.api.calls if call[0] == "POST" and call[1].endswith("virtualmachineinstances")]
        self.assertEqual(len(posts), 1)

    def test_admitted_vm_with_an_unexpected_network_is_removed(self):
        self.running()
        vm = self.vm()
        self.api.objects[vm.instances + "/" + vm.name]["spec"]["networks"] = [{"name": "unexpected", "pod": {}}]
        self.assertEqual(self.reconcile(2000), "complete")
        self.assertIsNone(vm.instance())
        self.assertEqual(self.channel_calls, [])
        self.assertTrue((self.directory / "run/failure.json").exists())

    def test_uncertain_transfer_is_retried_until_deadline_with_no_result(self):
        self.running()

        def unavailable(*args):
            raise RuntimeError("No response")

        self.assertEqual(self.reconcile(2000, unavailable), "pending")
        self.assertIsNotNone(self.vm().instance())
        self.assertFalse((self.directory / "run").exists())
        self.api.delay_removal = True
        self.assertEqual(self.reconcile(21001, unavailable), "pending")
        self.assertFalse((self.directory / "run").exists())
        self.api.delay_removal = False
        self.assertEqual(self.reconcile(22000, unavailable), "complete")
        self.assertEqual(build_queue.resolve(self.workspace, self.request), {"state": "failed", "code": "BUILD_FAILED"})

    def test_tampered_result_is_never_published_as_success(self):
        self.running()

        def tampered(command, ticket_id, stage, maximum, timeout):
            self.success(command, ticket_id, stage, maximum, timeout)
            with (stage / "image.tar").open("ab") as output:
                output.write(b"modified")
            return "built"

        self.assertEqual(self.reconcile(2000, tampered), "complete")
        self.assertTrue((self.directory / "run/failure.json").exists())
        self.assertFalse((self.directory / "run/image.tar").exists())

    def test_committed_result_survives_teardown_retry(self):
        self.running()
        self.api.delay_removal = True
        self.assertEqual(self.reconcile(2000), "pending")
        self.assertTrue((self.directory / "run/result.json").exists())
        self.assertFalse((self.directory / "cleanup.json").exists())
        self.api.delay_removal = False
        self.assertEqual(self.reconcile(3000), "complete")
        self.assertEqual(self.channel_calls, [self.directory.name])


if __name__ == "__main__":
    unittest.main()
