import copy
import hashlib
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

from relay import exchange, forward, virtctl_command
from test_vm_driver import CONFIG, PRINCIPAL, RUN, START, FakeKubernetes
from vm_driver import VMDriver, run_name


CERTIFICATE = b"fixture certificate DER bytes"
SCOPE = {"tenantId": PRINCIPAL["tenantId"], "workspaceId": PRINCIPAL["workspaceId"]}
WORKSPACE = {"scope": SCOPE, "clientCertificateSha256": [hashlib.sha256(CERTIFICATE).hexdigest()],
             "vm": {**CONFIG, "apiOrigin": "https://fixed-kube.example", "caFile": "/etc/relay/kube-ca.crt"}}
RUN_NAME = run_name(PRINCIPAL, RUN)


class RelayTests(unittest.TestCase):
    def setUp(self):
        self.config = {"workspaces": [WORKSPACE]}
        self.api = FakeKubernetes()
        driver = VMDriver(CONFIG, PRINCIPAL, START, self.api)
        driver.start()
        self.vm_key = driver.instances + "/" + driver.name
        self.api.objects[self.vm_key]["status"] = {"phase": "Running"}
        self.forwarded = []

    def driver(self, config, principal, payload):
        return VMDriver(config, principal, payload, self.api)

    def guest(self, command, message):
        self.forwarded.append((command, message))
        return {"run": RUN_NAME, "result": {"state": "ready"}}

    def call(self, payload=RUN, action="status", run=RUN_NAME, certificate=CERTIFICATE, guest=None):
        with patch("relay.virtctl_command", return_value=["trusted-command"]):
            return forward(self.config, certificate, f"/v1/runs/{run}/{action}", payload,
                           self.driver, guest or self.guest)

    def test_exact_scoped_status_and_invocation_are_forwarded(self):
        self.assertEqual(self.call(), {"run": RUN_NAME, "result": {"state": "ready"}})
        payload = {**RUN, "operationId": "predict", "input": {"value": 10}, "idempotencyKey": "request-1"}
        self.call(payload, "invoke")
        self.assertEqual(self.forwarded, [(["trusted-command"], {"action": "status", "payload": RUN}),
                                          (["trusted-command"], {"action": "invoke", "payload": payload})])

    def test_certificate_route_and_payload_mismatch_denied_before_forwarding(self):
        requests = [{"certificate": b"different certificate"}, {"certificate": None},
                    {"payload": {**RUN, "workspaceId": "other"}}, {"payload": {**RUN, "epoch": 2}},
                    {"run": "run-" + "a" * 40}, {"payload": {**RUN, "port": 22}},
                    {"action": "arbitrary"}, {"action": "stop", "payload": {**RUN, "graceMs": -1}}]
        for request in requests:
            with self.subTest(request=request), self.assertRaises(ValueError):
                self.call(**request)
        self.assertEqual(self.forwarded, [])

    def test_shared_certificate_across_workspaces_fails_closed(self):
        self.config["workspaces"].append({**WORKSPACE, "scope": {**SCOPE, "workspaceId": "other"}})
        with self.assertRaises(ValueError):
            self.call()
        self.assertEqual(self.forwarded, [])

    def test_unqualified_or_missing_vm_cannot_be_dialed(self):
        instance = self.api.objects[self.vm_key]
        instance["spec"]["domain"]["devices"]["autoattachVSOCK"] = False
        with self.assertRaises(RuntimeError):
            self.call()
        del self.api.objects[self.vm_key]
        with self.assertRaises(RuntimeError):
            self.call()
        self.assertEqual(self.forwarded, [])

    def test_same_name_replacement_or_wrong_response_is_unknown(self):
        def wrong_reply(command, message):
            return {"run": "run-" + "a" * 40, "result": {"state": "ready"}}

        with self.assertRaises(RuntimeError):
            self.call(guest=wrong_reply)

        def replaced(command, message):
            self.api.objects[self.vm_key]["metadata"]["uid"] = "replacement"
            return self.guest(command, message)

        with self.assertRaises(RuntimeError):
            self.call(guest=replaced)

    def test_virtctl_invocation_is_pinned_and_fixed_to_the_guest_port(self):
        with tempfile.TemporaryDirectory() as directory:
            binary = Path(directory) / "virtctl"
            binary.write_bytes(b"fixture binary")
            workspace = {**copy.deepcopy(WORKSPACE), "virtctl": {"path": str(binary),
                         "sha256": hashlib.sha256(binary.read_bytes()).hexdigest(), "kubeconfig": "/etc/relay/kubeconfig"}}
            argv = virtctl_command(workspace, RUN_NAME)
            self.assertEqual(argv[-6:], ["port-forward", f"vmi/{RUN_NAME}/execution", "4317", "--stdio=true",
                                        "--vsock=true", "--vsock-tls=false"])
            self.assertIn("--server=https://fixed-kube.example", argv)
            binary.write_bytes(b"modified")
            with self.assertRaises(RuntimeError):
                virtctl_command(workspace, RUN_NAME)

    def test_bounded_exchange_accepts_only_complete_json_lines(self):
        echo = [sys.executable, "-c", "import sys; print(sys.stdin.readline().strip(), flush=True)"]
        self.assertEqual(exchange(echo, {"value": 42}), {"value": 42})
        for code in ("print('not json', flush=True)", "print('x' * 1100000, flush=True)",
                     "print('{\"a\":1,\"a\":2}', flush=True)"):
            with self.subTest(code=code), self.assertRaises(RuntimeError):
                exchange([sys.executable, "-c", code], {"value": 42})

    def test_timeout_is_unknown_and_bridge_is_terminated(self):
        with self.assertRaises(RuntimeError):
            exchange([sys.executable, "-c", "import time; time.sleep(10)"], {"value": 42}, timeout=0.03)


if __name__ == "__main__":
    unittest.main()
