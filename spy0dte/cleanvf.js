// Clean VF Rainbow (the user's Pine v5 "Clean VF", Nov 29, 2026), ported for the shadow log. Read only.
// Fear/greed stretch measured in ATRs (not maxed 0-100 over 22 bars): greed = (high - lowest close 22) / ATR14,
// fear = (highest close 22 - low) / ATR14, lines = EMA5, "stretched" = the line's 85th percentile over the last 390 bars
// (inside one day here, so the first hour builds from fewer bars than the user's chart).
// "Running together your way" = for calls, fear falling while greed rises (puts: the reverse); "against" = the opposite.
function cvf(O, H, L, C) {
  const n = C.length, lb = 22, al = 14, el = 5, pw = 390, pc = 85, tr = [], atr = [];
  let a = null;
  for (let i = 0; i < n; i++) { tr[i] = i ? Math.max(H[i] - L[i], Math.abs(H[i] - C[i - 1]), Math.abs(L[i] - C[i - 1])) : H[i] - L[i]; a = i < al ? (a == null ? tr[i] : (a * i + tr[i]) / (i + 1)) : (a * (al - 1) + tr[i]) / al; atr[i] = Math.max(a, 1e-6); }
  const gA = [], fA = [];
  for (let i = 0; i < n; i++) { const s = C.slice(Math.max(0, i - lb + 1), i + 1); gA[i] = (H[i] - Math.min(...s)) / atr[i]; fA[i] = (Math.max(...s) - L[i]) / atr[i]; }
  const ema = (x) => { const o = []; let e = x[0]; const k = 2 / (el + 1); for (const v of x) { e += (v - e) * k; o.push(e); } return o; };
  const gL = ema(gA), fL = ema(fA);
  const pct = (x, i) => { const w = x.slice(Math.max(0, i - pw + 1), i + 1).sort((p, q) => p - q); const r = (pc / 100) * (w.length - 1), lo = Math.floor(r); return w[lo] + (w[Math.min(lo + 1, w.length - 1)] - w[lo]) * (r - lo); };
  const gT = [], fT = [];
  for (let i = 0; i < n; i++) { gT[i] = pct(gL, i); fT[i] = pct(fL, i); }
  return { gL, fL, gT, fT };
}
// one chart's view at bar i; yourSideIsFear: true for SPY/your option when buying (fear stretched after the drop), false for the other chart
function view(v, i, yourSideIsFear) {
  if (!v || i < 16 || i >= v.gL.length) return null;
  const my = yourSideIsFear ? v.fL : v.gL, ot = yourSideIsFear ? v.gL : v.fL, thr = yourSideIsFear ? v.fT : v.gT;
  const flow = (k) => my[k] < my[k - 1] && ot[k] > ot[k - 1], against = (k) => my[k] > my[k - 1] && ot[k] < ot[k - 1];
  let st15 = false, pk = 0;
  for (let k = i - 15; k <= i; k++) { if (my[k] >= thr[k]) st15 = true; pk = Math.max(pk, my[k] / Math.max(thr[k], 1e-6)); }
  return { stretchedNow: my[i] >= thr[i], stretched15: st15, peak: +pk.toFixed(2), flow: flow(i), flow2: flow(i) && flow(i - 1), against: against(i), flow2AfterStretch: st15 && flow(i) && flow(i - 1), firstFlow2: st15 && flow(i) && flow(i - 1) && !(flow(i - 2)) };
}
function dense(rows, n) {
  const by = new Map(rows.map((r) => [r[0], r])); const O = [], H = [], L = [], C = []; let last = null;
  for (let i = 0; i < n; i++) { const r = by.get(i); if (r) { last = +r[4]; O.push(+r[1]); H.push(+r[2]); L.push(+r[3]); C.push(+r[4]); } else { O.push(last); H.push(last); L.push(last); C.push(last); } }
  const f = C.findIndex((v) => v != null); if (f < 0) return null; for (let i = 0; i < f; i++) { O[i] = H[i] = L[i] = C[i] = C[f]; }
  return { O, H, L, C };
}
module.exports = { cvf, view, dense };
