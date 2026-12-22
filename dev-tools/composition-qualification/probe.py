"""Trusted host preflight. Never run guest or extension code in this container."""

import ctypes
import fcntl
import json
import os
import platform
import sys
import time


def probe_kvm():
    with open("/dev/kvm", "rb+", buffering=0) as device:
        version = fcntl.ioctl(device, 0xAE00, 0)  # KVM_GET_API_VERSION
        if version != 12:
            raise RuntimeError(f"Unexpected KVM API {version}")
        vm = fcntl.ioctl(device, 0xAE01, 0)  # KVM_CREATE_VM
        try:
            vcpu = fcntl.ioctl(vm, 0xAE41, 0)  # KVM_CREATE_VCPU
            os.close(vcpu)
        finally:
            os.close(vm)
        return {"api": version, "virtualCpusCreated": 1}


def probe_cuda():
    driver = ctypes.CDLL("libcuda.so.1")

    def call(name, *args):
        result = getattr(driver, name)(*args)
        if result:
            raise RuntimeError(f"{name} failed with CUDA status {result}")

    call("cuInit", 0)
    count = ctypes.c_int()
    call("cuDeviceGetCount", ctypes.byref(count))
    if count.value < 1:
        raise RuntimeError("No CUDA devices")
    names = []
    for ordinal in range(count.value):
        device = ctypes.c_int()
        name = ctypes.create_string_buffer(256)
        context = ctypes.c_void_p()
        address = ctypes.c_uint64()
        call("cuDeviceGet", ctypes.byref(device), ordinal)
        call("cuDeviceGetName", name, len(name), device)
        call("cuCtxCreate_v2", ctypes.byref(context), 0, device)
        try:
            payload = os.urandom(4096)
            received = ctypes.create_string_buffer(len(payload))
            size = ctypes.c_size_t(len(payload))
            call("cuMemAlloc_v2", ctypes.byref(address), size)
            try:
                call("cuMemcpyHtoD_v2", address, payload, size)
                call("cuMemcpyDtoH_v2", received, address, size)
                if received.raw != payload:
                    raise RuntimeError("CUDA transfer mismatch")
            finally:
                call("cuMemFree_v2", address)
        finally:
            call("cuCtxDestroy_v2", context)
        names.append(name.value.decode())
    return {"devices": names, "roundTripBytesPerDevice": len(payload)}


def main(devices):
    checks = {"kvm": probe_kvm, "cuda": probe_cuda}
    evidence = {}
    for device in devices:
        start = time.monotonic_ns()
        try:
            evidence[device] = {"available": True, **checks[device]()}
        except (OSError, KeyError, AttributeError, RuntimeError) as error:
            evidence[device] = {"available": False, "error": str(error)}
        evidence[device]["elapsedNs"] = time.monotonic_ns() - start
    print(json.dumps({"architecture": platform.machine(), "preflight": evidence}))
    return 0 if evidence and all(result["available"] for result in evidence.values()) else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
