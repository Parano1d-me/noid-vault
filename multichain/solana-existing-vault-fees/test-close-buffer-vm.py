"""The deployed verifier's closeJob in a private LiteSVM: the fee account alone closes an UNFINISHED
proof buffer and gets its rent back; any other key is refused. Nothing touches a network.

Usage: python -I test-close-buffer-vm.py <program ELF> <closeJob instruction JSON from close-stuck-buffer.mjs>
The ELF must be the deployed one (programdata of EWnbjnvW... from offset 45; sha256 ed6714a7...).
"""
import hashlib, json, os, sys
from pathlib import Path
from solders.keypair import Keypair
from solders.pubkey import Pubkey
from solders.instruction import Instruction, AccountMeta
from solders.transaction import Transaction
from solders.transaction_metadata import FailedTransactionMetadata
from solders.system_program import create_account, CreateAccountParams
from solders.litesvm import LiteSVM
from solders.rent import Rent
from solders.compute_budget import request_heap_frame, set_compute_unit_limit

PROGRAM = Pubkey.from_string('EWnbjnvWkmmgRTG3ShVfEjPoGXDL67S5Ay6jN654uvFP')
JOB_BYTES = 10902
elf = Path(sys.argv[1])
assert hashlib.sha256(elf.read_bytes()).hexdigest() == 'ed6714a71eb83971afcc2ae5a99821b70e47f0189840ea6e1b39511566d66516', 'not the deployed ELF'
template = json.loads(Path(sys.argv[2]).read_text())

vm = LiteSVM()
vm.add_program_from_file(PROGRAM, elf)
# Mainnet rent today: getMinimumBalanceForRentExemption(10902) = 56,032,400 lamports (read 15 Nov 2026).
vm.set_rent(Rent.with_lamports_per_byte(5080))  # (10902 + 128) * 5080
fee, stranger, job = Keypair(), Keypair(), Keypair()
vm.airdrop(fee.pubkey(), 1_000_000_000)
vm.airdrop(stranger.pubkey(), 1_000_000_000)
rent = vm.minimum_balance_for_rent_exemption(JOB_BYTES)
assert rent == 56_032_400, rent

def send(instructions, payer, signers):
    vm.expire_blockhash()
    # Same heap and compute budget the service and its preflight use.
    budget = [request_heap_frame(262144), set_compute_unit_limit(1400000)]
    return vm.send_transaction(Transaction.new_signed_with_payer(budget + instructions, payer.pubkey(), signers, vm.latest_blockhash()))

# Open the buffer exactly as the service's "open" step does, then upload nothing more: an unfinished proof.
base = os.urandom(9332)
init = Instruction(PROGRAM, bytes([1]) + hashlib.sha256(base).digest() + os.urandom(32) + hashlib.sha3_256(base).digest() + os.urandom(32),
                   [AccountMeta(job.pubkey(), True, True), AccountMeta(fee.pubkey(), True, False)])
opened = send([create_account(CreateAccountParams(from_pubkey=fee.pubkey(), to_pubkey=job.pubkey(), lamports=rent, space=JOB_BYTES, owner=PROGRAM)), init], fee, [fee, job])
assert not isinstance(opened, FailedTransactionMetadata), opened
data = bytes(vm.get_account(job.pubkey()).data)
assert data[:8] == b'STRMv001' and data[49:81] == bytes(fee.pubkey()), 'buffer opened with the fee account as uploader'

def close_instruction(uploader):
    # The exact instruction close-stuck-buffer.mjs builds, with the addresses of this private VM.
    names = {template['job']: job.pubkey(), template['feeAccount']: uploader}
    return Instruction(Pubkey.from_string(template['program']), bytes(template['data']),
                       [AccountMeta(names[k['key']], k['sign'], k['write']) for k in template['keys']])

refused = send([close_instruction(stranger.pubkey())], stranger, [stranger])
assert isinstance(refused, FailedTransactionMetadata) and 'Custom(172)' in str(refused.err()), refused
assert vm.get_balance(job.pubkey()) == rent, 'a stranger cannot close or drain it'

before = vm.get_balance(fee.pubkey())
closed = send([close_instruction(fee.pubkey())], fee, [fee])
assert not isinstance(closed, FailedTransactionMetadata), closed
after = vm.get_balance(fee.pubkey())
assert (vm.get_balance(job.pubkey()) or 0) == 0
assert after - before == rent - 5000, (before, after)  # one signature fee
again = send([close_instruction(fee.pubkey())], fee, [fee])
assert isinstance(again, FailedTransactionMetadata), 'a closed buffer cannot be closed twice'
print(json.dumps({'passed': True, 'rent': rent, 'refund': after - before, 'strangerRefused': 'Custom(172)', 'unfinishedBufferClosedByFeeKeyOnly': True}))
