"""Cluster-pinned Solana transport. A job keeps the signed bytes before their first broadcast."""
import os
import base64
import json
import time
import urllib.error
import urllib.request
from pathlib import Path

from solders.hash import Hash
from solders.message import MessageV1
from solders.transaction import VersionedTransaction
from solana_packing import CONFIG, MAX_WIRE

MAIN = os.getenv("NOID_SOLANA_PROFILE") == "mainnet"
RPC = "https://api.mainnet-beta.solana.com" if MAIN else "https://api.devnet.solana.com"


def atomic(path, obj):
    tmp = path.with_suffix(".new")
    tmp.write_text(json.dumps(obj))
    tmp.replace(path)


def rpc(method, params):
    body = json.dumps(dict(jsonrpc="2.0", id=1, method=method, params=params)).encode()
    for attempt in range(7):
        req = urllib.request.Request(
            RPC, data=body, headers={"Content-Type": "application/json", "User-Agent": "NOID-reserve-web"}
        )
        try:
            with urllib.request.urlopen(req, timeout=18) as res:
                reply = json.load(res)
            if "error" in reply:
                raise ValueError(reply["error"].get("message", "RPC error"))
            return reply["result"]
        except urllib.error.HTTPError as exc:
            if exc.code not in (429, 500, 502, 503, 504) or attempt == 6:
                raise
            time.sleep(min(15, float(exc.headers.get("retry-after", "2")) + attempt))
        except (TimeoutError, urllib.error.URLError):
            if attempt == 6:
                raise
            time.sleep(1 + attempt)


def statuses(sigs):
    return rpc("getSignatureStatuses", [sigs, {"searchTransactionHistory": True}])["value"]


class ChainFailure(Exception):
    pass


class Journal:
    def __init__(self, path, payer):
        self.dir, self.payer = path, payer
        self.file = path / "confirmed.json"
        self.done = json.loads(self.file.read_text()) if self.file.exists() else {}
        self.bridge = None
        self.rpc_size = 4096

    def emit(self, row):
        size = len(base64.b64decode(row["raw"]))
        if size <= self.rpc_size:
            try:
                result = rpc(
                    "sendTransaction",
                    [
                        row["raw"],
                        {
                            "encoding": "base64",
                            "skipPreflight": False,
                            "preflightCommitment": "confirmed",
                            "maxRetries": 3,
                        },
                    ],
                )
                if result != row["sig"]:
                    raise RuntimeError("Unexpected relay signature")
                return
            except ValueError as exc:
                reason = str(exc).lower()
                if "already" in reason and "processed" in reason:
                    return
                if "blockhash not found" in reason:
                    return
                if "too large" in reason or "too long" in reason:
                    self.rpc_size = min(1232, size - 1)
                elif "version" in reason and "support" in reason:
                    self.rpc_size = 0
                elif "simulation failed" in reason:
                    raise ChainFailure(str(exc)) from exc
                else:
                    raise
        if self.bridge is None:
            from tpu_bridge import DirectTpu

            self.bridge = DirectTpu(
                ("/root/NOID/source-mainnet/experiments/native-vault/.build/relay/release/parano1dx-devnet-tpu-relay" if MAIN else "/root/NOID/source/experiments/native-vault/.build/cargo/release/parano1dx-devnet-tpu-relay"),
                Path("/root/NOID/reserve-mainnet/ops/sol-rpc.json" if MAIN else "/root/NOID/reserve-devnet/ops/sol-rpc.json"),
            )
        self.bridge.send(base64.b64decode(row["raw"]))

    def send(self, label, transactions, extra_signer=None):
        keys = [f"{label}-{i}" for i in range(len(transactions))]
        pending = {}
        for key, ixs in zip(keys, transactions):
            if key in self.done:
                continue
            path = self.dir / (key + ".wire")
            pending[key] = [ixs, path, json.loads(path.read_text()) if path.exists() else None]
        deadline = time.monotonic() + 240
        while pending:
            if time.monotonic() > deadline:
                raise TimeoutError("Awaiting relay confirmation")
            if any(r[2] is None for r in pending.values()):
                b = rpc("getLatestBlockhash", [{"commitment": "confirmed"}])["value"]
                for row in pending.values():
                    ixs, path, signed = row
                    if signed:
                        continue
                    m = MessageV1.try_compile(
                        self.payer.pubkey(), ixs, Hash.from_string(b["blockhash"]), CONFIG
                    )
                    tx = VersionedTransaction(
                        m, [self.payer, extra_signer] if extra_signer else [self.payer]
                    )
                    raw = bytes(tx)
                    if len(raw) > MAX_WIRE:
                        raise ValueError("Transaction exceeds the Solana wire limit")
                    row[2] = dict(
                        raw=base64.b64encode(raw).decode(),
                        sig=str(tx.signatures[0]),
                        height=b["lastValidBlockHeight"],
                    )
                    atomic(path, row[2])
            entries = list(pending.items())
            rows = statuses([s[2]["sig"] for _, s in entries])
            height = None
            for (key, row), state in zip(entries, rows, strict=True):
                signed = row[2]
                if state:
                    if state["err"]:
                        raise ChainFailure("Transaction rejected: " + str(state["err"]))
                    if state["confirmationStatus"] in ("confirmed", "finalized"):
                        self.done[key] = signed["sig"]
                        atomic(self.file, self.done)
                        del pending[key]
                    continue
                if height is None:
                    height = rpc("getBlockHeight", [{"commitment": "finalized"}])
                if height > signed["height"]:
                    if statuses([signed["sig"]])[0] is None:
                        row[2] = None
                else:
                    self.emit(signed)
            if pending:
                time.sleep(0.45)
        return [self.done[k] for k in keys]

    def close(self):
        if self.bridge:
            self.bridge.close()
