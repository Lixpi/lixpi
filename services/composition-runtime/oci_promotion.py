"""Operator-only promotion of a verified, workspace-bound OCI build export."""

import argparse
import hashlib
import http.client
import json
import os
import re
import sys
import tarfile
import tempfile
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

import build_guest
import build_queue


REPOSITORY = re.compile(r"[a-z0-9]+(?:[._-][a-z0-9]+)*(?:/[a-z0-9]+(?:[._-][a-z0-9]+)*)*\Z")
TICKET = re.compile(r"[a-f0-9]{64}\Z")


def require(condition):
    if not condition:
        raise ValueError("OCI promotion data does not match its approved contract")


def https_url(value, origin_only=False):
    require(isinstance(value, str) and value and not any(character.isspace() or ord(character) < 32 for character in value))
    url = urllib.parse.urlsplit(value)
    require(url.scheme == "https" and url.hostname and not url.username and not url.password)
    require(not url.fragment and not url.query)
    if origin_only:
        require(url.path in ("", "/"))
    return url


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        # A registry upload Location is validated separately. A 3xx response
        # never grants another host the operator's credential or image bytes.
        return None


class Transport:
    def __init__(self):
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())

    def request(self, method, url, token, *, body=None, headers=None):
        request = urllib.request.Request(url, data=body, method=method, headers={
            "Authorization": f"Bearer {token}",
            **(headers or {}),
        })
        try:
            return self.opener.open(request, timeout=60)
        except urllib.error.HTTPError as error:
            return error


def checked_response(response, statuses):
    require(response.code in statuses)
    return response


def strict_json(data):
    require(len(data) <= build_guest.MAX_METADATA)
    result = json.loads(data, object_pairs_hook=build_queue.unique_object)
    build_queue.canonical(result)
    return result


class ArchiveImage:
    """A verified OCI layout, read by descriptor without extracting paths."""

    def __init__(self, archive):
        self.archive = archive
        require(self.metadata("oci-layout") == {"imageLayoutVersion": "1.0.0"})
        index = self.metadata("index.json")
        require(index["schemaVersion"] == 2 and len(index["manifests"]) == 1)
        self.root = index["manifests"][0]
        self.blobs = {}
        self.manifests = {}
        self.walk(self.root)

    def metadata(self, name):
        member = self.archive.getmember(name)
        require(member.isreg() and member.size <= build_guest.MAX_METADATA)
        with self.archive.extractfile(member) as handle:
            return strict_json(handle.read())

    def blob_name(self, descriptor):
        digest = descriptor["digest"]
        require(build_guest.DIGEST.fullmatch(digest) and not descriptor.get("urls"))
        name = "blobs/sha256/" + digest[7:]
        member = self.archive.getmember(name)
        require(member.isreg() and type(descriptor["size"]) is int and descriptor["size"] == member.size)
        return name

    def walk(self, descriptor, depth=0):
        require(depth <= 2)
        name = self.blob_name(descriptor)
        digest = descriptor["digest"]
        media_type = descriptor["mediaType"]
        manifest = self.metadata(name)
        require(manifest["schemaVersion"] == 2 and manifest.get("mediaType", media_type) == media_type)
        if media_type == build_guest.INDEX:
            for child in manifest["manifests"]:
                self.walk(child, depth + 1)
        else:
            require(media_type == build_guest.MANIFEST)
            require(manifest["config"]["mediaType"] == build_guest.CONFIG)
            configuration = self.metadata(self.blob_name(manifest["config"]))
            require(configuration["os"] == "linux" and configuration["architecture"] in ("amd64", "arm64"))
            for blob in [manifest["config"], *manifest["layers"]]:
                name = self.blob_name(blob)
                existing = self.blobs.get(blob["digest"])
                require(existing is None or existing["size"] == blob["size"])
                self.blobs[blob["digest"]] = blob
        # Insertion order is postorder, so all child manifests are present
        # before the digest-addressed image index is committed.
        self.manifests[digest] = descriptor

    def open_blob(self, descriptor):
        return self.archive.extractfile(self.blob_name(descriptor))


