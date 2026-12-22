"""Boot a trusted qualification kernel with a minimal initramfs using KVM."""

import argparse
import hashlib
import json
import os
import pathlib
import platform
import re
import secrets
import stat
import subprocess
import sys
import tempfile
import time

from probe import probe_kvm


def file_digest(path):
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for block in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def append_entry(archive, name, mode, content=b"", device=(0, 0)):
    # Linux accepts the newc CPIO format as the early root filesystem.
    encoded_name = name.encode() + b"\0"
    fields = [
        0, mode, 0, 0, 1, 0, len(content), 0, 0,
        device[0], device[1], len(encoded_name), 0,
    ]
    archive.extend(b"070701" + b"".join(f"{value:08x}".encode() for value in fields))
    archive.extend(encoded_name)
    archive.extend(b"\0" * (-len(archive) % 4))
    archive.extend(content)
    archive.extend(b"\0" * (-len(archive) % 4))


INIT = b"""#!/bin/busybox sh
set -e
/bin/busybox mount -t proc proc /proc
/bin/busybox mount -t sysfs sysfs /sys
nonce=''
for argument in $(/bin/busybox cat /proc/cmdline); do
    case "$argument" in
        lixpi_qualification_nonce=*) nonce="${argument#*=}" ;;
    esac
done
test "$$" = 1
test -n "$nonce"
arch=$(/bin/busybox uname -m)
cpu=$(/bin/busybox cat /sys/devices/system/cpu/online)
echo "LIXPI_KVM_GUEST_OK $nonce $arch $cpu"
/bin/busybox poweroff -f
"""


def initramfs(path, busybox):
    archive = bytearray()
    for directory in ("bin", "proc", "sys", "dev"):
        append_entry(archive, directory, stat.S_IFDIR | 0o755)
    append_entry(archive, "dev/console", stat.S_IFCHR | 0o600, device=(5, 1))
    append_entry(archive, "dev/null", stat.S_IFCHR | 0o666, device=(1, 3))
    append_entry(archive, "bin/busybox", stat.S_IFREG | 0o755, busybox.read_bytes())
    append_entry(archive, "init", stat.S_IFREG | 0o755, INIT)
    append_entry(archive, "TRAILER!!!", 0)
    path.write_bytes(archive)


def validate_gpu(pci, group, sysfs=pathlib.Path("/sys")):
    if not re.fullmatch(r"[0-9a-f]{4}:[0-9a-f]{2}:[01][0-9a-f]\.[0-7]", pci):
        raise RuntimeError("Specify a complete PCI address for an isolated GPU")
    if not re.fullmatch(r"0|[1-9][0-9]{0,7}", group):
        raise RuntimeError("Specify the exact numeric IOMMU group")
    device = sysfs / "bus/pci/devices" / pci
    if (device / "vendor").read_text().strip() != "0x10de" or not (device / "class").read_text().startswith("0x03"):
        raise RuntimeError("The requested device is not an NVIDIA display controller")
    if (device / "driver").resolve(strict=True).name != "vfio-pci":
        raise RuntimeError("Use a dedicated device already assigned to vfio-pci")
    isolated = (sysfs / "kernel/iommu_groups" / group).resolve(strict=True)
    if (device / "iommu_group").resolve(strict=True) != isolated or [item.name for item in (isolated / "devices").iterdir()] != [pci]:
        raise RuntimeError("The selected GPU must be the only device in its IOMMU group")
    if (sysfs / "module/vfio/parameters/enable_unsafe_noiommu_mode").read_text().strip() not in ("N", "0"):
        raise RuntimeError("VFIO requires IOMMU protection")


def qemu_command(machine, kernel, initial_ramdisk, nonce, gpu=None):
    architectures = {
        "x86_64": ("qemu-system-x86_64", "q35", "ttyS0"),
        "aarch64": ("qemu-system-aarch64", "virt", "ttyAMA0"),
    }
    if machine not in architectures:
        raise RuntimeError(f"No approved KVM fixture for host architecture {machine}")
    binary, board, console = architectures[machine]
    return [
        binary, "-no-user-config", "-nodefaults", "-machine", board,
        "-accel", "kvm", "-cpu", "host", "-smp", "1", "-m", "4096M" if gpu else "256M",
        "-display", "none", "-serial", "stdio", "-monitor", "none",
        "-nic", "none", "-no-reboot",
        "-sandbox", "on,obsolete=deny,elevateprivileges=deny,spawn=deny,resourcecontrol=deny",
        "-kernel", str(kernel), "-initrd", str(initial_ramdisk),
        *(["-device", f"vfio-pci,host={gpu},rombar=0"] if gpu else []),
        "-append", f"console={console} panic=1 quiet rdinit=/init lixpi_qualification_nonce={nonce}",
    ]


