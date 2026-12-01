// A Solana withdrawal after the review: journal, send, follow, confirm, and what to do with an
// unfinished one. Kept apart from the window code so every case can be tested without the app
// (tests/solana-withdraw.test.mjs). The steps are those of DESIGN.md section 9.
//
// What is believed here, and what is not:
//   - "confirmed" comes only from verifyWithdrawal on two providers.
//   - the vault counter and the expiry come only from readStanding on two providers.
//   - the service's transaction ids are hints; its "not sent" is its word and is shown as such.
//   - the journal goes only when the chain says so: confirmed, or the approval can no longer pay
//     the recipient. Never on the service's word: the two proofs it was given stay valid until the
//     expiry slot, whatever it says, and a repeated payment next to them could pay twice.
import { SOLANA_MAINNET } from './config.mjs';
import { readStanding, verifyWithdrawal } from './verify.mjs';

const SAYS = 'The withdrawal service says: ';
// An answer of the service in its own words (client.mjs marks it), not a missing answer.
const said = error => error.message.startsWith(SAYS);
const words = text => text ? ' ' + SAYS + text : '';
const RUNNING = ['queued', 'checking', 'paying-recipient', 'paying-fee', 'paused', 'complete'];
// Results of verifyWithdrawal that say: these are not the transactions of this withdrawal.
const NOT_THESE = /does not match the approved payment|Invalid transaction signature|not final on Solana yet/;

export const RAN_OUT = 'This withdrawal ran out before it was sent. Nothing left the vault.';
const NOT_SENT = 'The withdrawal service did not send this withdrawal. Nothing has left the vault so far.';
const KEPT = 'Its approval is still valid, so it stays here as unfinished until the approval ends. That way it cannot be paid twice. Resume shows how long that is.';
// The vault counter is past this withdrawal, and no transaction could be checked against it. It
// may have been this payment or another one of the same vault: the app does not know, and says so.
const PASSED = 'The vault counter moved past this withdrawal, so it cannot pay the recipient any more. The app could not check which payment used the counter. Check your vault balance and the recipient before you send again.';

