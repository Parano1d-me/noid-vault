"""Install the approved gateway on contabo2 from its uploaded bundle, with rollback."""
import argparse, hashlib, json, shutil, subprocess, time, urllib.request
from pathlib import Path
CONFIG = Path('/etc/nginx/conf.d/noid-vault-acme.conf')
SERVICE = Path('/etc/systemd/system/noid-native-app.service')
RUNTIME = Path('/usr/local/lib/noid-native-app/service.mjs')
GENESIS = '860e70453390bf815718e933aa4927167a13d098b0151391eefd722ee1add610'
ZONE = 'limit_req_zone $binary_remote_addr zone=noid_native_app:1m rate=120r/m;\n'
LOCATION = ''' # Restricted native desktop transport; node RPC remains on loopback.
 location ^~ /app/native-mainnet/ {
  auth_basic off;
  client_max_body_size 608000;
  limit_req zone=noid_native_app burst=40 nodelay;
  limit_req_status 429;
  proxy_read_timeout 100s;
  proxy_pass http://127.0.0.1:8794/;
  proxy_set_header Host $host;
  proxy_set_header Authorization "";
  proxy_set_header X-Real-IP $remote_addr;
 }
'''
def candidate(source):
    if '/app/native-mainnet/' in source or 'zone=noid_native_app:' in source:
        raise ValueError('Gateway already exists; review an explicit update')
    anchor = ' location ^~ /app/base-submitter/ {'
    if source.count(anchor) != 1: raise ValueError('Unexpected nginx configuration')
    return ZONE + source.replace(anchor, LOCATION + anchor)
def run(*args, check=True):
    return subprocess.run(args, check=check, capture_output=True, text=True)
def rpc(url):
    request = urllib.request.Request(url, data=json.dumps({'jsonrpc': '2.0', 'id': 1,
        'method': 'paranoid_getBlockHash', 'params': [0]}).encode(), headers={'Content-Type': 'application/json'})
    with urllib.request.urlopen(request, timeout=20) as response:
        if json.load(response).get('result') != GENESIS: raise RuntimeError('Wrong network')
def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--expected-nginx-sha256', required=True)
    args = parser.parse_args()
    old = CONFIG.read_bytes()
    if hashlib.sha256(old).hexdigest() != args.expected_nginx_sha256:
        raise SystemExit('Nginx changed since review; no changes made')
    new = candidate(old.decode())
    bundle = Path(__file__).resolve().parent
    for name in ('service.mjs', 'noid-native-app.service'):
        if not (bundle / name).is_file(): raise SystemExit('Incomplete deployment bundle')
    run('/usr/bin/node', '--check', str(bundle / 'service.mjs'))
    rpc('http://127.0.0.1:19601/')
    active = run('systemctl', 'is-active', 'noid-native-app.service', check=False).returncode == 0
    enabled = run('systemctl', 'is-enabled', 'noid-native-app.service', check=False).returncode == 0
    backup = Path('/root/NOID/native-app-backups') / time.strftime('%Y%m%d-%H%M%S', time.gmtime())
    backup.mkdir(parents=True, exist_ok=False); backup.chmod(0o700)
    paths = [CONFIG, SERVICE, RUNTIME]
    existed = {str(path): path.exists() for path in paths}
    for index, path in enumerate(paths):
        if path.exists(): shutil.copy2(path, backup / str(index))
    (backup / 'state.json').write_text(json.dumps({'paths': existed, 'active': active, 'enabled': enabled}, indent=2))
    try:
        RUNTIME.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(bundle / 'service.mjs', RUNTIME); RUNTIME.chmod(0o644)
        shutil.copyfile(bundle / 'noid-native-app.service', SERVICE); SERVICE.chmod(0o644)
        run('systemctl', 'daemon-reload')
        run('systemctl', 'enable', '--now', 'noid-native-app.service')
        last = None
        for _ in range(8):
            try: rpc('http://127.0.0.1:8794/'); last = None; break
            except Exception as error: last = error; time.sleep(1)
        if last: raise RuntimeError('Gateway did not become ready')
        CONFIG.write_text(new)
        run('nginx', '-t'); run('systemctl', 'reload', 'nginx')
        # reload can return before new workers replace the password-protected old route.
        last = None
        for _ in range(8):
            try: rpc('https://vault.parano1d.me/app/native-mainnet/'); last = None; break
            except Exception as error: last = error; time.sleep(1)
        if last: raise last
        print(json.dumps({'installed': True, 'backup': str(backup),
            'serviceSha256': hashlib.sha256(RUNTIME.read_bytes()).hexdigest(),
            'nginxSha256': hashlib.sha256(CONFIG.read_bytes()).hexdigest()}))
    except Exception as error:
        detail = (error.stderr if isinstance(error, subprocess.CalledProcessError) else str(error))[:1000]
        (backup / 'failure.txt').write_text(type(error).__name__ + ': ' + detail)
        run('systemctl', 'stop', 'noid-native-app.service', check=False)
        if not enabled: run('systemctl', 'disable', 'noid-native-app.service', check=False)
        for index, path in enumerate(paths):
            if existed[str(path)]: shutil.copy2(backup / str(index), path)
            else: path.unlink(missing_ok=True)
        run('systemctl', 'daemon-reload')
        if active: run('systemctl', 'start', 'noid-native-app.service')
        run('nginx', '-t'); run('systemctl', 'reload', 'nginx')
        raise SystemExit('Installation failed; previous configuration restored. Backup: ' + str(backup) + '\n' + detail) from None
if __name__ == '__main__': main()
