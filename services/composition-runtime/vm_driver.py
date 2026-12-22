"""Candidate execution driver for a qualified, operator-managed KubeVirt host.

The broker is the sole writer of runtime state. A VMI's phase establishes VM
existence, not application readiness or successful guest execution. A separate
authenticated guest channel supplies application status, operations and usage.
"""

import hashlib
import http.client
import json
import math
import pathlib
import re
import ssl
from urllib.parse import urlencode, urlsplit


PREFIX = "compositions.lixpi.com/"
RUN_LABEL = PREFIX + "runtime"
OWNER = PREFIX + "scope"
COMMAND = PREFIX + "command"
STATE = PREFIX + "state"
PINNED_IMAGE = re.compile(r"[a-zA-Z0-9./:_-]+@sha256:[a-f0-9]{64}\Z")
DNS_NAME = re.compile(r"[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?\Z")
MAX_RESPONSE = 4 * 1024 * 1024
START_FIELDS = {"tenantId", "workspaceId", "runtimeId", "epoch", "targetId", "identityGeneration", "commandId",
                "lifecycle", "image", "entryPoint", "resources", "network", "secrets", "mounts", "credentialHandle"}


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def digest(value):
    return hashlib.sha256(canonical(value).encode()).hexdigest()


def nonempty(value):
    if not isinstance(value, str) or not value or len(value) > 512 or any(ord(ch) < 32 for ch in value):
        raise ValueError("Invalid runtime identity")
    return value


def positive_int(value):
    if type(value) is not int or value <= 0 or value >= 2**53:
        raise ValueError("Invalid positive integer")
    return value


def nonnegative_int(value):
    if type(value) is not int or value < 0 or value >= 2**53:
        raise ValueError("Invalid nonnegative integer")
    return value


def identity(principal, payload):
    scope = [nonempty(principal.get(field)) for field in ("tenantId", "workspaceId")]
    if scope != [payload.get("tenantId"), payload.get("workspaceId")]:
        raise ValueError("Runtime scope mismatch")
    return [*scope, nonempty(payload.get("runtimeId")), positive_int(payload.get("epoch")),
            nonempty(payload.get("targetId")), nonempty(payload.get("identityGeneration"))]


def run_name(principal, payload):
    return "run-" + digest(identity(principal, payload))[:40]


def runtime_identity(principal, payload):
    run = identity(principal, payload)
    return [run[0], run[1], run[2], run[4]]


def volume_name(principal, payload, volume_id):
    runtime = runtime_identity(principal, payload)
    if not nonempty(volume_id).startswith(runtime[2] + ":volume:") or volume_id == runtime[2] + ":volume:":
        raise ValueError("Volume does not belong to the runtime")
    return "vol-" + digest([*runtime, volume_id])[:40]


class Kubernetes:
    def __init__(self, config):
        parsed = urlsplit(config["apiOrigin"])
        if (parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password
                or parsed.path not in ("", "/") or parsed.query or parsed.fragment):
            raise ValueError("A fixed HTTPS Kubernetes API origin is required")
        self.host = parsed.hostname
        self.port = parsed.port or 443
        self.context = ssl.create_default_context(cafile=config["caFile"])
        self.token_file = pathlib.Path(config["tokenFile"])

    def request(self, method, path, body=None):
        connection = http.client.HTTPSConnection(self.host, self.port, context=self.context, timeout=15)
        try:
            token = self.token_file.read_text().strip()
            if not token or any(ch.isspace() for ch in token):
                raise RuntimeError("Invalid Kubernetes API credential")
            headers = {"Authorization": "Bearer " + token, "Accept": "application/json"}
            if body is not None:
                headers["Content-Type"] = "application/json"
            connection.request(method, path, canonical(body).encode() if body is not None else None, headers)
            reply = connection.getresponse()
            data = reply.read(MAX_RESPONSE + 1)
            if len(data) > MAX_RESPONSE:
                raise RuntimeError("Kubernetes response exceeds the driver limit")
            if reply.status in (404, 409):
                return reply.status, None
            if not 200 <= reply.status < 300:
                raise RuntimeError(f"Kubernetes request failed ({reply.status})")
            result = json.loads(data)
            if not isinstance(result, dict):
                raise RuntimeError("Malformed Kubernetes response")
            return reply.status, result
        except (OSError, ValueError, http.client.HTTPException) as error:
            raise RuntimeError("Kubernetes request outcome is unknown") from error
        finally:
            connection.close()


