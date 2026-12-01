"""Read-only deposit tracking. No wallet secrets, signing, relay or withdrawal state.

Watch from first registration forward. Historical gaps stay explicit. Base ETH
is intentionally explorer-only; Base USDC, SOL/USDC and NOID are tracked here.
"""
import json
import os
import re
import sqlite3
import threading
import time
import urllib.request
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

BASE = 'https://base-rpc.publicnode.com'
SOL = 'https://solana-rpc.publicnode.com'
NATIVE = 'http://127.0.0.1:19601/'
GENESIS = '860e70453390bf815718e933aa4927167a13d098b0151391eefd722ee1add610'
USDC_BASE = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
USDC_SOL = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
VAULT_SOL = 'EWnbjnvWkmmgRTG3ShVfEjPoGXDL67S5Ay6jN654uvFP'
TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
ADDRESS = {'current': re.compile(r'0x[0-9a-fA-F]{40}\Z'),
           'solana': re.compile(r'[1-9A-HJ-NP-Za-km-z]{32,44}\Z'),
           'native': re.compile(r'o1[023456789acdefghjklmnpqrstuvwxyz]{58}\Z')}


def valid_address(mode, value):
    return isinstance(value, str) and mode in ADDRESS and bool(ADDRESS[mode].fullmatch(value))


def rpc(url, method, params=()):
    # All URLs/methods are chosen by this service, never by an HTTP client.
    request = urllib.request.Request(url, json.dumps(dict(jsonrpc='2.0', id=1,
        method=method, params=list(params))).encode(), {'Content-Type': 'application/json'})
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args, **kwargs):
            raise ValueError('RPC redirect refused')
    with urllib.request.build_opener(NoRedirect).open(request, timeout=12) as response:
        raw = response.read(8 * 1024 * 1024 + 1)
    if len(raw) > 8 * 1024 * 1024:
        raise ValueError('RPC response exceeds limit')
    body = json.loads(raw)
    if not isinstance(body, dict) or body.get('error') or 'result' not in body:
        raise ValueError('RPC lookup unavailable')
    return body['result']


def native_rows(block, owner):
    retained = block.get('retained')
    if not isinstance(retained, dict) or not isinstance(retained.get('transactions'), list):
        raise ValueError('NOID retained block unavailable; tracking gap')
    rows = []
    for tx in retained['transactions']:
        # Own change/self-payment is not an incoming payment.
        if tx.get('input_owner') == owner:
            continue
        for index, output in enumerate(tx.get('outputs', [])):
            if output.get('owner') == owner and output.get('native') is False and type(output.get('amount_micronoid')) is int and output['amount_micronoid'] > 0:
                rows.append(dict(event=f"{tx['txid']}:{index}", txid=tx['txid'], asset='NOID',
                    amount=str(output['amount_micronoid']), sender=tx.get('input_owner'),
                    timestamp=block['header']['timestamp'], height=block['header']['height'],
                    blockHash=block['header']['hash']))
    return rows