// service: solanaService(...). rpcs: two providers. journal: { create(envelope), remove() }, the one
// journal file of the app. pause: time between two questions to the service.
export function solanaWithdrawals({ service, rpcs, journal, onProgress = () => {}, pause = 5000, patience = 30 * 60 * 1000, where = 'Solana', profile = SOLANA_MAINNET }) {
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const drop = async message => { await journal.remove({ status: message === RAN_OUT ? 'expired' : 'unknown' }); return { message }; };
  const standing = reviewed => readStanding(rpcs, reviewed, { profile });

  // The only place that says "confirmed": both providers show the final transactions.
  // ids.fee is null when only the payment can be checked.
  async function confirm(reviewed, ids, note = '', feeStatus = 'unknown') {
    onProgress('Checking the result on two Solana providers', 4);
    for (let attempt = 0; ; attempt++) {
      try {
        const result = await verifyWithdrawal(rpcs, reviewed, ids, { profile });
        await journal.remove({ status: 'confirmed', txid: result.payment.signature, feeStatus: result.fee ? 'paid' : feeStatus });
        return { done: true, txid: result.payment.signature, message: result.fee ? `Withdrawal confirmed on ${where}` : `Payment confirmed on ${where}.${note}` };
      } catch (error) {
        // A provider can be a moment behind the service. Ask again for about two minutes.
        if (attempt >= 40 || !/not final on Solana yet/.test(error.message)) throw error;
        await sleep(Math.min(pause, 3000));
      }
    }
  }

  // The service says it did not send it (rejected or refused). That is its word, so the chain
  // decides: a counter that moved past the payment or an approval that ran out ends the journal,
  // anything else keeps it.
  async function refused(reviewed, reason, now) {
    const { used, expired } = now ?? await standing(reviewed);
    if (used) return drop(PASSED + words(reason));
    if (expired) return drop(RAN_OUT);
    return { message: `${NOT_SENT}${words(reason && reason.replace(/\.$/, '') + '.')} ${KEPT}` };
  }

  // A service resolution only releases its own lock. It is never payment evidence:
  // both providers must independently show that neither old approval can execute.
  async function resolved(reviewed, status) {
    const now = await standing(reviewed);
    if (!now.expired && now.used !== 2) throw Error('The resolved withdrawal still has a usable approval; recovery record retained');
    if (!now.used) return drop(RAN_OUT);
    if (!status.payment) return drop(PASSED);
    try {
      return await confirm(reviewed, { payment: status.payment, fee: now.used === 2 ? status.fee : null },
        now.used === 1 ? ' The withdrawal fee was not collected.' : status.fee ? '' : ' The withdrawal fee outcome could not be checked.',
        now.used === 1 ? 'uncollected' : 'unknown');
    } catch (error) {
      if (!NOT_THESE.test(error.message)) throw error;
      return drop(PASSED);
    }
  }

  function show(status) {
    if (status.step) onProgress(`${status.step.proof === 1 ? 'Paying the recipient' : 'Paying the withdrawal fee'}: transaction ${status.step.index} of ${status.step.total}`, status.step.proof + 2);
    else if (status.stage === 'checking') onProgress('The withdrawal service is testing both NOID proofs before it sends anything', 2);
    else if (status.stage === 'queued') onProgress('Waiting for the withdrawal service to start', 2);
    else onProgress('Waiting for Solana', status.stage === 'paying-fee' ? 4 : 3);
  }

  // Asks the service how far it is until the withdrawal is done, refused, or stuck.
  async function follow(reviewed, reason) {
    const until = Date.now() + patience;
    for (let failures = 0, nudges = 0; ;) {
      let status;
      // No answer, or an error in the service's words (it has one text for "I do not know this"
      // and for "I am in trouble"): neither says anything about the withdrawal. Ask again.
      try { status = await service.status(reviewed.id); failures = 0; }
      catch (error) { if (++failures > 5) throw error; }
      if (status?.stage === 'resolved') return resolved(reviewed, status);
      if (status?.stage === 'complete' && status.payment && status.fee) return confirm(reviewed, status);
      if (status && !RUNNING.includes(status.stage)) return refused(reviewed, status.serviceMessage || reason);
      if (status?.stage === 'paused') {
        // The service stopped half way and waits to be asked. Ask a few times, then leave it to the user.
        if (nudges++ >= 3) return { message: `The withdrawal service paused this withdrawal.${words(status.serviceMessage && status.serviceMessage.replace(/\.$/, '') + '.')} Press Resume to try again.` };
        await service.resume(reviewed.id);
      } else if (status) show(status);
      if (Date.now() > until) return { message: 'This withdrawal is still running at the withdrawal service. Press Resume later to check it.' };
      await sleep(pause);
    }
  }

  async function deliver(reviewed, proofs) {
    onProgress('Sending the two NOID proofs to the withdrawal service', 2);
    let reason;
    try { await service.withdraw(reviewed.id, proofs); }
    // No answer at all: the journal stays and Resume finds out what happened.
    catch (error) { if (!said(error)) throw error; reason = error.message.slice(SAYS.length); }
    return follow(reviewed, reason);
  }

  return {
    // reviewed: from reviewWithdrawal. proofs: makeProofs(root, reviewed). reviewedAt: when the
    // quote was asked for. The journal is written before anything leaves this computer.
    async send(reviewed, proofs, reviewedAt = Date.now()) {
      // The service takes proofs for 30 minutes after its quote. A refusal would keep this withdrawal
      // unfinished until its approval ends, so an old review stops here, before anything is written.
      if (Date.now() - reviewedAt > 25 * 60 * 1000) return { message: 'This review is more than 25 minutes old. Review the withdrawal again.' };
      await journal.create({ reviewed });
      return deliver(reviewed, proofs);
    },

    // reviewed: reopenReviewed(journal.reviewed, identity). prove: makes the two proofs again, used
    // only when the service says it never got them.
    async resume(reviewed, prove) {
      onProgress('Checking the unfinished withdrawal', 2);
      const { used, expired } = await standing(reviewed);
      // Nothing more can be paid with this approval: both counter values are used, or it ran out.
      const spent = used === 2 || expired;
      // Let service errors propagate: even an expired approval may still have a
      // paused server record. Preserve Resume until that record can be reconciled.
      let status = await service.status(reviewed.id);
      if (status.stage === 'resolved') return resolved(reviewed, status);
      if (status.stage === 'paused' && spent) {
        status = await service.resume(reviewed.id);
        if (status.stage === 'resolved') return resolved(reviewed, status);
        return { message: 'Both withdrawal approvals can no longer execute. The service still needs to finish recovery; an operator may need to close a proof buffer. Keep this record and press Resume after recovery.' };
      }
      // Expiry ends the proofs, not an accepted job's durable server lock. Keep
      // the only local Resume action until that record reaches a terminal state.
      if (spent && RUNNING.includes(status.stage) && status.stage !== 'complete')
        return { message: 'Both withdrawal approvals can no longer execute. The withdrawal service is still finishing this record. Keep it and press Resume again after the service finishes recovery.' };
      if (!used && expired) return drop(RAN_OUT);
      const working = !expired && RUNNING.includes(status.stage);
      if (spent) {
        if (used === 2 && !status.fee && working) return follow(reviewed);
        if (!status.payment) return refused(reviewed, status.serviceMessage, { used, expired });
        try { return await confirm(reviewed, { payment: status.payment, fee: used === 2 ? status.fee : null }, used === 1 ? ' The withdrawal fee was not collected.' : '', used === 1 ? 'uncollected' : 'unknown'); }
        catch (error) { if (!NOT_THESE.test(error.message)) throw error; return drop(PASSED); }
      }
      if (status.stage === 'review' && !used) return deliver(reviewed, await prove());
      if (working) return follow(reviewed);
      return refused(reviewed, status.serviceMessage, { used, expired });
    },
  };
}
