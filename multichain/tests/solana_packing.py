"""Schedule the existing verifier's instructions by proof window for Solana v1."""
from itertools import groupby
from solders.hash import Hash
from solders.instruction import Instruction
from solders.message import MessageV1, TransactionConfig
from solders.signature import Signature
from solders.transaction import VersionedTransaction

CONFIG = TransactionConfig(
    compute_unit_limit=1_400_000, loaded_accounts_data_size_limit=2_097_152, heap_size=262144
)
MAX_WIRE = 4096


def wire_size(payer, instructions):
    message = MessageV1.try_compile(payer, instructions, Hash.default(), CONFIG)
    signatures = [Signature.default()] * message.header.num_required_signatures
    return len(bytes(VersionedTransaction.populate(message, signatures)))


def withdrawal_plan(payer, opening, frames, extras, close):
    """Groups are barriers. Only disjoint uploads in the same window can share a group."""
    windows = [list(group) for _, group in groupby(frames, key=lambda pair: bytes(pair[0].data)[1:3])]
    groups = []

    def fits(instructions):
        return wire_size(payer, instructions) <= MAX_WIRE

    def boundary(instructions, next_window):
        # Prefill the short tail of the following window only after this one advances.
        if next_window and len(next_window) > 1:
            smallest = min(range(len(next_window)), key=lambda i: len(next_window[i][0].data))
            put = next_window[smallest][0]
            if fits([*instructions, put]):
                instructions = [*instructions, put]
                next_window.pop(smallest)
        groups.append([instructions])

    boundary(opening, windows[0])
    for i, window in enumerate(windows):
        # Reserve the shortest remaining write for the mandatory full-window check.
        last = min(range(len(window)), key=lambda j: len(window[j][0].data))
        write, verify = window.pop(last)
        if window:
            groups.append([[put] for put, _ in window])
        strict = Instruction(
            verify.program_id, bytes([4]) + bytes(verify.data)[1:], [*verify.accounts, *extras]
        )
        finish = [write, strict]
        if i + 1 < len(windows):
            boundary(finish, windows[i + 1])
        elif fits([*finish, close]):
            groups.append([[*finish, close]])
        else:
            groups.extend([[finish], [[close]]])
    assert all(fits(tx) for group in groups for tx in group)
    return groups
