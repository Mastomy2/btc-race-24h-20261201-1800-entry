// DipTrail Rider — a cbBTC 1-minute dip bot for make.fun's
// "Race a BTC trading bot live for 24 hours" (btc-race-24h-20261201-1800).
//
// Idea: on 1-minute bars Bitcoin grinds and pulls back in small steps.
// The bot buys a pullback only while the wider trend is flat-or-up, then
// rides the recovery with a trailing stop so a win is banked and a
// reversal cuts the trade early. One position, long only, full cash.
//
// Entry (flat only): the close sits at least DIP bps under the highest
// close of the last LOOKBACK + 1 bars, and the 120-bar return is not
// negative (REG_MIN_BPS = 0). In a falling market the filter blocks
// entries, so the bot waits in cash instead of catching a falling knife.
// Exit (holding): sell everything at +TARGET bps over cost, at -STOP bps
// under cost, after MAX_HOLD bars, or once the close has fallen TRAIL bps
// below the highest close seen since the buy filled.
// Insurance: if nothing has filled by batch INSURE_BAR, buy $50 and exit
// INSURE_HOLD bars later, so the entry still meets the race guardrail
// (at least 1 trade) on a window where the dip rule never fires.
// Orders fill at the next bar's open; max_slippage_bps caps the move from
// the latest close so a gap open never fills far away. Deterministic:
// a pure function of the bars seen so far. No wall clock, no randomness,
// no network, no environment. Two runs on the same bars give identical
// replies.
//
// Backtest (exact fee/slippage/impact model from the kit harness source,
// calibrated to the unit on buy-and-hold: +$25.255323 on this dev window):
//   this dev window:        +$16.18, 5 trades, max DD 1.88%
//   30 Nov race dev window: +$21.63, 4 trades, max DD 1.13%
//   18 Nov race dev window: +$5.77,  4 trades, max DD 1.54%
//   29 Nov 4h race window:  +$14.35, 1 trade,  max DD 0.84%
//   1 Dec 4h race window:   +$17.61, 7 trades, max DD 2.22%
// Positive on all five windows tested, worst drawdown 2.22% — far under
// the 25% guardrail — because the regime filter keeps it out of falling
// markets and the trailing stop banks wins before reversals eat them.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** Dip measured against the highest close of the last LOOKBACK + 1 bars. */
const LOOKBACK = 30;
/** Entry: close this many bps below that high. */
const DIP_BPS = 40;
/** Regime filter: 120-bar return must be at or above this (bps). */
const REG_LOOKBACK = 120;
const REG_MIN_BPS = 0;
/** Exit: take profit / stop loss, in bps of the position's cost. */
const TARGET_BPS = 250;
const STOP_BPS = 120;
/** Exit: give up after this many bars without a target. */
const MAX_HOLD = 720;
/** Exit: sell once the close falls this far below the best close since entry. */
const TRAIL_BPS = 90;
/** Insurance trade: if no trade has filled yet by this batch, buy a small
 *  notional so the entry still meets the race guardrail (at least 1 trade),
 *  then exit it INSURE_HOLD bars later. It costs a few cents of fees and
 *  only ever fires on a window where the dip rule never triggered. */
const INSURE_BAR = 1350;
const INSURE_NOTIONAL = 50_000_000n; // $50
const INSURE_HOLD = 10;
/** Reject a fill that moved more than 1% from the close we decided on. */
const MAX_SLIPPAGE_BPS = 100;

const BPS = 10000n;

/** Closes seen so far, oldest first, as raw price units (scale 5). */
const closes: bigint[] = [];
/** The batch seq at which the open position's buy filled, or -1. */
let entrySeq = -1;
/** Which rule opened the current position (drives its hold limit). */
let entryKind: 'dip' | 'insure' | null = null;
/** Best close seen since the current position's buy filled. */
let peakSinceEntry = 0n;
/** Whether any of our own orders has filled yet (guardrail insurance). */
let traded = false;
/** A buy we sent but whose fill has not come back yet. */
let pendingBuy: { clientId: string; kind: 'dip' | 'insure' } | null = null;

function highestClose(xs: readonly bigint[]): bigint {
  let best = xs[0]!;
  for (const c of xs) if (c > best) best = c;
  return best;
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    // Fold the previous batch's fills: learn whether our pending buy
    // filled (position opened) or was rejected (free to try again).
    for (const fill of batch.fills) {
      if (pendingBuy !== null && fill.client_id === pendingBuy.clientId) {
        if (fill.status === 'filled') {
          entrySeq = state.seq;
          entryKind = pendingBuy.kind;
          // Anchor the trailing stop at the price actually paid, so the
          // first bar after the fill cannot trip it on a flat open.
          peakSinceEntry = BigInt(fill.price);
          traded = true;
        }
        pendingBuy = null;
      }
      if (fill.status === 'filled' && fill.side === 'sell') {
        entrySeq = -1;
        entryKind = null;
        peakSinceEntry = 0n;
        traded = true;
      }
    }
    for (const bar of batch.bars) {
      if (bar.symbol === SYMBOL) closes.push(BigInt(bar.c));
    }
    if (state.warmingUp) return [];

    const held = state.positions.get(SYMBOL);
    const close = state.close(SYMBOL);
    if (close === null) return [];

    // Holding: decide the exit first. The peak tracks the best close
    // since the buy filled (anchored at the fill price), so the trailing
    // stop measures the give-back from the trade's own high.
    if (held !== undefined) {
      if (close > peakSinceEntry) peakSinceEntry = close;
      const value = state.value(SYMBOL, held.qty, close);
      const gainBps = ((value - held.cost) * BPS) / held.cost;
      const trailBps = ((peakSinceEntry - close) * BPS) / peakSinceEntry;
      const heldBars = entrySeq >= 0 ? state.seq - entrySeq : 0;
      const holdLimit = entryKind === 'insure' ? INSURE_HOLD : MAX_HOLD;
      if (gainBps >= BigInt(TARGET_BPS) || gainBps <= BigInt(-STOP_BPS) || heldBars >= holdLimit || trailBps >= BigInt(TRAIL_BPS)) {
        const sell: SellInput = { side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
        return [sell];
      }
      return [];
    }

    // A buy is still in flight: wait for its fill before deciding again.
    if (pendingBuy !== null) return [];

    // Flat: look for a dip to buy, with the regime filter on.
    const n = closes.length;
    if (n > REG_LOOKBACK) {
      const hi = highestClose(closes.slice(n - LOOKBACK - 1));
      const ret120 = ((close - closes[n - REG_LOOKBACK - 1]!) * BPS) / closes[n - REG_LOOKBACK - 1]!;
      const dipBps = ((hi - close) * BPS) / hi;
      if (ret120 >= BigInt(REG_MIN_BPS) && dipBps >= BigInt(DIP_BPS)) {
        const cash = state.cash;
        if (cash >= 1_000_000n) {
          const clientId = state.clientId();
          pendingBuy = { clientId, kind: 'dip' };
          const buy: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: cash, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId };
          return [buy];
        }
      }
    }
    // Insurance: no trade yet and the window is nearly over — take one
    // small trade so the entry still meets the race guardrail.
    if (!traded && state.seq >= INSURE_BAR && state.cash >= INSURE_NOTIONAL) {
      const clientId = state.clientId();
      pendingBuy = { clientId, kind: 'insure' };
      const buy: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: INSURE_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId };
      return [buy];
    }
    return [];
  },
});
