"""Offline operator tool. Plaintext invites go only to the named private output file.

RETIRED: the public download replaced the invite gate; kept only for rollback.
"""
import argparse
import base64
import json
from pathlib import Path
import secrets
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from service import code_hash, load_invites

if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--registry', required=True)
    parser.add_argument('--output')
    parser.add_argument('--count', type=int, default=10)
    parser.add_argument('--revoke', help='Invitation ID to revoke; never pass a plaintext code')
    args = parser.parse_args()
    registry = Path(args.registry)
    entries = load_invites(registry) if registry.exists() else []
    if args.revoke:
        selected = [row for row in entries if row.get('id') == args.revoke]
        if len(selected) != 1:
            raise SystemExit('Invitation ID not found or ambiguous')
        selected[0]['active'] = False
    else:
        if not args.output or not 1 <= args.count <= 100:
            raise SystemExit('Use --output and a count between 1 and 100')
        generated = []
        for _ in range(args.count):
            raw = base64.b32encode(secrets.token_bytes(20)).decode()
            code = 'NOID-' + '-'.join(raw[n:n+8] for n in range(0, 32, 8))
            identity = secrets.token_hex(6)
            entries.append({'id': identity, 'sha256': code_hash(code), 'active': True})
            generated.append((identity, code))
        with open(args.output, 'x', encoding='utf-8') as handle:
            handle.write('NOID Vault private invitations — one code per tester. Reusable until revoked.\nKeep this file private. Share each code only with its intended tester.\n\n')
            for identity, code in generated:
                handle.write(f'{identity}  {code}\n')
    content = json.dumps({'version': 1, 'policy': 'individual-reusable', 'invites': entries}, indent=2) + '\n'
    staged = registry.with_suffix('.pending')
    with open(staged, 'x', encoding='utf-8') as handle:
        handle.write(content)
    staged.replace(registry)
    print('Invitation registry updated. No plaintext codes are printed.')
