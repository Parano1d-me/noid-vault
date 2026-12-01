"""Compare the same four finalized devnet proof payloads on the identical SBF executable."""
import hashlib
import importlib
import json
import struct
import zlib
from solders.account import Account
from solders.compute_budget import request_heap_frame, set_compute_unit_limit
from solders.instruction import Instruction
from solders.keypair import Keypair
from solders.litesvm import LiteSVM
from solders.pubkey import Pubkey
from solders.system_program import ID, CreateAccountParams, create_account
from solders.transaction import Transaction
from solders.transaction_metadata import FailedTransactionMetadata
from solana_packing import wire_size, withdrawal_plan

suite = importlib.import_module("sol-suite")
root = suite.ROOT
directory = root / "evidence/temp/solana-public"
live = json.loads((root / "evidence/solana-devnet-live.json").read_text())
elf = root / "evidence/temp/sol-devnet/parano1dx_vault_solana.so"
program_hash = hashlib.sha256(elf.read_bytes()).hexdigest()
assert program_hash == json.loads((root / "evidence/solana-public-acceptance.json").read_text())["sha256"]
vault, recipient = (Pubkey.from_string(live[k]) for k in ("vault", "recipient"))
mint = Pubkey.from_string(suite.NETWORKS["devnet"][2][0])
source, destination = (suite.ata(a, mint) for a in (vault, recipient))
meta = suite.meta


def run(packed):
    vm = LiteSVM()
    vm.add_program_from_file(suite.PROGRAM, elf)
    clock = vm.get_clock()
    clock.slot = 1
    vm.set_clock(clock)
    suite.load_mints(vm, "devnet")
    payer = Keypair()
    owner = payer.pubkey()
    vm.airdrop(owner, 100_000_000_000)
    vm.airdrop(recipient, 10_000_000)
    proof = json.loads((directory / "SOL-1/native-proof.json").read_text())
    commitment = bytes(proof["authority_commitment"])
    assert Pubkey.find_program_address([b"Parano1dX-vault", commitment], suite.PROGRAM)[0] == vault

    def send(ixs, signers):
        vm.expire_blockhash()
        envelope = [request_heap_frame(262144), set_compute_unit_limit(1_400_000), *ixs]
        tx = Transaction.new_signed_with_payer(envelope, owner, signers, vm.latest_blockhash())
        size = wire_size(owner, ixs)
        assert size <= 4096
        receipt = vm.send_transaction(tx)
        assert not isinstance(receipt, FailedTransactionMetadata), str(receipt)
        return size, receipt.compute_units_consumed()

    send(
        [
            Instruction(
                suite.PROGRAM,
                bytes([0]) + commitment,
                [meta(owner, True, True), meta(vault, True), meta(ID)],
            )
        ],
        [payer],
    )
    vm.airdrop(vault, 3_000_000)
    for account, authority, units in [(source, vault, 10000), (destination, recipient, 0)]:
        data = bytearray(165)
        data[:32], data[32:64], data[64:72], data[108] = (
            bytes(mint),
            bytes(authority),
            struct.pack("<Q", units),
            1,
        )
        vm.set_account(
            account, Account(vm.minimum_balance_for_rent_exemption(165), bytes(data), suite.TOKEN)
        )

    def counter():
        return int.from_bytes(vm.get_account(vault).data[40:48], "little")

    def balances(token):
        if not token:
            return (vm.get_balance(vault), vm.get_balance(recipient))
        return tuple(int.from_bytes(vm.get_account(k).data[64:72], "little") for k in (source, destination))

    records = []
    for asset, detail in live["assets"].items():
        token = asset == "USDC"
        extras = (
            [meta(mint), meta(source, True), meta(destination, True), meta(suite.TOKEN)] if token else []
        )
        for index, payment in enumerate(detail["payments"], 1):
            label = f"{asset}-{index}"
            files = directory / label
            p = json.loads((files / "native-proof.json").read_text())
            intent = json.loads((files / "intent.json").read_text())
            intent.update(
                amount=payment["units"],
                request=bytes(p["request_id"]).hex(),
                context=bytes(p["request_context"]).hex(),
            )
            job = Keypair()
            j = job.pubkey()
            space, init, frames = suite.withdrawal_frames(
                suite.PROGRAM, owner, vault, recipient, j, intent, files
            )
            rent = vm.minimum_balance_for_rent_exemption(space)
            opening = [
                create_account(
                    CreateAccountParams(
                        from_pubkey=owner, to_pubkey=j, space=space, lamports=rent, owner=suite.PROGRAM
                    )
                ),
                init,
            ]
            close = Instruction(suite.PROGRAM, bytes([5]), [meta(j, True), meta(owner, True, True)])
            if packed:
                groups = withdrawal_plan(owner, opening, frames, extras, close)
            else:
                groups = (
                    [[opening]]
                    + [
                        [[put, Instruction(suite.PROGRAM, verify.data, [*verify.accounts, *extras])]]
                        for put, verify in frames
                    ]
                    + [[[close]]]
                )
            sender_before, receiver_before = balances(token)
            payer_before = vm.get_balance(owner)
            nonce = counter()
            assert nonce == int(intent["nonce"])
            measures = []
            for group in groups:
                for ixs in reversed(group):
                    if counter() == nonce:
                        assert balances(token) == (sender_before, receiver_before)
                    measures.append(send(ixs, [payer, job] if not measures else [payer]))
            assert counter() == nonce + 1 and not vm.get_balance(j)
            assert balances(token) == (sender_before - intent["amount"], receiver_before + intent["amount"])
            fees = payer_before - vm.get_balance(owner)
            assert fees == (len(measures) + 1) * 5000
            payload = b"".join(
                path.read_bytes()
                for path in [files / "stream-base.bin", *sorted(files.glob("stream-delta-*.bin"))]
            )
            records.append(
                dict(
                    id=label,
                    proofBytes=len(payload),
                    proofHash=hashlib.sha256(payload).hexdigest(),
                    zlibBytes=len(zlib.compress(payload, 9)),
                    transactions=len(measures),
                    confirmationGroups=len(groups),
                    feeLamports=fees,
                    peakWireBytes=max(x[0] for x in measures),
                    peakCU=max(x[1] for x in measures),
                )
            )
    return records


before, after = run(False), run(True)
for a, b in zip(before, after, strict=True):
    assert a["proofHash"] == b["proofHash"] and b["transactions"] < a["transactions"]
report = dict(
    elfSHA256=program_hash,
    environment="LiteSVM execution, separately serialized Solana v1 envelope",
    baseline=before,
    packed=after,
)
(root / "evidence/solana-packing-benchmark.json").write_text(json.dumps(report, indent=2) + "\n")
for a, b in zip(before, after):
    print(
        a["id"],
        a["transactions"],
        b["transactions"],
        b["confirmationGroups"],
        b["feeLamports"],
        b["peakCU"],
        flush=True,
    )
