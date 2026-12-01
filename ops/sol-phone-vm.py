"""Verify a recovered phone's public proof with the mainnet ELF in a private LiteSVM."""
import hashlib,json,subprocess,sys,tempfile
from pathlib import Path
from solders.litesvm import LiteSVM
from solders.keypair import Keypair
from solders.pubkey import Pubkey
from solders.instruction import Instruction,AccountMeta
from solders.transaction import Transaction,VersionedTransaction
from solders.transaction_metadata import FailedTransactionMetadata
from solders.message import MessageV1,TransactionConfig
from solders.compute_budget import request_heap_frame,set_compute_unit_limit
from solders.system_program import transfer,TransferParams,create_account,CreateAccountParams,ID
from sol_frames import withdrawal_frames

root=Path(__file__).resolve().parents[1]
elf=root.parent/'source-mainnet/experiments/native-vault/.build/mainnet-sbf/parano1dx_vault_solana.so'
assert hashlib.sha256(elf.read_bytes()).hexdigest()=='b655ad13fa628b6344c9c32b0cf6ae00856f9ca9be3078260de376a026de2a5f'
program=Pubkey.from_string('AAShbSii66RcXpMAHMXLmBHuEBdeRkKSfEDFp8ihrHsf')
intent=json.loads(Path(sys.argv[1]).read_text())
directory=Path(tempfile.mkdtemp(prefix='sol-phone-',dir=root/'jobs'))
(directory/'evm-export.json').write_text(intent.pop('proof'))
(directory/'native-proof.json').write_text(json.dumps({'request_id':list(bytes.fromhex(intent['request']))}))
subprocess.run([sys.executable,str(root/'ops/prepare-proof.py'),str(directory)],check=True)
commitment=bytes.fromhex(intent['commitment'])
vault=Pubkey.find_program_address([b'Parano1dX-vault',commitment],program)[0]
vm=LiteSVM(); vm.add_program_from_file(program,elf)
clock=vm.get_clock();clock.slot=1;vm.set_clock(clock)
payer=Keypair();owner=payer.pubkey();job=Keypair();j=job.pubkey();recipient=Pubkey.from_string(intent['to'])
vm.airdrop(owner,100_000_000_000);vm.airdrop(recipient,10_000_000)
def meta(pub,w=False,s=False):return AccountMeta(pub,s,w)
def submit(ixs,signers=None):
    vm.expire_blockhash();h=vm.latest_blockhash();signers=signers or [payer]
    msg=MessageV1.try_compile(owner,ixs,h,TransactionConfig(compute_unit_limit=1_400_000,loaded_accounts_data_size_limit=2_097_152,heap_size=262144))
    signed=VersionedTransaction(msg,signers);signed.verify_and_hash_message();assert len(bytes(signed))<=4096
    # The pinned VM supports the instructions via a legacy compute-budget envelope.
    supported=Transaction.new_signed_with_payer([request_heap_frame(262144),set_compute_unit_limit(1_400_000)]+ixs,owner,signers,h)
    result=vm.send_transaction(supported)
    if isinstance(result,FailedTransactionMetadata):raise ValueError(result)
submit([Instruction(program,b'\0'+commitment,[meta(owner,True,True),meta(vault,True),meta(ID)])])
rent_floor=vm.get_balance(vault)
submit([transfer(TransferParams(from_pubkey=owner,to_pubkey=vault,lamports=1000))])
n,init,chunks=withdrawal_frames(program,owner,vault,recipient,j,intent,directory)
rent=vm.minimum_balance_for_rent_exemption(n)
submit([create_account(CreateAccountParams(from_pubkey=owner,to_pubkey=j,space=n,lamports=rent,owner=program)),init],[payer,job])
before=vm.get_balance(recipient)
for ixs in chunks:submit(ixs)
received=vm.get_balance(recipient)-before
nonce=int.from_bytes(vm.get_account(vault).data[40:48],'little')
submit([Instruction(program,b'\5',[meta(j,True),meta(owner,True,True)])])
assert (received,nonce,vm.get_balance(vault)-rent_floor)==(1,1,999) and not vm.get_balance(j)
print(json.dumps({'environment':'LiteSVM with mainnet ELF and program ID','vault':str(vault),'depositLamports':1000,'payoutLamports':received,'nonce':nonce,'refundedProofBuffer':True,'chunks':len(chunks)}))

