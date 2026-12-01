"""Build the mainnet vault's authenticated proof windows for live and emulator checks."""
import hashlib
import struct
from Crypto.Hash import keccak
from solders.instruction import AccountMeta, Instruction

def withdrawal_frames(program, payer, vault, recipient, job, intent, directory):
    base = (directory/'stream-base.bin').read_bytes()
    deltas = [(directory/f'stream-delta-{i:02}.bin').read_bytes() for i in range(64)]
    frames = [(65535, base)]
    for i in range(0, 64, 6):
        group = deltas[i:i+6]
        frames.append((i, bytes([len(group)])+b''.join(struct.pack('<H',len(d))+d for d in group)))
    size = 256+9858+7520+max(len(payload) for _,payload in frames)
    header = b'\1'+hashlib.sha256(base).digest()+bytes.fromhex(intent['request'])+bytes([6])+keccak.new(digest_bits=256,data=base).digest()+bytes.fromhex(intent['context'])
    initialize = Instruction(program, header, [AccountMeta(job,True,True),AccountMeta(payer,True,False)])
    args = [int(intent[key]) for key in ('nonce','amount','expiry')]
    chunks = []
    for frame,payload in frames:
        for offset in range(0,len(payload),3584):
            put = b'\2'+struct.pack('<HHII',frame,len(payload),0,offset)+payload[offset:offset+3584]
            apply = b'\6'+struct.pack('<QQQHI',*args,frame,0)
            chunks.append([
                Instruction(program,put,[AccountMeta(job,False,True),AccountMeta(payer,True,False)]),
                Instruction(program,apply,[AccountMeta(vault,False,True),AccountMeta(recipient,False,True),AccountMeta(job,False,True)])])
    return size,initialize,chunks

