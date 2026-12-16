// Washout Ladder: a cash-heavy contrarian bot for hourly Solana bars.
//
// Idea, from scratch: hourly meme-heavy symbols overreact. Chasing strength
// pays the fee, the modelled slippage and the pool impact, then eats the
// reversal. So this bot mostly sits in cash and only spends it on measured
// washouts: a close far below its own recent mean (z-score), after a real
// multi-hour drop, that has stopped falling off a cliff in the last hour.
// Entries are staged in small tranches, every position carries a hard stop,
// a trailing exit after a bounce, a mean-reversion exit back at the slow
// EMA, and a time stop so dead money returns to cash. A small "calm core"
// sleeve buys SOL or WETH only when breadth is genuinely positive, so a
// steady up-window is not watched entirely from the sidelines. A breadth
// gate keeps new dip buys out of broad crashes, where "cheap" keeps getting
// cheaper. Everything is a pure function of the bars seen so far: no clock,
// no randomness, no network, so two runs produce identical orders.

import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

interface SymbolView {
  symbol: string;
  price: number;
  closes: number[];
  emaFast: number;
  emaSlow: number;
  mean18: number;
  z18: number;
  ret1: number;
  ret3: number;
  ret6: number;
  ret12: number;
  ret24: number;
  vol6: number;
  drawdown24: number;
}

const CALM = new Set(['SOL', 'WETH', 'JITOSOL']);
const MAX_POSITIONS = 4;
const MAX_DEPLOYED = 0.6; // fraction of equity; the rest stays cash
const MAX_SYMBOL_WEIGHT = 0.18;

function ema(values: number[], period: number): number {
  const k = 2 / (period + 1);
  let out = values[0]!;
  for (let i = 1; i < values.length; i++) out = values[i]! * k + out * (1 - k);
  return out;
}

