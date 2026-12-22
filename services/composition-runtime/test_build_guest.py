import copy
import hashlib
import io
import json
import socket
import tarfile
import tempfile
import unittest
from pathlib import Path

import build_guest


def archive_fixture(path, architectures, *, corrupt=False, extra=False):
    members = {}

    def blob(data, media_type):
        if not isinstance(data, bytes):
            data = json.dumps(data, sort_keys=True, separators=(",", ":")).encode()
        digest = build_guest.digest_bytes(data)
        members["blobs/sha256/" + digest[7:]] = data
        return {"digest": digest, "mediaType": media_type, "size": len(data)}

    manifests = []
    for architecture in architectures:
        config = blob({"architecture": architecture, "os": "linux"}, build_guest.CONFIG)
        layer = blob(b"layer", "application/vnd.oci.image.layer.v1.tar")
        manifests.append({**blob({"schemaVersion": 2, "config": config, "layers": [layer]}, build_guest.MANIFEST),
                          "platform": {"os": "linux", "architecture": architecture}})
    root = manifests[0] if len(manifests) == 1 else blob({"schemaVersion": 2, "manifests": manifests}, build_guest.INDEX)
    if corrupt:
        members["blobs/sha256/" + root["digest"][7:]] += b"x"
    if extra:
        members["blobs/sha256/" + "0" * 64] = b"extra"
    members["oci-layout"] = b'{"imageLayoutVersion":"1.0.0"}'
    members["index.json"] = json.dumps({"schemaVersion": 2, "manifests": [root]}).encode()
    with tarfile.open(path, "w") as archive:
        for name, data in members.items():
            entry = tarfile.TarInfo(name)
            entry.size = len(data)
            archive.addfile(entry, io.BytesIO(data))
    return root["digest"]


class BuildGuestTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        self.repository = self.root / "repo.git"
        self.repository.mkdir()
        self.socket = socket.socket(socket.AF_UNIX)
        self.socket_path = self.root / "buildkit.sock"
        self.socket.bind(str(self.socket_path))
        self.files = {"container/Dockerfile": b"FROM scratch\n", "requirements.lock": b"pinned-dependency==1.0\n"}
        self.commit = "a" * 40
        self.request = {"scope": {"tenantId": "tenant", "workspaceId": "workspace"},
                        "artifact": {"kind": "source", "repository": "https://example.test/repo", "commit": self.commit,
                                     "recipePath": "container/Dockerfile",
                                     "lockfileDigest": build_guest.digest_bytes(self.files["requirements.lock"])},
                        "pin": {"entryId": "entry", "revision": 3}, "architectures": ["amd64", "arm64"]}
        self.provisioning = {"scope": self.request["scope"], "pin": self.request["pin"], "sourceRepository": "https://example.test/repo",
                             "disposable": True, "offline": True, "boundary": "microvm", "bareRepository": str(self.repository),
                             "lockfilePath": "requirements.lock", "buildkitSocket": str(self.socket_path),
                             "retainedRepository": "images.example.test/tenant/build", "architectures": ["amd64", "arm64"],
                             "limits": {"timeoutSeconds": 3, "maxFileBytes": 1024, "maxSourceBytes": 2048, "maxFiles": 10,
                                        "maxImageBytes": 1024 * 1024}}
        self.built = False
        self.mode = "100644"

    def tearDown(self):
        self.socket.close()
        self.temporary.cleanup()

    def command(self, args, env, cwd, timeout):
        if args[0] == "/usr/bin/buildctl":
            self.assertFalse(self.built)
            self.built = True
            self.assertNotIn("AWS_SECRET_ACCESS_KEY", env)
            self.assertIn("force-network-mode=none", args)
            self.assertIn("platform=linux/amd64,linux/arm64", args)
            self.assertIn("--no-cache", args)
            output = Path(args[-1].split("dest=", 1)[1])
            self.expected_digest = archive_fixture(output, self.request["architectures"])
            return b""
        self.assertEqual(env["GIT_TERMINAL_PROMPT"], "0")
        self.assertIn("protocol.allow=never", args)
        verb = args[6]
        remainder = args[7:]
        if verb == "rev-parse":
            return b"true\n" if remainder[0] == "--is-bare-repository" else self.commit.encode() + b"\n"
        if verb == "fsck":
            return b""
        objects = {hashlib.sha1(f"blob {len(data)}\0".encode() + data).hexdigest(): data for data in self.files.values()}
        if verb == "cat-file":
            if remainder[0] == "-t":
                return b"commit\n"
            data = objects[remainder[1]]
            return str(len(data)).encode() if remainder[0] == "-s" else data
        self.assertEqual(verb, "ls-tree")
        return b"".join(f"{self.mode} blob {hashlib.sha1(f'blob {len(data)}\0'.encode() + data).hexdigest()}\t{name}\0".encode()
                        for name, data in self.files.items())

    def execute(self, name="run"):
        return build_guest.build(self.request, self.provisioning, self.root / name, self.command)

    def test_pinned_source_and_verified_artifact(self):
        self.provisioning["ticketId"] = "c" * 64
        result = self.execute()
        self.assertTrue(self.built)
        self.assertEqual(result["state"], "built")
        self.assertEqual(result["image"]["digest"], self.expected_digest)
        self.assertEqual(result["image"]["architectures"], ["amd64", "arm64"])
        self.assertEqual(result["artifact"], self.request["artifact"])
        self.assertEqual(result["provenance"]["recipeDigest"], build_guest.digest_bytes(self.files["container/Dockerfile"]))
        self.assertEqual(result["provenance"]["ticketId"], self.provisioning["ticketId"])
        self.assertEqual(json.loads((self.root / "run/result.json").read_text()), result)
        with self.assertRaises(FileExistsError):
            self.execute()

    def test_rejects_unpinned_and_mismatched_source_before_build(self):
        original = copy.deepcopy(self.request)
        self.request["artifact"]["lockfileDigest"] = "sha256:" + "b" * 64
        with self.assertRaises(ValueError):
            self.execute("bad-lock")
        self.request = copy.deepcopy(original)
        self.request["artifact"]["repository"] = "https://other.test/repo"
        with self.assertRaises(ValueError):
            self.execute("bad-repository")
        self.request = copy.deepcopy(original)
        self.request["artifact"]["commit"] = "main"
        with self.assertRaises(ValueError):
            self.execute("bad-commit")
        self.assertFalse(self.built)

    def test_rejects_symlink_gitlink_and_traversal(self):
        for mode in ("120000", "160000"):
            self.mode = mode
            with self.assertRaises(ValueError):
                self.execute(mode)
        self.mode = "100644"
        self.files["../escape"] = b"escape"
        with self.assertRaises(ValueError):
            self.execute("unsafe-path")
        self.files.pop("../escape")
        (self.repository / "symlink").symlink_to(self.root)
        with self.assertRaises(ValueError):
            self.execute("unsafe-repository")
        self.assertFalse(self.built)
        self.assertFalse((self.root / "escape").exists())

    def test_rejects_bad_oci_output(self):
        for kind in ("corrupt", "extra"):
            archive = self.root / (kind + ".tar")
            archive_fixture(archive, ["amd64"], **{kind: True})
            with self.assertRaises(ValueError):
                build_guest.archive_image(archive, ["amd64"], 1024 * 1024)
        valid = self.root / "valid.tar"
        archive_fixture(valid, ["amd64"])
        with self.assertRaises(ValueError):
            build_guest.archive_image(valid, ["arm64"], 1024 * 1024)


if __name__ == "__main__":
    unittest.main()
