// Amounts in messages: at most 6 decimals, trailing zeros trimmed, like the balance display.
// The rounding is chosen so following a message never fails: a maximum rounds 'down', a deposit
// rounds 'up'. 'down' is also what the balance display does. A tiny amount above zero that would
// show as 0 is shown as <0.000001, as on the balance display.
export function shortAmount(value, decimals, round) {
  if (!['down', 'up', 'nearest'].includes(round)) throw Error('Invalid rounding');
  const places = Math.min(decimals, 6), step = 10n ** BigInt(decimals - places), units = BigInt(value);
  const rest = units % step;
  const kept = units / step + (round === 'up' ? (rest > 0n ? 1n : 0n) : round === 'nearest' ? (rest * 2n >= step ? 1n : 0n) : 0n);
  if (kept === 0n && units > 0n) return '<0.000001';
  const text = kept.toString().padStart(places + 1, '0');
  const fraction = places ? text.slice(-places).replace(/0+$/, '') : '';
  return (places ? text.slice(0, -places) : text) + (fraction ? '.' + fraction : '');
}