def verify_ticket(config, ticket_id):
    require(TICKET.fullmatch(ticket_id))
    scope = config["scope"]
    builder = config["builder"]
    require(isinstance(scope, dict) and set(scope) == {"tenantId", "workspaceId"})
    require(all(isinstance(value, str) and value for value in scope.values()))
    scope_id = build_queue.fingerprint(scope)
    queue_root, export_root = Path(builder["queueRoot"]), Path(builder["exportRoot"])
    ticket = build_queue.read_json(queue_root / scope_id / ticket_id / "ticket.json")
    require(build_queue.fingerprint(ticket) == ticket_id)
    require(builder["boundary"] in ("vm", "microvm") and builder["isolated"] is True)
    request = ticket["request"]
    require(set(request) == {"scope", "artifact", "pin", "architectures"})
    require(set(request["artifact"]) == {"kind", "repository", "commit", "recipePath", "lockfileDigest"})
    require(set(request["pin"]) == {"entryId", "revision"} and isinstance(request["pin"]["entryId"], str) and request["pin"]["entryId"])
    require(type(request["pin"]["revision"]) is int and request["pin"]["revision"] > 0)
    require(request["scope"] == scope and request["artifact"]["kind"] == "source")
    require(request["artifact"]["repository"] in builder["repositories"])
    https_url(request["artifact"]["repository"])
    require(build_guest.COMMIT.fullmatch(request["artifact"]["commit"]))
    require(build_guest.DIGEST.fullmatch(request["artifact"]["lockfileDigest"]))
    require(isinstance(request["architectures"], list) and 0 < len(request["architectures"]) == len(set(request["architectures"])))
    require(set(request["architectures"]).issubset({"amd64", "arm64"}))
    build_guest.clean_path(request["artifact"]["recipePath"])
    build_guest.clean_path(builder["lockfilePath"])
    require(type(builder["maxImageBytes"]) is int and builder["maxImageBytes"] > 0)
    require(ticket == {
        "request": request,
        "boundary": builder["boundary"],
        "generation": builder["generation"],
        "retainedRepository": builder["retainedRepository"],
        "lockfilePath": builder["lockfilePath"],
        "maxImageBytes": builder["maxImageBytes"],
    })
    return ticket, export_root / scope_id / ticket_id


class Registry:
    def __init__(self, origin, repository, prefix, tenant_id, token, transport):
        self.origin = https_url(origin, True)
        require(REPOSITORY.fullmatch(prefix))
        tenant = hashlib.sha256(tenant_id.encode()).hexdigest()
        namespace = f"{self.origin.netloc}/{prefix}/{tenant}/"
        require(repository.startswith(namespace))
        self.repository = repository[len(self.origin.netloc) + 1:]
        require(REPOSITORY.fullmatch(self.repository))
        self.base = f"https://{self.origin.netloc}/v2/{self.repository}"
        self.token = token
        self.transport = transport

    def request(self, method, url, **kwargs):
        return self.transport.request(method, url, self.token, **kwargs)

    def verify_blob(self, descriptor):
        digest = descriptor["digest"]
        with self.request("HEAD", f"{self.base}/blobs/{digest}") as response:
            if response.code == 404:
                return False
            checked_response(response, (200,))
            require(response.headers.get("Docker-Content-Digest") == digest)
            require(response.headers.get("Content-Length") == str(descriptor["size"]))
            return True

    def upload_location(self, location):
        require(isinstance(location, str) and location and len(location) <= 8192)
        require(not any(character.isspace() or ord(character) < 32 or character == "\\" for character in location))
        url = urllib.parse.urlsplit(urllib.parse.urljoin(self.base + "/", location))
        require(url.scheme == self.origin.scheme and url.netloc == self.origin.netloc)
        require(not url.fragment and not url.username and not url.password)
        prefix = f"/v2/{self.repository}/blobs/uploads/"
        require(url.path.startswith(prefix))
        identifier = url.path[len(prefix):]
        require(re.fullmatch(r"[A-Za-z0-9._~-]{1,512}", identifier) and identifier not in (".", ".."))
        query = urllib.parse.parse_qsl(url.query, keep_blank_values=True, strict_parsing=True, max_num_fields=8)
        require(all(key == "_state" for key, _ in query) and len(query) <= 1)
        return url, query

    def upload_blob(self, image, descriptor):
        if self.verify_blob(descriptor):
            return
        with self.request("POST", f"{self.base}/blobs/uploads/", body=b"", headers={"Content-Length": "0"}) as response:
            checked_response(response, (202,))
            location, query = self.upload_location(response.headers.get("Location"))
        query.append(("digest", descriptor["digest"]))
        target = urllib.parse.urlunsplit(location._replace(query=urllib.parse.urlencode(query)))
        with image.open_blob(descriptor) as stream:
            with self.request("PUT", target, body=stream, headers={
                "Content-Type": "application/octet-stream",
                "Content-Length": str(descriptor["size"]),
            }) as response:
                checked_response(response, (201,))
                require(response.headers.get("Docker-Content-Digest") == descriptor["digest"])
        require(self.verify_blob(descriptor))

    def verify_manifest(self, descriptor):
        digest = descriptor["digest"]
        with self.request("GET", f"{self.base}/manifests/{digest}", headers={"Accept": descriptor["mediaType"]}) as response:
            if response.code == 404:
                return False
            checked_response(response, (200,))
            data = response.read(build_guest.MAX_METADATA + 1)
            require(len(data) == descriptor["size"] and build_guest.digest_bytes(data) == digest)
            return True

    def upload_manifest(self, image, descriptor):
        if self.verify_manifest(descriptor):
            return
        digest = descriptor["digest"]
        with image.open_blob(descriptor) as stream:
            data = stream.read(build_guest.MAX_METADATA + 1)
        require(len(data) == descriptor["size"] and build_guest.digest_bytes(data) == digest)
        with self.request("PUT", f"{self.base}/manifests/{digest}", body=data, headers={
            "Content-Type": descriptor["mediaType"],
            "Content-Length": str(len(data)),
        }) as response:
            checked_response(response, (201,))
            require(response.headers.get("Docker-Content-Digest") == digest)
        require(self.verify_manifest(descriptor))

    def upload(self, image):
        for descriptor in image.blobs.values():
            self.upload_blob(image, descriptor)
        for descriptor in image.manifests.values():
            self.upload_manifest(image, descriptor)


