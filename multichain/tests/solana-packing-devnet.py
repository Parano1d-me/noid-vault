"""Measure a packed payout using a separate staging vault on public Solana devnet."""
import argparse
import base64
import fcntl
import hashlib
import importlib
import json
import struct
import subprocess
import sys
import time
from Crypto.Hash import keccak
from solders.hash import Hash
from solders.instruction import Instruction
from solders.message import MessageV1
from solders.pubkey import Pubkey
from solders.system_program import ID, CreateAccountParams, TransferParams, create_account, transfer
from solders.transaction import VersionedTransaction
from solana_packing import CONFIG, withdrawal_plan

live = importlib.import_module("sol-devnet-live")
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument(
    "--repeat", action="store_true", help="Use a second independent staging reserve and journal."
)
suffix = "-repeat" if parser.parse_args().repeat else ""
live.WORK = live.ROOT / "evidence/temp" / ("packing-devnet" + suffix)
live.WORK.mkdir(exist_ok=True)
live.OUT = live.ROOT / "evidence" / ("solana-packing-devnet" + suffix + ".json")
live.doc = (
    json.loads(live.OUT.read_text())
    if live.OUT.exists()
    else dict(network="Solana devnet", transactions={})
)
lock = (live.WORK / "run.lock").open("a")
fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
doc = live.doc
amount = 100000
labels = []


def upload_together(group_id, group):
    # The program accepts disjoint offsets in any order within this one window.
    # Resubmit identical signed bytes until confirmation or finalized blockhash expiry.
    records = {}
    for i, ixs in enumerate(group):
        label = f"{group_id}-{i}"
        labels.append(label)
        if label in doc["transactions"]:
            continue
        path = live.WORK / (label + ".wire.json")
        records[label] = [ixs, path, json.loads(path.read_text()) if path.exists() else None]
    deadline = time.monotonic() + 180
    while records:
        if time.monotonic() > deadline:
            raise TimeoutError("Resume the same upload journal: " + group_id)
        if any(r[2] is None for r in records.values()):
            bh = live.rpc("getLatestBlockhash", [{"commitment": "confirmed"}])["value"]
            for row in records.values():
                ixs, path, signed = row
                if signed is not None:
                    continue
                message = MessageV1.try_compile(live.OWNER, ixs, Hash.from_string(bh["blockhash"]), CONFIG)
                tx = VersionedTransaction(message, [live.PAYER])
                wire = bytes(tx)
                assert len(wire) <= 4096
                row[2] = dict(
                    signature=str(tx.signatures[0]),
                    raw=base64.b64encode(wire).decode(),
                    lastHeight=bh["lastValidBlockHeight"],
                )
                live.atomic(path, row[2])
        entries = list(records.items())
        states = live.rpc(
            "getSignatureStatuses",
            [[r[2]["signature"] for _, r in entries], {"searchTransactionHistory": True}],
        )["value"]
        height = None
        for (label, row), state in zip(entries, states, strict=True):
            signed = row[2]
            if state:
                if state["err"]:
                    raise RuntimeError((label, state["err"]))
                if state["confirmationStatus"] in ("confirmed", "finalized"):
                    doc["transactions"][label] = dict(
                        signature=signed["signature"],
                        slot=state["slot"],
                        wireBytes=len(base64.b64decode(signed["raw"])),
                    )
                    live.save()
                    del records[label]
                continue
            if height is None:
                height = live.rpc("getBlockHeight", [{"commitment": "finalized"}])
            if height > signed["lastHeight"]:
                if live.status(signed["signature"]) is None:
                    row[2] = None
            else:
                live.emit(base64.b64decode(signed["raw"]), signed["signature"])
        if records:
            time.sleep(0.45)


