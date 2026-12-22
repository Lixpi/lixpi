"""One disposable TLS endpoint for the TypeScript integration test only."""

import json
from pathlib import Path
import secrets
import subprocess
import tempfile
import time

from server import RuntimeServer


def main():
    client = Path("/proof")
    with tempfile.TemporaryDirectory() as folder:
        root = Path(folder)
        subprocess.run(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256",
                        "-nodes", "-subj", "/CN=composition-broker-proof", "-addext", "subjectAltName=DNS:composition-broker-proof",
                        "-keyout", "server.key", "-out", "server.crt", "-days", "1"],
                       cwd=root, check=True, capture_output=True)
        token = secrets.token_urlsafe(36)
        (root / "api.token").write_text(token)
        (root / "identity").write_text("disposable")
        configuration = {"stateIdentity": "disposable", "workspaces": [{
            "scope": {"tenantId": "proof-tenant", "workspaceId": "proof-workspace"},
            "grants": [{"action": "workload.read", "kind": "agent", "principalId": "proof-agent",
                        "expiresAt": time.time_ns() // 1000000 + 300000, "where": {"runtimeId": "only-this-run"}}],
        }]}
        (root / "workspaces.json").write_text(json.dumps(configuration))
        with RuntimeServer(("", 8443), root, root) as server:
            (client / "api.token").write_text(token)
            (client / "ca.crt").write_bytes((root / "server.crt").read_bytes())
            print("Disposable runtime broker ready", flush=True)
            server.serve_forever()


if __name__ == "__main__":
    main()
