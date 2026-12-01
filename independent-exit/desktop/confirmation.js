const byId = id => document.getElementById(id);
let answered = false;
function decide(accepted) {
  if (answered) return;
  answered = true;
  byId('approval-confirm').disabled = byId('approval-cancel').disabled = true;
  window.approval.decide(accepted);
}
byId('approval-cancel').addEventListener('click', () => decide(false));
byId('approval-confirm').addEventListener('click', () => decide(true));
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') { event.preventDefault(); decide(false); }
  if (event.key !== 'Tab') return;
  const controls = [...document.querySelectorAll('summary, button:not(:disabled)')].filter(item => !item.closest('[hidden]'));
  const first = controls[0], last = controls.at(-1);
  if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
  else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
});
try {
  const model = await window.approval.model();
  document.title = byId('approval-title').textContent = model.title;
  if (model.rows.length === 0) byId('approval-intro').textContent = 'Review this action before you continue.';
  byId('approval-confirm').textContent = model.button;
  for (const [label, value] of model.rows) {
    const term = document.createElement('dt'), description = document.createElement('dd');
    term.textContent = label; description.textContent = value;
    byId('approval-summary').append(term, description);
  }
  byId('approval-summary').hidden = model.rows.length === 0;
  byId('approval-detail').textContent = model.technical;
  byId('approval-technical').open = model.rows.length === 0;
  byId('approval-confirm').disabled = false;
  byId('approval-cancel').focus();
} catch {
  byId('approval-title').textContent = 'Could not load approval';
  byId('approval-confirm').disabled = true;
  byId('approval-cancel').focus();
}
