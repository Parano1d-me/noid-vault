"""Membership policy and transfer checks with deterministic, disposable chain state."""
import sqlite3, sys, tempfile, unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "phone"))
import holder as h


class Gate(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        p = patch.object(h, "DATABASE", Path(self.temp.name) / "links.sqlite3")
        p.start()
        self.addCleanup(p.stop)
        h.init()
        self.db = sqlite3.connect(h.DATABASE)
        self.addCleanup(self.db.close)
        self.height = 200
        self.units = h.REQUIRED + 2_000_000
        self.src = "o1" + "a" * 58
        self.dst = "o1" + "s" * 58
        self.sid = "s"
        self.txid = "a" * 64
        self.tx = {
            "txid": self.txid,
            "coinbase": False,
            "development_payout": False,
            "contract": None,
            "input_owner": self.src,
            "outputs": [],
        }
        self.anchor = "anchor"
        self.canon = "confirmed"

        def rpc(method, params):
            if method == "getBlockHash":
                return (
                    h.GENESIS
                    if params == [0]
                    else self.anchor
                    if params == [200]
                    else self.canon
                )
            if method == "validateAddress":
                return {"valid": True}
            if method == "getChainInfo":
                return {
                    "height": self.height,
                    "best_hash": "anchor" if self.height == 200 else "latest",
                }
            if method == "getBlockHeader":
                return {
                    "hash": "anchor" if self.height == 200 else "latest",
                    "timestamp": int(h.time.time()),
                }
            if method == "getSlotsByOwner":
                return [{"owner": self.src, "empty": False, "value": self.units}]
            if method == "getTx":
                return {"height": 201, "block_hash": "confirmed", "tx_hash": self.txid}
            if method == "getBlockDetails":
                return {
                    "header": {"hash": self.canon},
                    "retained": {"transactions": [self.tx]},
                }
            raise AssertionError(method)

        patcher = patch.object(h, "rpc", rpc)
        patcher.start()
        self.addCleanup(patcher.stop)

    def call(self, m, d=None, session=None):
        with self.db:
            return h.handle(self.db, session or self.sid, m, d or {})

    def challenge(self):
        self.c = self.call("start", dict(owner=self.src, destination=self.dst))
        self.tx["outputs"] = [
            {"owner": self.dst, "amount_micronoid": int(self.c["units"])}
        ]
        self.height = 202

    def test_access_and_balance_boundary(self):
        for m in ("create", "deposit"):
            self.assertFalse(self.call(m)["allowed"])
        self.challenge()
        self.assertTrue(self.call("verify", {"txid": self.txid})["linked"])
        for units in (10_000_001, 10_000_000, 9_999_999, 0):
            self.units = units
            for mode in ("create", "deposit"):
                self.assertEqual(self.call(mode)["allowed"], units >= h.REQUIRED)
        self.assertFalse(self.call("deposit", session="other")["linked"])
        with self.assertRaises(h.Invalid):
            self.call("verify", {"txid": self.txid})
        self.canon = "changed"
        with self.assertRaises(h.Invalid):
            self.call("deposit")

    def test_integrated_minimum_and_proof_replay(self):
        self.assertEqual(h.REQUIRED, 10_000_000)
        self.call("native-challenge", {"owner":self.src})
        proof = {"intentHex":"a300"}
        with patch.object(h.subprocess, "run") as verifier:
            verifier.return_value.returncode = 1
            with self.assertRaises(h.Invalid):
                self.call("native-link", proof)
            verifier.return_value.returncode = 0
            self.call("native-link", proof)
            with self.assertRaises(h.Invalid):
                self.call("native-link", proof)
        for mode in ("create", "deposit"):
            for units, allowed in [(9_999_999,False),(10_000_000,True),(10_000_001,True),(0,False)]:
                self.units = units
                self.assertEqual(self.call(mode)["allowed"], allowed)

    def test_transfer_binding_and_retry(self):
        self.challenge()
        with self.assertRaises(h.Invalid):
            self.call("verify", {"txid": self.txid}, session="other")
        self.height = 201
        with self.assertRaises(h.Invalid):
            self.call("verify", {"txid": self.txid})
        self.height = 202
        for key, value in [
            ("coinbase", True),
            ("development_payout", True),
            ("contract", "call"),
            ("input_owner", self.dst),
            ("outputs", [{"owner": self.src, "amount_micronoid": 100}]),
            ("outputs", [{"owner": self.dst, "amount_micronoid": 0}]),
        ]:
            with patch.dict(self.tx, {key: value}), self.assertRaises(h.Invalid):
                self.call("verify", {"txid": self.txid})
        self.anchor = "reorg"
        with self.assertRaises(h.Invalid):
            self.call("verify", {"txid": self.txid})
        self.anchor = "anchor"
        self.assertTrue(self.call("verify", {"txid": self.txid})["linked"])

    def test_native_challenge_renewal_remains_session_bound_and_one_use(self):
        with patch.object(h.time, "time", return_value=1000):
            anchor = self.call("native-challenge", {"owner": self.src})["anchor"]
        with patch.object(h.time, "time", return_value=1500):
            with self.assertRaises(h.Invalid):
                self.call("native-challenge-renew", {"anchor": anchor}, session="other")
            with self.assertRaises(h.Invalid):
                self.call("native-challenge-renew", {"anchor": "0" * 64})
            self.assertTrue(self.call("native-challenge-renew", {"anchor": anchor})["active"])
        with patch.object(h.time, "time", return_value=1700), patch.object(h.subprocess, "run") as verifier:
            verifier.return_value.returncode = 0
            self.assertTrue(self.call("native-link", {"intentHex":"a300"})["linked"])
            with self.assertRaises(h.Invalid):
                self.call("native-challenge-renew", {"anchor": anchor})
            with self.assertRaises(h.Invalid):
                self.call("native-link", {"intentHex":"a300"})
        with patch.object(h.time, "time", return_value=2000):
            expired = self.call("native-challenge", {"owner": self.src})["anchor"]
        with patch.object(h.time, "time", return_value=2600):
            with self.assertRaises(h.Invalid):
                self.call("native-challenge-renew", {"anchor": expired})

    def test_stale_rpc_fails_closed(self):
        self.challenge()
        self.call("verify", {"txid": self.txid})
        with patch.object(h.time, "time", side_effect=[100000] * 2 + [1]):
            with self.assertRaises(h.Unavailable):
                self.call("deposit")

    def test_no_holder_check_on_exit_actions(self):
        for action in ("withdraw", "restore", "recovery", "unlock"):
            with self.assertRaises(h.Invalid):
                self.call(action)


if __name__ == "__main__":
    unittest.main()
