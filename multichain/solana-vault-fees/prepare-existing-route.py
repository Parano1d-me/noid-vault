"""Fork only public runtime sources into a separate reuse-existing-program prototype."""
from pathlib import Path
import shutil,json
R=Path(__file__).resolve().parent;T=R.parent/'solana-existing-vault-fees';T.mkdir(exist_ok=True);(T/'web').mkdir(exist_ok=True);(T/'results').mkdir(exist_ok=True)
for name in ('relay-server.mjs','migration-service.mjs','migration-preflight.py','preflight.py','relay-transport.py','vm-rpc.py','prepare-web.py','build-ui-test.mjs','ui-harness.html'):
    target=T/name
    if not target.exists():shutil.copyfile(R/name,target)
for name in ('sol-fee-core.mjs','sol-fee-ui.js'):
    target=T/'web'/name
    if not target.exists():shutil.copyfile(R/'web'/name,target)
if not (T/'web/wallet.js').exists():shutil.copyfile(R.parent/'phone/wallet.js',T/'web/wallet.js')
for name,source in [('node_modules',(R/'node_modules').resolve()),('src',R.parent/'src'),('evidence',R.parent/'evidence')]:
    if not (T/name).exists():(T/name).symlink_to(source,target_is_directory=True)
(T/'release-status.json').write_text(json.dumps({'status':'existing-program-prototype','mainnetChanged':False,'newProgramDeploymentRequired':False,
  'mainnetProgram':'EWnbjnvWkmmgRTG3ShVfEjPoGXDL67S5Ay6jN654uvFP','twoProofsPerWithdrawal':True,'paymentAndFeeSeparate':True},indent=2))
print(str(T))
