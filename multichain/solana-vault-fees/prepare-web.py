from pathlib import Path
import shutil,subprocess
R=Path(__file__).resolve().parent
for name in ('src','evidence'):
    if not (R/name).exists():(R/name).symlink_to(R.parent/name,target_is_directory=True)
for source in (R.parent/'phone').iterdir():
    if source.name in ('wallet.js',):continue
    if source.suffix in ('.js','.mjs','.css','.html','.png','.svg') or source.name in ('holder-policy.json','legacy-base-deployment.json','reserve-native-simd.wasm'):
        shutil.copyfile(source,R/'web'/source.name)
shutil.copytree(R.parent/'phone/wiki-assets',R/'web/wiki-assets',dirs_exist_ok=True)
subprocess.run(['node',str(R/'web/build.mjs'),str(R/'results/site')],check=True)
print('Staging web bundle built; production unchanged.')
