// Lightweight public 1-minute VIX1D (^VIX1D) & VIX (^VIX) fetcher (zero extra npm deps)
const YF_HEADERS = {
  "User-Agent": "Mozilla/5.0 (compatible; pb2-public-bot/1.0)",
  Accept: "application/json",
};

/**
 * Computes 15-minute point change (lastClose - close ~15 min prior) from sorted 1-min bars.
 * Each bar: { ts: epochSec, close: number }
 */
function computeChange15m(bars) {
  if (!Array.isArray(bars) || bars.length < 2) return null;
  const clean = bars.filter((b) => b && Number.isFinite(b.ts) && Number.isFinite(b.close));
  if (clean.length < 2) return null;
  const latest = clean[clean.length - 1];
  const targetTs = latest.ts - 15 * 60;

  let ref = null;
  let bestDiff = Infinity;
  for (let i = clean.length - 2; i >= 0; i--) {
    const diff = Math.abs(clean[i].ts - targetTs);
    if (diff < bestDiff) {
      bestDiff = diff;
      ref = clean[i];
    }
    if (clean[i].ts < targetTs - 300) break;
  }
  // Require reference bar within 5 minutes of 15 min ago
  if (!ref || bestDiff > 300) return null;
  return Number((latest.close - ref.close).toFixed(4));
}

async function fetchYahoo1m(symbol, { timeoutMs = 8000, fetchImpl = fetch } = {}) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1m&range=1d`;
  try {
    const res = await fetchImpl(url, {
      headers: YF_HEADERS,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const r = data && data.chart && data.chart.result && data.chart.result[0];
    if (!r || !Array.isArray(r.timestamp)) return null;
    const closes = (r.indicators && r.indicators.quote && r.indicators.quote[0] && r.indicators.quote[0].close) || [];
    const bars = [];
    for (let i = 0; i < r.timestamp.length; i++) {
      const c = closes[i];
      if (c !== null && c !== undefined && Number.isFinite(Number(c))) {
        bars.push({ ts: Number(r.timestamp[i]), close: Number(c) });
      }
    }
    return bars;
  } catch {
    return null;
  }
}

async function fetchVixSnapshot(opts = {}) {
  const [vix1dBars, vixBars] = await Promise.all([
    fetchYahoo1m("^VIX1D", opts),
    fetchYahoo1m("^VIX", opts),
  ]);
  const vix1dChg15 = computeChange15m(vix1dBars);
  const vixChg15 = computeChange15m(vixBars);
  const vix1dLast = vix1dBars && vix1dBars.length ? vix1dBars[vix1dBars.length - 1].close : null;
  const vixLast = vixBars && vixBars.length ? vixBars[vixBars.length - 1].close : null;
  return { vix1dLast, vix1dChg15, vixLast, vixChg15 };
}

module.exports = {
  computeChange15m,
  fetchYahoo1m,
  fetchVixSnapshot,
};
