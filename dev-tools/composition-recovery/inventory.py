import hashlib
import json
from collections import Counter
from decimal import Decimal, localcontext
from pathlib import Path


# The inventory is based on full AWS DynamoDB scan responses. These logical
# table names correspond to the staged table names in aws-resources.ts.
TABLE_KEYS = {
    "COMPOSITIONS": ("pk", "sk"),
    "WORKSPACES": ("workspaceId",),
    "WORKSPACES_META": ("workspaceId",),
    "WORKSPACES_ACCESS_LIST": ("userId", "workspaceId"),
    "WORKSPACE_TREE": ("pk", "sk"),
    "WORKSPACE_TREE_LOCKS": ("organizationId",),
    "ORGANIZATIONS": ("organizationId",),
    "ORGANIZATIONS_ACCESS_LIST": ("userId", "organizationId"),
    "USERS": ("userId",),
    "AGENT_CONVERSATIONS": ("pk", "sk"),
    "BLOBS": ("blobKey",),
    "BLOB_REFERENCES": ("blobKey", "referenceKey"),
}


def normalized_attribute(attribute):
    from recovery import require

    require(isinstance(attribute, dict) and len(attribute) == 1, "Expected DynamoDB AttributeValue")
    kind, value = next(iter(attribute.items()))
    if kind == "M":
        return {kind: {key: normalized_attribute(item) for key, item in value.items()}}
    if kind == "L":
        return {kind: [normalized_attribute(item) for item in value]}
    if kind in {"SS", "BS", "NS"}:
        scalar = kind[0]
        return {kind: sorted(normalized_attribute({scalar: item})[scalar] for item in value)}
    if kind == "N":
        with localcontext() as context:
            context.prec = 100
            number = Decimal(value)
            require(number.is_finite(), "Invalid DynamoDB number")
            return {kind: format(number.normalize(), "f")}
    require(kind in {"S", "B", "BOOL", "NULL"}, f"Unknown DynamoDB AttributeValue type {kind}")
    return attribute


def decoded(attribute):
    kind, value = next(iter(attribute.items()))
    if kind == "M":
        return {key: decoded(item) for key, item in value.items()}
    if kind == "L":
        return [decoded(item) for item in value]
    if kind == "NULL":
        return None
    if kind == "N" and "." not in value:
        return int(value)
    return value


def read_scans(source):
    from recovery import read_json, require

    tables = {}
    for table, key_fields in TABLE_KEYS.items():
        response = read_json(source / "scans" / f"{table}.json")
        items = response["Items"]
        require(not response.get("LastEvaluatedKey") and not response.get("NextToken"), f"Scan is incomplete for {table}")
        require(response["Count"] == len(items) == response["ScannedCount"], f"Scan was partial or filtered for {table}")
        rows = {}
        for item in items:
            attributes = {name: normalized_attribute(value) for name, value in item.items()}
            values = {name: decoded(value) for name, value in attributes.items()}
            key = tuple(values[field] for field in key_fields)
            require(all(isinstance(field, str) and field for field in key), f"Invalid scan key for {table}")
            require(key not in rows, f"Duplicate scan key for {table}")
            rows[key] = (attributes, values)
        tables[table] = rows
    return tables


def state_digest(value):
    from recovery import canonical

    return hashlib.sha256(canonical(value)).hexdigest()


def canonical_rows(rows, predicate=lambda key, value: True):
    return [row[0] for key, row in sorted(rows.items()) if predicate(key, row[1])]


def scan_digest(tables, names):
    return state_digest({name: canonical_rows(tables[name]) for name in names})


def access_digest(tables):
    # Preserve access-specific head fields without fencing unrelated publication
    # metadata. Workspace and organization meta/access records keep the owner,
    # inherited access and deletion state that the access resolver relies on.
    compositions = tables["COMPOSITIONS"]
    heads = [
        {key: row[1][key] for key in ("entryId", "organizationId", "workspaceId", "ownerUserId", "audience", "status", "permissionVersion") if key in row[1]}
        for (pk, sk), row in sorted(compositions.items()) if pk.startswith("ENTRY#") and sk == "HEAD"
    ]
    grants = canonical_rows(compositions, lambda key, _: key[0].startswith("ENTRY#") and key[1].startswith("PERMISSION#"))
    policy = canonical_rows(tables["AGENT_CONVERSATIONS"], lambda key, _: key[1] == "AGENT_CONFIGURATION")
    access_tables = ("ORGANIZATIONS", "ORGANIZATIONS_ACCESS_LIST", "USERS", "WORKSPACES_META", "WORKSPACES_ACCESS_LIST", "WORKSPACE_TREE")
    return state_digest({
        "heads": heads,
        "grants": grants,
        "workspaceAgentConfiguration": policy,
        "access": {name: canonical_rows(tables[name]) for name in access_tables},
    })


