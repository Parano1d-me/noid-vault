// Test-only driver for the real isolated approval surface. No approval IPC mocks.
import assert from 'node:assert/strict';

export async function nextApproval(app, trigger, button) {
  const opened = app.context().waitForEvent('page', { timeout: 600000 });
  await trigger();
  const approval = await opened;
  await approval.waitForURL('https://approve.noid-vault.invalid/');
  await approval.waitForFunction(label => { const button = document.getElementById('approval-confirm'); return button && !button.disabled && button.textContent === label; }, button);
  assert.equal(await approval.locator('#approval-confirm').innerText(), button);
  await approval.waitForFunction(() => document.activeElement?.id === 'approval-cancel');
  assert.equal(await approval.evaluate(() => typeof window.signer), 'undefined', 'approval has no wallet bridge');
  assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), 1, 'approval stays inside the existing window');
  return approval;
}

export async function answerApproval(approval, answer) {
  const closed = approval.waitForEvent('close');
  try {
    if (answer === 'close') await approval.close();
    else if (answer === 'Enter' || answer === 'Escape') await approval.keyboard.press(answer);
    else await approval.locator(answer ? '#approval-confirm' : '#approval-cancel').click();
  } catch (error) {
    // The decision destroys this one-use view before key-up/click can return.
    // Only accept that specific completed-close race; action failures still fail.
    if (!approval.isClosed() || !/Target page, context or browser has been closed/.test(error.message)) throw error;
  }
  await closed;
}

// Synthetic Base/Solana scenarios select an answer before starting an action.
// Record the text actually shown, then click the real approval UI.
export function recordApprovals(app) {
  let accepted = false, failure;
  const details = [];
  app.context().on('page', approval => {
    void (async () => {
      await approval.waitForURL('https://approve.noid-vault.invalid/');
      await approval.waitForFunction(() => { const button = document.getElementById('approval-confirm'); return button && !button.disabled; });
      details.push(await approval.evaluate(() => {
        const cells = [...document.querySelectorAll('#approval-summary dt, #approval-summary dd')], rows = [];
        for (let i = 0; i < cells.length; i += 2) rows.push(`${cells[i].textContent}: ${cells[i + 1].textContent}`);
        const technical = document.getElementById('approval-detail').textContent;
        return rows.length ? rows.join('\n') + '\n\nTechnical details\n' + technical : technical;
      }));
      await answerApproval(approval, accepted);
    })().catch(error => { failure = error; });
  });
  return {
    get details() { if (failure) throw failure; return [...details]; },
    set accepted(value) { assert.equal(typeof value, 'boolean'); accepted = value; },
  };
}
