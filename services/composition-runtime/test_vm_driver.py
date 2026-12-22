import copy
import json
import unittest
from unittest.mock import patch

from vm_driver import COMMAND, OWNER, RUN_LABEL, STATE, VMDriver, run_name, volume_name


PRINCIPAL = {"tenantId": "tenant-a", "workspaceId": "workspace-a", "principalId": "owner", "kind": "user"}
CONFIG = {"namespace": "execution", "targetIds": ["target-a"], "architecture": "amd64",
          "guestImage": "registry.example/guest@sha256:" + "a" * 64, "vsock": True,
          "storageClass": "qualified-storage", "volumeBytes": 1024 * 1024,
          "images": [{"image": "registry.example/workload@sha256:" + "b" * 64,
                      "guestImage": "registry.example/guest@sha256:" + "a" * 64, "mode": "preloaded"}],
          "gpuDevices": {"A100": "nvidia.com/A100"}}
RUN = {"tenantId": "tenant-a", "workspaceId": "workspace-a", "runtimeId": "runtime-a", "epoch": 1,
       "targetId": "target-a", "identityGeneration": "generation-a"}
START = {**RUN, "commandId": "runtime-a:1:start", "lifecycle": "service",
         "image": {"repository": "registry.example/workload", "digest": "sha256:" + "b" * 64,
                   "architectures": ["amd64"]}, "entryPoint": ["python", "worker.py"],
         "resources": {"cpuMillis": 500, "memoryBytes": 128 * 1024 * 1024, "ephemeralBytes": 4096},
         "network": [], "secrets": [], "credentialHandle": "do-not-send-to-guest",
         "mounts": [{"mountId": "state", "path": "/state", "access": "read-write", "persistent": True,
                     "volumeId": "runtime-a:volume:state"},
                    {"mountId": "temp", "path": "/temp", "access": "read-write", "persistent": False,
                     "volumeId": "runtime-a:volume:temp"}]}


class FakeKubernetes:
    def __init__(self):
        self.objects = {}
        self.calls = []
        self.version = 0
        self.fail_after_creation = False
        self.fail_before_creation = False
        self.delay_removal = False

    def request(self, method, path, body=None):
        self.calls.append((method, path, copy.deepcopy(body)))
        if method == "GET" and "?labelSelector=" in path:
            from urllib.parse import parse_qs, urlsplit
            base = path.split("?")[0]
            label_key, label_value = parse_qs(urlsplit(path).query)["labelSelector"][0].split("=")
            return 200, {"items": [copy.deepcopy(value) for key, value in self.objects.items()
                                   if key.startswith(base + "/") and value["metadata"]["labels"].get(label_key) == label_value]}
        if method == "GET":
            if path in self.objects:
                return 200, copy.deepcopy(self.objects[path])
            return 404, None
        if method == "POST":
            if self.fail_before_creation and path.endswith("virtualmachineinstances"):
                raise RuntimeError("VM creation request was lost before reaching API")
            name = body["metadata"]["name"]
            key = path + "/" + name
            if key in self.objects:
                return 409, None
            self.version += 1
            value = copy.deepcopy(body)
            value["metadata"].update({"uid": str(self.version), "resourceVersion": str(self.version)})
            self.objects[key] = value
            if self.fail_after_creation and path.endswith("virtualmachineinstances"):
                raise RuntimeError("VM was created but acknowledgment was lost")
            return 201, copy.deepcopy(value)
        if method == "PUT":
            if self.objects[path]["metadata"]["resourceVersion"] != body["metadata"]["resourceVersion"]:
                return 409, None
            self.version += 1
            value = copy.deepcopy(body)
            value["metadata"]["resourceVersion"] = str(self.version)
            self.objects[path] = value
            return 200, copy.deepcopy(value)
        if method == "DELETE":
            if path not in self.objects:
                return 404, None
            metadata = self.objects[path]["metadata"]
            assert body["preconditions"] == {"uid": metadata["uid"], "resourceVersion": metadata["resourceVersion"]}
            if not self.delay_removal:
                del self.objects[path]
            return 200, {"kind": "Status"}
        raise AssertionError((method, path))


