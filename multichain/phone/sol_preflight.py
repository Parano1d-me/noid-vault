"""Run the approved payout from current public account state before paying live relay fees."""
import base64
from solders.account import Account
from solders.compute_budget import request_heap_frame, set_compute_unit_limit
from solders.litesvm import LiteSVM
from solders.transaction import Transaction
from solders.transaction_metadata import FailedTransactionMetadata
from sol_mainnet import ELF, PROGRAM, MINT
from transport import rpc


def simulate(vault, recipient, owner, job, payer, setup, groups):
    from chain import ata

    vm = LiteSVM()
    vm.add_program_from_file(PROGRAM, ELF)
    keys = list(
        dict.fromkeys([vault, recipient, owner, MINT, ata(vault), ata(recipient)])
    )
    result = rpc(
        "getMultipleAccounts",
        [[str(k) for k in keys], {"encoding": "base64", "commitment": "confirmed"}],
    )
    from solders.pubkey import Pubkey

    for key, info in zip(keys, result["value"], strict=True):
        if info:
            vm.set_account(
                key,
                Account(
                    info["lamports"],
                    base64.b64decode(info["data"][0]),
                    Pubkey.from_string(info["owner"]),
                    info["executable"],
                    info["rentEpoch"],
                ),
            )
    clock = vm.get_clock()
    clock.slot = result["context"]["slot"]
    vm.set_clock(clock)

    def apply(ixs, signers):
        vm.expire_blockhash()
        env = [request_heap_frame(262144), set_compute_unit_limit(1_400_000), *ixs]
        tx = Transaction.new_signed_with_payer(
            env, owner, signers, vm.latest_blockhash()
        )
        result = vm.send_transaction(tx)
        if isinstance(result, FailedTransactionMetadata):
            raise ValueError("The local verifier rejected the payment before broadcast")

    if setup:
        apply(setup, [payer])
    for n, group in enumerate(groups):
        for tx in group:
            apply(tx, [payer, job] if n == 0 else [payer])
