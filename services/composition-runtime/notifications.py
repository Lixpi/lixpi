"""Deliver durable balance warnings to a deployment-owned payer notification service."""

from contextlib import closing
import json
import sqlite3
import sys
import time

from broker import fingerprint, require
from transport import request


def flush(state, configuration, send=request):
    identity = configuration["stateIdentity"]
    require(identity and (state / "identity").read_text().strip() == identity)
    destinations = configuration.get("billingNotifications", [])
    recipients = [(item["tenantId"], item["payerId"]) for item in destinations]
    require(len(set(recipients)) == len(recipients))
    delivered = 0
    for item in destinations:
        tenant, payer = item["tenantId"], item["payerId"]
        require(tenant and payer and (item.get("tokenFile") or item.get("certFile")))
        path = state / (fingerprint(tenant) + ".sqlite")
        if not path.exists():
            continue
        with closing(sqlite3.connect(path.as_uri() + "?mode=rw", uri=True, timeout=5, isolation_level=None)) as db:
            if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='billing_notices'").fetchone():
                continue
            db.execute("""CREATE TABLE IF NOT EXISTS billing_delivery (
                tenant TEXT NOT NULL, payer TEXT NOT NULL, notice TEXT NOT NULL, acknowledged INTEGER NOT NULL,
                PRIMARY KEY (tenant, payer, notice))""")
            rows = db.execute("""SELECT notice, payload, created FROM billing_notices n
                WHERE tenant=? AND json_extract(payload,'$.payerId')=? AND NOT EXISTS
                (SELECT 1 FROM billing_delivery d WHERE d.tenant=n.tenant AND d.payer=? AND d.notice=n.notice)
                ORDER BY created, notice LIMIT 32""", (tenant, payer, payer)).fetchall()
            for notice, payload, created in rows:
                record = json.loads(payload)
                require(record["tenantId"] == tenant and record["noticeId"] == notice)
                # A payer can span workspaces. Never send the list of runtime IDs,
                # the workspace inventory or operator credentials to the recipient.
                message = {key: record[key] for key in ("tenantId", "payerId", "noticeId", "kind", "suspendAt") if key in record}
                message["createdAt"] = created
                key = fingerprint([tenant, payer, notice])
                try:
                    reply = send(item, "POST", "/v1/billing/notices", message, key)
                    require(reply == {"accepted": True, "deliveryId": key})
                except Exception as error:
                    print("Billing warning delivery pending", type(error).__name__, file=sys.stderr)
                    break
                db.execute("INSERT OR IGNORE INTO billing_delivery VALUES (?, ?, ?, ?)",
                           (tenant, payer, notice, time.time_ns() // 1000000))
                delivered += 1
    return delivered


def monitor(state, load, stop):
    while not stop.is_set():
        try:
            config = load()
            if config.get("billingNotifications"):
                flush(state, config)
        except Exception as error:
            print("Billing notification worker unavailable", type(error).__name__, file=sys.stderr)
        stop.wait(5)
