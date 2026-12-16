// Washout Rotation II — cash-default dip buying with trailing exits, plus a melt-up
// regime switch. The final window is 72 forward hourly bars that do not exist yet, so
// nothing here memorises the dev window: parameters sit at the centre of broad plateaus
// measured on cold-start 72h slices of dev and on a return-mirrored (melt-up) twin.
//
// Dip mode (default): stay in cash until a symbol washes out — down >=5% over 24h or
// 12h, >=1.2% over 6h, or >=8% below its 24h high with fresh 6h weakness — scored in
// volatility units so quiet majors and wild memes compete fairly. A deep basket crash
// demands a stronger washout score. At most 3 positions of ~24% of equity each.
// Exits are mechanical: +4.5% take-profit, a trailing stop armed at +2% that exits on a
// 0.55% pullback from the peak, a -6% hard stop, a 10-bar time stop, and a stall exit
// (6 bars held and still below -0.5%). Three-bar cooldown after an exit.
//
// Melt-up mode: if the median symbol is up >=3% since the window opened and the basket
// is not rolling over, dip-buying would sit in cash and lose to buy-and-hold, so the bot
// instead owns relative strength (12h return >= -1%, within 2.5% of its 24h high) with
// no take-profit/time/stall exit — only a wide trail (armed +3%, exits -2% off peak)
// and the hard stop. Late in the window, if fewer than 10 trades have filled, dip
// thresholds loosen so the 8-trade guardrail is met even in a quiet tape.
//
// Orders decided on bar k fill at bar k+1's open (harness latency); max slippage is set
// wide (300 bps) because entries are hourly and a missed fill costs more than the
// modelled 5 bps + impact. Fully deterministic: no clock, no randomness, no network.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const P = {
  maxPos: 3, size: 0.24, cooldown: 3,
  dip24: 0.05, dip12: 0.05, dip6: 0.012, dd24: 0.08,
  basketCrash: -0.035, crashScore: 1.1,
  tp: 0.045, trailArm: 0.02, trail: 0.0055, stop: 0.06,
  timestop: 10, stallH: 6, stallGain: -0.005,
  regimeSince: 0.03, trendTrailArm: 0.03, trendTrail: 0.02,
  urgentAt: 48, urgent2At: 56, urgentTrades: 10, urgentLoosen: 0.04, urgent2Loosen: 0.09,
};
const QUAL: Record<string, number> = {
  SOL: 1.15, WETH: 1.1, JITOSOL: 1.05, RAY: 1.0, WIF: 0.95, POPCAT: 0.9, FARTCOIN: 0.9,
};
const MAX_SLIPPAGE_BPS = 300;

interface Held { entryPx: number; entrySeq: number; peak: number; kind: 'dip' | 'trend' }

const hist = new Map<string, number[]>();
const held = new Map<string, Held>();
const pendingKind = new Map<string, 'dip' | 'trend'>();
const lastExit = new Map<string, number>();
let trades = 0;
let startSeq = -1;

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : 0;
}
function ret(h: number[], k: number): number | null {
  return h.length > k ? h[h.length - 1] / h[h.length - 1 - k] - 1 : null;
}
function vol(h: number[]): number {
  const rr: number[] = [];
  for (let j = Math.max(1, h.length - 24); j < h.length; j++) rr.push(h[j] / h[j - 1] - 1);
  if (rr.length <= 3) return 0.008;
  const m = rr.reduce((a, b) => a + b, 0) / rr.length;
  const sd = Math.sqrt(rr.reduce((a, b) => a + (b - m) * (b - m), 0) / rr.length);
  return Math.max(sd, 0.002);
}

