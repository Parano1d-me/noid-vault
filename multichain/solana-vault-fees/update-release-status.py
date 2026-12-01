from pathlib import Path
import json
R=Path(__file__).resolve().parent;file=R/'release-status.json';d=json.loads(file.read_text())
d.update(status='replacement-release-staged-not-approved-for-mainnet',productionChangedByThisTask=False,networkTransactionsSentByThisTask=True,mainnetFundsSpentByThisTask=False)
d['validation'].update(publicDevnet='passed: desktop SOL withdrawal, fresh-browser recovery and USDC withdrawal; old-to-new SOL and USDC migrations',
    migrationPrivateVM='passed: original and new compiled verifier, both proof sequences, exact asset/fee debits',
    migrationInterruptedAfterAssetMoved='passed after fixing duplicate worker startup; same transfer receipt after restart',
    migrationWrongFeeProof='rejected before broadcast; both vaults and operator balances unchanged',
    migrationReviewDesktopAnd390px='passed',publicMainnet='not deployed: additional deployment funding required')
d['releaseBlockers']=[
    'Fund the replacement immutable mainnet program and reusable relay buffer. No mainnet transactions have been submitted by this task.',
    'Deploy and verify the exact tested mainnet ELF, install and check the prepared restricted relay services, and run small mainnet SOL/USDC smoke tests.',
    'Publish the prepared UI and API route together after service readiness checks. Keep the original program, legacy service, pending withdrawals and gas recovery accessible.',
    'Existing users move assets only after their own explicit migration review and passkey approval.']
d['guidedMigration']={'approvedByUser':True,'newDepositAddress':True,'recoveryUnchanged':True,'onePasskeyApprovalTwoProofs':True,
    'bothProofsPreflightBeforeTransfer':True,'separateOnChainAssetAndFeePayments':True,'feePaidFromNewVaultSOL':True,'originalVaultAccountMinimumRemains':True,
    'legacyPendingAndGasRecoveryRetained':True,'automaticUserFundMovement':False}
d['measuredDesktopDevnetWithdrawals']=[{k:r[k] for k in ('asset','signature','elapsedMs','proofMs','feeLamports','networkFeeLamports')} for r in json.loads((R/'results/browser-live-devnet.json').read_text())['withdrawals']]
d['measuredDevnetMigrations']=json.loads((R/'results/migration-devnet.json').read_text())
d['mainnetAdditionalFundingRequestedLamports']=1510000000
d['mainnetFundingRequestStatus']='User objected to the additional deployment expense. Do not deploy or activate this replacement release.'
if (R/'results/existing-program-feasibility.json').exists():
    d['existingProgramAlternative']=json.loads((R/'results/existing-program-feasibility.json').read_text())
    d['existingProgramAlternativeStatus']='Private-VM feasibility passed; no mainnet submission, new frontend integration or public-devnet validation of this alternative yet. Two proofs pay the recipient and then the fee in separate transactions; reusable relay buffer liquidity still required.'
d['mainnetAdditionalFundingBreakdown']={'deploymentIncludingAllowance':1449967640,'reusableProofBuffer':56032400,'existingOperatorBalanceLastObserved':6853482,
    'estimatedDeploymentBufferAndSmokeTotal':1509000040,'minimumTopUpAtLastObservation':1502146558}
file.write_text(json.dumps(d,indent=2)+'\n');print('Updated release evidence; mainnet remains unchanged.')
