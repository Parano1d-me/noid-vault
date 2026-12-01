"""Execute real proof-backed payments with the staged SBF binary in a private Solana VM."""
import argparse
import base64
import hashlib
import json
import struct
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.request import Request, urlopen

from Crypto.Hash import keccak
from solders.account import Account
from solders.compute_budget import request_heap_frame, set_compute_unit_limit
from solders.instruction import AccountMeta, Instruction
from solders.keypair import Keypair
from solders.litesvm import LiteSVM
from solders.message import MessageV1, TransactionConfig
from solders.pubkey import Pubkey
from solders.system_program import ID, CreateAccountParams, TransferParams, create_account, transfer
from solders.transaction import Transaction, VersionedTransaction
from solders.transaction_metadata import FailedTransactionMetadata

ROOT = Path(__file__).resolve().parent
OPS = Path('/root/NOID/reserve-mainnet/ops')
sys.path.insert(0, str(OPS))
from streaming_frames import plan as build_plan
CHUNK_SIZE=3500
def plan(*args,**kwargs):return build_plan(*args,**kwargs,chunk_size=CHUNK_SIZE)

RECOVERY_PROVER = ROOT.parent/'tests/recovered-proof.mjs'
TOKEN = Pubkey.from_string('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
ASSOCIATED = Pubkey.from_string('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')
PROGRAM = Pubkey.from_string(json.loads((ROOT/'program.json').read_text())['program'])
NETWORKS = {
    'mainnet': ('mainnet-beta', '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
                ['EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB']),
    'devnet': ('devnet', 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
               ['4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU', 'G5mVuYYVyYHGAHTQMfGgvea7cNZq2DNHdox5aRz7zfHd'])
}

def meta(key, writable=False, signer=False):
    return AccountMeta(key, signer, writable)

def ata(owner, mint):
    return Pubkey.find_program_address([bytes(owner), bytes(TOKEN), bytes(mint)], ASSOCIATED)[0]

def load_mints(vm, profile):
    cluster, genesis, addresses = NETWORKS[profile]
    def rpc(method, params):
        body = json.dumps(dict(jsonrpc='2.0', id=1, method=method, params=params)).encode()
        request = Request('https://api.'+cluster+'.solana.com', data=body,
                          headers={'Content-Type':'application/json', 'User-Agent':'noid-reserve-test'})
        with urlopen(request, timeout=30) as response:
            return json.load(response)['result']
    assert rpc('getGenesisHash', []) == genesis
    result = rpc('getMultipleAccounts', [addresses, {'encoding':'base64', 'commitment':'finalized'}])
    for i, (address, entry) in enumerate(zip(addresses, result['value'], strict=True)):
        mint = Pubkey.from_string(address)
        if profile == 'devnet' and i == 1:
            data = bytearray(82)
            data[44:46] = bytes([6, 1])
            vm.set_account(mint, Account(vm.minimum_balance_for_rent_exemption(82), bytes(data), TOKEN))
        else:
            assert entry['owner'] == str(TOKEN)
            data = base64.b64decode(entry['data'][0])
            assert len(data) == 82 and data[44:46] == bytes([6, 1])
            vm.set_account(mint, Account(entry['lamports'], data, TOKEN))
    return result['context']['slot']

def prove(directory, recovery_code, domain, request=bytes(32), context=bytes(32)):
    subprocess.run(['node', str(RECOVERY_PROVER), str(directory), domain.hex(), request.hex(), context.hex()],
                   input=recovery_code, check=True, stdout=subprocess.DEVNULL)
    return json.loads((directory/'native-proof.json').read_text())

def run(profile):
    cluster, genesis, addresses = NETWORKS[profile]
    domain = hashlib.sha256(('NOID-Reserve/v2/network/SOL/'+genesis).encode()).digest()
    elf = ROOT/'results'/profile/'parano1dx_vault_solana.so'
    digest = hashlib.sha256(elf.read_bytes()).hexdigest()

    PROGRAM = globals()['PROGRAM']
    vm = LiteSVM()
    vm.add_program_from_file(PROGRAM, elf)
    clock = vm.get_clock()
    clock.slot = 1
    vm.set_clock(clock)
    slot = load_mints(vm, profile)
    payer = Keypair()
    owner = payer.pubkey()
    recipient = Keypair().pubkey()
    vm.airdrop(owner, 100_000_000_000)
    vm.airdrop(recipient, 10_000_000)
    def submit(instructions, signers=None, *, rejected=False):
        vm.expire_blockhash()
        blockhash = vm.latest_blockhash()
        signers = signers or [payer]
        config = TransactionConfig(compute_unit_limit=1_400_000, loaded_accounts_data_size_limit=2_097_152, heap_size=262144)
        msg = MessageV1.try_compile(owner, instructions, blockhash, config)
        signed = VersionedTransaction(msg, signers)
        signed.verify_and_hash_message()
        wire = len(bytes(signed))
        assert wire <= 4096, wire
        envelope = [request_heap_frame(262144), set_compute_unit_limit(1_400_000), *instructions]
        tx = Transaction.new_signed_with_payer(envelope, owner, signers, blockhash)
        result = vm.send_transaction(tx)
        assert isinstance(result, FailedTransactionMetadata) == rejected, str(result)
        return wire, 0 if rejected else result.compute_units_consumed()
    with tempfile.TemporaryDirectory(dir=ROOT/'results') as tmp:
        directory = Path(tmp)
        recovery_code = subprocess.check_output(['node', str(RECOVERY_PROVER), '--create'])
        metadata = prove(directory, recovery_code, domain)
        commitment = bytes(metadata['authority_commitment'])
        parameters = bytes(metadata['parameter_id'])
        vault = Pubkey.find_program_address([b'Parano1dX-vault', commitment], PROGRAM)[0]
        submit([Instruction(PROGRAM, b'\0'+commitment, [meta(owner,True,True),meta(vault,True),meta(ID)])])
        def counter(): return int.from_bytes(vm.get_account(vault).data[40:48], 'little')
        def balance(account): return int.from_bytes(vm.get_account(account).data[64:72], 'little')
        records = []
        for symbol, mint in [('SOL',None), ('USDC',Pubkey.from_string(addresses[0])),
                             ('USDT' if profile=='mainnet' else 'USDT fixture',Pubkey.from_string(addresses[1]))]:
            units, amount, expiry = 1000000, 310001, 500
            nonce = counter()
            extras = []
            if mint:
                donor, source, destination = (ata(a,mint) for a in (owner,vault,recipient))
                # Bootstrapping the donor is local genesis state. The deposit and payout use the SPL program.
                data = bytearray(165)
                data[:32], data[32:64], data[64:72], data[108] = bytes(mint), bytes(owner), struct.pack('<Q',units), 1
                vm.set_account(donor, Account(vm.minimum_balance_for_rent_exemption(165), bytes(data), TOKEN))
                for address, authority in [(source,vault),(destination,recipient)]:
                    submit([Instruction(ASSOCIATED,b'\x01',[meta(owner,True,True),meta(address,True),meta(authority),
                                                           meta(mint),meta(ID),meta(TOKEN)])])
                observe = lambda: (balance(source),balance(destination))
                start, before = observe()
                submit([Instruction(TOKEN, b'\x0c'+struct.pack('<QB', units, 6),
                                    [meta(donor,True),meta(mint),meta(source,True),meta(owner,False,True)])])
                extras = [meta(mint),meta(source,True),meta(destination,True),meta(TOKEN)]
            else:
                observe = lambda: (vm.get_balance(vault),vm.get_balance(recipient))
                start, before = observe()
                submit([transfer(TransferParams(from_pubkey=owner,to_pubkey=vault,lamports=units))])
            assert observe() == (start+units,before)
            message = (b'NOID-Reserve/v2/withdraw/SOL'+domain+bytes(PROGRAM)+bytes(vault)+parameters
                       +struct.pack('<QB',nonce,int(mint is not None))+(bytes(mint) if mint else bytes(32))
                       +bytes(recipient)+struct.pack('<QQ',amount,expiry))
            fee = 500_000
            if fee:
                submit([transfer(TransferParams(from_pubkey=owner,to_pubkey=vault,lamports=fee))])
                if not mint: start += fee
                message += b'/relay-fee/v1' + bytes(owner) + struct.pack('<Q',fee)
            request, context = hashlib.sha256(message).digest(), keccak.new(digest_bits=256,data=message).digest()
            proof = prove(directory, recovery_code, domain, request, context)
            assert bytes(proof['authority_commitment']) == commitment
            subprocess.run([sys.executable, str(OPS/'prepare-proof.py'), str(directory)], check=True, stdout=subprocess.DEVNULL)
            intent = dict(request=request.hex(),context=context.hex(),nonce=nonce,amount=amount,expiry=expiry,feeLamports=fee)
            job = Keypair()
            j = job.pubkey()
            space, init, frames = plan(PROGRAM,owner,vault,recipient,j,intent,directory,extras)
            rent = vm.minimum_balance_for_rent_exemption(space)
            # Interrupt a partial upload, refund its job rent, and then restart
            # the same authorized withdrawal using a fresh temporary account.
            abandoned=Keypair();abandoned_key=abandoned.pubkey()
            _,abandon_init,abandon_frames=plan(PROGRAM,owner,vault,recipient,abandoned_key,intent,directory,extras)
            submit([create_account(CreateAccountParams(from_pubkey=owner,to_pubkey=abandoned_key,
                space=space,lamports=rent,owner=PROGRAM)),abandon_init],[payer,abandoned])
            vault_before=bytes(vm.get_account(vault).data)
            submit([abandon_frames[0]])
            assert bytes(vm.get_account(vault).data)==vault_before and observe()==(start+units,before)
            owner_before=vm.get_balance(owner)
            submit([Instruction(PROGRAM,b'\x05',[meta(abandoned_key,True),meta(owner,True,True)])])
            assert not vm.get_balance(abandoned_key)
            assert bytes(vm.get_account(vault).data)==vault_before
            assert vm.get_balance(owner)==owner_before+rent-5000
            submit([create_account(CreateAccountParams(from_pubkey=owner,to_pubkey=j,space=space,lamports=rent,owner=PROGRAM)),
                    init],[payer,job])
            vault_sol_before = vm.get_balance(vault)
            metrics = []
            for index,apply in enumerate(frames):
                # Invalid payment metadata and out-of-order stream positions must
                # leave the vault balance and accepted stream cursor unchanged.
                if index == 0:
                    job_before=bytes(vm.get_account(j).data)
                    wrong = bytearray(apply.data)
                    wrong[9:17] = struct.pack("<Q", amount+1)
                    submit([Instruction(PROGRAM,bytes(wrong),apply.accounts)],rejected=True)
                    assert bytes(vm.get_account(j).data)==job_before
                    wrong=bytearray(apply.data);wrong[29:37]=struct.pack('<Q',fee+1)
                    submit([Instruction(PROGRAM,bytes(wrong),apply.accounts)],rejected=True)
                    assert bytes(vm.get_account(j).data)==job_before
                    wrong=bytearray(apply.data);wrong[29:37]=bytes(8)
                    submit([Instruction(PROGRAM,bytes(wrong),apply.accounts)],rejected=True)
                    assert bytes(vm.get_account(j).data)==job_before
                    # A fee-bearing proof cannot be downgraded into a free payment.
                    wrong=bytes([2])+apply.data[1:29]+apply.data[37:]
                    submit([Instruction(PROGRAM,wrong,apply.accounts)],rejected=True)
                    assert bytes(vm.get_account(j).data)==job_before
                    wrong=bytearray(apply.data);wrong[25:29]=struct.pack('<I',1)
                    submit([Instruction(PROGRAM,bytes(wrong),apply.accounts)],rejected=True)
                    assert bytes(vm.get_account(j).data)==job_before
                if index == 3:
                    # A previously accepted packet cannot be applied twice.
                    job_before=bytes(vm.get_account(j).data)
                    submit([frames[index-1]],rejected=True)
                    assert bytes(vm.get_account(j).data)==job_before
                if index == len(frames)-1 and mint:
                    invalid=[*apply.accounts[:4],meta(mint),meta(source,True),meta(donor,True),meta(TOKEN)]
                    submit([Instruction(PROGRAM,apply.data,invalid)],rejected=True)
                    assert counter()==nonce and observe()==(start+units,before)
                if index==len(frames)-1:
                    # Keep enough for the payment, but not the fee. Both payouts,
                    # nonce and the final query must roll back together.
                    original=vm.get_account(vault);job_before=bytes(vm.get_account(j).data)
                    short=vm.minimum_balance_for_rent_exemption(80)+(amount if not mint else 0)+fee-1
                    vm.set_account(vault,Account(short,original.data,original.owner))
                    recipient_before=observe()[1]
                    submit([apply],rejected=True)
                    assert counter()==nonce and observe()[1]==recipient_before
                    assert bytes(vm.get_account(j).data)==job_before and vm.get_balance(vault)==short
                    vm.set_account(vault,original)
                assert counter()==nonce and observe()==(start+units,before)
                relay_before=vm.get_balance(owner)
                metrics.append(submit([apply]))
                assert vm.get_balance(owner)==relay_before-5000+(fee if index==len(frames)-1 else 0)
            assert counter() == nonce+1 and observe() == (start+units-amount-(fee if not mint else 0),before+amount)
            assert vm.get_balance(vault)==vault_sol_before-fee-(0 if mint else amount)
            submit([apply],rejected=True)
            assert counter() == nonce+1 and observe() == (start+units-amount-(fee if not mint else 0),before+amount)
            submit([Instruction(PROGRAM,b'\x05',[meta(j,True),meta(owner,True,True)])])
            assert not vm.get_balance(j)
            records.append(dict(asset=symbol,depositUnits=units,payoutUnits=amount,nonceAfter=nonce+1,
                                feeLamports=fee, frames=len(frames),maxV1Bytes=max(x[0] for x in metrics),
                                maxComputeUnits=max(x[1] for x in metrics),proofAccountRent=rent,proofAccountBytes=space,
                                invalidDestinationRollbackAndRetry=bool(mint),replayRejected=True,
                                wrongAmountRejected=True,outOfOrderRejected=True,
                                duplicatePacketRejected=True,abortedJobRentReturned=True,
                                feeTamperingRejected=True,zeroFeeRejected=True,downgradeRejected=True,
                                feeOnlyAfterFullProof=True,insufficientFeeRollsBackPayment=True))
            print(profile,symbol,'passed',flush=True)
    return dict(profile=profile, environment='private LiteSVM, legacy execution envelope and signed v1 size check',
                programId=str(PROGRAM), publicTransactions=0, network=cluster, genesis=genesis, elfSha256=digest,
                authorization='fresh NR1 restoration per proof in a new Node process using the phone WASM',
                mintSnapshotSlot=slot, assets=records, packetPayloadBytes=CHUNK_SIZE, passed=True)

if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('profile',choices=list(NETWORKS))
    parser.add_argument('--chunk-size',type=int,default=3500)
    args=parser.parse_args()
    profile,CHUNK_SIZE=args.profile,args.chunk_size
    data = run(profile)
    (ROOT/f'results/{profile}/vm-{CHUNK_SIZE}.json').write_text(json.dumps(data,indent=2)+'\n')
    if CHUNK_SIZE==3500:(ROOT/'results'/profile/'vm.json').write_text(json.dumps(data,indent=2)+'\n')
