"""Composition infrastructure adapter. The API remains responsible for user approvals."""

from contextlib import closing
import hashlib
import hmac
import json
import re
import secrets
import sqlite3
import time

import billing
import transfers
import transport
import vm_driver


def fingerprint(value):
    return hashlib.sha256(transfers.canonical(value)).hexdigest()


def require(condition):
    if not condition:
        raise ValueError("Not authorized")


def matches(grant, resource):
    return all(resource.get(name) == value for name, value in grant.get("where", {}).items())


def grant_for(config, principal, action, resource, now):
    for grant in config["grants"]:
        if (grant["principalId"] != principal["principalId"] or grant["kind"] != principal["kind"]
                or grant["action"] != action or grant["expiresAt"] <= now or not matches(grant, resource)):
            continue
        if action == "operation.invoke":
            requested = set(resource.get("permissions", []))
            if "permission" in resource:
                requested.add(resource["permission"])
            if not requested.issubset(grant.get("permissions", [])):
                continue
        return {"grantId": fingerprint([principal, grant]), "expiresAt": grant["expiresAt"]}
    return None


def target_for(config, scope, target_id, now, active=True):
    proofs = [item for item in config.get("targets", []) if item["target"]["targetId"] == target_id]
    require(len(proofs) == 1)
    evidence = proofs[0]
    target = evidence["target"]
    identity = target["identity"]
    isolation = target["isolation"]
    require(target["tenantId"] == scope["tenantId"] and scope["workspaceId"] in target["workspaceIds"])
    if active:
        require(evidence["expiresAt"] > now and identity["expiresAt"] > now)
        require(evidence["validatedGeneration"] == identity["generation"])
        require(isolation["boundary"] in ("vm", "microvm") and isolation["evidenceId"])
        require(all(isolation[k] is True for k in ("dedicatedToWorkload", "defaultDenyNetwork", "freshWritableState")))
        require(evidence["isolationChecked"] is True and evidence["meteringChecked"] is True)
        require(evidence["startupMs"] > 0 and evidence["measuredCostMicros"] >= 0)
        require(all(gpu["model"] in evidence["gpuModels"] for gpu in target["gpus"]))
    return target


def keep(db, key, value):
    db.execute("INSERT INTO state VALUES (workspace(),?,?) ON CONFLICT(workspace,id) DO UPDATE SET data=excluded.data",
               (key, transfers.canonical(value)))


def read(db, key):
    row = db.execute("SELECT data FROM state WHERE workspace=workspace() AND id=?", (key,)).fetchone()
    return json.loads(row["data"]) if row else None


