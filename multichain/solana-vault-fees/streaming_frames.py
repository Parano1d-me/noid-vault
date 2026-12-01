"""Build an ordered stream for the isolated devnet verifier."""
import hashlib, struct
from Crypto.Hash import keccak
from solders.instruction import AccountMeta, Instruction
JOB_BYTES=10902
def meta(key,w=False,s=False):return AccountMeta(key,s,w)
def plan(program,payer,vault,recipient,job,intent,directory,extras=(),chunk_size=3500):
    if not 1<=chunk_size<=3500:raise ValueError('Payload must fit the supported transaction envelope')
    base=(directory/'stream-base.bin').read_bytes()
    deltas=[(directory/f'stream-delta-{i:02}.bin').read_bytes() for i in range(64)]
    blob=base+b''.join(deltas)
    init=Instruction(program,b'\x01'+hashlib.sha256(base).digest()+bytes.fromhex(intent['request'])+
         keccak.new(digest_bits=256,data=base).digest()+bytes.fromhex(intent['context']),
         [meta(job,True,True),meta(payer,False,True)])
    fee=int(intent.get('feeLamports',0))
    prefix=bytes([6 if fee else 2])+struct.pack('<QQQ',*[int(intent[k]) for k in ('nonce','amount','expiry')])
    # Bound verification work per packet, including unusually compact paths.
    # This is a client scheduling limit; every query is still verified on-chain.
    ends=[];end=len(base)
    for delta in deltas:end+=len(delta);ends.append(end)
    frames=[];offset=0
    while offset<len(blob):
        end=min(offset+chunk_size,len(blob))
        completed=[at for at in ends if offset<at<=end]
        if len(completed)>2:end=completed[1]
        frames.append(Instruction(program,prefix+struct.pack('<I',offset)+(struct.pack('<Q',fee) if fee else b'')+blob[offset:end],
            [meta(vault,True),meta(recipient,True),meta(job,True),meta(payer,bool(fee),True),*extras]))
        offset=end
    return JOB_BYTES,init,frames
