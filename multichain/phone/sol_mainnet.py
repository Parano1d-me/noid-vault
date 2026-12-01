"""Mainnet identity, executable verification and reserve-paid SOL relay quotes."""
import base64
import hashlib
import json
import os
import secrets
import time
from pathlib import Path
from solders.pubkey import Pubkey
from solders.message import Message
from solders.hash import Hash
from solders.system_program import TransferParams, transfer
from transport import rpc, atomic

GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"
PROGRAM = Pubkey.from_string("EWnbjnvWkmmgRTG3ShVfEjPoGXDL67S5Ay6jN654uvFP")
PAYER = Pubkey.from_string("AC3iNkQjq1GnNTjsBqNpkRoWJdiSBKeVjBt6saDBvxVi")
MINT = Pubkey.from_string("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v")
LOADER = Pubkey.from_string("BPFLoaderUpgradeab1e11111111111111111111111")
DATA = Pubkey.find_program_address([bytes(PROGRAM)], LOADER)[0]
FEATURE = "txv1aq4pp281K9um3tnPgkfX8UqtFT6wcVW3hNezGLL"
ELF = (
    Path(__file__).resolve().parents[1]
    / "evidence/temp/sol-mainnet/parano1dx_vault_solana.so"
)
FINGERPRINT = Path(__file__).resolve().parents[1] / "evidence/sol-mainnet.sha256"
STATE = Path(os.environ.get("STATE_DIRECTORY", "/var/lib/noid-solana-mainnet"))


def availability():
    if rpc("getGenesisHash", []) != GENESIS:
        raise ValueError("Unexpected Solana genesis")
    program, data, mint, feature, payer = rpc(
        "getMultipleAccounts",
        [
            list(map(str, (PROGRAM, DATA, MINT, FEATURE, PAYER))),
            {"encoding": "base64", "commitment": "finalized"},
        ],
    )["value"]

    def raw(account):
        return base64.b64decode(account["data"][0])

    reason = "Ready"
    if not program:
        reason = "Deployment pending"
    elif not (
        program["executable"]
        and program["owner"] == str(LOADER)
        and raw(program) == bytes([2, 0, 0, 0]) + bytes(DATA)
        and data
        and data["owner"] == str(LOADER)
    ):
        reason = "Program verification pending"
    else:
        deployed = raw(data)
        if not (
            len(deployed) > 45
            and deployed[:4] == bytes([3, 0, 0, 0])
            and deployed[12] == 0
            and hashlib.sha256(deployed[45:]).hexdigest()
            == FINGERPRINT.read_text().split()[0]
        ):
            reason = "Program verification pending"
    if reason == "Ready" and not (
        mint
        and mint["owner"] == "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        and raw(mint)[44:46] == bytes([6, 1])
        and feature
        and feature["owner"] == "Feature111111111111111111111111111111111111"
        and raw(feature)[:1] == bytes([1])
    ):
        reason = "Network verification pending"
    program_ready = reason == "Ready"
    if program_ready and (
        not payer
        or payer["lamports"]
        < rpc("getMinimumBalanceForRentExemption", [68000]) + 3_000_000
    ):
        reason = "Relay funding pending"
    return dict(
        chain="solana-mainnet",
        programReady=program_ready,
        ready=reason == "Ready",
        status=reason,
    )


def quote(d, st, recipient_ata):
    recipient = Pubkey.from_string(d["to"])
    use_max = d["amount"] == "max"
    value = int(st["balances"][d["asset"]] if use_max else d["amount"])
    if (
        d["vault"] != st["vault"]
        or str(recipient) == st["vault"]
        or d["asset"] not in ("SOL", "USDC")
        or not 0 < value < 2**64
    ):
        raise ValueError("Invalid withdrawal")
    recent = rpc("getLatestBlockhash", [{"commitment": "confirmed"}])["value"]
    ix = transfer(TransferParams(from_pubkey=PAYER, to_pubkey=recipient, lamports=1))
    msg = Message.new_with_blockhash([ix], PAYER, Hash.from_string(recent["blockhash"]))
    per_sig = rpc(
        "getFeeForMessage",
        [base64.b64encode(bytes(msg)).decode(), {"commitment": "confirmed"}],
    )["value"]
    if not per_sig:
        raise ValueError("Fee estimate unavailable")
    # Fixed per-withdrawal quote covers up to 120 signatures, including the proof-account signer.
    fee = per_sig * 120
    if (
        d["asset"] == "USDC"
        and rpc("getAccountInfo", [str(recipient_ata), {"encoding": "base64"}])["value"]
        is None
    ):
        fee += rpc("getMinimumBalanceForRentExemption", [165])
    if use_max and d["asset"] == "SOL":
        value -= fee
    if use_max and (value <= 0 or int(st["balances"]["SOL"]) < fee):
        return {"unavailable": True, "feeLamports": str(fee), "nativeBalance": st["balances"]["SOL"]}
    if int(st["balances"][d["asset"]]) < value or int(st["balances"]["SOL"]) < fee + (
        value if d["asset"] == "SOL" else 0
    ):
        raise ValueError("Insufficient balance for the payment and SOL fee")
    q = dict(
        id=secrets.token_hex(16),
        chain="solana-mainnet",
        vault=st["vault"],
        asset=d["asset"],
        to=str(recipient),
        amount=str(value),
        nonce=st["nonce"],
        expiry=st["expiry"],
        relayer=str(PAYER),
        feeLamports=str(fee),
    )
    directory = STATE / "quotes"
    directory.mkdir(mode=0o700, exist_ok=True)
    atomic(directory / (q["id"] + ".json"), q)
    return q


def check_quote(d):
    import re

    ident = d.get("quoteId", "")
    if not re.fullmatch("[0-9a-f]{32}", ident):
        raise ValueError("Missing fee quote")
    p = STATE / "quotes" / (ident + ".json")
    if not p.exists():
        raise ValueError("Fee quote expired")
    q = json.loads(p.read_text())
    if any(d.get(k) != v for k, v in q.items() if k != "id"):
        raise ValueError("Fee quote details changed")