def resolve(db, config, scope, payload):
    desc = payload["descriptor"]
    artifact = desc["artifact"]
    key = "image:" + fingerprint([payload["pin"], artifact, desc["architectures"]])
    old = read(db, key)
    if old:
        result = old
    elif artifact["kind"] == "image":
        result = {"state": "ready", "image": {name: artifact[name] for name in ("repository", "digest")}}
    else:
        require(artifact["kind"] == "source")
        builder = config["builder"]
        require(builder["boundary"] in ("vm", "microvm") and builder["isolated"] is True)
        require(builder["expiresAt"] > time.time_ns() // 1000000)
        require(artifact["repository"] in builder["repositories"])
        build = {"scope": scope, "artifact": artifact, "architectures": desc["architectures"], "pin": payload["pin"]}
        if builder.get("queueRoot"):
            import build_queue
            receipt = build_queue.resolve(config, build)
        else:
            receipt = transport.request(builder, "POST", "/v1/builds/resolve", build, fingerprint(build))
        if receipt["state"] == "pending":
            return {"state": "pending"}
        if receipt["state"] == "failed":
            return {"state": "failed", "code": "BUILD_FAILED"}
        require(receipt["state"] == "ready" and receipt["scope"] == scope and receipt["pin"] == payload["pin"])
        require(receipt["artifact"] == artifact and receipt["boundary"] == builder["boundary"])
        result = {"state": "ready", "image": receipt["image"],
                  "build": {**{k: v for k, v in artifact.items() if k != "kind"}, "boundary": builder["boundary"]}}
    image = result["image"]
    require(re.fullmatch(r"sha256:[a-f0-9]{64}", image["digest"]))
    retained = [item for item in config.get("images", []) if item["repository"] == image["repository"]
                and item["digest"] == image["digest"] and item["retention"] == "until-explicit-release"]
    if not retained and "retention" in config:
        identity = {"organizationId": scope["tenantId"], "repository": image["repository"], "digest": image["digest"]}
        proof = transport.request(config["retention"], "POST", "/v1/images/retention", identity)
        require(all(proof[k] == v for k, v in identity.items()))
        require(proof["retained"] is True and proof["retention"] == "until-explicit-release")
        retained = [proof]
    require(len(retained) == 1)
    architectures = sorted(set(retained[0]["architectures"]) & set(desc["architectures"]))
    require(architectures and set(architectures).issubset({"amd64", "arm64"}))
    image["architectures"] = architectures
    keep(db, key, result)
    vm = config["vm"]
    if not vm.get("vsock") or not config.get("relay") or desc["network"] or desc["secrets"]:
        return {"state": "failed", "code": "UNSUPPORTED_GUEST_REQUIREMENTS"}
    deliveries = [item for item in vm.get("images", []) if item["guestImage"] == vm["guestImage"]
                  and item["image"] == image["repository"] + "@" + image["digest"]]
    if not deliveries:
        return {"state": "pending"}
    if len(deliveries) != 1 or vm["architecture"] not in architectures:
        return {"state": "failed", "code": "INCOMPATIBLE_IMAGE_DELIVERY"}
    keep(db, "artifact:" + payload["runtimeId"], {
        "descriptor": desc, "pin": payload["pin"], "image": image, "targetId": payload["targetId"],
        "identityGeneration": payload["identityGeneration"],
    })
    return result


def verify_start(artifact, target, payload):
    descriptor = artifact["descriptor"]
    require(artifact["image"] == payload["image"])
    require(not descriptor["secrets"] and not descriptor["network"])
    require(set(target["architectures"]) & set(payload["image"]["architectures"]))
    for field in ("lifecycle", "resources", "entryPoint", "secrets", "network", "health"):
        require(payload.get(field) == descriptor.get(field))
    expected = [{**mount, "volumeId": payload["runtimeId"] + ":volume:" + mount["mountId"]}
                for mount in descriptor["mounts"]]
    require(payload["mounts"] == expected)
    for resource in ("cpuMillis", "memoryBytes", "ephemeralBytes"):
        require(0 <= payload["resources"][resource] <= target["limits"][resource])
    gpu = payload["resources"].get("gpu")
    if gpu:
        require(any(item["model"] == gpu["model"] and item["count"] >= gpu["count"] > 0 for item in target["gpus"]))


def guest_call(config, principal, payload, action):
    require(config["vm"].get("vsock") is True)
    run = vm_driver.run_name(principal, payload)
    relay = config["relay"]
    require(relay["certFile"] and relay["keyFile"] and relay["caFile"])
    command = {key: payload[key] for key in ("tenantId", "workspaceId", "runtimeId", "epoch", "targetId", "identityGeneration")}
    if action == "invoke":
        command.update({key: payload[key] for key in ("operationId", "input", "idempotencyKey")})
    elif action == "stop":
        command["graceMs"] = payload["graceMs"]
    result = transport.request(relay, "POST", "/v1/runs/" + run + "/" + action, command)
    require(result["run"] == run)
    return result["result"]


def meter(db, key, record, observation, now):
    # Each interval is persisted before acknowledgment. Replays are exact even
    # if the API crashes before storing a receipt or settlement is unavailable.
    start = record["meteredAt"]
    terminal = observation["state"] in ("succeeded", "failed", "stopped")
    until = min(now, observation["observedAt"])
    if not record.get("complete") and until > start:
        resources = record["resources"]
        for kind, quantity in (("cpu-millis", resources["cpuMillis"]), ("memory-bytes", resources["memoryBytes"]),
                               ("gpu", resources.get("gpu", {}).get("count", 0))):
            if quantity:
                record["sequence"] += 1
                interval = {"sequence": record["sequence"], "resource": kind, "quantity": quantity,
                            "startedAt": start, "endedAt": until}
                keep(db, f"interval:{key}:{record['sequence']}", interval)
        record["meteredAt"] = until
    if terminal:
        record["complete"] = True
    keep(db, "run:" + key, record)


def storage(db, runtime, now, add=None, remove=None):
    record = read(db, "storage:" + runtime) or {"volumes": {}, "sequence": 0, "meteredAt": now}
    quantity = sum(record["volumes"].values())
    if quantity and now > record["meteredAt"]:
        record["sequence"] += 1
        keep(db, f"interval:{runtime}:storage:{record['sequence']}", {
            "sequence": record["sequence"], "resource": "storage-bytes", "quantity": quantity,
            "startedAt": record["meteredAt"], "endedAt": now,
        })
    record["meteredAt"] = max(now, record["meteredAt"])
    for volume, capacity in (add or {}).items():
        require(record["volumes"].setdefault(volume, capacity) == capacity)
    for volume in remove or []:
        record["volumes"].pop(volume, None)
    keep(db, "storage:" + runtime, record)
    return record


def execute_run(db, config, principal, scope, method, payload, now, authorize):
    runtime = payload["runtimeId"]
    epoch = payload["epoch"]
    require(type(epoch) is int and epoch > 0)
    key = runtime + ":" + str(epoch)
    kind, action = method.split("/")
    active = action in ("issue", "start", "invoke")
    if action == "revoke":
        keep(db, "revoked:" + key, True)
        return None
    target = target_for(config, scope, payload["targetId"], now, active)
    require(target["identity"]["generation"] == payload["identityGeneration"])
    if kind in ("cloud", "customer"):
        require(kind == target["kind"])
    if active:
        require(target["connected"] is True)
    if action == "storage":
        require(kind == "cloud")
        meter_state = storage(db, runtime, now)
        after = payload["afterUsageSequence"]
        require(type(after) is int and 0 <= after <= meter_state["sequence"])
        end = min(after + 256, meter_state["sequence"])
        return [read(db, f"interval:{runtime}:storage:{n}") for n in range(after + 1, end + 1)]
    record = read(db, "run:" + key)
    artifact = read(db, "artifact:" + runtime)
    if action in ("issue", "start"):
        require(artifact and artifact["identityGeneration"] == payload["identityGeneration"]
                and artifact["targetId"] == payload["targetId"])
        authorize("workload.launch", {"runtimeId": runtime, "pin": artifact["pin"],
                  "workloadId": artifact["descriptor"]["workloadId"], "targetId": target["targetId"]})
        if read(db, "stopped:" + key) or read(db, "revoked:" + key):
            if action == "start":
                return {"outcome": "rejected", "code": "RUN_FENCED"}
            raise ValueError("Run revoked")
        if action == "issue":
            require(payload["secretRefs"] == [])
            handle = read(db, "credential:" + key)
            if not handle or handle["expiresAt"] <= now:
                handle = {"value": secrets.token_urlsafe(32), "expiresAt": now + 60000,
                          "subject": fingerprint([principal, artifact])}
                keep(db, "credential:" + key, handle)
            require(handle["subject"] == fingerprint([principal, artifact]))
            return handle["value"]
        verify_start(artifact, target, payload)
        require(payload["commandId"] == key + ":start")
        handle = read(db, "credential:" + key)
        require(handle and handle["expiresAt"] > now and handle["subject"] == fingerprint([principal, artifact]))
        require(hmac.compare_digest(handle["value"], payload["credentialHandle"]))
        digest = fingerprint({k: v for k, v in payload.items() if k != "credentialHandle"})
        if record:
            require(record["digest"] == digest)
            if record["response"]:
                return record["response"]
        if kind == "cloud":
            billing.require_funded(db, config, principal, runtime, target["targetId"], now)
        record = record or {"digest": digest, "response": None, "meteredAt": now,
                  "resources": payload["resources"], "sequence": 0, "targetId": target["targetId"],
                  "generation": payload["identityGeneration"], "artifact": artifact}
        keep(db, "run:" + key, record)
        # A lost reply may hide an accepted command. Preserve its identity
        # before contacting the VM system, then check the stop fence again.
        db.commit()
        db.execute("BEGIN IMMEDIATE")
        if read(db, "stopped:" + key) or read(db, "revoked:" + key):
            return {"outcome": "rejected", "code": "RUN_FENCED"}
        record = read(db, "run:" + key)
        require(record["digest"] == digest)
        if record["response"]:
            return record["response"]
        response = vm_driver.handle(config, principal, method, payload, now)
        require(response["outcome"] in ("accepted", "rejected"))
        record["response"] = response
        if response["outcome"] == "accepted" and kind == "cloud":
            storage(db, runtime, now, add={m["volumeId"]: config["vm"]["volumeBytes"]
                                          for m in payload["mounts"] if m["persistent"]})
        keep(db, "run:" + key, record)
        return response
    if record:
        require(record["targetId"] == target["targetId"] and record["generation"] == payload["identityGeneration"])
    if action == "invoke":
        require(record and not read(db, "stopped:" + key) and not read(db, "revoked:" + key))
        descriptor = record["artifact"]["descriptor"]
        operation, = [op for op in descriptor["operations"] if op["operationId"] == payload["operationId"]]
        authorize("operation.invoke", {"runtimeId": runtime, "operationId": payload["operationId"],
                  "pin": record["artifact"]["pin"], "permissions": operation["permissions"]})
        return guest_call(config, principal, payload, "invoke")
    if action == "stop":
        require(payload["commandId"] == key + ":stop")
        keep(db, "stopped:" + key, True)
        db.commit()
        db.execute("BEGIN IMMEDIATE")
        if config["vm"].get("vsock") and record and payload["graceMs"] > 0:
            try:
                guest_call(config, principal, payload, "stop")
            except (OSError, ValueError, RuntimeError, KeyError):
                pass
        return vm_driver.handle(config, principal, method, payload, now)
    if action == "destroy-volumes":
        require(record and record["complete"])
        mounts = [mount["mountId"] for mount in record["artifact"]["descriptor"]["mounts"] if mount["persistent"]]
        require(payload["volumeIds"] and set(payload["volumeIds"]).issubset({runtime + ":volume:" + m for m in mounts}))
        result = vm_driver.handle(config, principal, method, payload, now)
        if kind == "cloud":
            storage(db, runtime, now, remove=payload["volumeIds"])
        return result
    require(action == "observe")
    observation = vm_driver.handle(config, principal, method, payload, now)
    require(observation["runtimeId"] == runtime and observation["epoch"] == epoch
            and observation["identityGeneration"] == payload["identityGeneration"])
    if not record:
        require(observation["state"] in ("absent", "stopped"))
        observation["usageComplete"] = True
        return observation
    if observation["state"] == "absent" and not record["response"] and not read(db, "stopped:" + key):
        return observation
    if observation["state"] == "running" and not config["vm"].get("vsock"):
        observation["state"] = "starting"
    elif observation["state"] == "running" and config["vm"].get("vsock"):
        try:
            report = guest_call(config, principal, payload, "status")
            require(report["state"] in ("starting", "running", "ready", "succeeded", "failed"))
            observation.update(state=report["state"], outputs=report.get("outputs", []))
        except (OSError, ValueError, RuntimeError, KeyError):
            observation["state"] = "starting"
    if record.get("terminal"):
        observation = record["terminal"]
    elif observation["state"] in ("succeeded", "failed", "stopped"):
        record["terminal"] = dict(observation)
    if kind == "cloud":
        meter(db, key, record, observation, now)
    else:
        record["complete"] = bool(record.get("terminal"))
        keep(db, "run:" + key, record)
    if record.get("terminal") and observation["state"] != "stopped" and not read(db, "stopped:" + key):
        db.commit()
        db.execute("BEGIN IMMEDIATE")
        stop = {**payload, "commandId": key + ":stop", "graceMs": 0}
        vm_driver.handle(config, principal, kind + "/stop", stop, now)
        keep(db, "stopped:" + key, True)
    after = payload["afterUsageSequence"]
    require(type(after) is int and 0 <= after <= record["sequence"])
    end = min(after + 256, record["sequence"])
    observation["usage"] = [read(db, f"interval:{key}:{n}") for n in range(after + 1, end + 1)]
    observation["usageComplete"] = bool(record.get("complete") and end == record["sequence"])
    return observation


def route(db, config, principal, scope, method, payload, now):
    def authorize(action, resource):
        grant = grant_for(config, principal, action, resource, now)
        require(grant)
        return grant

    if method == "access/authorize":
        require(payload["principal"] == principal)
        return grant_for(config, principal, payload["action"], payload["resource"], now)
    if method == "targets/qualified":
        result = []
        for evidence in config.get("targets", []):
            target = evidence["target"]
            if evidence["expiresAt"] <= now or target["identity"]["expiresAt"] <= now:
                continue
            target_for(config, scope, target["targetId"], now)
            result.append(evidence)
        return result
    if method == "artifacts/resolve":
        target = target_for(config, scope, payload["targetId"], now)
        require(target["identity"]["generation"] == payload["identityGeneration"] and target["connected"])
        authorize("workload.launch", {"runtimeId": payload["runtimeId"], "pin": payload["pin"],
                  "workloadId": payload["descriptor"]["workloadId"], "targetId": payload["targetId"]})
        return resolve(db, config, scope, payload)
    if method.startswith("billing/"):
        if method == "billing/authorize":
            artifact = read(db, "artifact:" + payload["runtimeId"])
            require(artifact)
            authorize("compute.spend", {"payerId": payload["payerId"], "rateId": payload["rateId"],
                      "targetId": artifact["targetId"], "spendingLimitMicros": payload["limitMicros"]})
        if method == "billing/settle":
            stream = payload["streamId"].split(":")
            if stream == [payload["runtimeId"], "storage"]:
                key = payload["streamId"]
            else:
                require(len(stream) == 3 and stream[:2] == [payload["runtimeId"], "compute"] and stream[2].isdigit())
                key = stream[0] + ":" + stream[2]
            measured = read(db, f"interval:{key}:{payload['sequence']}")
            require(measured and all(payload[k] == v for k, v in measured.items()))
        return billing.handle(db, config, principal, method, payload, now)
    if method in ("external/invoke", "external/connection"):
        if method == "external/invoke":
            authorize("operation.invoke", payload)
        return transport.external(config, scope, method, payload)
    if method.startswith("data/"):
        if method == "data/describe":
            authorize("data.export", payload)
        else:
            payload = {**payload, "transferId": fingerprint([principal, payload["transferId"]])}
        return transfers.handle(db, config, scope, method, payload, now, authorize)
    if method in ("credentials/issue", "credentials/revoke", "workloads/invoke") or re.fullmatch(
            r"(cloud|customer)/(start|observe|stop|destroy-volumes|storage)", method):
        return execute_run(db, config, principal, scope, method, payload, now, authorize)
    raise ValueError("Unknown operation")


def dispatch(state, settings, method, body):
    principal = body["principal"]
    payload = body["payload"]
    require(set(principal) == {"tenantId", "workspaceId", "principalId", "kind"})
    require(all(isinstance(value, str) and 0 < len(value) <= 256 for value in principal.values()))
    require(principal["kind"] in ("user", "agent") and isinstance(payload, dict))
    scope = {k: principal[k] for k in ("tenantId", "workspaceId")}
    response_scope = scope
    require(payload.get("scope", scope) == scope and all(payload.get(k, v) == v for k, v in scope.items()))
    entries = [item for item in settings["workspaces"] if item["scope"] == scope]
    require(len(entries) == 1)
    config = entries[0]
    # The API drains a tenant's payer journal before admitting new work. Each
    # exact receipt must settle against its original workspace's meter and
    # envelope. No other operation may switch to another workspace.
    if method == "billing/settle":
        destination = payload.get("settlementWorkspaceId", scope["workspaceId"])
        payload = {key: value for key, value in payload.items() if key != "settlementWorkspaceId"}
        require(config["billing"]["payerId"] == payload["payerId"])
        if destination != scope["workspaceId"]:
            scope = {**scope, "workspaceId": destination}
            matches_scope = [entry for entry in settings["workspaces"] if entry["scope"] == scope]
            require(len(matches_scope) == 1 and matches_scope[0]["billing"]["payerId"] == payload["payerId"])
            config = matches_scope[0]
            principal = {**principal, **scope}
    require(settings["stateIdentity"] and (state / "identity").read_text().strip() == settings["stateIdentity"])
    tenant = fingerprint(scope["tenantId"])
    with closing(sqlite3.connect(state / (tenant + ".sqlite"), timeout=25, isolation_level=None)) as db:
        db.row_factory = sqlite3.Row
        db.create_function("workspace", 0, lambda: scope["workspaceId"])
        db.execute("PRAGMA synchronous=FULL")
        db.execute("BEGIN IMMEDIATE")
        db.execute("CREATE TABLE IF NOT EXISTS state (workspace TEXT, id TEXT, data BLOB, PRIMARY KEY(workspace,id))")
        result = route(db, config, principal, scope, method, payload, time.time_ns() // 1000000)
        db.commit()
    return {**response_scope, "result": result}
