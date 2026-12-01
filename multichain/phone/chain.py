"""Process a browser-created proof on the network-specific Solana reserve program."""
import base64, hashlib, json, os, struct, subprocess, sys, time
from pathlib import Path
from Crypto.Hash import keccak
from solders.instruction import AccountMeta, Instruction
from solders.keypair import Keypair
from solders.pubkey import Pubkey
from solders.system_program import ID, CreateAccountParams, TransferParams, create_account, transfer

ROOT = Path(__file__).resolve().parents[1]
LIVE = os.environ.get("NOID_SOLANA_PROFILE") == "mainnet"
OPS = Path("/root/NOID/reserve-mainnet/ops" if LIVE else "/root/NOID/reserve-devnet/ops")
UP = Path("/root/NOID/source-mainnet/experiments/native-vault")
sys.path[:0] = [str(ROOT / "tests"), str(OPS), str(UP)]
from sol_frames import withdrawal_frames
from solana_packing import withdrawal_plan
from transport import ChainFailure, Journal, atomic, rpc

GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG"
if LIVE:
    import sol_mainnet as live
    GENESIS = live.GENESIS
DOMAIN = hashlib.sha256(("NOID-Reserve/v2/network/SOL/" + GENESIS).encode()).digest()
PROGRAM = Pubkey.from_string("9tb8xXgDBDEVvFpwUM32iSZ7PUgtFM1SXw8JC4sJ2hPZ")
USDC = Pubkey.from_string("4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU")
if LIVE:
    PROGRAM, USDC = live.PROGRAM, live.MINT
TOKEN = Pubkey.from_string("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA")
ATA = Pubkey.from_string("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL")
PARAMS = bytes.fromhex("a692e546bbc0778766470ec85997ed100e3565d13e9fe13574ef2ab5b621662e")
FAUCET = {"SOL": 1000000, "USDC": 2000}


def meta(k, w=False, s=False):
    return AccountMeta(k, s, w)


def ata(k):
    return Pubkey.find_program_address([bytes(k), bytes(TOKEN), bytes(USDC)], ATA)[0]


def addr(c):
    return Pubkey.find_program_address([b"Parano1dX-vault", bytes.fromhex(c)], PROGRAM)[0]


def accounts(keys):
    return rpc(
        "getMultipleAccounts",
        [[str(k) for k in keys], {"encoding": "base64", "commitment": "confirmed"}],
    )["value"]


def rent(n):
    return rpc("getMinimumBalanceForRentExemption", [n])


def info(c):
    v = addr(c)
    base, token = accounts([v, ata(v)])
    ready = bool(base and base["owner"] == str(PROGRAM))
    raw = base64.b64decode(base["data"][0]) if ready else b""
    if ready and (
        len(raw) != 80 or raw[:8] != b"BANKv001" or raw[8:40] != bytes.fromhex(c) or raw[48:] != PARAMS
    ):
        raise ValueError("Unexpected vault account")
    units = 0
    if token:
        t = base64.b64decode(token["data"][0])
        if token["owner"] != str(TOKEN) or t[:32] != bytes(USDC) or t[32:64] != bytes(v):
            raise ValueError("Unexpected token account")
        units = int.from_bytes(t[64:72], "little")
    if LIVE and base and not ready and (base["owner"] != str(ID) or base.get("space",0)):
        raise ValueError("Unexpected reserve owner")
    reserve_rent = rent(80)
    return dict(
        **({"chain":"solana-mainnet","factoryReady":True,"rentLamports":str(reserve_rent)} if LIVE else {}),
        vault=str(v),
        initialized=ready,
        balances={"SOL": str(max(0, base["lamports"] - reserve_rent) if base and (ready or LIVE) else 0), "USDC": str(units)},
        nonce=str(int.from_bytes(raw[40:48], "little")),
        expiry=str(rpc("getSlot", [{"commitment": "confirmed"}]) + 5000),
        tokenAccount=str(ata(v)),
    )


def create_ata(payer, owner):
    return Instruction(
        ATA,
        b"\x01",
        [
            meta(payer, True, True),
            meta(ata(owner), True),
            meta(owner),
            meta(USDC),
            meta(ID),
            meta(TOKEN),
        ],
    )


def finalized(sig):
    for _ in range(100):
        tx = rpc(
            "getTransaction",
            [sig, {"encoding": "json", "commitment": "finalized", "maxSupportedTransactionVersion": 1}],
        )
        if tx:
            if tx["meta"]["err"]:
                raise ChainFailure("Devnet rejected the transaction")
            return tx
        time.sleep(0.8)
    raise TimeoutError("Waiting for finality")