class VMDriverTests(unittest.TestCase):
    def setUp(self):
        self.api = FakeKubernetes()

    def driver(self, payload=RUN, principal=PRINCIPAL, config=CONFIG):
        return VMDriver(config, principal, copy.deepcopy(payload), self.api)

    def test_guest_disk_and_mount_specification_is_isolated(self):
        driver = self.driver(START)
        self.assertEqual(driver.start(), {"outcome": "accepted"})
        spec = driver.instance()["spec"]
        devices = spec["domain"]["devices"]
        self.assertFalse(devices["autoattachPodInterface"])
        self.assertFalse(devices["autoattachSerialConsole"])
        self.assertFalse(devices["autoattachGraphicsDevice"])
        self.assertTrue(devices["autoattachVSOCK"])
        self.assertEqual(spec["volumes"][0]["containerDisk"]["image"], CONFIG["guestImage"])
        self.assertEqual(spec["volumes"][1]["configMap"]["volumeLabel"], "LIXPICMD")
        self.assertTrue(devices["disks"][1]["disk"]["readOnly"])
        self.assertEqual(devices["disks"][2]["serial"], "LIXPIVOL0")
        self.assertEqual(spec["volumes"][2]["persistentVolumeClaim"]["claimName"],
                         volume_name(PRINCIPAL, START, "runtime-a:volume:state"))
        self.assertEqual(spec["volumes"][3]["emptyDisk"]["capacity"], "4096")
        command = json.loads(driver.command()["data"]["command.json"])
        self.assertEqual(command["image"], START["image"])
        self.assertEqual(command["imageDelivery"], {"mode": "preloaded", "image": CONFIG["images"][0]["image"]})
        self.assertNotIn("credentialHandle", command)
        self.assertNotIn(START["credentialHandle"], str(self.api.objects))

    def test_lost_creation_acknowledgment_is_retried_without_duplicate_vm(self):
        self.api.fail_after_creation = True
        with self.assertRaises(RuntimeError):
            self.driver(START).start()
        self.api.fail_after_creation = False
        self.assertEqual(self.driver(START).start(), {"outcome": "accepted"})
        self.assertEqual(self.driver(START).start(), {"outcome": "accepted"})
        vm_creations = [call for call in self.api.calls if call[0] == "POST" and call[1].endswith("virtualmachineinstances")]
        self.assertEqual(len(vm_creations), 1)
        changed = copy.deepcopy(START)
        changed["entryPoint"] = ["another-command"]
        with self.assertRaises(ValueError):
            self.driver(changed).start()

    def test_prepared_missing_vm_is_absent_and_can_resume(self):
        self.api.fail_before_creation = True
        with self.assertRaises(RuntimeError):
            self.driver(START).start()
        self.assertEqual(self.driver().observe(20)["state"], "absent")
        self.assertFalse(self.driver().observe(20)["usageComplete"])
        self.api.fail_before_creation = False
        self.assertEqual(self.driver(START).start(), {"outcome": "accepted"})

    def test_early_stop_is_a_durable_start_fence(self):
        self.driver().stop()
        self.assertEqual(self.driver(START).start(), {"outcome": "rejected", "code": "RUNTIME_EPOCH_FENCED"})
        self.assertIsNone(self.driver().instance())
        self.assertEqual(self.driver().observe(100)["state"], "stopped")

    def test_stop_waits_for_confirmed_removal_and_keeps_persistent_data(self):
        self.driver(START).start()
        self.api.delay_removal = True
        self.driver().stop()
        self.assertEqual(self.driver().observe(100)["state"], "starting")
        self.assertTrue(any("persistentvolumeclaims" in key for key in self.api.objects))
        with self.assertRaises(ValueError):
            self.driver({**RUN, "volumeIds": ["runtime-a:volume:state"]}).destroy_volumes()
        self.api.delay_removal = False
        self.driver().stop()
        self.assertEqual(self.driver().observe(101)["state"], "stopped")
        self.assertTrue(any("persistentvolumeclaims" in key for key in self.api.objects))
        self.driver({**RUN, "volumeIds": ["runtime-a:volume:state"]}).destroy_volumes()
        self.assertFalse(any("persistentvolumeclaims" in key for key in self.api.objects))

    def test_volume_retained_across_epoch_and_other_epoch_blocks_destruction(self):
        self.driver(START).start()
        next_start = {**START, "epoch": 2, "commandId": "runtime-a:2:start"}
        with self.assertRaises(RuntimeError):
            self.driver(next_start).start()
        self.driver().stop()
        self.driver(next_start).start()
        self.assertNotEqual(run_name(PRINCIPAL, START), run_name(PRINCIPAL, next_start))
        self.assertEqual(volume_name(PRINCIPAL, START, "runtime-a:volume:state"),
                         volume_name(PRINCIPAL, next_start, "runtime-a:volume:state"))
        self.assertEqual(sum("persistentvolumeclaims" in key for key in self.api.objects), 1)
        with self.assertRaises(ValueError):
            self.driver({**RUN, "volumeIds": ["runtime-a:volume:state"]}).destroy_volumes()

    def test_other_workspace_and_runtime_cannot_access_same_claim(self):
        foreign = {**START, "workspaceId": "workspace-b"}
        with self.assertRaises(ValueError):
            self.driver(foreign).start()
        other_principal = {**PRINCIPAL, "workspaceId": "workspace-b"}
        self.assertNotEqual(run_name(PRINCIPAL, START), run_name(other_principal, foreign))
        self.assertNotEqual(volume_name(PRINCIPAL, START, "runtime-a:volume:state"),
                            volume_name(other_principal, foreign, "runtime-a:volume:state"))
        with self.assertRaises(ValueError):
            volume_name(PRINCIPAL, START, "other-runtime:volume:state")

    def test_resource_ownership_is_required_even_when_name_matches(self):
        driver = self.driver(START)
        driver.start()
        key = driver.instances + "/" + driver.name
        self.api.objects[key]["metadata"]["annotations"][OWNER] = "foreign"
        with self.assertRaises(RuntimeError):
            driver.observe(100)
        with self.assertRaises(RuntimeError):
            driver.stop()
        self.assertIn(key, self.api.objects)

    def test_no_vm_state_is_reported_as_application_readiness_or_success(self):
        driver = self.driver(START)
        driver.start()
        vm = self.api.objects[driver.instances + "/" + driver.name]
        vm["status"] = {"phase": "Running"}
        self.assertEqual(driver.observe(100)["state"], "running")
        vm["status"] = {"phase": "Succeeded"}
        result = driver.observe(101)
        self.assertEqual(result["state"], "failed")
        self.assertEqual(result["usage"], [])
        self.assertFalse(result["usageComplete"])

    def test_lost_launched_vm_is_failed_and_cannot_be_recreated(self):
        driver = self.driver(START)
        driver.start()
        del self.api.objects[driver.instances + "/" + driver.name]
        self.assertEqual(driver.observe(100)["state"], "failed")
        self.assertEqual(driver.start(), {"outcome": "accepted"})
        self.assertIsNone(driver.instance())

    def test_unqualified_secret_network_and_gpu_requirements_are_rejected(self):
        unsupported = [{**START, "secrets": [{"secretRef": "token", "environmentName": "TOKEN"}]},
                       {**START, "network": [{"host": "external.example", "port": 443}]},
                       {**START, "resources": {**START["resources"], "gpu": {"model": "unknown", "count": 1}}}]
        for command in unsupported:
            with self.subTest(command=command), self.assertRaises(ValueError):
                self.driver(command).start()
        self.assertEqual(self.api.objects, {})

    def test_unpinned_operator_guest_image_is_rejected_before_any_creation(self):
        with self.assertRaises(ValueError):
            self.driver(START, config={**CONFIG, "guestImage": "registry.example/guest:latest"}).start()
        self.assertEqual(self.api.objects, {})

    def test_offline_image_must_match_the_operator_guest_digest(self):
        unprovisioned = {**START, "image": {**START["image"], "digest": "sha256:" + "c" * 64}}
        with self.assertRaises(ValueError):
            self.driver(unprovisioned).start()
        with self.assertRaises(ValueError):
            self.driver(START, config={**CONFIG, "guestImage": "registry.example/guest@sha256:" + "d" * 64}).start()
        with self.assertRaises(ValueError):
            self.driver(START, config={**CONFIG, "images": CONFIG["images"] * 2}).start()
        self.assertEqual(self.api.objects, {})

    def test_exact_image_archive_disk_is_attached_read_only(self):
        delivery = {**CONFIG["images"][0], "mode": "archive", "archiveDisk": "registry.example/archive@sha256:" + "c" * 64,
                    "archiveSha256": "d" * 64}
        driver = self.driver(START, config={**CONFIG, "images": [delivery]})
        driver.start()
        specification = driver.instance()["spec"]
        self.assertEqual(specification["domain"]["devices"]["disks"][2], {"name": "workload-image",
                         "disk": {"bus": "virtio", "readOnly": True}, "serial": "LIXPIIMAGE"})
        self.assertEqual(specification["volumes"][2]["containerDisk"]["image"], delivery["archiveDisk"])
        command = json.loads(driver.command()["data"]["command.json"])
        self.assertEqual(command["imageDelivery"], {"mode": "archive", "image": delivery["image"],
                         "archiveSha256": delivery["archiveSha256"], "archiveDisk": delivery["archiveDisk"]})

    def test_archive_requires_both_exact_archive_digests(self):
        mapping = {**CONFIG["images"][0], "mode": "archive", "archiveDisk": "registry.example/archive:latest",
                   "archiveSha256": "d" * 64}
        with self.assertRaises(ValueError):
            self.driver(START, config={**CONFIG, "images": [mapping]}).start()
        mapping["archiveDisk"] = "registry.example/archive@sha256:" + "c" * 64
        mapping["archiveSha256"] = "invalid"
        with self.assertRaises(ValueError):
            self.driver(START, config={**CONFIG, "images": [mapping]}).start()
        self.assertEqual(self.api.objects, {})

    def test_api_error_never_means_vm_absence(self):
        with patch.object(self.api, "request", side_effect=RuntimeError("connection lost")):
            with self.assertRaises(RuntimeError):
                self.driver().observe(100)


if __name__ == "__main__":
    unittest.main()
