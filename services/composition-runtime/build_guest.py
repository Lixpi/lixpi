"""Single-use offline source build runner for a disposable build VM.

The trusted VM provisioner installs the job file, a bare source object store,
and a local BuildKit daemon with the permitted base images and dependencies.
The job has no registry credential, runtime secret, or routable network.
"""

import hashlib
import json
import os
import re
import stat
import subprocess
import tarfile
from pathlib import Path, PurePosixPath


MAX_METADATA = 4 * 1024 * 1024
DIGEST = re.compile(r"sha256:[a-f0-9]{64}\Z")
COMMIT = re.compile(r"(?:[a-f0-9]{40}|[a-f0-9]{64})\Z")
MANIFEST = "application/vnd.oci.image.manifest.v1+json"
INDEX = "application/vnd.oci.image.index.v1+json"
CONFIG = "application/vnd.oci.image.config.v1+json"


def require(condition):
    if not condition:
        raise ValueError("Build input or result did not match its approved contract")


def digest_bytes(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


def clean_path(value):
    require(isinstance(value, str) and value and len(value) <= 4096)
    path = PurePosixPath(value)
    require(not path.is_absolute() and path.as_posix() == value and bool(path.parts))
    require(all(part not in (".", "..") and part.lower() != ".git" for part in path.parts))
    require(not any(ord(character) < 32 or ord(character) == 127 or character == "\\" for character in value))
    return path


def no_symlinks(path, expected_type=None):
    require(path.is_absolute())
    cursor = Path(path.anchor)
    for component in path.parts[1:]:
        cursor /= component
        mode = cursor.lstat().st_mode
        require(not stat.S_ISLNK(mode))
    if expected_type:
        require(expected_type(path.lstat().st_mode))


def run_command(arguments, env, cwd, timeout):
    result = subprocess.run(arguments, cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True, timeout=timeout)
    return result.stdout


def materialize(repository, commit, context, env, limits, command):
    require(COMMIT.fullmatch(commit))
    no_symlinks(repository, stat.S_ISDIR)
    # The repository is imported by the provisioner and read-only. It cannot
    # use alternate object stores or promisor remotes to resolve missing data.
    require(not (repository / "objects/info/alternates").exists())
    require(not (repository / "objects/info/http-alternates").exists())
    for directory, subdirectories, files in os.walk(repository, followlinks=False):
        for name in subdirectories + files:
            entry = Path(directory) / name
            mode = entry.lstat().st_mode
            require(stat.S_ISREG(mode) or stat.S_ISDIR(mode))
            require(not name.endswith(".promisor"))

    def git(*args):
        return command(["/usr/bin/git", "--git-dir=" + str(repository), "-c", "protocol.allow=never",
                        "-c", "core.hooksPath=/dev/null", *args], env, context, limits["timeoutSeconds"])

    require(git("rev-parse", "--is-bare-repository").strip() == b"true")
    require(git("cat-file", "-t", commit).strip() == b"commit")
    require(git("rev-parse", "--verify", commit + "^{commit}").decode().strip() == commit)
    git("fsck", "--strict", "--no-reflogs", "--no-dangling", commit)
    tree = git("ls-tree", "-r", "-z", "--full-tree", commit)
    require(len(tree) <= MAX_METADATA and tree.endswith(b"\0"))
    count, total = 0, 0
    for entry in tree[:-1].split(b"\0"):
        metadata, name = entry.split(b"\t", 1)
        mode, kind, oid = metadata.decode("ascii").split(" ")
        require(mode in ("100644", "100755") and kind == "blob" and COMMIT.fullmatch(oid))
        require(len(oid) == len(commit))
        path = context.joinpath(*clean_path(name.decode("utf-8")).parts)
        size = int(git("cat-file", "-s", oid))
        count, total = count + 1, total + size
        require(0 <= size <= limits["maxFileBytes"] and total <= limits["maxSourceBytes"] and count <= limits["maxFiles"])
        blob = git("cat-file", "blob", oid)
        require(len(blob) == size)
        hash_blob = hashlib.sha1 if len(oid) == 40 else hashlib.sha256
        require(hash_blob(f"blob {size}\0".encode() + blob).hexdigest() == oid)
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("xb") as handle:
            handle.write(blob)
        path.chmod(0o755 if mode == "100755" else 0o644)


def archive_image(path, expected_architectures, max_bytes):
    """Check the OCI layout and return its actual manifest or index digest."""
    no_symlinks(path, stat.S_ISREG)
    require(path.stat().st_nlink == 1 and 0 < path.stat().st_size <= max_bytes)
    with tarfile.open(path, "r:") as archive:
        entries = {}
        expanded = 0
        for member in archive:
            name = member.name.rstrip("/")
            require(name not in entries)
            if member.isdir():
                require(name in ("blobs", "blobs/sha256"))
            else:
                require(member.isreg() and member.size >= 0)
                require(name in ("oci-layout", "index.json") or re.fullmatch(r"blobs/sha256/[a-f0-9]{64}", name))
                expanded += member.size
                require(expanded <= max_bytes)
            entries[name] = member

        def read_metadata(name):
            member = entries[name]
            require(member.isreg() and member.size <= MAX_METADATA)
            with archive.extractfile(member) as handle:
                return json.load(handle)

        require(read_metadata("oci-layout") == {"imageLayoutVersion": "1.0.0"})
        layout_index = read_metadata("index.json")
        require(layout_index["schemaVersion"] == 2 and len(layout_index["manifests"]) == 1)
        root = layout_index["manifests"][0]
        checked = set()

        def verify_blob(descriptor):
            digest = descriptor["digest"]
            require(DIGEST.fullmatch(digest) and not descriptor.get("urls"))
            name = "blobs/sha256/" + digest[7:]
            member = entries[name]
            require(member.isreg() and type(descriptor["size"]) is int and member.size == descriptor["size"])
            if digest not in checked:
                with archive.extractfile(member) as handle:
                    require(hashlib.file_digest(handle, "sha256").hexdigest() == digest[7:])
                checked.add(digest)
            return name

        def verify_manifest(descriptor, depth=0):
            require(depth <= 2)
            name = verify_blob(descriptor)
            manifest = read_metadata(name)
            require(manifest["schemaVersion"] == 2)
            if descriptor["mediaType"] == INDEX:
                descendants = manifest["manifests"]
                require(0 < len(descendants) <= 16)
                return [architecture for child in descendants for architecture in verify_manifest(child, depth+1)]
            require(descriptor["mediaType"] == MANIFEST and manifest["config"]["mediaType"] == CONFIG)
            configuration = read_metadata(verify_blob(manifest["config"]))
            require(configuration["os"] == "linux" and configuration["architecture"] in ("amd64", "arm64"))
            platform = descriptor.get("platform")
            if platform is not None:
                require(platform["os"] == "linux" and platform["architecture"] == configuration["architecture"])
            require(len(manifest["layers"]) <= 1024)
            for layer in manifest["layers"]:
                require(layer["mediaType"] in ("application/vnd.oci.image.layer.v1.tar",
                                                "application/vnd.oci.image.layer.v1.tar+gzip",
                                                "application/vnd.oci.image.layer.v1.tar+zstd"))
                verify_blob(layer)
            return [configuration["architecture"]]

        architectures = verify_manifest(root)
        require(sorted(architectures) == sorted(expected_architectures))
        # Unreferenced blobs are excluded from the trusted export, including
        # files containing arbitrary data outside the OCI image graph.
        require({name.rsplit("/", 1)[1] for name in entries if re.fullmatch(r"blobs/sha256/[a-f0-9]{64}", name)}
                == {digest[7:] for digest in checked})
        return root["digest"], sorted(architectures)


def build(request, provisioning, work, command=run_command):
    require(provisioning["boundary"] in ("vm", "microvm"))
    require(provisioning["disposable"] is True and provisioning["offline"] is True)
    if "ticketId" in provisioning:
        require(re.fullmatch(r"[a-f0-9]{64}", provisioning["ticketId"]))
    artifact = request["artifact"]
    require(set(artifact) == {"kind", "repository", "commit", "recipePath", "lockfileDigest"})
    require(artifact["kind"] == "source" and artifact["repository"] == provisioning["sourceRepository"])
    require(DIGEST.fullmatch(artifact["lockfileDigest"]))
    require(request["scope"] == provisioning["scope"] and request["pin"] == provisioning["pin"])
    architectures = request["architectures"]
    require(isinstance(architectures, list) and len(architectures) == len(set(architectures)) > 0)
    require(set(architectures).issubset({"amd64", "arm64"}))
    require(set(architectures).issubset(set(provisioning["architectures"])))
    recipe = clean_path(artifact["recipePath"])
    lockfile = clean_path(provisioning["lockfilePath"])
    limits = provisioning["limits"]
    for field in ("timeoutSeconds", "maxFileBytes", "maxSourceBytes", "maxFiles", "maxImageBytes"):
        require(type(limits[field]) is int and limits[field] > 0)
    no_symlinks(work.parent, stat.S_ISDIR)
    work.mkdir(mode=0o700)  # A guest is single use, even after failure.
    context = work / "context"
    context.mkdir()
    home = work / "home"
    home.mkdir(mode=0o700)
    env = {"PATH": "/usr/bin:/bin", "HOME": str(home), "LANG": "C", "GIT_CONFIG_NOSYSTEM": "1",
           "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_TERMINAL_PROMPT": "0", "GIT_NO_LAZY_FETCH": "1"}
    materialize(Path(provisioning["bareRepository"]), artifact["commit"], context, env, limits, command)
    recipe_file = context.joinpath(*recipe.parts)
    lockfile_file = context.joinpath(*lockfile.parts)
    no_symlinks(recipe_file, stat.S_ISREG)
    no_symlinks(lockfile_file, stat.S_ISREG)
    require(digest_bytes(lockfile_file.read_bytes()) == artifact["lockfileDigest"])
    recipe_digest = digest_bytes(recipe_file.read_bytes())
    socket = Path(provisioning["buildkitSocket"])
    no_symlinks(socket, stat.S_ISSOCK)
    output = work / "image.tar"
    command(["/usr/bin/buildctl", "--addr", "unix://" + str(socket), "build", "--frontend", "dockerfile.v0",
             "--local", "context=" + str(context), "--local", "dockerfile=" + str(recipe_file.parent),
             "--opt", "filename=" + recipe_file.name, "--opt", "force-network-mode=none",
             "--opt", "platform=" + ",".join("linux/" + architecture for architecture in sorted(architectures)),
             "--no-cache", "--output", "type=oci,dest=" + str(output)], env, home, limits["timeoutSeconds"])
    image_digest, built_architectures = archive_image(output, architectures, limits["maxImageBytes"])
    with output.open("rb") as handle:
        archive_digest = "sha256:" + hashlib.file_digest(handle, "sha256").hexdigest()
    result = {"state": "built", "scope": request["scope"], "pin": request["pin"], "artifact": artifact,
              "boundary": provisioning["boundary"], "image": {"repository": provisioning["retainedRepository"],
              "digest": image_digest, "architectures": built_architectures},
              "provenance": {"recipeDigest": recipe_digest, "lockfilePath": str(lockfile),
                             "archiveDigest": archive_digest, "archiveBytes": output.stat().st_size}}
    if "ticketId" in provisioning:
        result["provenance"]["ticketId"] = provisioning["ticketId"]
    with (work / "result.json").open("x", encoding="utf-8") as handle:
        json.dump(result, handle, sort_keys=True)
    return result


def main():
    # Provisioning is installed in the disposable VM by the operator. The
    # fixed path and permissions prevent an application from supplying it.
    job = Path("/etc/lixpi-build-guest/job.json")
    no_symlinks(job, stat.S_ISREG)
    require(job.stat().st_uid == 0 and job.stat().st_mode & 0o022 == 0 and job.stat().st_size <= MAX_METADATA)
    with job.open("r", encoding="utf-8") as handle:
        provisioned = json.load(handle)
    build(provisioned["request"], provisioned["provisioning"], Path("/var/lib/lixpi-build-guest/run"))


if __name__ == "__main__":
    main()
