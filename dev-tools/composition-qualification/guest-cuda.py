"""Run only inside the trusted GPU guest after its NVIDIA driver is ready."""

import json
import pathlib
import platform
import re

from probe import probe_cuda


def main():
    arguments = pathlib.Path("/proc/cmdline").read_text().split()
    nonce, = [item.split("=", 1)[1] for item in arguments if item.startswith("lixpi_qualification_nonce=")]
    if not re.fullmatch("[a-f0-9]{32}", nonce):
        raise RuntimeError("Invalid boot challenge")
    cpu = pathlib.Path("/sys/devices/system/cpu/online").read_text().strip()
    result = probe_cuda()
    print(f"LIXPI_KVM_GUEST_OK {nonce} {platform.machine()} {cpu}", flush=True)
    print(f"LIXPI_CUDA_GUEST_OK {nonce} {json.dumps(result)}", flush=True)


if __name__ == "__main__":
    main()
