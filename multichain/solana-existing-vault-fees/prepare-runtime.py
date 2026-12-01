from pathlib import Path
import shutil
R=Path(__file__).resolve().parent;old=R.parent/'solana-vault-fees'
s=(old/'relay-server.mjs').read_text()
s=s.replace("import {migrations} from './migration-service.mjs';","import {withdrawals} from './split-service.mjs';")
s=s.replace("const profile=config.profile,port=config.port||8798,STATE=config.state;","const profile=config.profile,port=config.port||8798,STATE=config.state;")
anchor="if(profile.genesis!==(config.network==='mainnet'?MAIN.genesis:'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG'))throw Error('Wrong genesis profile');"
s=s.replace(anchor,anchor+"\nif(profile.program!==(config.network==='mainnet'?'EWnbjnvWkmmgRTG3ShVfEjPoGXDL67S5Ay6jN654uvFP':'DZXnDzgM3wW9yXfjewvoX4RFF4zNWoqwysvWf6tESkTz'))throw Error('Only the existing verifier is supported');")
s=s[:s.index('async function makeQuote(d)')]+s[s.index('async function pack(d,dir)'):]
s=s[:s.index('async function submit(d)')]+s[s.index('const reads=new Set'):]
s=s.replace('j.migration','j.bundle').replace('q.migration','q.bundle')
s=s.replace('const migration=migrations({','const split=withdrawals({').replace('availability,commitment,','availability,commitment,pubkey,')
start=s.index('  checkLegacy:async()=>{');end=s.index('  preflightBundle:async b=>{',start);s=s[:start]+s[end:]
s=s.replace("path.join(R,'migration-preflight.py')","path.join(R,'bundle-preflight.py')")
s=s.replace("if(mode.startsWith('migration-'))return migration.dispatch(mode,d);","if(['quote','withdraw','status','resume','pending'].includes(mode))return split.dispatch(mode,d);")
start=s.index("  if(mode==='quote')return makeQuote(d);");end=s.index("  if(mode==='rpc'){",start);s=s[:start]+s[end:]
s=s.replace("mode==='migration-submit'?6000000:['withdraw','legacy-pack'].includes(mode)?3000000:20000","mode==='withdraw'?6000000:mode==='legacy-pack'?3000000:20000")
s=s.replace("'migration.json'","'bundle.json'").replace('await migration.run(name)','await split.run(name)')
s=s.replace("if(j.bundle===bundle)continue;","if(j.bundle===bundle)continue;\n    if(j.bundle){const parent=path.join(jobDir(j.bundle),'bundle.json');if(fs.existsSync(parent)&&['review','rejected'].includes(read(parent).stage))continue;}")
s=s.replace('Both migration proofs','Both withdrawal proofs').replace('Resume the complete migration approval','Resume the complete withdrawal approval')
s=s.replace("if(!(await availability()).ready)throw Error('Relay funding is pending. Your approved request is saved.');", "if(!(await availability()).programReady)throw Error('Verifier unavailable. Your approved request is saved.');")
s=s.replace('before migrating','before reviewing another')
s=s.replace('ready:cached.programReady&&balance>=buffer+4000000','ready:cached.programReady&&!working&&balance>=buffer+4000000')
s=s.replace("status:!cached.programReady?'Deployment pending':balance<buffer+4000000?'Relay funding pending':'Ready'","status:!cached.programReady?'Deployment pending':working?'Processing withdrawal':balance<buffer+4000000?'Relay funding pending':'Ready'")
s=s.replace("body:JSON.stringify({raw}),signal:AbortSignal.timeout(25000)","body:JSON.stringify({raw}),signal:AbortSignal.timeout(45000)")
(R/'relay-server.mjs').write_text(s)
s=(old/'migration-preflight.py').read_text().replace("'migration.json'","'bundle.json'").replace('migration','withdrawal').replace('Migration','Withdrawal')
start=s.index("for p,elf in [(config['profile']");end=s.index('keys=list(',start)
s=s[:start]+"vm.add_program_from_file(Pubkey.from_string(config['profile']['program']),Path(config['elf']))\n"+s[end:]
(R/'bundle-preflight.py').write_text(s)
s=(old/'web/sol-fee-core.mjs').read_text().replace('DrLK9cVnzRnPLSZDS3ecRkzdiTJ5o9Wh6Lrw2fMqTHXg','EWnbjnvWkmmgRTG3ShVfEjPoGXDL67S5Ay6jN654uvFP')
s=s.replace('export function digest(r,profile=MAIN) {',"export function digest(r,profile=MAIN) {\n  if(r.feeLamports)throw Error('This verifier requires a separate fee proof');")
s=s.replace('if(!resuming)await emit(signed.raw);',"if(!resuming)await emit(signed.raw).catch(error=>{if(!/timeout|temporarily|fetch|network/i.test(error.message))throw error;});")
(R/'web/sol-fee-core.mjs').write_text(s)
print('Prepared existing-program runtime; no deployment or live-site change.')