def revision_inventory(tables, capture, source):
    from recovery import digest, pin, require, sha256, verify_oci

    compositions = tables["COMPOSITIONS"]
    blobs = tables["BLOBS"]
    references = tables["BLOB_REFERENCES"]
    stores = {store["id"]: store["kind"] for store in capture["stores"]}
    blob_store = capture["blobExportStore"]
    require(stores.get(blob_store) == "blob-export", "Missing coordinate-specific Blob export store")
    image_stores = capture["imageRepositories"]
    reference_counts = Counter(key[0] for key in references)
    for (blob_key,), (_, record) in blobs.items():
        require(record["referenceCount"] == reference_counts[blob_key], "Blob reference counter disagrees with stored references")
    require(all((key[0],) in blobs for key in references), "Blob reference has no backing Blob record")

    def blob_export(record):
        file_hash = digest(record["blobHash"])
        organization = record["organizationId"]
        bucket = f"blobs-{organization}-files"
        object_key = f"sha256/{file_hash[:2]}/{file_hash}"
        require(Path(bucket).name == bucket and "\\" not in bucket, "Invalid Blob bucket path")
        require(record["blobKey"] == f"{organization}#{file_hash}" and record["bucketName"] == bucket and record["objectKey"] == object_key and record["status"] == "active", "Blob coordinate disagrees with its owning organization and digest")
        exported = source / "stores" / blob_store / bucket / object_key
        require(sha256(exported) == file_hash and exported.stat().st_size == record["byteSize"], "Exported Blob does not match its registered coordinate")
        return {"exportStore": blob_store, "bucket": bucket, "object": object_key, "sha256": file_hash, "coordinateExport": True}

    active_exports = {key: blob_export(row[1]) for (key,), row in sorted(blobs.items()) if reference_counts[key] > 0}
    for (key, _), (_, reference) in references.items():
        record = blobs[(key,)][1]
        require(reference["blobHash"] == record["blobHash"] and reference["organizationId"] == record["organizationId"], "Blob reference belongs to a different object or organization")

    def file_blob(row, entry_id, revision):
        file_hash = digest(row["sha256"])
        organization = row["organizationId"]
        blob_key = f"{organization}#{file_hash}"
        require((blob_key,) in blobs, "Published file has no Blob record")
        record = blobs[(blob_key,)][1]
        require(record["organizationId"] == organization and record["blobHash"] == file_hash and record["byteSize"] == row["byteSize"] and record["status"] == "active", "Published file disagrees with active Blob metadata")
        reference = references.get((blob_key, row["referenceKey"]))
        require(reference is not None, "Published file has no Blob reference")
        reference = reference[1]
        owner_id = f"{entry_id}#{revision:012d}"
        require(reference["ownerType"] == "composition" and reference["ownerId"] == owner_id and reference["blobHash"] == file_hash and reference["organizationId"] == organization, "Published file Blob reference belongs to another owner")
        return active_exports[blob_key]

    def image_artifact(row):
        repository = row["repository"]
        store = image_stores.get(repository)
        require(stores.get(store) == "oci", "Published image repository has no inventoried OCI store")
        verify_oci(source / "stores" / store, row["digest"], set())
        return {"store": store, "repository": repository, "digest": row["digest"]}

    retained = []
    deleted_entries = []
    deleted_pins = []
    for (pk, sk), (_, row) in sorted(compositions.items()):
        if not pk.startswith("ENTRY#"):
            continue
        if sk == "HEAD" and row["status"] == "deleted":
            deleted_entries.append(row["entryId"])
        if not sk.startswith("REVISION#"):
            continue
        entry_id, revision = pin(row)
        require(pk == f"ENTRY#{entry_id}" and sk == f"REVISION#{revision:012d}", "Revision record key does not match its pin")
        own_pin = {"entryId": entry_id, "revision": revision}
        if row["status"] == "pruned":
            deleted_pins.append(own_pin)
            continue
        require(row["status"] == "published", "Unknown registry revision state")
        head = compositions.get((pk, "HEAD"))
        require(head is not None and head[1]["status"] == "active", "Published revision has no active entry")
        content_id = row["contentId"]
        content = compositions.get((pk, f"CONTENT#{content_id}"))
        require(content is not None, "Published revision has no immutable content record")
        parsed_content = json.loads(content[1]["contentJson"])
        dependencies = sorted(parsed_content["dependencies"], key=pin)
        require(dependencies == sorted(row["dependencies"], key=pin), "Published dependency inventory disagrees with immutable content")
        files = [candidate[1] for (item_pk, item_sk), candidate in sorted(compositions.items()) if item_pk == pk and item_sk.startswith(f"FILE#{content_id}#")]
        images = [candidate[1] for (item_pk, item_sk), candidate in sorted(compositions.items()) if item_pk == pk and item_sk.startswith(f"IMAGE#{content_id}#")]
        require(all(file["organizationId"] == head[1]["organizationId"] for file in files), "Composition file belongs to another organization")
        retained.append({
            **own_pin,
            "dependencies": dependencies,
            "blobs": [file_blob(file, entry_id, revision) for file in files],
            "images": [image_artifact(image) for image in images],
        })
    return retained, deleted_entries, deleted_pins, list(active_exports.values())