await runBars({
  onBatch(state, batch) {
    const symbols = state.hello.symbols;
    const scale = new Map(symbols.map((s) => [s.symbol, 10 ** s.price_scale]));
    if (startSeq < 0 && !state.warmingUp) startSeq = state.seq;
    const seq = startSeq < 0 ? 0 : state.seq - startSeq;

    // Fold fills: count trades, register entries with their intended kind.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      trades++;
      if (f.side === 'buy') {
        const px = Number(BigInt(f.price)) / (scale.get(f.symbol) ?? 1);
        held.set(f.symbol, {
          entryPx: px, entrySeq: seq, peak: px,
          kind: pendingKind.get(f.symbol) ?? 'dip',
        });
        pendingKind.delete(f.symbol);
      } else {
        held.delete(f.symbol);
        lastExit.set(f.symbol, seq);
      }
    }
    // Record closes (also during warm-up, so history is ready when trading opens).
    for (const s of symbols) {
      const c = state.close(s.symbol);
      if (c === null) continue;
      const h = hist.get(s.symbol) ?? [];
      h.push(Number(c) / (scale.get(s.symbol) ?? 1));
      hist.set(s.symbol, h);
    }
    if (state.warmingUp) return [];

    const avail = seq + 1;
    const basket12 = median(symbols.map((s) => ret(hist.get(s.symbol) ?? [], 12)).filter((x): x is number => x !== null));
    const b24 = symbols.map((s) => ret(hist.get(s.symbol) ?? [], 24)).filter((x): x is number => x !== null);
    const basket24 = b24.length ? median(b24) : basket12 * 1.4;
    const sinceStart = median(symbols
      .map((s) => hist.get(s.symbol) ?? [])
      .filter((h) => h.length > 0)
      .map((h) => h[h.length - 1] / h[0] - 1));

    const orders: OrderInput[] = [];
    // Exits first: sells never fund same-bar buys, so room is computed net of exits.
    const selling = new Set<string>();
    for (const [sym, e] of held) {
      const h = hist.get(sym) ?? [];
      if (!h.length || !state.positions.has(sym)) continue;
      const px = h[h.length - 1];
      e.peak = Math.max(e.peak, px);
      const gain = px / e.entryPx - 1;
      const heldBars = seq - e.entrySeq;
      const trend = e.kind === 'trend';
      const arm = trend ? P.trendTrailArm : P.trailArm;
      const trail = trend ? P.trendTrail : P.trail;
      let exit = false;
      if (!trend && gain >= P.tp) exit = true;
      else if (e.peak / e.entryPx - 1 >= arm && px / e.peak - 1 <= -trail) exit = true;
      else if (gain <= -P.stop) exit = true;
      else if (!trend && heldBars >= P.timestop) exit = true;
      else if (!trend && heldBars >= P.stallH && gain < P.stallGain) exit = true;
      if (exit) {
        orders.push({ side: 'sell', symbol: sym, qty: state.positions.get(sym)!.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        selling.add(sym);
      }
    }

    const room = P.maxPos - (held.size - selling.size);
    const cash = Number(state.cash) / 1e6;
    const equity = Number(state.equity) / 1e6;
    if (room <= 0 || cash <= 500 || avail < 4) return orders;

    let loosen = 0;
    const projected = trades + orders.length;
    if (seq >= P.urgentAt && projected < P.urgentTrades) loosen = P.urgentLoosen;
    if (seq >= P.urgent2At && projected < P.urgentTrades) loosen = P.urgent2Loosen;

    const cands: { score: number; sym: string; kind: 'dip' | 'trend' }[] = [];
    for (const s of symbols) {
      const sym = s.symbol;
      if (held.has(sym) || seq - (lastExit.get(sym) ?? -99) < P.cooldown) continue;
      const h = hist.get(sym) ?? [];
      if (h.length < 4) continue;
      const r6 = ret(h, 6), r12 = ret(h, 12), r24 = ret(h, 24);
      const dd = h[h.length - 1] / Math.max(...h.slice(-24)) - 1;
      const v = vol(h);
      let score = 0, trig = false, kind: 'dip' | 'trend' = 'dip';
      if (r24 !== null && r24 <= -P.dip24 + loosen) { trig = true; score = Math.max(score, -r24 / (v * 4.899)); }
      if (r12 !== null && r12 <= -P.dip12 + loosen * 0.8) { trig = true; score = Math.max(score, -r12 / (v * 3.464)); }
      if (r6 !== null && r6 <= -P.dip6 + loosen * 0.6) { trig = true; score = Math.max(score, -r6 / (v * 2.449)); }
      if (avail > 12 && dd <= -P.dd24 + loosen && r6 !== null && r6 <= -P.dip6 * 0.5) {
        trig = true; score = Math.max(score, -dd / (v * 4.899));
      }
      if (!trig && avail >= 13 && sinceStart >= P.regimeSince && basket12 >= -0.01
          && r12 !== null && r12 >= -0.01 && dd >= -0.025) {
        trig = true; kind = 'trend'; score = 1.5 + (r12 / (v * 3.464)) * 0.3;
      }
      if (!trig) continue;
      if (kind === 'dip' && basket24 < P.basketCrash && score < P.crashScore) continue;
      cands.push({ score: score * (QUAL[sym] ?? 1), sym, kind });
    }
    cands.sort((a, b) => b.score - a.score || (a.sym < b.sym ? -1 : 1));

    let committed = 0;
    for (const c of cands.slice(0, room)) {
      const amt = Math.min(P.size * equity, (cash - committed) * 0.98, 0.245 * equity);
      if (amt < 200) continue;
      committed += amt;
      pendingKind.set(c.sym, c.kind);
      orders.push({
        side: 'buy', symbol: c.sym,
        notional_quote_units: BigInt(Math.floor(amt * 1e6)),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }
    return orders;
  },
});