def gpu_result(output, nonce):
    prefix = f"LIXPI_CUDA_GUEST_OK {nonce} "
    proofs = [line[len(prefix):] for line in output.splitlines() if line.startswith(prefix)]
    if len(proofs) != 1:
        raise RuntimeError("Missing or duplicate guest CUDA proof")
    proof = json.loads(proofs[0])
    if (not isinstance(proof, dict) or not isinstance(proof.get("devices"), list)
            or len(proof["devices"]) != 1 or not isinstance(proof["devices"][0], str)
            or not proof["devices"][0] or proof.get("roundTripBytesPerDevice") != 4096):
        raise RuntimeError("Invalid guest CUDA proof")
    return {"model": proof["devices"][0], "roundTripBytes": 4096}


def boot(kernel, expected_digest, busybox, timeout, gpu=None):
    if not re.fullmatch("[a-f0-9]{64}", expected_digest):
        raise RuntimeError("Provide the trusted kernel's exact SHA-256 digest")
    if file_digest(kernel) != expected_digest:
        raise RuntimeError("Qualification kernel digest mismatch")
    if gpu:
        validate_gpu(gpu["address"], gpu["group"])
        if not re.fullmatch("[a-f0-9]{64}", gpu["digest"]) or file_digest(gpu["ramdisk"]) != gpu["digest"]:
            raise RuntimeError("GPU initramfs digest mismatch")
    evidence = probe_kvm()
    machine = platform.machine()
    nonce = secrets.token_hex(16)
    with tempfile.TemporaryDirectory(prefix="lixpi-guest-") as scratch:
        if gpu:
            ramdisk = gpu["ramdisk"]
        else:
            ramdisk = pathlib.Path(scratch) / "initramfs.cpio"
            initramfs(ramdisk, busybox)
        command = qemu_command(machine, kernel, ramdisk, nonce, gpu["address"] if gpu else None)
        qemu_version = subprocess.run(
            [command[0], "--version"], capture_output=True,
            check=True, text=True, timeout=5,
        ).stdout.splitlines()[0]
        start = time.monotonic_ns()
        result = subprocess.run(command, capture_output=True, timeout=timeout)
        elapsed = time.monotonic_ns() - start
        output = result.stdout.decode("utf-8", errors="replace")
        marker = f"LIXPI_KVM_GUEST_OK {nonce} {machine} 0"
        if result.returncode != 0 or marker not in output.splitlines():
            diagnostic = result.stderr.decode("utf-8", errors="replace")[-2048:]
            raise RuntimeError(f"KVM guest did not complete the one-CPU boot proof: exit {result.returncode}; {diagnostic}")
        return {
            "available": True,
            "architecture": machine,
            "accelerator": "kvm",
            "qemuVersion": qemu_version,
            "kernelSha256": expected_digest,
            "initramfsSha256": file_digest(ramdisk),
            "guestCpu": "0",
            "elapsedNs": elapsed,
            "guestGpu": gpu_result(output, nonce) if gpu else "not-qualified",
            **evidence,
        }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--self-test", action="store_true")
    parser.add_argument("--guest-gpu", action="store_true")
    options = parser.parse_args()
    if options.self_test:
        import unittest
        suite = unittest.defaultTestLoader.discover("/qualification", pattern="test_guest_smoke.py")
        return 0 if unittest.TextTestRunner().run(suite).wasSuccessful() else 1
    try:
        gpu = {
            "address": os.environ.get("COMPOSITION_QUALIFICATION_PCI", ""),
            "group": os.environ.get("COMPOSITION_QUALIFICATION_GROUP", ""),
            "ramdisk": pathlib.Path("/guest/gpu-initramfs"),
            "digest": os.environ.get("COMPOSITION_QUALIFICATION_GPU_SHA256", ""),
        } if options.guest_gpu else None
        result = boot(
            pathlib.Path("/guest/kernel"),
            os.environ.get("COMPOSITION_QUALIFICATION_KERNEL_SHA256", ""),
            pathlib.Path("/bin/busybox"),
            120 if gpu else 45,
            gpu,
        )
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        result = {"available": False, "architecture": platform.machine(), "error": str(error), "guestGpu": "not-qualified"}
    print(json.dumps({"guestBoot": result}))
    return 0 if result["available"] else 1


if __name__ == "__main__":
    sys.exit(main())