def delta(tx, key, token=False):
    index = tx["transaction"]["message"]["accountKeys"].index(str(key))
    m = tx["meta"]
    if not token:
        return m["postBalances"][index] - m["preBalances"][index]

    def amt(side):
        return sum(
            int(b["uiTokenAmount"]["amount"])
            for b in m[side]
            if b["accountIndex"] == index and b["mint"] == str(USDC)
        )

    return amt("postTokenBalances") - amt("preTokenBalances")


def run(mode, d, directory):
    if LIVE:
        if d.get("chain") != "solana-mainnet" or mode not in ("availability", "info", "quote", "withdraw"):
            raise ValueError("Wrong network or action")
        status = live.availability()
        if mode == "availability": return status
        if not status["programReady"]: raise ValueError(status["status"])
        resuming = mode == "withdraw" and directory and (directory / "simulated").exists()
        if mode != "info" and not status["ready"] and not resuming: raise ValueError(status["status"])
    elif rpc("getGenesisHash", []) != GENESIS:
        raise ValueError("Devnet network mismatch")
    v = addr(d["commitment"])
    if mode == "info":
        return info(d["commitment"])
    if LIVE and mode == "quote":
        return live.quote(d, info(d["commitment"]), ata(Pubkey.from_string(d["to"])))
    if LIVE:
        live.check_quote(d)
        payer = Keypair.from_json(Path("/root/NOID/reserve-wallet/keys/sol-main-fee").read_text())
    else:
        payer = Keypair.from_bytes(Path("/root/NOID/multichain-test-keys/devnet-sol-relay").read_bytes())
    owner = payer.pubkey()
    if str(owner) != (str(live.PAYER) if LIVE else "3sfM22g8Q2BXMvddP5YMiByWUtm7NVVHSyJ9mjJ1XV3v"):
        raise ValueError("Unexpected relayer")
    j = Journal(directory, payer)
    try:
        asset = d.get("asset", "SOL")
        token = asset == "USDC"
        if asset not in FAUCET:
            raise ValueError("Unsupported devnet asset")
        if mode == "initialize":
            ixs = [
                Instruction(
                    PROGRAM,
                    bytes([0]) + bytes.fromhex(d["commitment"]),
                    [meta(owner, True, True), meta(v, True), meta(ID)],
                )
            ]
            sig = j.send("initialize", [ixs])[0]
            finalized(sig)
            return dict(vault=str(v), signature=sig)
        if d.get("vault") != str(v):
            raise ValueError("Reserve address mismatch")
        if mode == "deposit":
            amount = FAUCET[asset]
            if not info(d["commitment"])["initialized"]:
                raise ValueError("Initialize your reserve first")
            if token:
                ins = Instruction(
                    TOKEN,
                    b"\x0c" + struct.pack("<QB", amount, 6),
                    [meta(ata(owner), True), meta(USDC), meta(ata(v), True), meta(owner, False, True)],
                )
                ixs = [create_ata(owner, v), ins]
            else:
                ixs = [transfer(TransferParams(from_pubkey=owner, to_pubkey=v, lamports=amount))]
            sig = j.send("deposit", [ixs])[0]
            if delta(finalized(sig), ata(v) if token else v, token) != amount:
                raise RuntimeError("Deposit credit mismatch")
            return dict(signature=sig, vault=str(v), amount=str(amount), asset=asset)
        if mode != "withdraw":
            raise ValueError("Unknown action")
        to = Pubkey.from_string(d["to"])
        amount, nonce, expiry = (int(d[k]) for k in ("amount", "nonce", "expiry"))
        if not (0 < amount < 2**64 and 0 <= nonce < 2**64 and 0 < expiry < 2**64) or to == v:
            raise ValueError("Invalid withdrawal")
        data = (
            b"NOID-Reserve/v2/withdraw/SOL"
            + DOMAIN
            + bytes(PROGRAM)
            + bytes(v)
            + PARAMS
            + struct.pack("<QB", nonce, int(token))
            + (bytes(USDC) if token else bytes(32))
            + bytes(to)
            + struct.pack("<QQ", amount, expiry)
        )
        fee = int(d["feeLamports"]) if LIVE else 0
        if LIVE:
            data += b"/relay-fee/v1" + bytes(owner) + struct.pack("<Q",fee)
        if (
            hashlib.sha256(data).hexdigest() != d["request"]
            or keccak.new(digest_bits=256, data=data).hexdigest() != d["context"]
        ):
            raise ValueError("Withdrawal details differ from the proof")
        keypath = directory / "buffer.key"
        if not keypath.exists():
            st = info(d["commitment"])
            if (
                (not LIVE and not st["initialized"])
                or int(st["nonce"]) != nonce
                or int(st["balances"][asset]) < amount
                or (LIVE and int(st["balances"]["SOL"]) < fee+(0 if token else amount))
                or rpc("getSlot", []) > expiry
            ):
                raise ValueError("Balance, expiry or withdrawal counter changed. Review again.")
            temp = keypath.with_suffix(".tmp")
            temp.write_bytes(bytes(Keypair()))
            temp.replace(keypath)
        job = Keypair.from_bytes(keypath.read_bytes())
        key = job.pubkey()
        if not (directory / "prepared").exists():
            atomic(directory / "native-proof.json", {"request_id": list(bytes.fromhex(d["request"]))})
            # Browser export is a JSON string containing the prover's serialized object.
            exported = json.loads(d["proof"])
            if not isinstance(exported, dict):
                raise ValueError("Unexpected browser proof format")
            atomic(directory / "evm-export.json", exported)
            subprocess.run(
                [sys.executable, str(OPS / "prepare-proof.py"), str(directory)],
                check=True,
                stdout=subprocess.DEVNULL,
            )
            (directory / "prepared").touch()
        setup = []
        if LIVE and not info(d["commitment"])["initialized"]:
            setup.append(Instruction(PROGRAM,b"\0"+bytes.fromhex(d["commitment"]),[meta(owner,True,True),meta(v,True),meta(ID)]))
        if token:
            setup += ([create_ata(owner,to)] if LIVE else [create_ata(owner,v),create_ata(owner,to)])
        space, init, frames = withdrawal_frames(PROGRAM, owner, v, to, key, d, directory)
        opening = [
            create_account(
                CreateAccountParams(
                    from_pubkey=owner, to_pubkey=key, space=space, lamports=rent(space), owner=PROGRAM
                )
            ),
            init,
        ]
        extra = [meta(USDC), meta(ata(v), True), meta(ata(to), True), meta(TOKEN)] if token else []
        if LIVE:
            frames = [(put, Instruction(PROGRAM,bytes(verify.data)+struct.pack("<Q",fee),verify.accounts)) for put,verify in frames]
            extra = [meta(owner,True,True), *extra]
        close = Instruction(PROGRAM, b"\x05", [meta(key, True), meta(owner, True, True)])
        groups = withdrawal_plan(owner, opening, frames, extra, close)
        if LIVE and not (directory/"simulated").exists():
            from sol_preflight import simulate
            simulate(v, to, owner, job, payer, setup, groups)
            (directory/"simulated").touch()
        if setup: j.send("setup",[setup])
        payout = None
        try:
            for i, group in enumerate(groups):
                sigs = j.send(f"proof-{i}", group, job if i == 0 else None)
                for sig, ixs in zip(sigs, group):
                    if any(ix.program_id == PROGRAM and ix.data[0] == 4 for ix in ixs):
                        payout = sig
                atomic(directory / "progress.json", {"confirmed": i + 1, "total": len(groups)})
        except ChainFailure:
            if accounts([key])[0]:
                j.send("refund", [[close]])
            raise
        tx = finalized(payout)
        dest = ata(to) if token else to
        credit = delta(tx, dest, token)
        if not token and to == owner:
            # The relay may receive its own proof rent in the same transaction.
            keys = tx["transaction"]["message"]["accountKeys"]
            k = keys.index(str(key))
            refund = tx["meta"]["preBalances"][k] - tx["meta"]["postBalances"][k]
            credit += tx["meta"]["fee"] - refund - fee
        if delta(tx, ata(v) if token else v, token) != -(amount+(fee if not token else 0)) or credit != amount:
            raise RuntimeError("Payout reconciliation failed")
        if accounts([key])[0]:
            raise RuntimeError("Proof rent refund outstanding")
        return dict(
            vault=str(v),
            signature=payout,
            amount=str(amount),
            asset=asset,
            to=str(to),
            **({"chain":"solana-mainnet","relayer":str(owner),"feeLamports":str(fee)} if LIVE else {}),
            confirmedGroups=len(groups),
            transactions=sum(map(len, groups)),
            finalized=True,
        )
    finally:
        j.close()


if __name__ == "__main__":
    os.umask(0o077)
    try:
        print(
            json.dumps(
                run(sys.argv[1], json.load(sys.stdin), Path(sys.argv[2]) if len(sys.argv) > 2 else None)
            )
        )
    except (TimeoutError, ConnectionError, OSError) as e:
        print("Network unavailable or confirmation pending", file=sys.stderr)
        sys.exit(75)
    except (ValueError, ChainFailure) as e:
        print(str(e)[:240], file=sys.stderr)
        sys.exit(1)
