ARG PYTHON_IMAGE_REFERENCE=python:3.12-slim
FROM ${PYTHON_IMAGE_REFERENCE}

RUN case "$(dpkg --print-architecture)" in amd64) qemu=qemu-system-x86 ;; arm64) qemu=qemu-system-arm ;; *) exit 1 ;; esac && apt-get update && apt-get install -y --no-install-recommends "$qemu" busybox-static && rm -rf /var/lib/apt/lists/*
WORKDIR /qualification
COPY probe.py guest-cuda.py guest-smoke.py test_guest_smoke.py /qualification/
ENTRYPOINT ["python", "-B", "-E", "/qualification/guest-smoke.py"]
