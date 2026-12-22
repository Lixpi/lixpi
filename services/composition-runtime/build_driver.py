"""Reconcile immutable source-build tickets on a qualified KubeVirt build host."""

import fcntl
import os
from pathlib import Path
import re
import shutil
import stat
import sys
import tarfile
import tempfile
import time

import build_channel
import build_guest
import build_queue
from relay import virtctl_command
from vm_driver import COMMAND, PINNED_IMAGE, STATE, VMDriver, digest, positive_int


DEADLINE = "compositions.lixpi.com/build-deadline-ms"
TICKET = re.compile(r"[a-f0-9]{64}\Z")


def require(condition):
    if not condition:
        raise ValueError("Build ticket or provisioner configuration did not match")


def read_ticket(workspace, directory):
    ticket = build_queue.read_json(directory / "ticket.json")
    require(set(ticket) == {"request", "boundary", "generation", "retainedRepository", "lockfilePath", "maxImageBytes"})
    require(build_queue.fingerprint(ticket) == directory.name)
    request = ticket["request"]
    require(set(request) == {"scope", "pin", "artifact", "architectures"})
    require(request["scope"] == workspace["scope"] and build_queue.fingerprint(request["scope"]) == directory.parent.name)
    artifact = request["artifact"]
    require(set(artifact) == {"kind", "repository", "commit", "recipePath", "lockfileDigest"})
    require(artifact["kind"] == "source" and bool(build_guest.COMMIT.fullmatch(artifact["commit"])))
    require(build_guest.DIGEST.fullmatch(artifact["lockfileDigest"]))
    build_guest.clean_path(artifact["recipePath"])
    build_guest.clean_path(ticket["lockfilePath"])
    require(ticket["boundary"] == "vm" and isinstance(ticket["generation"], str) and ticket["generation"])
    positive_int(ticket["maxImageBytes"])
    architectures = request["architectures"]
    require(isinstance(architectures, list) and architectures and len(architectures) == len(set(architectures)))
    require(set(architectures).issubset({"amd64", "arm64"}))
    return ticket


def approved_source(workspace, ticket):
    builder = workspace["builder"]
    vm = workspace["vm"]
    request = ticket["request"]
    artifact = request["artifact"]
    require(builder["isolated"] is True and builder["boundary"] == "vm")
    require(all(ticket[field] == builder[field] for field in ("generation", "retainedRepository", "lockfilePath", "maxImageBytes")))
    require(artifact["repository"] in builder["repositories"])
    source = [item for item in vm["sources"] if item["repository"] == artifact["repository"] and item["commit"] == artifact["commit"]]
    if not source:
        return None
    require(len(source) == 1 and PINNED_IMAGE.fullmatch(source[0]["sourceDisk"]))
    require(PINNED_IMAGE.fullmatch(vm["guestImage"]))
    require(vm["architecture"] in ("amd64", "arm64"))
    require(set(request["architectures"]).issubset(set(builder["architectures"])))
    return source[0]


def make_job(workspace, ticket, ticket_id):
    builder = workspace["builder"]
    request = ticket["request"]
    limits = {field: positive_int(builder[field]) for field in ("timeoutSeconds", "maxFileBytes", "maxSourceBytes", "maxFiles", "maxImageBytes")}
    return {"request": request, "provisioning": {
        "scope": request["scope"], "pin": request["pin"], "sourceRepository": request["artifact"]["repository"],
        "disposable": True, "offline": True, "boundary": "vm", "bareRepository": str(build_channel.SOURCE_ROOT / "repository.git"),
        "buildkitSocket": build_channel.BUILDKIT_SOCKET, "lockfilePath": ticket["lockfilePath"],
        "retainedRepository": ticket["retainedRepository"], "architectures": builder["architectures"],
        "limits": limits, "ticketId": ticket_id}}