class VMDriver:
    def __init__(self, config, principal, payload, api=None):
        self.config = config
        namespace = config.get("namespace")
        if not isinstance(namespace, str) or not DNS_NAME.fullmatch(namespace):
            raise ValueError("Invalid execution namespace")
        self.principal = principal
        self.payload = payload
        self.identity = identity(principal, payload)
        if self.identity[4] not in config.get("targetIds", []):
            raise ValueError("Target is unavailable on this execution host")
        self.name = run_name(principal, payload)
        self.scope_hash = digest(self.identity)
        self.runtime_hash = digest(runtime_identity(principal, payload))
        self.labels = {RUN_LABEL: self.runtime_hash[:40]}
        self.api = api if api is not None else Kubernetes(config)
        self.core = f"/api/v1/namespaces/{namespace}/"
        self.instances = f"/apis/kubevirt.io/v1/namespaces/{namespace}/virtualmachineinstances"

    def get(self, collection, name):
        status, value = self.api.request("GET", collection + "/" + name)
        if status == 404:
            return None
        if status != 200 or not isinstance(value, dict):
            raise RuntimeError("Kubernetes read is uncertain")
        return value

    def metadata(self, name, ownership, annotations=None):
        return {"name": name, "labels": self.labels, "annotations": {OWNER: ownership, **(annotations or {})}}

    def check_owner(self, value, name, ownership):
        metadata = value.get("metadata", {})
        if (metadata.get("name") != name or metadata.get("annotations", {}).get(OWNER) != ownership
                or metadata.get("labels", {}).get(RUN_LABEL) != self.labels[RUN_LABEL]):
            raise RuntimeError("Runtime resource ownership mismatch")
        return metadata

    def ensure(self, collection, value, ownership):
        name = value["metadata"]["name"]
        status, created = self.api.request("POST", collection, value)
        actual = self.get(collection, name) if status == 409 else created
        if not isinstance(actual, dict):
            raise RuntimeError("Runtime resource creation is uncertain")
        annotations = self.check_owner(actual, name, ownership).get("annotations", {})
        if any(annotations.get(key) != val for key, val in value["metadata"]["annotations"].items()):
            raise RuntimeError("Runtime resource already has a different immutable specification")
        return actual

    @property
    def commands(self):
        return self.core + "configmaps"

    @property
    def claims(self):
        return self.core + "persistentvolumeclaims"

    def command(self):
        value = self.get(self.commands, self.name)
        if value is not None:
            self.check_owner(value, self.name, self.scope_hash)
        return value

    def instance(self):
        value = self.get(self.instances, self.name)
        if value is not None:
            self.check_owner(value, self.name, self.scope_hash)
        return value

    def pvc(self, mount):
        volume_id = mount["volumeId"]
        name = volume_name(self.principal, self.payload, volume_id)
        ownership = digest([*runtime_identity(self.principal, self.payload), volume_id])
        capacity = positive_int(self.config.get("volumeBytes"))
        storage_class = nonempty(self.config.get("storageClass"))
        specification = {"accessModes": ["ReadWriteOnce"], "volumeMode": "Filesystem",
                         "storageClassName": storage_class,
                         "resources": {"requests": {"storage": str(capacity)}}}
        self.ensure(self.claims, {"apiVersion": "v1", "kind": "PersistentVolumeClaim",
                                  "metadata": self.metadata(name, ownership, {COMMAND: digest(specification)}),
                                  "spec": specification}, ownership)
        return name

    def validate_start(self):
        fields = set(self.payload)
        if not START_FIELDS <= fields or fields - START_FIELDS - {"health"}:
            raise ValueError("Invalid guest command fields")
        command = self.payload.copy()
        command.pop("credentialHandle", None)
        if command.get("network") != [] or command.get("secrets") != []:
            raise ValueError("This candidate driver has no qualified network or secret path")
        if command.get("lifecycle") not in ("job", "service"):
            raise ValueError("Unsupported workload lifecycle")
        entry_point = command.get("entryPoint")
        if not isinstance(entry_point, list) or not entry_point or any(
                not isinstance(argument, str) or not argument or len(argument) > 2048 or "\0" in argument for argument in entry_point):
            raise ValueError("Invalid guest entry point")
        image = command.get("image", {})
        repository = nonempty(image.get("repository"))
        image_pin = repository + "@" + nonempty(image.get("digest"))
        if not PINNED_IMAGE.fullmatch(image_pin):
            raise ValueError("An exact workload image digest is required")
        guest_image = self.config.get("guestImage")
        if not isinstance(guest_image, str) or not PINNED_IMAGE.fullmatch(guest_image):
            raise ValueError("An operator-approved guest disk digest is required")
        deliveries = [item for item in self.config.get("images", [])
                      if item.get("image") == image_pin and item.get("guestImage") == guest_image]
        if len(deliveries) != 1:
            raise ValueError("Workload image has no unique qualified offline delivery")
        delivery = deliveries[0]
        if delivery.get("mode") == "preloaded":
            command["imageDelivery"] = {"mode": "preloaded", "image": image_pin}
        elif delivery.get("mode") == "archive":
            archive_disk = delivery.get("archiveDisk")
            archive_sha256 = delivery.get("archiveSha256")
            if (not isinstance(archive_disk, str) or not PINNED_IMAGE.fullmatch(archive_disk)
                    or not isinstance(archive_sha256, str) or not re.fullmatch(r"[a-f0-9]{64}", archive_sha256)):
                raise ValueError("An exact image archive and disk digest are required")
            command["imageDelivery"] = {"mode": "archive", "image": image_pin, "archiveSha256": archive_sha256,
                                        "archiveDisk": archive_disk}
        else:
            raise ValueError("Workload image has no qualified offline delivery method")
        architecture = self.config.get("architecture")
        if architecture not in ("amd64", "arm64") or architecture not in image.get("architectures", []):
            raise ValueError("Unsupported workload architecture")
        resources = command.get("resources", {})
        positive_int(resources.get("cpuMillis"))
        positive_int(resources.get("memoryBytes"))
        nonnegative_int(resources.get("ephemeralBytes"))
        gpu = resources.get("gpu")
        if gpu:
            if positive_int(gpu.get("count")) > 64:
                raise ValueError("Unsupported GPU allocation size")
            nonempty(self.config.get("gpuDevices", {}).get(gpu.get("model")))
        mounts = command.get("mounts")
        if not isinstance(mounts, list) or len(mounts) > 32:
            raise ValueError("Invalid number of volume mounts")
        mount_ids = set()
        for mount in mounts:
            volume_id = mount.get("volumeId")
            if volume_id != self.identity[2] + ":volume:" + nonempty(mount.get("mountId")) or volume_id in mount_ids:
                raise ValueError("Invalid or duplicate volume identity")
            mount_ids.add(volume_id)
            if type(mount.get("persistent")) is not bool or mount.get("access") not in ("read-only", "read-write"):
                raise ValueError("Invalid volume mount mode")
            path = nonempty(mount.get("path"))
            if not re.fullmatch(r"/[a-zA-Z0-9._/-]+", path) or set(path[1:].split("/")) & {"", ".", ".."}:
                raise ValueError("Invalid guest mount path")
        if sum(not mount["persistent"] for mount in mounts) > resources["ephemeralBytes"]:
            raise ValueError("Insufficient temporary disk allocation")
        if len(canonical(command).encode()) > 128 * 1024:
            raise ValueError("Guest command exceeds the driver limit")
        return command

    def specification(self, command):
        resources = command["resources"]
        disks = [{"name": "guest", "disk": {"bus": "virtio"}},
                 {"name": "runtime-command", "disk": {"bus": "virtio", "readOnly": True}, "serial": "LIXPICMD"}]
        volumes = [{"name": "guest", "containerDisk": {"image": self.config["guestImage"], "imagePullPolicy": "IfNotPresent"}},
                   {"name": "runtime-command", "configMap": {"name": self.name, "volumeLabel": "LIXPICMD"}}]
        delivery = command["imageDelivery"]
        if delivery["mode"] == "archive":
            disks.append({"name": "workload-image", "disk": {"bus": "virtio", "readOnly": True}, "serial": "LIXPIIMAGE"})
            volumes.append({"name": "workload-image", "containerDisk": {"image": delivery["archiveDisk"],
                                                                         "imagePullPolicy": "IfNotPresent"}})
        ephemeral_count = sum(not mount["persistent"] for mount in command["mounts"])
        for index, mount in enumerate(command["mounts"]):
            name = f"mount-{index}"
            disk = {"name": name, "disk": {"bus": "virtio", "readOnly": mount["access"] == "read-only"},
                    "serial": f"LIXPIVOL{index}"}
            if mount["persistent"]:
                volume = {"persistentVolumeClaim": {"claimName": self.pvc(mount), "readOnly": mount["access"] == "read-only"}}
            else:
                capacity = resources["ephemeralBytes"] // ephemeral_count
                if capacity <= 0:
                    raise ValueError("Insufficient temporary disk allocation")
                volume = {"emptyDisk": {"capacity": str(capacity)}}
            disks.append(disk)
            volumes.append({"name": name, **volume})
        devices = {"autoattachPodInterface": False, "autoattachSerialConsole": False,
                   "autoattachGraphicsDevice": False, "autoattachVSOCK": self.config.get("vsock") is True,
                   "disks": disks}
        gpu = resources.get("gpu")
        if gpu:
            device = self.config["gpuDevices"][gpu["model"]]
            devices["gpus"] = [{"name": f"gpu-{index}", "deviceName": device} for index in range(gpu["count"])]
        allocation = {"cpu": str(resources["cpuMillis"]) + "m", "memory": str(resources["memoryBytes"]),
                      "ephemeral-storage": str(resources["ephemeralBytes"])}
        return {"architecture": self.config["architecture"], "domain": {
                    "cpu": {"cores": math.ceil(resources["cpuMillis"] / 1000)},
                    "resources": {"requests": allocation, "limits": allocation}, "devices": devices},
                "volumes": volumes, "terminationGracePeriodSeconds": 0}

    def start(self):
        command = self.validate_start()
        command_digest = digest(command)
        previous = self.command()
        if previous is not None:
            annotations = previous["metadata"]["annotations"]
            if annotations.get(STATE) == "stopped":
                return {"outcome": "rejected", "code": "RUNTIME_EPOCH_FENCED"}
            if annotations.get(COMMAND) != command_digest:
                raise ValueError("The run was prepared with a different command")
            if annotations.get(STATE) == "launched":
                return {"outcome": "accepted"}
            if annotations.get(STATE) != "prepared":
                raise RuntimeError("Unknown VM command state")
        else:
            self.ensure(self.commands, {"apiVersion": "v1", "kind": "ConfigMap",
                           "metadata": self.metadata(self.name, self.scope_hash, {STATE: "prepared", COMMAND: command_digest}),
                           "data": {"command.json": canonical(command)}}, self.scope_hash)
        instance = self.instance()
        if instance is None:
            if self.runtime_instances():
                raise RuntimeError("An earlier VM instance must be removed before another epoch can start")
            specification = self.specification(command)
            if self.command()["metadata"]["annotations"].get(STATE) != "prepared":
                return {"outcome": "rejected", "code": "RUNTIME_EPOCH_FENCED"}
            self.ensure(self.instances, {"apiVersion": "kubevirt.io/v1", "kind": "VirtualMachineInstance",
                           "metadata": self.metadata(self.name, self.scope_hash, {COMMAND: command_digest}),
                           "spec": specification}, self.scope_hash)
        elif instance["metadata"]["annotations"].get(COMMAND) != command_digest:
            raise RuntimeError("Existing VM belongs to a different immutable command")
        current = self.command()
        if current is None or current["metadata"]["annotations"].get(STATE) != "prepared":
            raise RuntimeError("VM command changed during start")
        self.set_command_state(current, "launched")
        return {"outcome": "accepted"}

    def delete(self, collection, value):
        metadata = value["metadata"]
        if not metadata.get("uid") or not metadata.get("resourceVersion"):
            raise RuntimeError("Runtime resource lacks deletion preconditions")
        status, _ = self.api.request("DELETE", collection + "/" + metadata["name"], {
            "apiVersion": "v1", "kind": "DeleteOptions", "propagationPolicy": "Foreground",
            "preconditions": {"uid": metadata["uid"], "resourceVersion": metadata["resourceVersion"]}})
        if status == 409:
            raise RuntimeError("Runtime resource changed before deletion")

    def fence(self):
        current = self.command()
        if current is None:
            self.ensure(self.commands, {"apiVersion": "v1", "kind": "ConfigMap",
                         "metadata": self.metadata(self.name, self.scope_hash, {STATE: "stopped"}),
                         "data": {}}, self.scope_hash)
        elif current["metadata"]["annotations"].get(STATE) != "stopped":
            self.set_command_state(current, "stopped")

    def set_command_state(self, current, state):
        current["metadata"]["annotations"][STATE] = state
        status, _ = self.api.request("PUT", self.commands + "/" + self.name, current)
        if status != 200:
            raise RuntimeError("Runtime command state change is uncertain")

    def stop(self):
        self.fence()
        instance = self.instance()
        if instance is not None:
            self.delete(self.instances, instance)
        return None

    def observe(self, now):
        current = self.command()
        instance = self.instance()
        state = "absent"
        marker = current and current["metadata"]["annotations"].get(STATE)
        stopped = marker == "stopped"
        if instance:
            if current is None or instance["metadata"]["annotations"].get(COMMAND) != current["metadata"]["annotations"].get(COMMAND):
                raise RuntimeError("VM command provenance is missing or changed")
            if marker == "prepared":
                # Recover a create that reached Kubernetes before our caller
                # received the acknowledgment and committed the launch marker.
                self.set_command_state(current, "launched")
            phase = instance.get("status", {}).get("phase")
            # The guest may be running, but VM status is not workload readiness.
            state = "running" if phase == "Running" else "starting"
            if phase in ("Succeeded", "Failed"):
                state = "stopped" if stopped else "failed"
        elif stopped:
            state = "stopped"
        elif marker == "launched":
            state = "failed"
        result = {"runtimeId": self.identity[2], "epoch": self.identity[3],
                  "identityGeneration": self.identity[5], "observedAt": now, "state": state,
                  "outputs": [], "usage": [], "usageComplete": state == "absent" and current is None}
        if state == "failed":
            result["failureCode"] = "RUNTIME_VM_EXITED_WITHOUT_GUEST_PROOF"
        return result

    def destroy_volumes(self):
        # Every epoch of this runtime must be fenced and actually removed first.
        if self.runtime_instances():
            raise ValueError("Runtime VM still exists")
        command = self.command()
        if not command or command["metadata"]["annotations"].get(STATE) != "stopped":
            raise ValueError("Runtime epoch has not been fenced")
        volume_ids = self.payload.get("volumeIds")
        if not isinstance(volume_ids, list) or len(volume_ids) > 32:
            raise ValueError("Invalid volume deletion request")
        claims = []
        for volume_id in volume_ids:
            name = volume_name(self.principal, self.payload, volume_id)
            claim = self.get(self.claims, name)
            if claim:
                ownership = digest([*runtime_identity(self.principal, self.payload), volume_id])
                self.check_owner(claim, name, ownership)
                claims.append(claim)
        for claim in claims:
            self.delete(self.claims, claim)
            if self.get(self.claims, claim["metadata"]["name"]):
                raise RuntimeError("Volume removal is still pending")
        return None

    def runtime_instances(self):
        selector = urlencode({"labelSelector": RUN_LABEL + "=" + self.labels[RUN_LABEL]})
        status, result = self.api.request("GET", self.instances + "?" + selector)
        if (status != 200 or not isinstance(result, dict) or not isinstance(result.get("items"), list)
                or result.get("metadata", {}).get("continue")):
            raise RuntimeError("Cannot establish that all runtime VM instances are absent")
        return result["items"]


def handle(config, principal, method, payload, now):
    parts = method.split("/")
    if len(parts) != 2 or parts[0] not in ("customer", "cloud") or parts[1] not in ("start", "observe", "stop", "destroy-volumes"):
        raise ValueError("Unsupported VM driver operation")
    driver = VMDriver(config["vm"], principal, payload)
    if parts[1] == "start":
        return driver.start()
    if parts[1] == "observe":
        return driver.observe(now)
    if parts[1] == "stop":
        return driver.stop()
    return driver.destroy_volumes()
