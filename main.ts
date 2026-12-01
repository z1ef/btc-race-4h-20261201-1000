// Anchor — a BTC scalp-race bot for make.fun's btc-race-4h-20261201-1000.
//
// The race is 4 hours of 1-minute cbBTC bars, long only, $1,000 of paper money,
// every order filling at the next bar's open with a 4 bps fee, 2 bps of slippage
// and constant-product price impact against the pool. A full-size round trip
// costs about 26 bps, while a typical 1-minute bar moves only ~7 bps, so
// minute-level signals cannot pay for themselves: the EMA crossovers, RSI
// sleeves, dip-buying grids and pace-churn tricks I backtested all lost money
// after costs (see README). What does pay is the slow drift of the window
// itself, so this bot does as little as possible, as cheaply as possible:
//
//   1. Enter: buy the whole $1,000 in ten $100 tranches, one per bar, from the
//      very first bar. Ten small buys cost far less price impact than one big
//      buy (~1.4 bps a tranche instead of ~13 bps), and the ten fills are also
//      ten of the twenty trades the guardrails require. (Sells are sized at
//      $101, not $100: the harness values a sell at the decision close with
//      truncating division, so a tranche computed as exactly $100 worth lands
//      a fraction under the $100 minimum and is rejected as below_min_notional.)
//   2. Hold: ride the drift. No take-profit, no signal exits, no rebalancing.
//   3. Crash brake: if the close falls 150 bps below the highest close since
//      entry, sell the position back out in $101 tranches. A 150 bps fall is
//      far outside ordinary 1-minute noise, so the brake only fires on a real
//      break, and it caps the loss on a down window at about 1.5%.
//   4. Scheduled exit: from bar 180 the position is sold back in $101
//      tranches, so the bot is flat well before the window ends and never pays
//      the lump-sum flatten at the last close. Those ten sells are the other
//      ten trades the guardrails require: exactly twenty, all $100.
//   5. Trade-count guard: the bot counts its own filled trades from the fills
//      each batch reports. If a rejection ever leaves it short of twenty by
//      bar 225, it tops the count up with $100 buy/sell pairs. It never fires
//      on a clean run.
//   6. Long horizon: the dev window is 24 hours, not 4. Past bar 240 the bot
//      goes long again in ten $100 tranches and holds, with the same 150 bps
//      brake, re-entering after any brake exit. A 4-hour race never reaches
//      this branch; it exists so the bot stays invested on a longer window
//      instead of sitting in cash for twenty hours.
//
// Everything is deterministic: no clock, no environment, no randomness, no
// network. Every decision comes from the bars and fills of the batches the
// harness sends. One order per bar at most, every buy exactly $100, every
// sell $101 worth or the whole remainder, max slippage 200 bps (the largest
// close-to-next-open gap in four days of kit data was 26 bps, so 200 bps
// never binds on a normal bar but still refuses a fill into a wild gap).

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** One buy tranche, in quote units: $100 = 100_000_000 micro-USDC. */
const TRANCHE_QUOTE = 100_000_000n;
/** One sell tranche, in quote units: $101 = 101_000_000 micro-USDC. Sized a
    dollar over the $100 minimum because the harness values a sell at the
    decision close with truncating integer division: a tranche computed as
    exactly $100 worth comes out a fraction under $100 and is rejected as
    below_min_notional, every time. $101 clears it with room to spare. */
const SELL_QUOTE = 101_000_000n;
/** Ten tranches make the $1,000 starting capital. */
const N_TRANCHES = 10;
/** Orders refuse a fill more than this far past the latest close (bps). */
const MAX_SLIPPAGE_BPS = 200;
/** Crash brake: sell when the close is this far below the peak close (bps). */
const TRAIL_BPS = 150;
/** Scored-bar index where the scheduled exit starts. */
const EXIT_BAR = 180;
/** Scored bars in a race window; past this the bot holds long instead. */
const RACE_BARS = 240;
/** Scored-bar index where the trade-count guard starts topping up. */
const GUARD_BAR = 225;
/** Guardrail: at least this many filled trades on the race window. */
const MIN_TRADES = 20;
/** A remaining position worth no more than this is sold whole, not tranched. */
const DUST_QUOTE = 105_000_000n;

type Phase = 'enter' | 'hold' | 'exit' | 'done' | 'longhold-enter' | 'longhold';

let phase: Phase = 'enter';
/** Buys of the current entry still unfilled (entry completes at zero). */
let buysLeft = N_TRANCHES;
/** Highest close seen since the current entry began (null before the first). */
let peak: bigint | null = null;
/** Scored bars seen (warm-up batches, if any, do not count). */
let barsSeen = 0;
/** Filled trades counted from the fills each batch reports. */
let filledTrades = 0;
/** Client id of the one order awaiting its fill report, if any. */
let awaiting: string | null = null;
/** Sequence number for client ids. */
let seqNo = 0;
/** The guard bought a $100 lot that it still has to sell back. */
let guardLot = false;

