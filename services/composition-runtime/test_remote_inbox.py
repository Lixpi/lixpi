import hashlib
import io
import json
from pathlib import Path
import ssl
import subprocess
import tempfile
import threading
import unittest

import remote_inbox
from transfers import canonical


class RemoteInboxTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.destination = self.root / "destination"
        self.destination.mkdir()
        self.scope = {"tenantId": "organization", "workspaceId": "workspace"}
        self.content = b"pinned output"
        (self.root / "model").write_bytes(self.content)
        self.files = {"model": {"sha256": hashlib.sha256(self.content).hexdigest(), "bytes": len(self.content)}}
        self.subject = {"source": {"resourceId": "job", "revision": "one"}, "subset": {"kind": "paths", "paths": ["model"]},
                        "purpose": "inference", "destination": {"kind": "target", "targetId": "cloud"},
                        "destinationIdentity": {"targetId": "cloud", "generation": "a", "evidenceId": "one"},
                        "digest": hashlib.sha256(canonical(self.files)).hexdigest(), "bytes": len(self.content)}
        self.transfer = "a" * 64
        self.expires = remote_inbox.now() + 60000
        self.certificate = b"test"
        self.workspace = {"scope": self.scope, "root": str(self.destination),
                          "clientCertificateSha256": [hashlib.sha256(self.certificate).hexdigest()],
                          "imports": [{"subject": self.subject, "expiresAt": self.expires}]}
        self.config = {"workspaces": [self.workspace]}
        self.message = {"scope": self.scope, "transferId": self.transfer, "deadline": self.expires,
                        "subject": self.subject, "files": self.files}

    def test_truncated_tampered_and_revoked_imports_leave_no_visible_output(self):
        for data in (b"short", b"X" * len(self.content)):
            with self.assertRaises(ValueError):
                remote_inbox.receive(lambda: self.config, self.certificate, self.message, io.BytesIO(data))
        configs = iter([self.config, {"workspaces": []}])
        with self.assertRaises(ValueError):
            remote_inbox.receive(lambda: next(configs), self.certificate, self.message, io.BytesIO(self.content))
        self.assertEqual(list(self.destination.iterdir()), [])

    def test_mutual_tls_delivery_requires_exact_destination_and_replays_after_lost_reply(self):
        for name in ("server", "client"):
            subprocess.run(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256",
                            "-nodes", "-subj", "/CN=" + name, "-addext", "subjectAltName=IP:127.0.0.1",
                            "-keyout", name + ".key", "-out", name + ".crt", "-days", "1"],
                           cwd=self.root, check=True, capture_output=True)
        client = (self.root / "client.crt").read_text()
        (self.root / "broker-ca.crt").write_text(client)
        self.workspace["clientCertificateSha256"] = [hashlib.sha256(ssl.PEM_cert_to_DER_cert(client)).hexdigest()]
        (self.root / "inbox.json").write_text(json.dumps(self.config))
        host = remote_inbox.RelayServer(("127.0.0.1", 0), self.root, remote_inbox.Inbox)
        self.addCleanup(host.server_close)
        threading.Thread(target=host.serve_forever, daemon=True).start()
        self.addCleanup(host.shutdown)
        remote = {"origin": "https://127.0.0.1:" + str(host.server_address[1]), "caFile": self.root / "server.crt",
                  "certFile": self.root / "client.crt", "keyFile": self.root / "client.key", "scratch": self.root}

        def send(scope, subject):
            remote_inbox.send(remote, scope, self.transfer, subject, self.files, self.root, self.expires)

        with self.assertRaises(RuntimeError):
            send({**self.scope, "workspaceId": "other"}, self.subject)
        with self.assertRaises(RuntimeError):
            send(self.scope, {**self.subject, "purpose": "unapproved"})
        self.assertEqual(list(self.destination.iterdir()), [])
        send(self.scope, self.subject)
        send(self.scope, self.subject)
        output, = self.destination.iterdir()
        self.assertEqual((output / "data" / "model").read_bytes(), self.content)
        (self.root / "model").write_bytes(b"X" * len(self.content))
        with self.assertRaises(ValueError):
            send(self.scope, self.subject)