class BuildVM(VMDriver):
    def __init__(self, workspace, ticket, ticket_id, api=None):
        principal = workspace["scope"]
        payload = {**principal, "runtimeId": ticket_id, "epoch": 1, "targetId": "build", "identityGeneration": ticket["generation"]}
        super().__init__({**workspace["vm"], "targetIds": ["build"]}, principal, payload, api)
        self.name = "build-" + ticket_id[:40]
        self.workspace = workspace
        self.ticket = ticket
        self.ticket_id = ticket_id

    def build_specification(self, source):
        resources = self.config["resources"]
        cpu = positive_int(resources["cpuMillis"])
        memory = positive_int(resources["memoryBytes"])
        scratch = positive_int(resources["ephemeralBytes"])
        require(scratch >= self.ticket["maxImageBytes"])
        disks = [{"name": "guest", "disk": {"bus": "virtio"}},
                 {"name": "job", "disk": {"bus": "virtio", "readOnly": True}, "serial": "LIXPIJOB"},
                 {"name": "source", "disk": {"bus": "virtio", "readOnly": True}, "serial": "LIXPISRC"}]
        volumes = [{"name": "guest", "containerDisk": {"image": self.config["guestImage"], "imagePullPolicy": "IfNotPresent"}},
                   {"name": "job", "configMap": {"name": self.name, "volumeLabel": "LIXPIJOB"}},
                   {"name": "source", "containerDisk": {"image": source["sourceDisk"], "imagePullPolicy": "IfNotPresent"}}]
        limits = {"cpu": str(cpu) + "m", "memory": str(memory), "ephemeral-storage": str(scratch)}
        return {"architecture": self.config["architecture"], "terminationGracePeriodSeconds": 0,
                "domain": {"cpu": {"cores": (cpu + 999) // 1000}, "resources": {"requests": limits, "limits": limits},
                           "devices": {"autoattachPodInterface": False, "autoattachGraphicsDevice": False,
                                       "autoattachSerialConsole": False, "autoattachVSOCK": True, "disks": disks}},
                "volumes": volumes}

    def prepare(self, source, now):
        job = make_job(self.workspace, self.ticket, self.ticket_id)
        specification = self.build_specification(source)
        command_digest = digest([job, specification])
        marker = self.command()
        if marker is None:
            data = build_queue.canonical(job)
            require(len(data) <= 128 * 1024)
            timeout = positive_int(self.workspace["builder"]["timeoutSeconds"])
            deadline = now + 1000 * timeout
            marker = self.ensure(self.commands, {"apiVersion": "v1", "kind": "ConfigMap",
                                 "metadata": self.metadata(self.name, self.scope_hash,
                                                           {STATE: "prepared", COMMAND: command_digest, DEADLINE: str(deadline)}),
                                 "data": {"job.json": data.decode()}}, self.scope_hash)
        annotations = marker["metadata"]["annotations"]
        require(annotations[STATE] in ("prepared", "launched"))
        if annotations[COMMAND] != command_digest or marker["data"].get("job.json") != build_queue.canonical(job).decode():
            raise RuntimeError("Immutable build VM specification changed")
        instance = self.instance()
        if instance is None and annotations[STATE] == "prepared" and int(annotations[DEADLINE]) > now:
            instance = self.ensure(self.instances, {"apiVersion": "kubevirt.io/v1", "kind": "VirtualMachineInstance",
                                                   "metadata": self.metadata(self.name, self.scope_hash, {COMMAND: command_digest}),
                                                   "spec": specification}, self.scope_hash)
        if instance is not None:
            require(instance["metadata"]["annotations"].get(COMMAND) == command_digest)
            self.validate_instance(instance, specification)
            if annotations[STATE] == "prepared":
                self.set_command_state(marker, "launched")
        return instance

    def validate_instance(self, instance, expected):
        actual = instance["spec"]
        require(actual["architecture"] == expected["architecture"] and not actual.get("networks"))
        devices = actual["domain"]["devices"]
        desired = expected["domain"]["devices"]
        for property_name in ("autoattachPodInterface", "autoattachGraphicsDevice", "autoattachSerialConsole", "autoattachVSOCK"):
            require(devices.get(property_name) is desired[property_name])
        require(not devices.get("interfaces") and not devices.get("hostDevices") and not devices.get("gpus"))
        actual_volumes = {volume["name"]: volume for volume in actual["volumes"]}
        actual_disks = {disk["name"]: disk for disk in devices["disks"]}
        require(len(actual_volumes) == len(actual["volumes"]) == len(expected["volumes"]))
        require(len(actual_disks) == len(devices["disks"]) == len(desired["disks"]))
        for volume in expected["volumes"]:
            item = actual_volumes[volume["name"]]
            for field in ("containerDisk", "configMap"):
                if field in volume:
                    require(all(item[field].get(key) == value for key, value in volume[field].items()))
        for disk in desired["disks"]:
            item = actual_disks[disk["name"]]
            if disk.get("serial"):
                require(item.get("serial") == disk["serial"] and item["disk"].get("readOnly") is True)


def sync_directory(path):
    descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def publish_directory(stage, directory):
    destination = directory / "run"
    sync_directory(stage)
    if os.path.lexists(destination):
        raise RuntimeError("Build result was already published")
    stage.rename(destination)
    sync_directory(directory)


def publish_failure(directory, ticket_id):
    stage = Path(tempfile.mkdtemp(prefix=".failure-", dir=directory))
    try:
        with (stage / "failure.json").open("xb") as output:
            output.write(build_queue.canonical({"state": "failed", "ticketId": ticket_id, "code": "BUILD_FAILED"}))
            output.flush()
            os.fsync(output.fileno())
        publish_directory(stage, directory)
    finally:
        if stage.exists():
            shutil.rmtree(stage)


def mark_cleanup(vm, directory):
    build_queue.publish_ticket(directory / "cleanup.json", {"ticketId": vm.ticket_id, "vm": vm.name, "state": "removed"})
    sync_directory(directory)


def teardown(vm, directory):
    vm.stop()
    if vm.instance() is not None:
        return False
    if not os.path.lexists(directory / "run"):
        publish_failure(directory, vm.ticket_id)
    mark_cleanup(vm, directory)
    return True


def receive(vm, instance, directory, channel, now):
    before = instance["metadata"].get("uid")
    if not before or instance["metadata"].get("deletionTimestamp"):
        raise RuntimeError("Build VM identity is unavailable")
    stage = Path(tempfile.mkdtemp(prefix=".incoming-", dir=directory))
    try:
        deadline = int(vm.command()["metadata"]["annotations"][DEADLINE])
        timeout = min(positive_int(vm.workspace["builder"]["transferSeconds"]), (deadline - now) / 1000)
        if timeout <= 0:
            raise RuntimeError("Build deadline expired")
        state = channel(virtctl_command(vm.workspace, vm.name), vm.ticket_id, stage, vm.ticket["maxImageBytes"], timeout)
        current = vm.instance()
        if not current or current["metadata"].get("uid") != before or current["metadata"].get("deletionTimestamp"):
            raise RuntimeError("Build VM changed during result transfer")
        if state == "built":
            with tempfile.TemporaryDirectory(prefix=".verify-", dir=directory) as verification:
                build_queue.verified_result(stage, vm.ticket, Path(verification) / "image.tar")
            publish_directory(stage, directory)
        elif state != "failed":
            raise ValueError("Unknown build result")
    finally:
        if stage.exists():
            shutil.rmtree(stage)


def reconcile_ticket(workspace, directory, now, vm_factory=BuildVM, channel=build_channel.fetch):
    ticket = read_ticket(workspace, directory)
    cleanup = directory / "cleanup.json"
    vm_name = "build-" + directory.name[:40]
    if os.path.lexists(cleanup):
        require(build_queue.read_json(cleanup) == {"ticketId": directory.name, "vm": vm_name, "state": "removed"})
        require(os.path.lexists(directory / "run"))
        return "complete"
    vm = vm_factory(workspace, ticket, directory.name)
    marker = vm.command()
    if os.path.lexists(directory / "run"):
        build_guest.no_symlinks(directory / "run", stat.S_ISDIR)
        return "complete" if teardown(vm, directory) else "pending"
    if marker:
        annotations = marker["metadata"]["annotations"]
        if annotations.get(STATE) == "stopped" or int(annotations[DEADLINE]) <= now:
            return "complete" if teardown(vm, directory) else "pending"
    builder = workspace["builder"]
    if builder["expiresAt"] <= now:
        return "complete" if marker and teardown(vm, directory) else "pending"
    source = approved_source(workspace, ticket)
    if source is None:
        return "pending"
    try:
        instance = vm.prepare(source, now)
    except (ValueError, KeyError, TypeError, AttributeError):
        # An admitted VM that differs from the fixed offline specification
        # has unknown isolation. Terminate this disposable build immediately.
        if vm.command() is not None:
            return "complete" if teardown(vm, directory) else "pending"
        raise
    if instance is None:
        return "complete" if teardown(vm, directory) else "pending"
    phase = instance.get("status", {}).get("phase")
    if phase in ("Succeeded", "Failed"):
        return "complete" if teardown(vm, directory) else "pending"
    if phase != "Running":
        return "pending"
    try:
        receive(vm, instance, directory, channel, now)
    except (ValueError, KeyError, TypeError, AttributeError, OverflowError, RecursionError, tarfile.TarError, EOFError):
        # Malformed or mismatched guest bytes must never reach the queue reader.
        return "complete" if teardown(vm, directory) else "pending"
    except RuntimeError:
        # A missing reply is uncertain until the immutable deadline expires.
        return "pending"
    return "complete" if teardown(vm, directory) else "pending"


def reconcile_directory(workspace, directory, now):
    build_guest.no_symlinks(directory, stat.S_ISDIR)
    descriptor = os.open(directory / ".driver.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, mode=0o600)
    try:
        metadata = os.fstat(descriptor)
        require(stat.S_ISREG(metadata.st_mode) and metadata.st_nlink == 1)
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return "pending"
        return reconcile_ticket(workspace, directory, now)
    finally:
        os.close(descriptor)


def reconcile_all(config, now):
    for workspace in config["workspaces"]:
        scope = build_queue.fingerprint(workspace["scope"])
        directory = build_queue.fixed_directory(Path(workspace["builder"]["queueRoot"]), scope)
        for child in sorted(directory.iterdir()):
            if TICKET.fullmatch(child.name):
                try:
                    reconcile_directory(workspace, child, now)
                except (ValueError, KeyError, TypeError, OSError, RuntimeError) as error:
                    print("Build ticket unavailable", type(error).__name__, file=sys.stderr)


def main():
    os.umask(0o077)
    path = Path("/etc/lixpi-build-driver/driver.json")
    while True:
        try:
            config = build_queue.read_json(path)
            reconcile_all(config, time.time_ns() // 1000000)
        except (ValueError, KeyError, TypeError, OSError, RuntimeError) as error:
            print("Build driver unavailable", type(error).__name__, file=sys.stderr)
        time.sleep(2)


if __name__ == "__main__":
    main()