def solana_rows(tx, owner, signature):
    if not tx or tx.get('meta', {}).get('err') is not None:
        return []
    if type(tx.get('blockTime')) is not int:
        raise ValueError('Solana transaction time unavailable')
    meta, rows = tx['meta'], []
    instructions = list(tx['transaction']['message'].get('instructions', []))
    for group in meta.get('innerInstructions') or []:
        instructions.extend(group.get('instructions', []))
    # Match actual successful System transfers; never infer deposits from rent,
    # closed proof buffers, account funding or an aggregate balance difference.
    for index, ix in enumerate(instructions):
        parsed = ix.get('parsed')
        if not isinstance(parsed, dict):
            continue
        info = parsed.get('info') or {}
        if ix.get('program') == 'system' and parsed.get('type') in ('transfer', 'transferWithSeed') and info.get('destination') == owner and info.get('source') != owner:
            amount = info.get('lamports')
            if type(amount) is int and amount > 0:
                rows.append(dict(event=f'{signature}:sol:{index}', txid=signature, asset='SOL',
                    amount=str(amount), sender=info.get('source'), timestamp=tx['blockTime'], height=tx['slot']))
    # This vault program moves lamports directly, without a System transfer CPI.
    for index, ix in enumerate(tx['transaction']['message'].get('instructions', [])):
        accounts, encoded = ix.get('accounts', []), ix.get('data', '')
        if ix.get('programId') != VAULT_SOL or len(accounts) != 4 or accounts[1] != owner or accounts[0] == owner:
            continue
        if not isinstance(encoded, str) or not 1 <= len(encoded) <= 8192:
            raise ValueError('Unsupported Solana vault instruction; tracking gap')
        alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
        number = 0
        for char in encoded:
            number = number * 58 + alphabet.index(char)
        data = b'\0' * (len(encoded) - len(encoded.lstrip('1'))) + number.to_bytes((number.bit_length() + 7) // 8, 'big')
        if len(data) > 29 and data[0] == 2:
            amount = int.from_bytes(data[9:17], 'little')
            if amount > 0:
                rows.append(dict(event=f'{signature}:vault:{index}', txid=signature, asset='SOL', amount=str(amount),
                    sender=accounts[0], timestamp=tx['blockTime'], height=tx['slot']))
    # USDC deposits: token balance ownership/mint are authoritative for the
    # destination, including newly created associated accounts. Inspect transfer
    # instructions, not token balance deltas that could net multiple payments.
    keys = tx['transaction']['message']['accountKeys']
    accounts = {i: key['pubkey'] if isinstance(key, dict) else key for i, key in enumerate(keys)}
    tokens = {}
    for balance in (meta.get('preTokenBalances') or []) + (meta.get('postTokenBalances') or []):
        if balance.get('mint') == USDC_SOL and balance.get('uiTokenAmount', {}).get('decimals') == 6:
            tokens[accounts[balance['accountIndex']]] = balance.get('owner')
    for index, ix in enumerate(instructions):
        parsed = ix.get('parsed')
        if ix.get('program') != 'spl-token' or not isinstance(parsed, dict) or parsed.get('type') not in ('transfer', 'transferChecked'):
            continue
        info = parsed.get('info') or {}
        if tokens.get(info.get('destination')) != owner or tokens.get(info.get('source')) == owner:
            continue
        if parsed['type'] == 'transferChecked' and info.get('mint') != USDC_SOL:
            continue
        amount = info.get('amount') if parsed['type'] == 'transfer' else info.get('tokenAmount', {}).get('amount')
        if isinstance(amount, str) and re.fullmatch(r'[0-9]{1,30}', amount) and int(amount) > 0:
            rows.append(dict(event=f'{signature}:usdc:{index}', txid=signature, asset='USDC', amount=str(int(amount)),
                sender=tokens.get(info.get('source')), timestamp=tx['blockTime'], height=tx['slot']))
    # Reject rolled-back inner calls or ambiguous simultaneous spending. Never
    # count a decoded instruction whose actual credited balance cannot support it.
    owner_index = next((index for index, key in accounts.items() if key == owner), None)
    sol_received = sum(int(row['amount']) for row in rows if row['asset'] == 'SOL')
    if sol_received and (owner_index is None or meta['postBalances'][owner_index] - meta['preBalances'][owner_index] < sol_received):
        raise ValueError('Ambiguous Solana deposit; tracking gap')
    if owner_index is not None and meta['postBalances'][owner_index] - meta['preBalances'][owner_index] > sol_received:
        raise ValueError('Unclassified Solana credit; tracking gap')
    def token_total(name):
        return sum(int(row['uiTokenAmount']['amount']) for row in meta.get(name) or [] if row.get('owner') == owner and row.get('mint') == USDC_SOL)
    token_received = sum(int(row['amount']) for row in rows if row['asset'] == 'USDC')
    if token_received > token_total('postTokenBalances') - token_total('preTokenBalances'):
        raise ValueError('Ambiguous Solana token deposit; tracking gap')
    if token_total('postTokenBalances') - token_total('preTokenBalances') > token_received:
        raise ValueError('Unclassified USDC credit; tracking gap')
    return rows


class Tracker:
    def __init__(self, filename, call=rpc, now=time.time):
        self.filename, self.call, self.now = filename, call, now
        self.lock = threading.RLock()
        self.worker_failed = False
        with self.db() as db:
            db.executescript('''
                CREATE TABLE IF NOT EXISTS watches(mode TEXT, address TEXT, token TEXT,
                    started INTEGER, cursor TEXT, error TEXT, gap INTEGER DEFAULT 0,
                    PRIMARY KEY(mode,address));
                CREATE TABLE IF NOT EXISTS deposits(id INTEGER PRIMARY KEY, mode TEXT,
                    address TEXT, event TEXT, record TEXT, UNIQUE(mode,address,event));
            ''')

    @contextmanager
    def db(self):
        db = sqlite3.connect(self.filename, timeout=10)
        db.row_factory = sqlite3.Row
        try:
            with db:
                yield db
        finally:
            db.close()

    def query(self, body):
        if not isinstance(body, dict) or set(body) - {'mode', 'address', 'tokenAccount', 'after'}:
            raise ValueError('Invalid history request')
        mode, address, token, after = body.get('mode'), body.get('address'), body.get('tokenAccount'), body.get('after', 0)
        if not valid_address(mode, address) or type(after) is not int or not 0 <= after < 2**53:
            raise ValueError('Invalid history request')
        if mode == 'current':
            address = address.lower()
        if token is not None and (mode != 'solana' or not valid_address('solana', token)):
            raise ValueError('Invalid token account')
        with self.lock, self.db() as db:
            watch = db.execute('SELECT * FROM watches WHERE mode=? AND address=?', (mode, address)).fetchone()
            if not watch:
                if db.execute('SELECT count(*) FROM watches').fetchone()[0] >= 10000:
                    raise RuntimeError('Tracker registration capacity reached')
                db.execute('INSERT INTO watches VALUES(?,?,?,?,?,?,0)', (mode, address, token, int(self.now()), None, None))
                watch = db.execute('SELECT * FROM watches WHERE mode=? AND address=?', (mode, address)).fetchone()
            elif token and token != watch['token']:
                raise ValueError('Token account differs from the registered watch')
            records = db.execute('SELECT id,record FROM deposits WHERE mode=? AND address=? AND id>? ORDER BY id LIMIT 101', (mode, address, after)).fetchall()
            page = records[:100]
            return dict(version=1, mode=mode, address=address, startedAt=watch['started'],
                ready=watch['cursor'] is not None, unavailable=bool(watch['error']) or self.worker_failed, gap=bool(watch['gap']),
                rows=[dict(json.loads(row['record']), sequence=row['id']) for row in page],
                next=page[-1]['id'] if page else after, more=len(records) > 100)

    def save(self, watch, cursor, rows):
        with self.lock, self.db() as db:
            for row in rows:
                # New tracking only: do not manufacture old historical coverage.
                if type(row.get('timestamp')) is not int or row['timestamp'] < watch['started']:
                    continue
                db.execute('INSERT OR IGNORE INTO deposits(mode,address,event,record) VALUES(?,?,?,?)',
                    (watch['mode'], watch['address'], row['event'], json.dumps(row, separators=(',', ':'))))
            db.execute('UPDATE watches SET cursor=?,error=NULL WHERE mode=? AND address=?',
                (json.dumps(cursor), watch['mode'], watch['address']))

    def gap(self, watch):
        with self.lock, self.db() as db:
            db.execute('UPDATE watches SET gap=1 WHERE mode=? AND address=?', (watch['mode'], watch['address']))

    def scan(self, watch):
        mode, owner = watch['mode'], watch['address']
        cursor = json.loads(watch['cursor']) if watch['cursor'] else None
        if mode == 'native':
            if self.call(NATIVE, 'paranoid_getBlockHash', [0]) != GENESIS:
                raise ValueError('Unexpected NOID chain')
            head = self.call(NATIVE, 'paranoid_getChainInfo')['height'] - 5
            if cursor is None:
                self.save(watch, max(0, head - 120), [])
                return
            for height in range(cursor + 1, min(head, cursor + 120) + 1):
                block = self.call(NATIVE, 'paranoid_getBlockDetails', [height])
                if block is None:
                    block = dict(header=self.call(NATIVE, 'paranoid_getBlockHeader', [height]), retained=None)
                if block['header']['height'] != height or self.call(NATIVE, 'paranoid_getBlockHash', [height]) != block['header']['hash']:
                    raise ValueError('NOID canonical block unavailable')
                if not isinstance((block.get('retained') or {}).get('transactions'), list):
                    if block['header']['timestamp'] >= watch['started']:
                        self.gap(watch)
                    self.save(watch, height, [])
                else:
                    self.save(watch, height, native_rows(block, owner))
        elif mode == 'current':
            if self.call(BASE, 'eth_chainId') != '0x2105':
                raise ValueError('Unexpected Base chain')
            head = int(self.call(BASE, 'eth_blockNumber'), 16) - 599
            if cursor is None:
                self.save(watch, max(0, head - 5000), [])
                return
            end = min(head, cursor + 1000)
            if end <= cursor:
                return
            logs = self.call(BASE, 'eth_getLogs', [dict(address=USDC_BASE, fromBlock=hex(cursor + 1), toBlock=hex(end),
                topics=[TRANSFER, None, '0x' + owner[2:].zfill(64)])])
            if not isinstance(logs, list) or len(logs) > 10000:
                raise ValueError('Base history response exceeds limit')
            rows, blocks = [], {}
            for log in logs:
                topics = log.get('topics', [])
                if log.get('removed') or log.get('address', '').lower() != USDC_BASE or len(topics) != 3 or topics[0] != TRANSFER or topics[2].lower() != '0x' + owner[2:].zfill(64):
                    raise ValueError('Unexpected Base transfer log')
                height = int(log['blockNumber'], 16)
                if not cursor < height <= end:
                    raise ValueError('Base transfer outside requested blocks')
                block = blocks.setdefault(height, None)
                if block is None:
                    block = blocks[height] = self.call(BASE, 'eth_getBlockByNumber', [hex(height), False])
                if block['hash'] != log['blockHash']:
                    raise ValueError('Base canonical block changed')
                sender, amount = '0x' + topics[1][-40:], int(log['data'], 16)
                if amount > 0 and sender.lower() != owner:
                    rows.append(dict(event=f"{log['transactionHash']}:{log['logIndex']}", txid=log['transactionHash'],
                        asset='USDC', amount=str(amount), sender=sender, timestamp=int(block['timestamp'], 16), height=height, blockHash=block['hash']))
            self.save(watch, end, rows)
        elif mode == 'solana':
            if self.call(SOL, 'getGenesisHash') != '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d':
                raise ValueError('Unexpected Solana chain')
            cursor = cursor or {}
            for account in [owner] + ([watch['token']] if watch['token'] else []):
                progress = cursor.setdefault(account, dict(last=None, target=None, queue=[]))
                if not progress['queue']:
                    signatures, before = [], None
                    for _ in range(10):
                        options = dict(commitment='finalized', limit=100)
                        if before:
                            options['before'] = before
                        if progress['last']:
                            options['until'] = progress['last']
                        page = self.call(SOL, 'getSignaturesForAddress', [account, options])
                        if not isinstance(page, list) or len(page) > 100:
                            raise ValueError('Invalid Solana signature page')
                        signatures.extend(page)
                        if not page or len(page) < 100 or (not progress['last'] and isinstance(page[-1].get('blockTime'), int) and page[-1]['blockTime'] < watch['started']):
                            break
                        before = page[-1]['signature']
                    else:
                        raise ValueError('Solana catchup exceeds page limit; tracking gap')
                    if signatures:
                        progress['target'] = signatures[0]['signature']
                        progress['queue'] = list(reversed(signatures))
                    self.save(watch, cursor, [])
                # Durable, bounded catchup: no skipped signatures if interrupted
                # or rate limited halfway through a proof-heavy withdrawal.
                for _ in range(min(25, len(progress['queue']))):
                    item = progress['queue'][0]
                    rows = []
                    if item.get('err') is None and not (type(item.get('blockTime')) is int and item['blockTime'] < watch['started']):
                        tx = self.call(SOL, 'getTransaction', [item['signature'], dict(encoding='jsonParsed', commitment='finalized', maxSupportedTransactionVersion=1)])
                        if not tx or tx['slot'] != item['slot']:
                            raise ValueError('Solana transaction unavailable')
                        try:
                            rows = solana_rows(tx, owner, item['signature'])
                        except ValueError as error:
                            if 'tracking gap' not in str(error):
                                raise
                            self.gap(watch)
                    progress['queue'].pop(0)
                    if not progress['queue']:
                        progress['last'] = progress['target']
                    self.save(watch, cursor, rows)

    def tick(self):
        with self.db() as db:
            watches = db.execute('SELECT * FROM watches ORDER BY started').fetchall()
        for watch in watches:
            try:
                self.scan(watch)
            except Exception as error:
                with self.lock, self.db() as db:
                    # Public clients receive booleans, never exception text/URLs.
                    db.execute('UPDATE watches SET error=?,gap=max(gap,?) WHERE mode=? AND address=?',
                        ('lookup unavailable', int('gap' in str(error)), watch['mode'], watch['address']))


def serve(tracker):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass  # No address-bearing request logs.

        def do_POST(self):
            try:
                length = int(self.headers.get('Content-Length', '0'))
                if self.path != '/history' or not 0 < length <= 2048 or self.headers.get('Content-Type', '').split(';')[0] != 'application/json' or self.headers.get('Origin'):
                    raise ValueError('Invalid request')
                self.connection.settimeout(5)
                result = tracker.query(json.loads(self.rfile.read(length)))
                code = 200
            except (ValueError, TypeError, KeyError):
                code, result = 400, {'error': 'Invalid history request'}
            except Exception:
                code, result = 503, {'error': 'History unavailable'}
            raw = json.dumps(result, separators=(',', ':')).encode()
            self.send_response(code)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Cache-Control', 'no-store')
            self.send_header('Content-Length', str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

    def loop():
        while True:
            try:
                tracker.tick()
                tracker.worker_failed = False
            except Exception:
                tracker.worker_failed = True
            time.sleep(15)
    threading.Thread(target=loop, daemon=True).start()
    server = ThreadingHTTPServer(('127.0.0.1', 8795), Handler)
    server.daemon_threads = True
    server.serve_forever()


if __name__ == '__main__':
    serve(Tracker(os.path.join(os.environ.get('STATE_DIRECTORY', '.'), 'deposits.sqlite')))
