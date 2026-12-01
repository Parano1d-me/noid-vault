from pathlib import Path
R=Path(__file__).resolve().parent
s=(R.parent/'streaming-mainnet/deploy.py').read_text()
s=s.replace('main=True\nassert \'--mainnet\' in args, \'Explicit mainnet profile required\'','main="--mainnet" in args')
s=s.replace("KEYS=ROOT/'loader'","KEYS=ROOT/('loader-'+profile)")
s=s.replace("ROOT/'results/parano1dx_vault_solana.so'","ROOT/'results'/profile/'parano1dx_vault_solana.so'")
s=s.replace("ROOT/'results/vm.json'","ROOT/'results'/profile/'vm.json'")
s=s.replace("program=Keypair.from_json(Path('/root/NOID/reserve-wallet/keys/sol-program/mainnet.json').read_text())","program=Keypair.from_bytes((ROOT/'program-key').read_bytes())")
s=s.replace("assert str(program.pubkey())==validation['programId']=='EWnbjnvWkmmgRTG3ShVfEjPoGXDL67S5Ay6jN654uvFP'","assert str(program.pubkey())==validation['programId']")
s=s.replace("rent(68000 if main else max(a['proofAccountBytes'] for a in validation['assets']))","rent(max(a['proofAccountBytes'] for a in validation['assets']))")
s=s.replace("ROOT/'results/deployment.json'","ROOT/'results'/profile/'deployment.json'")
(R/'deploy.py').write_text(s)