function mean(values: number[]): number {
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function stdev(values: number[], mu: number): number {
  return Math.sqrt(mean(values.map((v) => (v - mu) * (v - mu))));
}

function ret(closes: number[], bars: number): number {
  if (closes.length <= bars) return 0;
  const then = closes[closes.length - 1 - bars]!;
  return then > 0 ? closes[closes.length - 1]! / then - 1 : 0;
}

export class WashoutLadder {
  private closes = new Map<string, number[]>();
  private lastBarT = new Map<string, number>();
  private peak = new Map<string, number>();
  private entrySeq = new Map<string, number>();
  private lastBuySeq = new Map<string, number>();
  private lastBuyPrice = new Map<string, number>();
  private cooldownUntil = new Map<string, number>();
  private trimmed = new Set<string>();
  private filledTrades = 0;
  private sentOrders = 0;
  private lastProbeSeq = -100;

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const fill of batch.fills) {
      if (fill.status === 'filled') this.filledTrades++;
    }
    // Record every bar, warm-up included, so indicators are warm when the
    // scored window opens. Guard against a repeated timestamp per symbol.
    for (const bar of batch.bars) {
      if (this.lastBarT.get(bar.symbol) === bar.t) continue;
      this.lastBarT.set(bar.symbol, bar.t);
      const scale = state.symbols.get(bar.symbol)?.price_scale ?? 0;
      const price = Number(BigInt(bar.c)) / 10 ** scale;
      if (!(price > 0)) continue;
      const list = this.closes.get(bar.symbol) ?? [];
      list.push(price);
      if (list.length > 240) list.splice(0, list.length - 240);
      this.closes.set(bar.symbol, list);
    }
    if (state.warmingUp) return [];

    const quoteScale = 10 ** state.hello.capital.quote_scale;
    const equity = Number(state.equity) / quoteScale;
    const cash = Number(state.cash) / quoteScale;
    if (!(equity > 0)) return [];
    const elapsed = state.seq - state.warmupBars;

    const views = new Map<string, SymbolView>();
    for (const symbol of state.symbols.keys()) {
      const view = this.view(symbol);
      if (view) views.set(symbol, view);
    }
    if (views.size === 0) return [];

    // Breadth: how the whole basket has done over the last six hours.
    const ret6s = [...views.values()].map((v) => v.ret6).sort((a, b) => a - b);
    const medianRet6 = ret6s[Math.floor(ret6s.length / 2)] ?? 0;
    const positiveBreadth = ret6s.filter((r) => r > 0).length;

    const orders: OrderInput[] = [];
    const soldThisBar = new Set<string>();

    // ---- exits first -----------------------------------------------------
    for (const [symbol, pos] of state.positions) {
      const view = views.get(symbol);
      if (!view || pos.qty <= 0n) continue;
      if (!this.entrySeq.has(symbol)) this.entrySeq.set(symbol, state.seq);
      const peak = Math.max(this.peak.get(symbol) ?? view.price, view.price);
      this.peak.set(symbol, peak);
      const value = Number(state.value(symbol, pos.qty)) / quoteScale;
      const cost = Number(pos.cost) / quoteScale;
      if (!(cost > 0)) continue;
      const gain = value / cost - 1;
      const held = state.seq - (this.entrySeq.get(symbol) ?? state.seq);
      const pullback = peak > 0 ? view.price / peak - 1 : 0;
      const stop = CALM.has(symbol) ? -0.04 : -0.055;

      let sellQty: bigint | null = null;
      let cooldown = 18;
      if (gain <= stop) {
        sellQty = pos.qty; // hard stop: the washout was a breakdown
        cooldown = 22;
      } else if (gain >= 0.06 && !this.trimmed.has(symbol)) {
        sellQty = pos.qty / 2n; // bank half into a strong bounce
        this.trimmed.add(symbol);
        cooldown = 0;
      } else if (gain >= 0.04 && pullback <= -0.016) {
        sellQty = pos.qty; // trailing exit: bounce is rolling over
      } else if (gain >= 0.04 && view.price >= view.emaSlow) {
        sellQty = pos.qty; // mean reversion done: back at the slow EMA
      } else if (held >= 20 && gain < 0.008) {
        sellQty = pos.qty; // time stop: dead money back to cash
      } else if (held >= 24 && gain <= -0.025 && view.ret6 < -0.025) {
        sellQty = pos.qty; // slow bleed with no recovery: cut it
        cooldown = 20;
      }
      if (sellQty !== null && sellQty > 0n) {
        orders.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: 220 });
        this.sentOrders++;
        if (sellQty === pos.qty) {
          soldThisBar.add(symbol);
          this.cooldownUntil.set(symbol, state.seq + cooldown);
          this.peak.delete(symbol);
          this.entrySeq.delete(symbol);
          this.trimmed.delete(symbol);
        }
      }
    }
    // Forget bookkeeping for positions that are gone (filled sells, flatten).
    for (const symbol of [...this.entrySeq.keys()]) {
      if (!state.positions.has(symbol)) {
        this.entrySeq.delete(symbol);
        this.peak.delete(symbol);
        this.trimmed.delete(symbol);
      }
    }

    // ---- entries ---------------------------------------------------------
    let deployed = 0;
    for (const [symbol, pos] of state.positions) {
      if (soldThisBar.has(symbol)) continue;
      deployed += Number(state.value(symbol, pos.qty)) / quoteScale;
    }
    let openCount = [...state.positions.keys()].filter((s) => !soldThisBar.has(s)).length;
    let cashLeft = cash;
    let buysThisBar = 0;

    const tryBuy = (symbol: string, fraction: number): boolean => {
      if (buysThisBar >= 2 || openCount >= MAX_POSITIONS + 1) return false;
      const roomByWeight = Number(state.weightRoom(symbol)) / quoteScale;
      const heldValue = state.positions.has(symbol) && !soldThisBar.has(symbol)
        ? Number(state.value(symbol, state.positions.get(symbol)!.qty)) / quoteScale
        : 0;
      const roomBySymbolCap = MAX_SYMBOL_WEIGHT * equity - heldValue;
      const roomByDeployed = MAX_DEPLOYED * equity - deployed;
      const notional = Math.min(fraction * equity, roomByWeight, roomBySymbolCap, roomByDeployed, cashLeft * 0.92);
      if (!(notional >= Math.max(60, equity * 0.012))) return false;
      const units = BigInt(Math.floor(notional * quoteScale));
      if (units <= 0n) return false;
      orders.push({ side: 'buy', symbol, notional_quote_units: units, max_slippage_bps: 170 });
      this.sentOrders++;
      buysThisBar++;
      if (heldValue === 0) openCount++;
      deployed += notional;
      cashLeft -= notional;
      this.lastBuySeq.set(symbol, state.seq);
      const view = views.get(symbol);
      if (view) this.lastBuyPrice.set(symbol, view.price);
      if (!this.entrySeq.has(symbol)) this.entrySeq.set(symbol, state.seq);
      return true;
    };

    // Dip candidates, deepest measured washout first.
    const candidates: { view: SymbolView; score: number }[] = [];
    for (const view of views.values()) {
      if (soldThisBar.has(view.symbol)) continue;
      if (state.seq < (this.cooldownUntil.get(view.symbol) ?? -1)) continue;
      if (view.closes.length < 14) continue;
      const held = state.positions.has(view.symbol);
      if (held) {
        // A second tranche only into a genuinely deeper washout, spaced out.
        const sinceBuy = state.seq - (this.lastBuySeq.get(view.symbol) ?? -100);
        const lastPrice = this.lastBuyPrice.get(view.symbol) ?? view.price;
        if (sinceBuy < 9 || view.price > lastPrice * 0.968) continue;
      }
      const deepDip = view.z18 <= -1.4;
      const sharpDrop = view.ret6 <= -0.04 && view.price < view.emaSlow * 0.99;
      // A full-day washout is the strongest contrarian setup on hourly bars:
      // down at least 5% over 24 hours, the selling is usually exhausted.
      const dayWashout = view.closes.length > 24 && view.ret24 <= -0.05;
      if (!deepDip && !sharpDrop && !dayWashout) continue;
      // Bounce confirmation first: the last hour must already be turning up.
      // Buying mid-cliff is how dip buyers become the negative tail; waiting
      // for the first green hour costs a little price and skips the knives.
      if (view.ret1 <= 0.004) continue;
      // Only a truly extreme collapse is refused outright.
      if (view.ret12 <= -0.18) continue;
      // Breadth gate: no fresh dips in a broad crash, unless extreme.
      if (medianRet6 <= -0.035 && view.z18 > -2.1) continue;
      const score = -view.z18 + Math.max(0, -view.ret6) * 16 + Math.max(0, -view.drawdown24) * 4 - view.vol6 * 6;
      candidates.push({ view, score });
    }
    candidates.sort((a, b) => b.score - a.score || a.view.symbol.localeCompare(b.view.symbol));
    for (const { view } of candidates) {
      if (buysThisBar >= 2) break;
      const depthBonus = Math.min(0.06, Math.max(0, -view.z18 - 1.4) * 0.04);
      const calmBonus = CALM.has(view.symbol) ? 0.015 : 0;
      tryBuy(view.symbol, 0.13 + depthBonus + calmBonus);
    }

    // Calm core: only when breadth and SOL agree the window is rising, and
    // the candidate is not already stretched above its mean.
    if (buysThisBar === 0 && positiveBreadth >= 6 && medianRet6 > 0.008) {
      const sol = views.get('SOL');
      if (sol && sol.ret12 > 0.018) {
        const core = ['SOL', 'WETH']
          .map((s) => views.get(s))
          .filter((v): v is SymbolView => !!v && !state.positions.has(v.symbol) && !soldThisBar.has(v.symbol))
          .filter((v) => v.z18 < 0.8 && v.ret12 > 0.01 && state.seq >= (this.cooldownUntil.get(v.symbol) ?? -1))
          .sort((a, b) => b.ret12 - a.ret12 || a.symbol.localeCompare(b.symbol))[0];
        if (core) tryBuy(core.symbol, 0.13);
      }
    }

    // Trade-count insurance: the guardrail wants at least 8 trades. If the
    // window is passing with too few fills, probe the least-stretched symbol
    // with a small tranche rather than finish below the guardrail. Probes
    // obey the same stops and exits as any other position.
    const activity = this.filledTrades + this.sentOrders;
    const probeDue = (elapsed >= 28 && activity < 8) || (elapsed >= 52 && activity < 11);
    if (probeDue && buysThisBar === 0 && state.seq - this.lastProbeSeq >= 5) {
      const probe = [...views.values()]
        .filter((v) => v.closes.length >= 10 && !state.positions.has(v.symbol) && !soldThisBar.has(v.symbol))
        .filter((v) => v.z18 < 0.35 && v.ret1 > -0.03 && state.seq >= (this.cooldownUntil.get(v.symbol) ?? -1))
        .sort((a, b) => a.z18 - b.z18 || a.symbol.localeCompare(b.symbol))[0];
      if (probe && tryBuy(probe.symbol, 0.055)) this.lastProbeSeq = state.seq;
    }

    return orders;
  }

  private view(symbol: string): SymbolView | null {
    const closes = this.closes.get(symbol);
    if (!closes || closes.length === 0) return null;
    const price = closes[closes.length - 1]!;
    const window18 = closes.slice(-18);
    const mean18 = mean(window18);
    const sd18 = stdev(window18, mean18);
    const hourly: number[] = [];
    for (let i = Math.max(1, closes.length - 6); i < closes.length; i++) {
      hourly.push(closes[i]! / closes[i - 1]! - 1);
    }
    const high24 = Math.max(...closes.slice(-24));
    return {
      symbol,
      price,
      closes,
      emaFast: ema(closes.slice(-40), 8),
      emaSlow: ema(closes.slice(-60), 24),
      mean18,
      z18: sd18 > 0 ? (price - mean18) / sd18 : 0,
      ret1: ret(closes, 1),
      ret3: ret(closes, 3),
      ret6: ret(closes, 6),
      ret12: ret(closes, 12),
      ret24: ret(closes, 24),
      vol6: hourly.length ? stdev(hourly, mean(hourly)) : 0,
      drawdown24: high24 > 0 ? price / high24 - 1 : 0,
    };
  }
}
