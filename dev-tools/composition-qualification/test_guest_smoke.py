import importlib.util
import io
import json
import pathlib
import tempfile
import unittest
from unittest.mock import patch


SPEC = importlib.util.spec_from_file_location("guest_smoke", pathlib.Path(__file__).with_name("guest-smoke.py"))
GUEST = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(GUEST)
CUDA_SPEC = importlib.util.spec_from_file_location("guest_cuda", pathlib.Path(__file__).with_name("guest-cuda.py"))
CUDA = importlib.util.module_from_spec(CUDA_SPEC)
CUDA_SPEC.loader.exec_module(CUDA)


class GuestSmokeTest(unittest.TestCase):
    def test_guest_probe_and_host_agree_on_the_boot_challenge(self):
        nonce = "d" * 32
        arguments = f"console=ttyS0 lixpi_qualification_nonce={nonce}"
        proof = {"devices": ["fixture"], "roundTripBytesPerDevice": 4096}
        with patch.object(CUDA.pathlib.Path, "read_text", side_effect=[arguments, "0"]):
            with patch.object(CUDA, "probe_cuda", return_value=proof), patch("sys.stdout", new_callable=io.StringIO) as console:
                CUDA.main()
        lines = console.getvalue().splitlines()
        self.assertEqual(lines[0], f"LIXPI_KVM_GUEST_OK {nonce} {CUDA.platform.machine()} 0")
        self.assertEqual(lines[1], f"LIXPI_CUDA_GUEST_OK {nonce} {json.dumps(proof)}")
        self.assertEqual(GUEST.gpu_result(console.getvalue(), nonce)["model"], "fixture")

    def test_gpu_guest_requests_only_the_designated_function_and_kvm(self):
        command = GUEST.qemu_command("x86_64", "/guest/kernel", "/guest/gpu-initramfs", "nonce", "0000:43:00.0")
        self.assertEqual(command[command.index("-device") + 1], "vfio-pci,host=0000:43:00.0,rombar=0")
        self.assertEqual(command[command.index("-accel") + 1], "kvm")
        self.assertEqual(command[command.index("-nic") + 1], "none")
        self.assertEqual(command.count("-device"), 1)

    def test_gpu_probe_requires_singleton_group_and_iommu(self):
        pci = "0000:43:00.0"
        with tempfile.TemporaryDirectory() as scratch:
            root = pathlib.Path(scratch)
            controller = root / "bus/pci/devices" / pci
            controller.mkdir(parents=True)
            (controller / "vendor").write_text("0x10de")
            (controller / "class").write_text("0x030200")
            (root / "vfio-pci").mkdir()
            (controller / "driver").symlink_to(root / "vfio-pci")
            group = root / "kernel/iommu_groups/11"
            (group / "devices").mkdir(parents=True)
            (controller / "iommu_group").symlink_to(group)
            (group / "devices" / pci).symlink_to(controller)
            unsafe = root / "module/vfio/parameters/enable_unsafe_noiommu_mode"
            unsafe.parent.mkdir(parents=True)
            unsafe.write_text("N")
            GUEST.validate_gpu(pci, "11", root)
            unsafe.write_text("Y")
            with self.assertRaisesRegex(RuntimeError, "IOMMU protection"):
                GUEST.validate_gpu(pci, "11", root)
            unsafe.write_text("N")
            (group / "devices/0000:43:00.1").touch()
            with self.assertRaisesRegex(RuntimeError, "only device"):
                GUEST.validate_gpu(pci, "11", root)
            with self.assertRaisesRegex(RuntimeError, "PCI address"):
                GUEST.validate_gpu(pci + ",multifunction=on", "11", root)

    def test_guest_must_report_one_device_and_match_the_boot_challenge(self):
        proof = 'LIXPI_CUDA_GUEST_OK nonce {"devices":["fixture"],"roundTripBytesPerDevice":4096}'
        self.assertEqual(GUEST.gpu_result(proof, "nonce")["model"], "fixture")
        for invalid in (proof.replace("nonce", "stale"), proof + "\n" + proof,
                        proof.replace("4096", "0"), proof.replace('"fixture"', '"a","b"')):
            with self.assertRaises(RuntimeError):
                GUEST.gpu_result(invalid, "nonce")

    def test_guest_command_forces_native_kvm_and_has_no_external_devices(self):
        for architecture in ("x86_64", "aarch64"):
            command = GUEST.qemu_command(architecture, "/guest/kernel", "/tmp/initramfs", "nonce")
            self.assertEqual(command[command.index("-accel") + 1], "kvm")
            self.assertEqual(command[command.index("-cpu") + 1], "host")
            self.assertEqual(command[command.index("-nic") + 1], "none")
            self.assertEqual(command[command.index("-monitor") + 1], "none")
            self.assertNotIn("-drive", command)
            self.assertNotIn("-virtfs", command)
            self.assertNotIn("-device", command)
            self.assertIn("lixpi_qualification_nonce=nonce", command[-1])

    def test_kernel_digest_must_match_before_hardware_probe(self):
        with tempfile.TemporaryDirectory() as scratch:
            kernel = pathlib.Path(scratch) / "kernel"
            kernel.write_bytes(b"trusted fixture")
            with patch.object(GUEST, "probe_kvm") as probe:
                with self.assertRaisesRegex(RuntimeError, "digest mismatch"):
                    GUEST.boot(kernel, "a" * 64, kernel, 1)
                probe.assert_not_called()

    def test_kvm_failure_stops_before_starting_qemu(self):
        with tempfile.TemporaryDirectory() as scratch:
            kernel = pathlib.Path(scratch) / "kernel"
            kernel.write_bytes(b"trusted fixture")
            with patch.object(GUEST, "probe_kvm", side_effect=OSError("KVM unavailable")):
                with patch.object(GUEST.subprocess, "run") as run:
                    with self.assertRaisesRegex(OSError, "KVM unavailable"):
                        GUEST.boot(kernel, GUEST.file_digest(kernel), kernel, 1)
                    run.assert_not_called()

    def test_initramfs_contains_only_fixture_files(self):
        with tempfile.TemporaryDirectory() as scratch:
            busybox = pathlib.Path(scratch) / "busybox"
            archive = pathlib.Path(scratch) / "archive"
            busybox.write_bytes(b"fixture executable")
            GUEST.initramfs(archive, busybox)
            content = archive.read_bytes()
            self.assertTrue(content.startswith(b"070701"))
            self.assertIn(b"bin/busybox\0", content)
            self.assertIn(b"dev/console\0", content)
            self.assertIn(b"LIXPI_KVM_GUEST_OK", content)
            self.assertIn(b"TRAILER!!!\0", content)


if __name__ == "__main__":
    unittest.main()