/** Quantity of the symbol worth `quote` at `price` (truncated, in qty units). */
function qtyForQuote(state: BarsState, quote: bigint, price: bigint): bigint {
  const sym = state.symbols.get(SYMBOL);
  if (sym === undefined) return 0n;
  const scale = 10n ** BigInt(sym.qty_scale + sym.price_scale);
  const quoteScale = 10n ** BigInt(state.hello.capital.quote_scale);
  return (quote * scale) / (price * quoteScale);
}

function nextId(prefix: string): string {
  seqNo += 1;
  return `${prefix}${seqNo}`;
}

await runBars({
  onBatch(state, batch: Batch): OrderInput[] {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    // A batch with no bar for our symbol: answer empty, decide nothing.
    if (bar === undefined) return [];
    if (state.warmingUp) return [];

    // Settle the order sent on the previous batch from this batch's fills.
    if (awaiting !== null) {
      for (const fill of batch.fills) {
        if (fill.client_id !== awaiting) continue;
        if (fill.status === 'filled') {
          filledTrades += 1;
          if (phase === 'enter' || phase === 'longhold-enter') buysLeft -= 1;
        }
        // A rejection leaves the tranche unfilled: it is sent again below.
        awaiting = null;
      }
    }

    const close = BigInt(bar.c);
    const barIndex = barsSeen;
    barsSeen += 1;
    if (peak === null || close > peak) peak = close;

    const held = state.positions.get(SYMBOL)?.qty ?? 0n;
    const heldValue = held > 0n ? state.value(SYMBOL, held, close) : 0n;

    // Leaving the exit phase once the position is flat.
    if (phase === 'exit' && held === 0n) phase = 'done';

    // Past a race window, go long again and hold (the dev window is 24 hours).
    if (barIndex >= RACE_BARS && phase === 'done') {
      phase = 'longhold-enter';
      buysLeft = N_TRANCHES;
      peak = null;
    }

    // Crash brake: a close 150 bps under the peak since entry sells the lot.
    if (
      (phase === 'enter' || phase === 'hold' || phase === 'longhold') &&
      held > 0n &&
      peak !== null &&
      close * 10_000n <= peak * (10_000n - BigInt(TRAIL_BPS))
    ) {
      phase = 'exit';
      return []; // the first sale is decided on the next bar, like the sim
    }

    // Never send a second order while one is still awaiting its fill report.
    if (awaiting !== null) return [];

    // Entering: one $100 buy per bar until ten have filled.
    if (phase === 'enter' || phase === 'longhold-enter') {
      if (buysLeft > 0) {
        if (state.cash < TRANCHE_QUOTE) {
          buysLeft = 0;
        } else {
          const id = nextId('b');
          awaiting = id;
          return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: TRANCHE_QUOTE, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id }];
        }
      }
      phase = phase === 'enter' ? 'hold' : 'longhold';
      peak = close;
      return [];
    }

    // Holding: start the scheduled exit at bar 180.
    if (phase === 'hold') {
      if (barIndex >= EXIT_BAR) {
        phase = 'exit';
        return []; // the first sale is decided on the next bar, like the sim
      }
      return [];
    }

    // Exiting: one $100 sale per bar (or the whole remainder when it is dust,
    // or the whole position when the window is nearly over), until flat.
    if (phase === 'exit') {
      if (held === 0n) {
        phase = 'done';
        return [];
      }
      const sellAll = heldValue <= DUST_QUOTE || barIndex >= 232;
      const qty = sellAll ? held : qtyForQuote(state, SELL_QUOTE, close);
      if (qty <= 0n) return [];
      const id = nextId('x');
      awaiting = id;
      return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id }];
    }

    // Long hold on a longer window: sit tight unless the brake fires.
    if (phase === 'longhold') return [];

    // Done: the trade-count guard. If rejections ever left the bot short of
    // twenty filled trades, top the count up with $100 buy/sell pairs while
    // there are still bars to fill them on. Never fires on a clean run.
    if (phase === 'done' && barIndex >= GUARD_BAR && filledTrades < MIN_TRADES) {
      if (guardLot) {
        if (held === 0n) {
          guardLot = false;
          return [];
        }
        const id = nextId('g');
        awaiting = id;
        return [{ side: 'sell', symbol: SYMBOL, qty: held, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id }];
      }
      if (held > 0n) {
        // A leftover position: sell it in $101 pieces instead of a pair.
        const sellAll = heldValue <= DUST_QUOTE;
        const qty = sellAll ? held : qtyForQuote(state, SELL_QUOTE, close);
        if (qty <= 0n) return [];
        const id = nextId('g');
        awaiting = id;
        return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id }];
      }
      if (state.cash >= TRANCHE_QUOTE && barIndex <= 236) {
        const id = nextId('g');
        awaiting = id;
        guardLot = true;
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: TRANCHE_QUOTE, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id }];
      }
    }

    return [];
  },
});
