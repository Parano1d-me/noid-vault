// One background confirmation checking monitor per saved Base withdrawal. This scheduler neither
// submits a transaction nor owns a journal: the caller supplies both checks and writes.
export function createBaseConfirmationMonitor({ check, finalize, onUpdate = () => {},
  schedule = fn => setTimeout(fn, 15000), cancel = clearTimeout } = {}) {
  if ([check, finalize, onUpdate, schedule, cancel].some(value => typeof value !== 'function'))
    throw new TypeError('Invalid Base confirmation monitor callbacks');
  let active = false, completed = false, generation = 0, timer, inFlight = false;
  const current = token => active && generation === token;
  // UI notification failures must not turn a completed confirmation check into an
  // unhandled rejection or interrupt another check. No secrets are added here.
  const notify = update => {
    try { Promise.resolve(onUpdate(update)).catch(() => {}); } catch {}
  };
  function arm(token) {
    if (!current(token) || timer) return;
    const pending = { handle: undefined };
    timer = pending;
    try {
      pending.handle = schedule(() => {
        if (timer !== pending) return;
        timer = undefined;
        void poll(token);
      });
    } catch (error) {
      timer = undefined;
      if (current(token)) {
        active = false;
        generation++;
        notify({ error });
      }
    }
  }
  async function poll(token) {
    if (!current(token)) return;
    // A stopped check may still be awaiting its provider. Restarting must not let
    // another poll overlap it; the new generation retries on its next timer.
    if (inFlight) { arm(token); return; }
    inFlight = true;
    try {
      const result = await check();
      if (!current(token)) return;
      if (result?.confirmed === true) {
        const cleared = await finalize();
        if (!current(token)) return;
        if (cleared === true) {
          active = false;
          completed = true;
          generation++;
          notify({ done: true });
        }
      }
    } catch (error) {
      if (current(token)) notify({ error });
    } finally {
      inFlight = false;
      if (current(token)) arm(token);
    }
  }
  return Object.freeze({
    get running() { return active; },
    start() {
      if (active || completed) return;
      active = true;
      arm(++generation);
    },
    stop() {
      active = false;
      generation++;
      const pending = timer;
      timer = undefined;
      if (pending) {
        try { cancel(pending.handle); } catch {}
      }
    },
  });
}
