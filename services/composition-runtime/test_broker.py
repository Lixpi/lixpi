import hashlib
import http.client
import json
from pathlib import Path
import ssl
import subprocess
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

import broker
import notifications
import guest
import relay
import server
import test_billing
import vm_driver
from test_vm_driver import FakeKubernetes


class ExecutionTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        (self.root / "identity").write_text("local")
        self.scope = {"tenantId": "tenant", "workspaceId": "workspace"}
        self.principal = {**self.scope, "kind": "user", "principalId": "user"}
        self.end = time.time_ns() // 1000000 + 90000
        self.target = {"targetId": "cloud", "kind": "cloud", "tenantId": "tenant",
                       "workspaceIds": ["workspace"], "identity": {"generation": "one", "expiresAt": self.end},
                       "isolation": {"boundary": "vm", "evidenceId": "fixture", "dedicatedToWorkload": True,
                                     "defaultDenyNetwork": True, "freshWritableState": True},
                       "connected": True, "architectures": ["amd64"], "gpus": [],
                       "limits": {"cpuMillis": 100, "memoryBytes": 1024, "ephemeralBytes": 0}}
        self.evidence = {"target": self.target, "validatedGeneration": "one", "gpuModels": [],
                         "expiresAt": self.end, "isolationChecked": True, "meteringChecked": True,
                         "startupMs": 5, "measuredCostMicros": 0}
        self.image = {"repository": "fixture.local/pinned", "digest": "sha256:" + "a" * 64}
        self.config = {**test_billing.config(), "scope": self.scope, "targets": [self.evidence],
                       "images": [{**self.image, "architectures": ["amd64"], "retention": "until-explicit-release"}],
                       "vm": {"vsock": True}, "relay": {"certFile": "cert", "keyFile": "key", "caFile": "ca"},
                       "grants": [{"action": action, "principalId": "user", "kind": "user", "expiresAt": self.end}
                                  for action in ("workload.launch", "operation.invoke", "compute.spend", "data.export", "data.import")]}
        disk = "fixture.local/guest@sha256:" + "b" * 64
        self.config["vm"].update(architecture="amd64", guestImage=disk, images=[
            {"mode": "preloaded", "guestImage": disk, "image": "fixture.local/pinned@" + self.image["digest"]},
        ])
        self.settings = {"stateIdentity": "local", "workspaces": [self.config]}
        self.ref = {**self.scope, "runtimeId": "r1", "targetId": "cloud", "epoch": 1, "identityGeneration": "one"}
        self.descriptor = {"artifact": {"kind": "image", **self.image}, "architectures": ["amd64"],
                           "entryPoint": ["python3", "app.py"], "secrets": [], "network": [],
                           "resources": {"cpuMillis": 1, "memoryBytes": 1, "ephemeralBytes": 0},
                           "operations": [{"operationId": "infer", "permissions": []}], "mounts": [],
                           "lifecycle": "service", "workloadId": "endpoint"}
        self.pin = {"entryId": "fixture/endpoint", "revision": 1}
        self.resolve = {**self.ref, "scope": self.scope, "descriptor": self.descriptor,
                        "pin": self.pin, "buildId": "r1:fixture"}

    def call(self, method, payload, principal=None):
        result = broker.dispatch(self.root, self.settings, method,
                                 {"principal": principal or self.principal, "payload": payload})
        self.assertEqual(result["workspaceId"], (principal or self.principal)["workspaceId"])
        return result["result"]

    def test_warning_delivery_retries_after_restart_without_exposing_workspaces(self):
        notice = {"tenantId": "tenant", "payerId": "payer", "noticeId": "first", "runtimeIds": ["private"],
                  "kind": "balance-exhausted", "suspendAt": self.end}
        self.call("billing/notify", notice)
        self.settings["billingNotifications"] = [{"tenantId": "tenant", "payerId": "another", "tokenFile": "file"}]
        attempts = []

        def deliver(item, method, path, message, key):
            attempts.append((message, key))
            return {"accepted": True, "deliveryId": key if len(attempts) > 1 else "wrong"}

        self.assertEqual(notifications.flush(self.root, self.settings, deliver), 0)
        self.assertEqual(attempts, [])
        self.settings["billingNotifications"][0]["payerId"] = "payer"
        self.assertEqual(notifications.flush(self.root, self.settings, deliver), 0)
        self.assertEqual(notifications.flush(self.root, self.settings, deliver), 1)
        self.call("billing/notify", notice)
        self.assertEqual(notifications.flush(self.root, self.settings, deliver), 0)
        self.assertEqual(attempts[0], attempts[1])
        self.assertNotIn("runtimeIds", attempts[0][0])
        self.assertEqual(attempts[0][0]["suspendAt"], self.end)

    def prepare(self):
        resolved = self.call("artifacts/resolve", self.resolve)
        credential = self.call("credentials/issue", {**self.ref, "scope": self.scope, "secretRefs": []})
        return {**self.ref, "credentialHandle": credential, "commandId": "r1:1:start",
                "image": resolved["image"], **{k: self.descriptor[k] for k in
                    ("entryPoint", "resources", "network", "secrets", "mounts", "lifecycle")}}

    def fund(self):
        rate = self.call("billing/quote", {"scope": self.scope, "targetId": "cloud",
                                          "lifecycle": "service", "resources": self.descriptor["resources"]})
        reply = self.call("billing/authorize", {"tenantId": "tenant", "runtimeId": "r1", "payerId": rate["payerId"],
                           "rateId": rate["rateId"], "limitMicros": 80, "envelopeId": "r1:1:envelope:1"})
        self.assertEqual(reply["state"], "authorized")

    def test_server_over_real_tls_fails_closed_and_rechecks_config(self):
        subprocess.run(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256",
                        "-nodes", "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1",
                        "-keyout", "server.key", "-out", "server.crt", "-days", "1"],
                       cwd=self.root, check=True, capture_output=True)
        token = "a" * 48
        (self.root / "api.token").write_text(token)
        settings = self.root / "workspaces.json"
        settings.write_text(json.dumps(self.settings))
        host = server.RuntimeServer(("127.0.0.1", 0), self.root, self.root)
        self.addCleanup(host.server_close)
        threading.Thread(target=host.serve_forever, daemon=True).start()
        self.addCleanup(host.shutdown)
        context = ssl.create_default_context(cafile=self.root / "server.crt")

        def post(path, credential=token, payload=None):
            connection = http.client.HTTPSConnection(*host.server_address, context=context, timeout=3)
            self.addCleanup(connection.close)
            body = json.dumps({"principal": self.principal, "payload": payload or {}})
            connection.request("POST", path, body, {"Authorization": "Bearer " + credential,
                                                    "Content-Type": "application/json"})
            response = connection.getresponse()
            return response.status, json.loads(response.read())
        self.assertEqual(post("/v1/targets/qualified", "fake")[0], 403)
        self.assertEqual(post("/v1/targets/qualified"), (200, {**self.scope, "result": [self.evidence]}))
        self.assertEqual(post("/v1/targets/qualified", payload={"scope": {"tenantId": "other"}})[0], 403)
        self.assertEqual(post("/v1/unregistered/start")[0], 403)
        self.evidence["isolationChecked"] = False
        settings.write_text(json.dumps(self.settings))
        self.assertEqual(post("/v1/targets/qualified")[0], 403)

    def test_workspace_principal_and_state_fences(self):
        request = {"principal": self.principal, "action": "workload.launch", "resource": {}}
        self.assertTrue(self.call("access/authorize", request)["grantId"])
        request["resource"] = {"permission": "private.read"}
        request["action"] = "operation.invoke"
        self.assertIsNone(self.call("access/authorize", request))
        with self.assertRaises(ValueError):
            self.call("access/authorize", request, {**self.principal, "kind": "agent"})
        with self.assertRaises(ValueError):
            self.call("targets/qualified", {}, {**self.principal, "tenantId": "other"})
        (self.root / "identity").write_text("wrong")
        with self.assertRaises(ValueError):
            self.call("targets/qualified", {})

    def test_only_exact_job_and_image_may_start_and_stop_is_a_durable_fence(self):
        command = self.prepare()
        with patch.object(vm_driver, "handle", return_value={"outcome": "accepted"}) as driver:
            with self.assertRaises(ValueError):
                self.call("cloud/start", command)
            self.fund()
            for changes in ({"entryPoint": ["other"]}, {"credentialHandle": "foreign"},
                            {"epoch": 2}, {"identityGeneration": "rotated"}, {"image": {**self.image, "digest": "tag"}}):
                with self.assertRaises(ValueError):
                    self.call("cloud/start", {**command, **changes})
            driver.assert_not_called()
            for _ in range(2):
                self.assertEqual(self.call("cloud/start", command), {"outcome": "accepted"})
            driver.assert_called_once()
            driver.return_value = None
            self.call("cloud/stop", {**self.ref, "commandId": "r1:1:stop", "graceMs": 0})
            self.assertEqual(self.call("cloud/start", command)["outcome"], "rejected")
            self.assertEqual(driver.call_count, 2)

    def test_lost_start_reply_reconciles_without_restarting_and_usage_survives_outage(self):
        command = self.prepare()
        self.fund()
        observed = {**self.ref, "state": "running", "outputs": []}
        with patch.object(vm_driver, "handle", side_effect=RuntimeError("lost acknowledgment")) as driver:
            with self.assertRaises(RuntimeError):
                self.call("cloud/start", command)
            driver.assert_called_once()
        self.config["billing"]["available"] = False
        observed["observedAt"] = time.time_ns() // 1000000 + 2
        time.sleep(.01)
        with patch.object(vm_driver, "handle", return_value=observed), patch.object(broker, "guest_call", return_value={"state": "ready"}):
            report = self.call("cloud/observe", {**self.ref, "afterUsageSequence": 0})
            self.assertEqual(report["state"], "ready")
            replay = self.call("cloud/observe", {**self.ref, "afterUsageSequence": 0})
            self.assertEqual(report["usage"], replay["usage"])
        self.assertEqual([row["sequence"] for row in report["usage"]], [1, 2])
        receipt = {**report["usage"][0], "streamId": "r1:compute:1", "tenantId": "tenant", "runtimeId": "r1",
                   "receiptId": broker.fingerprint(["tenant", "r1:compute:1", 1]), "rateId": "rate-1", "payerId": "payer"}
        with self.assertRaises(RuntimeError):
            self.call("billing/settle", receipt)
        self.config["billing"]["available"] = True
        with self.assertRaises(ValueError):
            self.call("billing/settle", {**receipt, "quantity": 2000})
        receipt["settlementWorkspaceId"] = self.scope["workspaceId"]
        settled = self.call("billing/settle", receipt)
        self.assertEqual(settled, self.call("billing/settle", receipt))
        other = {**self.principal, "workspaceId": "other"}
        account = {"payerId": "unrelated"}
        self.settings["workspaces"].append({"scope": {**self.scope, "workspaceId": "other"}, "billing": account})
        with self.assertRaises(ValueError):
            self.call("billing/settle", receipt, other)
        account["payerId"] = "payer"
        self.assertEqual(settled, self.call("billing/settle", receipt, other))

    def test_retained_storage_meter_runs_after_stop_and_closes_only_on_destruction(self):
        self.config["vm"]["volumeBytes"] = 100
        self.descriptor["mounts"] = [{"mountId": "model", "path": "/model", "persistent": True, "access": "read-write"}]
        command = self.prepare()
        volume = "r1:volume:model"
        command["mounts"] = [{**self.descriptor["mounts"][0], "volumeId": volume}]
        self.fund()
        with patch.object(vm_driver, "handle", return_value={"outcome": "accepted"}):
            self.call("cloud/start", command)
            self.call("cloud/stop", {**self.ref, "commandId": "r1:1:stop", "graceMs": 0})
        observed = {**self.ref, "observedAt": time.time_ns() // 1000000, "state": "stopped", "outputs": []}
        with patch.object(vm_driver, "handle", return_value=observed):
            self.call("cloud/observe", {**self.ref, "afterUsageSequence": 0})
        self.config["billing"]["available"] = False
        time.sleep(.01)
        intervals = self.call("cloud/storage", {**self.ref, "afterUsageSequence": 0})
        self.assertEqual(intervals[0]["quantity"], 100)
        self.assertEqual(intervals[0]["resource"], "storage-bytes")
        with patch.object(vm_driver, "handle", return_value=None):
            self.call("cloud/destroy-volumes", {**self.ref, "volumeIds": [volume]})
        final = self.call("cloud/storage", {**self.ref, "afterUsageSequence": 0})
        self.assertEqual(final[0], intervals[0])
        time.sleep(.01)
        self.assertEqual(self.call("cloud/storage", {**self.ref, "afterUsageSequence": len(final)}), [])
        self.config["billing"]["available"] = True
        receipt = {**final[0], "tenantId": "tenant", "payerId": "payer", "runtimeId": "r1",
                   "streamId": "r1:storage", "rateId": "rate-1",
                   "receiptId": broker.fingerprint(["tenant", "r1:storage", 1])}
        self.assertEqual(self.call("billing/settle", receipt), self.call("billing/settle", receipt))

    def test_source_receipt_needs_exact_provenance_and_retention(self):
        artifact = {"kind": "source", "repository": "https://example.invalid/app", "commit": "a" * 40,
                    "recipePath": "Dockerfile", "lockfileDigest": "sha256:" + "4" * 64}
        self.descriptor["artifact"] = artifact
        self.config["builder"] = {"isolated": True, "boundary": "vm", "expiresAt": self.end,
                                  "repositories": [artifact["repository"]]}
        receipt = {"state": "ready", "scope": self.scope, "pin": self.pin, "image": self.image,
                   "boundary": "vm", "artifact": artifact}
        with patch.object(broker.transport, "request", return_value={**receipt, "boundary": "container"}):
            with self.assertRaises(ValueError):
                self.call("artifacts/resolve", self.resolve)
        with patch.object(broker.transport, "request", return_value=receipt) as build:
            first = self.call("artifacts/resolve", self.resolve)
            self.assertEqual(first["build"]["commit"], artifact["commit"])
            self.assertEqual(self.call("artifacts/resolve", self.resolve), first)
            build.assert_called_once()
        self.config["vm"]["images"] = []
        self.assertEqual(self.call("artifacts/resolve", self.resolve), {"state": "pending"})
        self.config["images"] = []
        with self.assertRaises(ValueError):
            self.call("artifacts/resolve", self.resolve)

    def test_external_endpoint_is_operator_pinned(self):
        endpoint = {"origin": "https://fixture.invalid", "method": "POST", "path": "/lookup"}
        self.config["connections"] = {"third": {"origin": endpoint["origin"],
                                      "routes": [{"method": "POST", "path": "/lookup"}]}}
        request = {"connectionId": "third", "endpoint": endpoint, "input": {}}
        with patch.object(broker.transport, "request", return_value={"id": 1}) as call:
            self.assertEqual(self.call("external/invoke", request)["output"], {"id": 1})
            for field, value in (("origin", "https://other.invalid"), ("path", "/other"), ("method", "PUT")):
                with self.assertRaises(ValueError):
                    self.call("external/invoke", {**request, "endpoint": {**endpoint, field: value}})
            call.assert_called_once()

    def test_dispatch_through_vm_driver_and_scoped_relay_to_a_service_then_a_job(self):
        self.config["vm"].update(namespace="fixture", targetIds=["cloud"])
        self.descriptor["health"] = {"port": 8080, "path": "/health", "timeoutMs": 1000}
        api = FakeKubernetes()
        cert = b"scoped relay test certificate"
        workspace = {"vm": self.config["vm"], "scope": self.scope,
                     "clientCertificateSha256": [hashlib.sha256(cert).hexdigest()]}
        relay_config = {"workspaces": [workspace]}
        process = {"Running": True, "Pid": 42}
        def forward(settings, verb, path, command):
            def exchange(_, message):
                name = guest.run_id(message["payload"])
                config_map = api.objects["/api/v1/namespaces/fixture/configmaps/" + name]
                launched = json.loads(config_map["data"]["command.json"])
                self.assertNotIn("credentialHandle", launched)
                with patch.object(guest, "podman", return_value=json.dumps(process)), patch.object(
                        guest, "in_namespace", return_value={"output": "fixture"}):
                    return {"run": name, "result": guest.handle(launched, message)}
            return relay.forward(relay_config, cert, path, command, exchange_guest=exchange)

        def boot(command):
            self.assertEqual(self.call("cloud/start", command)["outcome"], "accepted")
            name = guest.run_id(command)
            instance = api.objects["/apis/kubevirt.io/v1/namespaces/fixture/virtualmachineinstances/" + name]
            instance["status"] = {"phase": "Running"}

        with patch.object(vm_driver, "Kubernetes", return_value=api), patch.object(relay, "virtctl_command", return_value=[]), patch.object(
                broker.transport, "request", side_effect=forward):
            command = self.prepare()
            command["health"] = self.descriptor["health"]
            self.fund()
            boot(command)
            seen = self.call("cloud/observe", {**self.ref, "afterUsageSequence": 0})
            self.assertEqual(seen["state"], "ready")
            reply = self.call("workloads/invoke", {**self.ref, "operationId": "infer", "input": {},
                              "idempotencyKey": "request-1"})
            self.assertEqual(reply, {"outcome": "completed", "output": {"output": "fixture"}})
            self.call("cloud/stop", {**self.ref, "commandId": "r1:1:stop", "graceMs": 100})
            self.assertEqual(self.call("cloud/observe", {**self.ref, "afterUsageSequence": 0})["state"], "stopped")
            self.call("billing/close", {"envelopeId": "r1:1:envelope:1"})

            self.descriptor.update(lifecycle="job", workloadId="training", operations=[])
            del self.descriptor["health"]
            self.ref.update(runtimeId="r2")
            self.resolve.update(runtimeId="r2", buildId="r2:fixture")
            self.target.update(kind="customer")
            self.ref.update(epoch=1)
            job = self.prepare()
            job["commandId"] = "r2:1:start"
            self.assertEqual(self.call("customer/start", job)["outcome"], "accepted")
            name = guest.run_id(job)
            path = "/apis/kubevirt.io/v1/namespaces/fixture/virtualmachineinstances/" + name
            api.objects[path]["status"] = {"phase": "Running"}
            process.update(Running=False, Status="exited", ExitCode=0)
            self.assertEqual(self.call("customer/observe", {**self.ref, "afterUsageSequence": 0})["state"], "succeeded")
            self.assertNotIn(path, api.objects)

    def test_transfer_rechecks_import_and_export_and_never_follows_links(self):
        source = {"resourceId": "dataset", "revision": "one"}
        original = self.root / "source"
        inbox = self.root / "inbox"
        original.mkdir()
        inbox.mkdir()
        (original / "a").write_bytes(b"sample")
        (original / "b").write_bytes(b"hidden")
        metadata = {"sha256": hashlib.sha256(b"sample").hexdigest(), "bytes": 6}
        self.config["sources"] = [{"source": source, "root": str(original), "files": {"a": metadata, "b": metadata}}]
        route = {"destination": {"kind": "workspace"}, "identity": {"kind": "workspace", "workspaceId": "workspace"},
                 "root": str(inbox)}
        self.config["inboxes"] = [route]
        query = {"scope": self.scope, "source": source, "subset": {"kind": "paths", "paths": ["a"]}}
        info = self.call("data/describe", query)
        move = {**query, "transferId": "move", "destination": route["destination"], "purpose": "training",
                "destinationIdentity": route["identity"], "digest": info["digest"], "maximumBytes": 6,
                "accessExpiresAt": self.end}
        grant = self.config["grants"].pop()
        with self.assertRaises(ValueError):
            self.call("data/move", move)
        self.assertFalse(list(inbox.iterdir()))
        self.config["grants"].append(grant)
        result = self.call("data/move", move)
        self.assertEqual(self.call("data/move", move), result)
        output, = inbox.iterdir()
        self.assertEqual([p.name for p in output.iterdir()], ["a"])
        self.assertEqual((output / "a").read_bytes(), b"sample")
        (original / "a").unlink()
        (original / "a").symlink_to(original / "b")
        with self.assertRaises(OSError):
            self.call("data/move", {**move, "transferId": "bad"})
        self.assertEqual([output], list(inbox.iterdir()))
        self.call("data/revoke", {"transferId": "move"})
        with self.assertRaises(ValueError):
            self.call("data/move", move)

    def test_guest_never_pulls_or_executes_a_changed_run(self):
        command = self.prepare()
        self.assertEqual(guest.run_id(command), vm_driver.run_name(self.principal, command))
        args = guest.launch_args(command, self.root)
        self.assertIn("--network=none", args)
        self.assertIn("--pull=never", args)
        self.assertEqual(args[-1], self.image["repository"] + "@" + self.image["digest"])
        command["imageDelivery"] = {"mode": "preloaded", "image": args[-1]}
        with patch.object(guest, "podman", return_value=json.dumps([args[-1]])):
            guest.prepare_image(command, self.root)
        with patch.object(guest, "podman", return_value="[]"):
            with self.assertRaises(ValueError):
                guest.prepare_image(command, self.root)
        command["imageDelivery"]["mode"] = "archive"
        with self.assertRaises(ValueError):
            guest.prepare_image(command, self.root)
        message = {"action": "status", "payload": self.ref}
        with patch.object(guest, "podman", return_value=b'{"Running":true,"Pid":543}'), patch.object(guest, "in_namespace") as rpc:
            command["health"] = {"port": 8080, "path": "/health", "timeoutMs": 1000}
            self.assertEqual(guest.handle(command, message), {"state": "ready"})
            with self.assertRaises(ValueError):
                guest.handle(command, {**message, "payload": {**self.ref, "epoch": 2}})
            rpc.assert_called_once()
        with patch.object(guest, "podman", return_value=b'{"Running":false,"ExitCode":0,"Status":"exited"}'):
            self.assertEqual(guest.handle({**command, "lifecycle": "job"}, message)["state"], "succeeded")
