import copy
import hashlib
import json
import sqlite3
import tempfile
import unittest
from pathlib import Path

import billing


def config():
    return {"billing": {
        "available": True,
        "payerId": "payer",
        "currency": "USD",
        "initialBalanceMicros": 100,
        "envelopeTtlMs": 1000,
        "targets": {"cloud": {
            "rateId": "rate-1",
            "estimatedRunMicros": None,
            "recurringMicrosPerHour": None,
            "storageMicrosPerGibMonth": None,
            "transferCharges": "unknown",
            "unitMicros": {"cpu-millis": 0.1, "memory-bytes": 0.001, "gpu": 1, "storage-bytes": 0.01},
        }},
    }}


class LedgerTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.path = Path(self.directory.name) / "ledger.db"
        self.db = self.connect()
        self.config = config()
        self.principal = {"tenantId": "tenant", "workspaceId": "workspace", "principalId": "user", "kind": "user"}
        self.payer = {"tenantId": "tenant", "payerId": "payer"}

    def tearDown(self):
        self.db.close()
        self.directory.cleanup()

    def connect(self):
        connection = sqlite3.connect(self.path)
        connection.row_factory = sqlite3.Row
        return connection

    def call(self, method, payload, now=10000, configuration=None, principal=None):
        self.db.execute("BEGIN IMMEDIATE")
        try:
            result = billing.handle(self.db, configuration or self.config, principal or self.principal,
                                    f"billing/{method}", payload, now)
            self.db.commit()
            return result
        except Exception:
            self.db.rollback()
            raise

    def quote(self, **kwargs):
        principal = kwargs.get("principal", self.principal)
        return self.call("quote", {
            "scope": {"tenantId": principal["tenantId"], "workspaceId": principal["workspaceId"]},
            "targetId": "cloud", "lifecycle": "service",
            "resources": {"cpuMillis": 1, "memoryBytes": 1, "ephemeralBytes": 0},
        }, **kwargs)

    def authorize(self, runtime="runtime", envelope="envelope", limit=75, **kwargs):
        principal = kwargs.get("principal", self.principal)
        return self.call("authorize", {"tenantId": principal["tenantId"], "payerId": "payer",
                         "runtimeId": runtime, "envelopeId": envelope, "rateId": "rate-1", "limitMicros": limit}, **kwargs)

    def receipt(self, sequence, *, runtime="runtime", quantity=1, start=10000, end=10001,
                resource="cpu-millis", stream=None, tenant="tenant"):
        stream = stream or f"{runtime}:compute:1"
        receipt_id = hashlib.sha256(json.dumps([tenant, stream, sequence], separators=(",", ":")).encode()).hexdigest()
        return {"tenantId": tenant, "payerId": "payer", "runtimeId": runtime, "rateId": "rate-1",
                "streamId": stream, "receiptId": receipt_id, "sequence": sequence, "resource": resource,
                "quantity": quantity, "startedAt": start, "endedAt": end}

    def balance(self, **kwargs):
        return self.call("balance", self.payer, **kwargs)["availableMicros"]

    def funded(self, runtime="runtime", target="cloud", now=10001):
        self.db.execute("BEGIN IMMEDIATE")
        try:
            billing.require_funded(self.db, self.config, self.principal, runtime, target, now)
            self.db.commit()
        except Exception:
            self.db.rollback()
            raise

    def test_reservations_and_launch_gate(self):
        self.quote()
        accepted = self.authorize()
        self.assertEqual(accepted, {"state": "authorized", "expiresAt": 11000})
        self.assertEqual(self.authorize(now=10001), accepted)
        self.funded()
        with self.assertRaises(ValueError):
            self.funded(target="other-target")
        with self.assertRaises(ValueError):
            self.funded(runtime="different-runtime")
        with self.assertRaises(ValueError):
            self.authorize(limit=76)
        self.assertEqual(self.authorize("second", "second-envelope", 26), {"state": "denied", "reason": "balance"})
        self.assertEqual(self.balance(), 100)
        self.call("close", {"envelopeId": "envelope"})
        with self.assertRaises(ValueError):
            self.funded()
        self.assertEqual(self.authorize("second", "second-envelope", 26)["state"], "authorized")

    def test_renewal_does_not_reset_an_approved_spending_limit(self):
        self.quote()
        self.authorize(limit=5)
        self.call("settle", self.receipt(1, quantity=5, resource="gpu"), now=10002)
        self.assertEqual(self.authorize(envelope="renew", limit=5, now=11001),
                         {"state": "denied", "reason": "limit"})
        self.assertEqual(self.authorize(envelope="raised", limit=8, now=11002)["state"], "authorized")
        saved = self.db.execute("SELECT allocation FROM billing_envelopes WHERE envelope='raised'").fetchone()
        self.assertEqual(saved["allocation"], 3)

    def test_shared_tenant_payer_and_workspace_bound_envelopes(self):
        self.quote()
        self.authorize()
        second_workspace = {**self.principal, "workspaceId": "other-workspace"}
        self.quote(principal=second_workspace)
        self.assertEqual(self.authorize(limit=50, principal=second_workspace), {"state": "denied", "reason": "balance"})
        self.call("close", {"envelopeId": "envelope"}, principal=second_workspace)
        self.funded()
        with self.assertRaises(ValueError):
            self.call("settle", self.receipt(1), now=10002, principal=second_workspace)
        unrelated = {**self.principal, "tenantId": "other-tenant"}
        self.quote(principal=unrelated)
        self.assertEqual(self.authorize(principal=unrelated)["state"], "authorized")
        with self.assertRaises(ValueError):
            self.call("balance", self.payer, principal=unrelated)

    def test_settlement_retry_rounding_and_out_of_order(self):
        self.quote()
        self.authorize()
        result = self.call("settle", self.receipt(2, start=10001, end=10002), now=10003)
        self.assertEqual(result["chargedMicros"], 1)
        self.db.close()
        self.db = self.connect()
        self.assertEqual(self.call("settle", self.receipt(2, start=10001, end=10002), now=10003), result)
        self.assertEqual(self.call("settle", self.receipt(1), now=10003)["chargedMicros"], 0)
        for sequence in range(3, 11):
            self.assertEqual(self.call("settle", self.receipt(sequence, start=10000+sequence-1,
                                                             end=10000+sequence), now=10020)["chargedMicros"], 0)
        self.assertEqual(self.balance(), 99)
        self.assertEqual(self.call("settle", self.receipt(11, start=10010, end=10011), now=10020)["chargedMicros"], 1)
        self.assertEqual(self.balance(), 98)
        with self.assertRaises(ValueError):
            self.call("settle", self.receipt(1, quantity=2), now=10020)
        forged = {**self.receipt(1), "receiptId": "fake"}
        with self.assertRaises(ValueError):
            self.call("settle", forged, now=10020)

    def test_outage_debt_reconciliation_and_top_up(self):
        self.quote()
        self.authorize()
        unavailable = copy.deepcopy(self.config)
        unavailable["billing"]["available"] = False
        for method, payload in (("balance", self.payer), ("settle", self.receipt(1))):
            with self.assertRaises(RuntimeError):
                self.call(method, payload, now=10002, configuration=unavailable)
        self.assertEqual(self.balance(), 100)
        # A delayed interval can exceed the remaining confirmed balance.
        receipt = self.receipt(1, quantity=200, resource="gpu")
        first = self.call("settle", receipt, now=12000)
        self.assertEqual(first["chargedMicros"], 200)
        self.assertEqual(self.balance(), -100)
        self.assertEqual(self.authorize("second", "second-envelope", 25, now=12000)["reason"], "balance")
        self.config["billing"]["credits"] = {"operator-credit": 200}
        self.assertEqual(self.balance(), 100)
        self.assertEqual(self.balance(), 100)
        self.assertEqual(self.call("settle", receipt, now=12000), first)
        self.assertEqual(self.authorize("second", "second-envelope", 25, now=12000)["state"], "authorized")
        self.config["billing"]["credits"]["operator-credit"] = 201
        with self.assertRaises(RuntimeError):
            self.balance()

    def test_retained_storage_and_immutable_rate(self):
        self.quote()
        self.authorize()
        self.call("close", {"envelopeId": "envelope"})
        self.config["billing"]["targets"]["cloud"]["unitMicros"]["storage-bytes"] = 10
        with self.assertRaises(RuntimeError):
            self.quote()
        receipt = self.receipt(1, resource="storage-bytes", stream="runtime:storage",
                               quantity=100, start=11000, end=11001)
        self.assertEqual(self.call("settle", receipt, now=12000)["chargedMicros"], 1)

    def test_notice_snapshot_and_transaction_rollback(self):
        self.quote()
        message = {**self.payer, "noticeId": "notice", "kind": "balance-low", "runtimeIds": ["runtime"]}
        self.call("notify", message)
        self.call("notify", {**message, "runtimeIds": []})
        stored = self.db.execute("SELECT payload FROM billing_notices").fetchall()
        self.assertEqual(len(stored), 1)
        self.assertEqual(json.loads(stored[0]["payload"]), message)
        self.db.execute("BEGIN IMMEDIATE")
        self.config["billing"]["credits"] = {"rolled-back": 10}
        self.assertEqual(billing.handle(self.db, self.config, self.principal, "billing/balance", self.payer,
                                        10000)["availableMicros"], 110)
        self.db.rollback()
        del self.config["billing"]["credits"]
        self.assertEqual(self.balance(), 100)


if __name__ == "__main__":
    unittest.main()