def main():
    assert live.rpc("getGenesisHash", []) == live.GENESIS
    deployment = json.loads((live.ROOT / "evidence/solana-devnet-deployment.json").read_text())
    elf = live.account(Pubkey.from_string(deployment["program_data"]))[1]
    assert elf[12] == 0 and hashlib.sha256(elf[45:]).hexdigest() == deployment["elf_sha256"]
    if doc.get("finalized"):
        print("Already finalized:", doc["payout"])
        return
    secret = live.PRIVATE / ("sol-packing-test-NR1" + suffix)
    prover = live.ROOT / "tests/recovered-proof.mjs"
    if not secret.exists():
        with secret.open("xb") as dest:
            subprocess.run(["node", str(prover), "--create"], stdout=dest, check=True)

    def prove(request, context):
        with secret.open("rb") as stream:
            subprocess.run(
                ["node", str(prover), str(live.WORK), live.DOMAIN.hex(), request.hex(), context.hex()],
                stdin=stream,
                stdout=subprocess.DEVNULL,
                check=True,
            )
        return json.loads((live.WORK / "native-proof.json").read_text())

    cached = live.WORK / "authority.json"
    if not cached.exists():
        p = prove(bytes(32), bytes(32))
        live.atomic(cached, {k: p[k] for k in ("authority_commitment", "parameter_id")})
    a = json.loads(cached.read_text())
    commitment = bytes(a["authority_commitment"])
    vault = Pubkey.find_program_address([b"Parano1dX-vault", commitment], live.PROGRAM)[0]
    ix = Instruction(
        live.PROGRAM,
        bytes([0]) + commitment,
        [live.meta(live.OWNER, True, True), live.meta(vault, True), live.meta(ID)],
    )
    live.send("initialize", [ix])
    live.send(
        "deposit", [transfer(TransferParams(from_pubkey=live.OWNER, to_pubkey=vault, lamports=amount))]
    )
    intent_path = live.WORK / "intent.json"
    if not intent_path.exists():
        assert int.from_bytes(live.account(vault)[1][40:48], "little") == 0
        live.atomic(
            intent_path,
            dict(nonce=0, amount=amount, expiry=live.rpc("getSlot", [{"commitment": "confirmed"}]) + 60000),
        )
    intent = json.loads(intent_path.read_text())
    msg = (
        b"NOID-Reserve/v2/withdraw/SOL"
        + live.DOMAIN
        + bytes(live.PROGRAM)
        + bytes(vault)
        + bytes(a["parameter_id"])
        + struct.pack("<QB", 0, 0)
        + bytes(32)
        + bytes(live.RECIPIENT)
        + struct.pack("<QQ", amount, intent["expiry"])
    )
    request, context = hashlib.sha256(msg).digest(), keccak.new(digest_bits=256, data=msg).digest()
    intent.update(request=request.hex(), context=context.hex())
    if not (live.WORK / "prepared").exists():
        p = prove(request, context)
        assert (
            bytes(p["authority_commitment"]) == commitment
            and bytes(p["request_id"]) == request
            and bytes(p["request_context"]) == context
        )
        subprocess.run(
            [sys.executable, str(live.OPS / "prepare-proof.py"), str(live.WORK)],
            check=True,
            stdout=subprocess.DEVNULL,
        )
        (live.WORK / "prepared").touch()
    job = live.key(live.WORK / "job")
    j = job.pubkey()
    space, init, frames = live.withdrawal_frames(
        live.PROGRAM, live.OWNER, vault, live.RECIPIENT, j, intent, live.WORK
    )
    buffer_rent = live.rent(space)
    opening = [
        create_account(
            CreateAccountParams(
                from_pubkey=live.OWNER, to_pubkey=j, space=space, lamports=buffer_rent, owner=live.PROGRAM
            )
        ),
        init,
    ]
    close = Instruction(live.PROGRAM, bytes([5]), [live.meta(j, True), live.meta(live.OWNER, True, True)])
    groups = withdrawal_plan(live.OWNER, opening, frames, [], close)
    payout = None
    for index, group in enumerate(groups):
        label = f"group-{index:02}"
        if len(group) > 1:
            upload_together(label, group)
        else:
            labels.append(label)
            sig = live.send(label, group[0], [live.PAYER, job] if index == 0 else [live.PAYER])
            if any(ix.program_id == live.PROGRAM and bytes(ix.data)[:1] == bytes([4]) for ix in group[0]):
                payout = sig
        print("Confirmed group", index + 1, "of", len(groups), flush=True)
    assert payout
    signatures = [doc["transactions"][name]["signature"] for name in labels]
    assert len(signatures) == len(set(signatures))
    for _ in range(100):
        statuses = live.rpc("getSignatureStatuses", [signatures, {"searchTransactionHistory": True}])[
            "value"
        ]
        if all(r and not r["err"] and r["confirmationStatus"] == "finalized" for r in statuses):
            break
        time.sleep(1)
    else:
        raise TimeoutError("Finality pending; resume the journal")

    def get(sig):
        return live.rpc(
            "getTransaction",
            [sig, {"encoding": "json", "commitment": "finalized", "maxSupportedTransactionVersion": 1}],
        )

    first, last = get(signatures[0]), get(signatures[-1])
    paid = last if payout == signatures[-1] else get(payout)

    def payer_balance(tx, side):
        i = tx["transaction"]["message"]["accountKeys"].index(str(live.OWNER))
        return tx["meta"][side + "Balances"][i]

    fee = payer_balance(first, "pre") - payer_balance(last, "post")
    baseline = len(frames) + 2
    assert fee == (len(signatures) + 1) * 5000
    assert live.delta(paid, live.RECIPIENT, None) == amount and live.delta(paid, vault, None) == -amount
    assert int.from_bytes(live.account(vault)[1][40:48], "little") == 1 and live.account(j)[0] == 0
    doc.update(
        program=str(live.PROGRAM),
        elfSHA256=deployment["elf_sha256"],
        vault=str(vault),
        recipient=str(live.RECIPIENT),
        amountLamports=amount,
        payout=payout,
        opening=signatures[0],
        closing=signatures[-1],
        finalized=True,
        actualTransactions=len(signatures),
        confirmedGroups=len(groups),
        unpackedTransactionsForSameProof=baseline,
        feeLamports=fee,
        unpackedBaseFeeLamportsForSameProof=(baseline + 1) * 5000,
        bufferRentReturnedLamports=buffer_rent,
        secondsOpenToClose=last["blockTime"] - first["blockTime"],
        secondsOpenToPayout=paid["blockTime"] - first["blockTime"],
    )
    live.save()
    print(json.dumps({k: v for k, v in doc.items() if k != "transactions"}), flush=True)


try:
    main()
finally:
    if live.direct is not None:
        live.direct.close()