def workload_inventory(tables, capture, retained):
    from recovery import pin, require

    volume_bindings = {(item["tenantId"], item["workspaceId"], item["runtimeId"], item["mountId"]): item["store"] for item in capture["volumeBindings"]}
    require(len(volume_bindings) == len(capture["volumeBindings"]), "Duplicate persistent deployment volume binding")
    stores = {store["id"]: store["kind"] for store in capture["stores"]}
    deployments = []
    pending = set(volume_bindings)
    for (pk, sk), (_, row) in sorted(tables["COMPOSITIONS"].items()):
        if pk != "RUNTIME#WORKLOADS" or not sk.startswith("WORKLOAD#") or row.get("deleted"):
            continue
        workload = row["value"]
        volumes = []
        mount_ids = set(workload["retainedMountIds"])
        mount_ids.update(mount["mountId"] for mount in workload["descriptor"]["mounts"] if mount["persistent"] and workload["startPrepared"] and not workload["resourcesReleased"])
        for mount_id in sorted(mount_ids):
            key = (workload["tenantId"], workload["workspaceId"], workload["runtimeId"], mount_id)
            volume = volume_bindings.get(key)
            require(stores.get(volume) == "workload", "Persistent runtime mount has no inventoried volume")
            pending.remove(key)
            volumes.append(volume)
        require(workload["phase"] not in {"starting", "running", "ready", "stopping"}, "Runtime must be quiesced before inventory capture")
        deployments.append({"tenantId": workload["tenantId"], "workspaceId": workload["workspaceId"], "id": workload["runtimeId"], "pin": workload["pin"], "volumes": volumes})
        if workload.get("image"):
            key = pin(workload["pin"])
            revision = next((item for item in retained if pin(item) == key), None)
            require(revision is not None, "Runtime image refers to an absent pin")
            image = workload["image"]
            store = capture["imageRepositories"].get(image["repository"])
            require(stores.get(store) == "oci", "Resolved runtime image has no inventoried OCI repository")
            artifact = {"store": store, "repository": image["repository"], "digest": image["digest"]}
            if artifact not in revision["images"]:
                revision["images"].append(artifact)
    require(not pending, "Volume binding does not belong to an inventoried persistent runtime mount")
    return deployments


def generate(source, capture):
    from recovery import bytes_only, check_inventory, file_tree, identifier, read_json, require, verify_artifacts

    require(capture["quiesced"] is True, "All writers must be quiesced before logical export")
    for store in capture["stores"]:
        identifier(store["id"])
        if store["kind"] in {"blob-export", "oci"}:
            file_tree(source / "stores" / store["id"])
    tables = read_scans(source)
    retained, deleted_entries, deleted_pins, active_exports = revision_inventory(tables, capture, source)
    deployments = workload_inventory(tables, capture, retained)
    compositions = tables["COMPOSITIONS"]
    runtime_stores = {store["id"]: bytes_only(file_tree(source / "stores" / store["id"])) for store in capture["stores"] if store["kind"] == "runtime"}
    workspace_tables = ("WORKSPACES", "WORKSPACES_META", "WORKSPACES_ACCESS_LIST", "WORKSPACE_TREE", "WORKSPACE_TREE_LOCKS")
    deployment_configuration = read_json(source / "configuration.json")
    inventory = {
        "format": 1,
        "installationId": capture["installationId"],
        "recoveryPoint": capture["recoveryPoint"],
        "quiesced": True,
        "stores": sorted(capture["stores"], key=lambda store: store["id"]),
        "deploymentConfiguration": deployment_configuration,
        "state": {
            "digests": {
                "registry": scan_digest(tables, ("COMPOSITIONS", "BLOBS", "BLOB_REFERENCES")),
                "permissions": access_digest(tables),
                "workspaces": scan_digest(tables, workspace_tables),
                "deployments": state_digest(canonical_rows(compositions, lambda key, _: key[0] == "RUNTIME#WORKLOADS")),
                "runtime": state_digest({"records": canonical_rows(compositions, lambda key, _: key[0].startswith("RUNTIME#")), "stores": runtime_stores}),
                "metering": state_digest(canonical_rows(compositions, lambda key, _: key[0].startswith(("RUNTIME#PAYER#", "RUNTIME#USAGE#", "RUNTIME#STREAM#", "RUNTIME#SUMMARY#")))),
                "configuration": state_digest({"deployment": deployment_configuration, "workspaceAgents": canonical_rows(tables["AGENT_CONVERSATIONS"], lambda key, _: key[1] == "AGENT_CONFIGURATION")}),
            },
            "retainedPins": retained,
            "deletedPins": deleted_pins,
            "deletedEntries": deleted_entries,
            "deployments": deployments,
            "blobs": active_exports,
        },
    }
    check_inventory(inventory)
    verify_artifacts(source / "stores", inventory)
    return inventory


def fences(inventory):
    return {
        "installationId": inventory["installationId"],
        "deletedPins": inventory["state"]["deletedPins"],
        "deletedEntries": inventory["state"]["deletedEntries"],
        "permissionsSha256": inventory["state"]["digests"]["permissions"],
    }