def independent_retention(config, evidence, token, transport):
    url = https_url(config["promotion"]["retentionUrl"])
    request = {
        "organizationId": config["scope"]["tenantId"],
        "repository": evidence["image"]["repository"],
        "digest": evidence["image"]["digest"],
    }
    body = build_queue.canonical(request)
    try:
        with transport.request("POST", url.geturl(), token, body=body, headers={
            "Content-Type": "application/json", "Content-Length": str(len(body)),
        }) as response:
            if response.code != 200:
                return None
            receipt = strict_json(response.read(build_guest.MAX_METADATA + 1))
            if not all(receipt.get(key) == value for key, value in request.items()):
                return None
            if receipt.get("retained") is not True or receipt.get("retention") != "until-explicit-release":
                return None
            architectures = receipt.get("architectures")
            if not isinstance(architectures, list) or sorted(architectures) != evidence["image"]["architectures"]:
                return None
            return {**request, "retained": True, "retention": "until-explicit-release", "architectures": architectures}
    except (OSError, ValueError, TypeError, AttributeError, http.client.HTTPException):
        return None


def promote(config, ticket_id, registry_token, retention_token, transport=None):
    require(isinstance(registry_token, str) and registry_token and isinstance(retention_token, str) and retention_token)
    transport = transport or Transport()
    ticket, exported = verify_ticket(config, ticket_id)
    promotion = config["promotion"]
    https_url(promotion["retentionUrl"])
    registry = Registry(promotion["registryOrigin"], ticket["retainedRepository"], promotion["repositoryPrefix"],
                        config["scope"]["tenantId"], registry_token, transport)
    with tempfile.TemporaryDirectory(prefix="oci-promotion-") as scratch:
        snapshot = Path(scratch) / "image.tar"
        evidence = build_queue.verified_result(exported, ticket, snapshot)
        with tarfile.open(snapshot, "r:") as archive:
            image = ArchiveImage(archive)
            require(image.root["digest"] == evidence["image"]["digest"])
            registry.upload(image)
    receipt = independent_retention(config, evidence, retention_token, transport)
    return {
        **evidence,
        "state": "retained" if receipt else "awaiting-retention",
        **({"retentionReceipt": receipt} if receipt else {}),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument("--ticket-id", required=True)
    options = parser.parse_args()
    try:
        config = build_queue.read_json(options.config)
        result = promote(config, options.ticket_id, os.environ.get("COMPOSITION_OCI_REGISTRY_BEARER_TOKEN"),
                         os.environ.get("COMPOSITION_OCI_RETENTION_TOKEN"))
    except (OSError, ValueError, KeyError, TypeError, AttributeError, tarfile.TarError, http.client.HTTPException):
        print(json.dumps({"state": "failed", "code": "OCI_PROMOTION_FAILED"}))
        return 1
    print(json.dumps(result))
    return 0 if result["state"] == "retained" else 2


if __name__ == "__main__":
    sys.exit(main())
