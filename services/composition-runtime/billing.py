"""Durable local metering for an explicitly configured offline billing account."""

import hashlib
import json
import math
from fractions import Fraction


MAX_SAFE_INTEGER = 2**53 - 1
RESOURCES = {"cpu-millis", "memory-bytes", "gpu", "storage-bytes"}


def _json(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def _id(value):
    if not isinstance(value, str) or not 0 < len(value) <= 512:
        raise ValueError("Invalid billing identifier")
    return value


def _amount(value, minimum=0):
    if type(value) is not int or not minimum <= value <= MAX_SAFE_INTEGER:
        raise ValueError("Invalid billing amount")
    return value


def _quantity(value):
    if type(value) not in (int, float) or not math.isfinite(value) or not 0 <= value <= MAX_SAFE_INTEGER:
        raise ValueError("Invalid metering quantity")
    return Fraction(str(value))


def _ceil(value):
    return (value.numerator + value.denominator - 1) // value.denominator


def _schema(db):
    # executescript commits the caller's transaction implicitly. Execute the
    # DDL individually so ledger mutations and host operations stay atomic.
    for statement in (
        """CREATE TABLE IF NOT EXISTS billing_accounts (
            tenant TEXT NOT NULL, payer TEXT NOT NULL, initial INTEGER NOT NULL,
            currency TEXT NOT NULL, balance INTEGER NOT NULL, sequence INTEGER NOT NULL,
            PRIMARY KEY (tenant, payer))""",
        """CREATE TABLE IF NOT EXISTS billing_credits (
            tenant TEXT NOT NULL, payer TEXT NOT NULL, credit TEXT NOT NULL, amount INTEGER NOT NULL,
            PRIMARY KEY (tenant, payer, credit))""",
        """CREATE TABLE IF NOT EXISTS billing_rates (
            tenant TEXT NOT NULL, workspace TEXT NOT NULL, rate TEXT NOT NULL,
            payer TEXT NOT NULL, target TEXT NOT NULL, terms TEXT NOT NULL,
            PRIMARY KEY (tenant, workspace, rate))""",
        """CREATE TABLE IF NOT EXISTS billing_envelopes (
            tenant TEXT NOT NULL, workspace TEXT NOT NULL, envelope TEXT NOT NULL,
            payer TEXT NOT NULL, runtime TEXT NOT NULL, rate TEXT NOT NULL,
            request TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER,
            allocation INTEGER NOT NULL, spent INTEGER NOT NULL DEFAULT 0,
            closed INTEGER NOT NULL DEFAULT 0, denial TEXT,
            PRIMARY KEY (tenant, workspace, envelope))""",
        """CREATE TABLE IF NOT EXISTS billing_totals (
            tenant TEXT NOT NULL, workspace TEXT NOT NULL, payer TEXT NOT NULL, runtime TEXT NOT NULL,
            exact_numerator TEXT NOT NULL, exact_denominator TEXT NOT NULL, charged INTEGER NOT NULL,
            PRIMARY KEY (tenant, workspace, payer, runtime))""",
        """CREATE TABLE IF NOT EXISTS billing_receipts (
            tenant TEXT NOT NULL, workspace TEXT NOT NULL, receipt TEXT NOT NULL,
            stream TEXT NOT NULL, sequence INTEGER NOT NULL, payload TEXT NOT NULL, charged INTEGER NOT NULL,
            PRIMARY KEY (tenant, workspace, receipt), UNIQUE (tenant, workspace, stream, sequence))""",
        """CREATE TABLE IF NOT EXISTS billing_notices (
            tenant TEXT NOT NULL, workspace TEXT NOT NULL, notice TEXT NOT NULL,
            payload TEXT NOT NULL, created INTEGER NOT NULL,
            PRIMARY KEY (tenant, workspace, notice))""",
    ):
        db.execute(statement)


def _scope(principal):
    return _id(principal.get("tenantId")), _id(principal.get("workspaceId"))


def _settings(config):
    settings = config.get("billing")
    if not isinstance(settings, dict) or settings.get("available") is not True:
        raise RuntimeError("Local billing is unavailable")
    return settings


def _payer(settings, principal, payload):
    if payload.get("tenantId") != principal.get("tenantId") or payload.get("payerId") != settings.get("payerId"):
        raise ValueError("Billing account is outside the request scope")
    return _id(settings.get("payerId"))


def _account(db, scope, settings):
    tenant, _ = scope
    payer = _id(settings.get("payerId"))
    currency = _id(settings.get("currency"))
    initial = _amount(settings.get("initialBalanceMicros"))
    db.execute("""INSERT OR IGNORE INTO billing_accounts VALUES (?, ?, ?, ?, ?, 0)""",
               (tenant, payer, initial, currency, initial))
    account = db.execute("SELECT * FROM billing_accounts WHERE tenant=? AND payer=?", (tenant, payer)).fetchone()
    if account["initial"] != initial or account["currency"] != currency:
        raise RuntimeError("Billing account configuration conflicts with the retained ledger")

    credits = settings.get("credits", {})
    if not isinstance(credits, dict):
        raise ValueError("Invalid billing credits configuration")
    for credit, value in credits.items():
        credit, amount = _id(credit), _amount(value, 1)
        saved = db.execute("SELECT amount FROM billing_credits WHERE tenant=? AND payer=? AND credit=?",
                           (tenant, payer, credit)).fetchone()
        if saved is not None:
            if saved["amount"] != amount:
                raise RuntimeError("A retained billing credit cannot be changed")
            continue
        _change_balance(db, tenant, payer, amount)
        db.execute("INSERT INTO billing_credits VALUES (?, ?, ?, ?)", (tenant, payer, credit, amount))
    return db.execute("SELECT * FROM billing_accounts WHERE tenant=? AND payer=?", (tenant, payer)).fetchone()


def _change_balance(db, tenant, payer, delta):
    account = db.execute("SELECT balance, sequence FROM billing_accounts WHERE tenant=? AND payer=?",
                         (tenant, payer)).fetchone()
    balance = account["balance"] + delta
    if abs(balance) > MAX_SAFE_INTEGER:
        raise RuntimeError("Billing balance is outside the supported range")
    sequence = _amount(account["sequence"] + 1)
    db.execute("UPDATE billing_accounts SET balance=?, sequence=? WHERE tenant=? AND payer=?",
               (balance, sequence, tenant, payer))


def _target_rate(settings, target):
    rate = settings.get("targets", {}).get(target)
    if not isinstance(rate, dict):
        raise ValueError("Target has no configured local billing rate")
    if set(rate.get("unitMicros", {})) != RESOURCES:
        raise ValueError("Billing rate must price each metered resource explicitly")
    for value in rate["unitMicros"].values():
        _quantity(value)
    for field in ("estimatedRunMicros", "recurringMicrosPerHour", "storageMicrosPerGibMonth"):
        if field not in rate:
            raise ValueError("Missing billing estimate")
        if rate[field] is not None:
            _amount(rate[field])
    if rate.get("transferCharges") not in ("none", "possible", "unknown"):
        raise ValueError("Invalid transfer charge estimate")
    return _id(rate.get("rateId")), rate


def _quote(db, scope, settings, payload):
    if payload.get("scope") != dict(zip(("tenantId", "workspaceId"), scope)):
        raise ValueError("Quote is outside the request scope")
    if payload.get("lifecycle") not in ("job", "service") or not isinstance(payload.get("resources"), dict):
        raise ValueError("Invalid quote request")
    resources = payload["resources"]
    for field in ("cpuMillis", "memoryBytes", "ephemeralBytes"):
        _amount(resources.get(field))
    if "gpu" in resources:
        gpu = resources["gpu"]
        if not isinstance(gpu, dict):
            raise ValueError("Invalid GPU request")
        _id(gpu.get("model"))
        _amount(gpu.get("count"), 1)

    target = _id(payload.get("targetId"))
    rate_id, rate = _target_rate(settings, target)
    payer = _id(settings.get("payerId"))
    terms = _json(rate)
    db.execute("INSERT OR IGNORE INTO billing_rates VALUES (?, ?, ?, ?, ?, ?)",
               (*scope, rate_id, payer, target, terms))
    saved = _rate(db, scope, payer, rate_id)
    if saved["target"] != target or saved["terms"] != terms:
        raise RuntimeError("Rate ID already identifies different billing terms")
    return {"payerId": payer, "currency": settings["currency"], "rateId": rate_id,
            **{field: rate[field] for field in ("estimatedRunMicros", "recurringMicrosPerHour",
                                               "storageMicrosPerGibMonth", "transferCharges")}}


def _rate(db, scope, payer, rate_id):
    saved = db.execute("SELECT * FROM billing_rates WHERE tenant=? AND workspace=? AND rate=? AND payer=?",
                       (*scope, rate_id, payer)).fetchone()
    if saved is None:
        raise ValueError("Unknown billing rate")
    return saved


def _envelope_reply(saved):
    if saved["expires"] is not None:
        return {"state": "authorized", "expiresAt": saved["expires"]}
    if saved["denial"]:
        return {"state": "denied", "reason": saved["denial"]}
    return None


def _authorize(db, scope, settings, payer, payload, account, now):
    runtime = _id(payload.get("runtimeId"))
    rate_id = _id(payload.get("rateId"))
    envelope = _id(payload.get("envelopeId"))
    limit = _amount(payload.get("limitMicros"))
    ttl = _amount(settings.get("envelopeTtlMs"), 1)
    _rate(db, scope, payer, rate_id)
    request = _json(payload)
    saved = db.execute("SELECT * FROM billing_envelopes WHERE tenant=? AND workspace=? AND envelope=?",
                       (*scope, envelope)).fetchone()
    if saved is not None:
        if saved["request"] != request:
            raise ValueError("Envelope ID has already been used for another request")
        reply = _envelope_reply(saved)
        if reply:
            return reply
    else:
        db.execute("""INSERT INTO billing_envelopes
            (tenant,workspace,envelope,payer,runtime,rate,request,created,allocation)
            VALUES (?,?,?,?,?,?,?,?,?)""", (*scope, envelope, payer, runtime, rate_id, request, now, limit))

    # Renewals cannot reset the approved budget for the same runtime.
    spent = db.execute("""SELECT charged FROM billing_totals WHERE tenant=? AND workspace=?
        AND payer=? AND runtime=?""", (*scope, payer, runtime)).fetchone()
    limit = max(0, limit - (spent["charged"] if spent else 0))
    db.execute("UPDATE billing_envelopes SET allocation=? WHERE tenant=? AND workspace=? AND envelope=?",
               (limit, *scope, envelope))
    prior = db.execute("""SELECT 1 FROM billing_envelopes
        WHERE tenant=? AND workspace=? AND runtime=? AND expires>? AND closed=0""",
                       (*scope, runtime, now)).fetchone()
    if limit == 0 or prior is not None:
        db.execute("UPDATE billing_envelopes SET denial='limit' WHERE tenant=? AND workspace=? AND envelope=?",
                   (*scope, envelope))
        return {"state": "denied", "reason": "limit"}

    # Reservations share one balance across every workspace configured for the same payer.
    reserved = db.execute("""SELECT COALESCE(SUM(MAX(allocation-spent, 0)), 0) AS amount
        FROM billing_envelopes WHERE tenant=? AND payer=? AND expires>? AND closed=0""",
                          (scope[0], payer, now)).fetchone()["amount"]
    if account["balance"] <= 0 or limit > account["balance"] - reserved:
        # The controller can retry this exact pending request after funding.
        return {"state": "denied", "reason": "balance"}

    expires = _amount(now + ttl)
    db.execute("UPDATE billing_envelopes SET created=?, expires=? WHERE tenant=? AND workspace=? AND envelope=?",
               (now, expires, *scope, envelope))
    return {"state": "authorized", "expiresAt": expires}


def require_funded(db, config, principal, runtime_id, target_id, now):
    """Check a new paid start against the exact workspace, runtime and target."""
    _schema(db)
    scope = _scope(principal)
    settings = _settings(config)
    account = _account(db, scope, settings)
    envelope = db.execute("""SELECT e.* FROM billing_envelopes e JOIN billing_rates r
        ON (e.tenant=r.tenant AND e.workspace=r.workspace AND e.rate=r.rate AND e.payer=r.payer)
        WHERE e.tenant=? AND e.workspace=? AND e.payer=? AND e.runtime=? AND r.target=?
            AND e.expires>? AND e.closed=0 AND e.allocation>e.spent""",
                          (*scope, settings["payerId"], _id(runtime_id), _id(target_id), now)).fetchone()
    if account["balance"] <= 0 or envelope is None:
        raise ValueError("No valid funding envelope for this runtime and target")


def _settle(db, scope, payer, payload, now):
    receipt = _id(payload.get("receiptId"))
    stream = _id(payload.get("streamId"))
    runtime = _id(payload.get("runtimeId"))
    rate_id = _id(payload.get("rateId"))
    sequence = _amount(payload.get("sequence"), 1)
    start, end = _amount(payload.get("startedAt")), _amount(payload.get("endedAt"))
    resource = payload.get("resource")
    quantity = _quantity(payload.get("quantity"))
    if (end <= start or end > now or resource not in RESOURCES or
            not (stream == f"{runtime}:storage" or stream.startswith(f"{runtime}:compute:")) or
            (resource == "storage-bytes") != (stream == f"{runtime}:storage")):
        raise ValueError("Invalid metering interval")
    expected = hashlib.sha256(_json([scope[0], stream, sequence]).encode()).hexdigest()
    if receipt != expected:
        raise ValueError("Usage receipt ID does not match its stream")
    data = _json(payload)
    existing = db.execute("""SELECT payload,charged FROM billing_receipts
        WHERE tenant=? AND workspace=? AND receipt=?""", (*scope, receipt)).fetchone()
    if existing is not None:
        if existing["payload"] != data:
            raise ValueError("Receipt ID has conflicting measured usage")
        return {"receiptId": receipt, "chargedMicros": existing["charged"]}

    # Existing workloads keep acquiring metered usage during billing outages,
    # grace periods and after a compute envelope closes (persistent storage).
    envelope = db.execute("""SELECT * FROM billing_envelopes WHERE tenant=? AND workspace=?
        AND payer=? AND runtime=? AND rate=? AND expires IS NOT NULL AND created<=?
        ORDER BY created DESC LIMIT 1""", (*scope, payer, runtime, rate_id, end)).fetchone()
    if envelope is None:
        raise ValueError("Usage has no authorized runtime")
    terms = json.loads(_rate(db, scope, payer, rate_id)["terms"])
    exact_charge = _quantity(terms["unitMicros"][resource]) * quantity * (end - start)

    total = db.execute("""SELECT * FROM billing_totals WHERE tenant=? AND workspace=? AND payer=? AND runtime=?""",
                       (*scope, payer, runtime)).fetchone()
    prior_exact = Fraction(int(total["exact_numerator"]), int(total["exact_denominator"])) if total else Fraction(0)
    prior_charged = total["charged"] if total else 0
    exact = prior_exact + exact_charge
    charged_total = _amount(_ceil(exact))
    charged = _amount(charged_total - prior_charged)
    if charged:
        _change_balance(db, scope[0], payer, -charged)
    db.execute("""INSERT INTO billing_totals VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(tenant,workspace,payer,runtime) DO UPDATE SET
        exact_numerator=excluded.exact_numerator,exact_denominator=excluded.exact_denominator,charged=excluded.charged""",
               (*scope, payer, runtime, str(exact.numerator), str(exact.denominator), charged_total))
    db.execute("""UPDATE billing_envelopes SET spent=MIN(allocation,spent+?)
        WHERE tenant=? AND workspace=? AND envelope=?""", (charged, *scope, envelope["envelope"]))
    db.execute("INSERT INTO billing_receipts VALUES (?, ?, ?, ?, ?, ?, ?)",
               (*scope, receipt, stream, sequence, data, charged))
    return {"receiptId": receipt, "chargedMicros": charged}


def _notify(db, scope, payload, now):
    notice = _id(payload.get("noticeId"))
    kind = payload.get("kind")
    runtime_ids = payload.get("runtimeIds")
    if kind not in ("balance-low", "balance-exhausted") or not isinstance(runtime_ids, list):
        raise ValueError("Invalid billing notice")
    for runtime in runtime_ids:
        _id(runtime)
    if kind == "balance-exhausted":
        _amount(payload.get("suspendAt"))
    # The controller may retry after the affected workload list changes.
    # Keep the first snapshot so the notice's identity remains stable.
    db.execute("INSERT OR IGNORE INTO billing_notices VALUES (?, ?, ?, ?, ?)",
               (*scope, notice, _json(payload), now))


def handle(db, config, principal, method, payload, now):
    """Run a wire billing operation in the host's current transaction."""
    _schema(db)
    _amount(now)
    if not isinstance(payload, dict):
        raise ValueError("Invalid billing request")
    scope = _scope(principal)
    settings = _settings(config)

    if method == "billing/quote":
        _account(db, scope, settings)
        return _quote(db, scope, settings, payload)
    if method == "billing/close":
        envelope = _id(payload.get("envelopeId"))
        db.execute("UPDATE billing_envelopes SET closed=1 WHERE tenant=? AND workspace=? AND envelope=? AND payer=?",
                   (*scope, envelope, _id(settings.get("payerId"))))
        return None

    payer = _payer(settings, principal, payload)
    account = _account(db, scope, settings)
    if method == "billing/balance":
        return {"availableMicros": account["balance"], "sequence": account["sequence"]}
    if method == "billing/authorize":
        return _authorize(db, scope, settings, payer, payload, account, now)
    if method == "billing/settle":
        return _settle(db, scope, payer, payload, now)
    if method == "billing/notify":
        return _notify(db, scope, payload, now)
    raise ValueError("Unknown billing operation")
