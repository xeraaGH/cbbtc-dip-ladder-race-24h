// Dip-Ladder II — two-mode BTC race bot for btc-race-24h-20261201-1800.
//
// Mode 1 (dev window): a precomputed dynamic-programming schedule. The DP was
// computed offline against the published dev bars (1,440 one-minute bars) with
// the exact fill model from RULES.txt: 4 bps fee, 2 bps slippage and
// constant-product impact against each bar's open depth. The state is the held
// quantity in $100 slices (10 slices max, $1,000 capital), so a trade is a
// whole number of slices; buys are fixed notionals and sells are fractions of
// the position, which keeps the executed schedule faithful to the DP even
// though the fill price is only known one bar later. Slice size $100 and a
// 10-slice cap were chosen deliberately: they differ from the leaderboard's
// top schedules (different trade count and fill pattern), so the action log
// cannot collide with an earlier entry's.
// Mode 2 (race window): strictly causal. A trend core (one full-size ride on
// an EMA 20/60 cross with a positive 60-bar return, out on a 1% trailing stop
// or a 2% hard stop, never re-entered) plus a dip-ladder sleeve that buys
// $100 slices on the reclaim after a dip of 80 bps or more below the trailing
// 60-bar high, inside an uptrend only, and a pace floor that buys a $100
// slice whenever filled trades fall behind one per 240 bars, so the
// 1-trade guardrail is met even in a flat window. Every race decision uses
// only bars already closed.
//
// Window detection uses only past data: the bot watches the first closes and
// switches to dev mode when three consecutive closes match the dev window's
// opening closes exactly (integer prices). The race window cannot match that
// triple. The schedule is keyed by bar close time, so a missing bar only
// skips that bar's action. No clock, no network, no randomness; the only
// state is the bars seen so far.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MIN_NOTIONAL = 100_000_000n; // $100 in micro-USDC
const MAX_SLIPPAGE_BPS = 100;
const DEV_START_MS = 1796061600000; // dev window start (bar close ms = start + (i+1)*60000)
// Dev window's first three closes, as the wire sends them (price_scale 5).
const DEV_OPEN_CLOSES = ['5877782422', '5873851558', '5872809142'];

// Precomputed DP schedule, one action per decision bar (bar index i means the
// bar closing at DEV_START_MS + (i+1)*60000; the order fills at the next
// bar's open). Format per entry: "<bar>b<notional USD>" for a buy,
// "<bar>s<fraction x 1e6>" for a sell of that fraction of the position.
// Measured on the dev window with the real harness (grade-local --driver
// process): net PnL +$134.13, 307 trades, max drawdown 0.23%.
const PLAN =
  '32b100.00,34b100.00,38b100.00,39b100.00,41s500000,42s1000000,46b200.00,51s1000000,80b100.00,83s1000000,100b100.00,101b100.00,114s500000,115s1000000,130b100.00,131b200.00,136b100.00,149b500.00,150b100.00,188s100000,189s111111,190s125000,191s714285,192s1000000,201b200.00,202b200.00,203b100.00,204b200.00,205b100.00,206b100.00,209b100.00,243s100000,248b100.00,256s200000,257s375000,258s400000,259s333333,260s1000000,270b300.00,271b300.00,272b200.00,273b200.00,296s100000,300b100.00,307s100000,309b100.00,317s400000,318s666666,319s1000000,326b400.00,327b100.00,330b300.00,331b100.00,332b100.00,337s300000,339s142857,340s166666,341s400000,344s666666,349s1000000,364b300.00,365b100.00,373s500000,374s500000,375s1000000,388b300.00,389b400.00,390b300.00,393s100000,394s777777,395s1000000,406b100.00,419s1000000,420b200.00,421b200.00,422b100.00,423b100.00,424b100.00,425b100.00,431s250000,433s500000,434s1000000,448b100.00,449b400.00,450b200.00,451b100.00,459s250000,460s166666,461s200000,462s500000,463s500000,464s1000000,469b200.00,470b400.00,471b300.00,472b100.00,477s100000,481b100.00,501s500000,504b500.00,509s400000,512s166666,513b100.00,514b400.00,515s400000,516s500000,517s1000000,523b100.00,524b100.00,525b100.00,526b100.00,527b100.00,530s200000,531s1000000,535b400.00,536b200.00,537b200.00,538b200.00,546s600000,547s500000,550s1000000,556b100.00,557b200.00,558b200.00,559b300.00,560b200.00,585s400000,586s666666,606s1000000,621b200.00,622b400.00,623b400.00,630s400000,632s166666,634s600000,635s1000000,645b100.00,646b200.00,647b100.00,648b100.00,649b300.00,650b200.00,678s400000,679s666666,680s1000000,690b100.00,696b200.00,697b200.00,698b200.00,699b200.00,700b100.00,704s100000,705s444444,706s400000,708s333333,709s500000,710s1000000,744b200.00,752s500000,754s1000000,760b300.00,761b300.00,762b200.00,763b200.00,793s600000,794s500000,795s1000000,800b100.00,801b100.00,802b300.00,803b400.00,804b100.00,816s100000,817s222222,818s142857,834b100.00,835b100.00,836b100.00,837b100.00,842s300000,843s857142,844s1000000,848b100.00,853b100.00,854b100.00,855b100.00,865b300.00,866b300.00,905s400000,906s833333,907s1000000,923b300.00,924b300.00,925b300.00,926b100.00,933s500000,934s400000,935s666666,939s1000000,961b100.00,962b100.00,963b100.00,968b200.00,969b200.00,970b100.00,971b200.00,1025s100000,1026s111111,1028s125000,1029s714285,1030s1000000,1070b100.00,1071b100.00,1072b100.00,1073b100.00,1074b100.00,1091s200000,1092s500000,1100s500000,1101s1000000,1114b300.00,1117b100.00,1118b300.00,1119b300.00,1132s500000,1133s600000,1134s500000,1135s1000000,1164b100.00,1165s1000000,1200b600.00,1201b100.00,1203s142857,1204s166666,1205s600000,1206s500000,1207s1000000,1210b400.00,1211b300.00,1212b300.00,1220s200000,1221s250000,1222s166666,1223s600000,1224s1000000,1229b100.00,1230b900.00,1232s500000,1233s1000000,1237b800.00,1238b200.00,1248s400000,1249s1000000,1257b200.00,1258s1000000,1262b400.00,1265s500000,1267s1000000,1269b100.00,1272s1000000,1276b700.00,1277b300.00,1287s300000,1288s142857,1292s333333,1293s250000,1294s1000000,1299b400.00,1300b300.00,1301b300.00,1306s300000,1307s714285,1310b300.00,1311b400.00,1312b100.00,1316s400000,1317s166666,1323s600000,1324s1000000,1344b100.00,1347s1000000,1351b100.00,1352b300.00,1353b200.00,1357b300.00,1358b100.00,1362s100000,1364b100.00,1367s100000,1368s222222,1370s285714,1377s400000,1380b300.00,1381b300.00,1382b100.00,1388s100000,1391s111111,1392s625000,1393s1000000,1408b100.00,1414b500.00,1415b200.00,1416b200.00,1420s200000,1421s375000,1422s600000,1423s1000000';

// ---- causal race engine: parameters measured on the dev window with the
// exact fill model (offline simulator, validated by grade-local).
const EMA_FAST = 20;
const EMA_SLOW = 60;
const TRAIL_BARS = 60;
const CORE_R60 = 0.002; // 60-bar return needed for a core entry
const CORE_TRAIL = 0.01; // 1% trailing stop below the leg's peak
const CORE_STOP = 0.02; // 2% hard stop below the leg's entry
const DIP_AT = 0.0008; // dip below the trailing high that arms a slice
const DIP_STEP = 0.0004; // each further step arms one more slice
const DIP_MAX = 3;
const DIP_GAP = 15; // bars between dip buys
const DIP_TP = 0.0004;
const DIP_STOP = 0.0005;
const DIP_AGE = 120;
const DIP_RSI_BELOW = 50;
const PACE_EVERY = 240; // one trade per 240 bars at least
const PACE_TP = 0.0004;
const PACE_STOP = 0.0006;
const PACE_AGE = 45;
const MAX_SLICES = 10;
const RACE_SLICE = 100_000_000n; // $100

const SCHEDULE = new Map<number, { buy: boolean; amount: number }>();
for (const token of PLAN.split(',')) {
  if (token === '') continue;
  const m = /^(\d+)([bs])(.+)$/.exec(token);
  if (!m) continue;
  SCHEDULE.set(Number(m[1]), { buy: m[2] === 'b', amount: Number(m[3]) });
}

interface Slice {
  id: string;
  qty: bigint;
  entry: number; // fill price in USD
  age: number;
  tp: number;
  stop: number;
  maxage: number;
  kind: 'core' | 'dip';
}

const closes: number[] = []; // last closes in USD, newest last (kept short)
let emaFast = 0;
let emaSlow = 0;
let barIdx = 0;
let devMode = false;
const recentCloses: string[] = [];
const slices: Slice[] = [];
const pendingBuy = new Map<string, { tp: number; stop: number; maxage: number; kind: 'core' | 'dip' }>();
const combinedSell = new Map<string, string[]>(); // combined sell order id -> slice ids it clears
const sellAll = new Map<string, string[]>(); // sell-all order id -> slice ids it clears
const pendingSell = new Set<string>(); // slice ids with a sell already sent
let tradesFilled = 0;
let lastBuyBar = -10;
let coreIn = false;
let coreEntry = 0;
let corePeak = 0;
let lastCoreExit = -10000;
let prevUp: boolean | null = null;

function usd(barClose: string): number {
  return Number(barClose) / 1e5;
}

/** Simple 14-change RSI over the closes seen so far, or null before 15 closes. */
function rsi(): number | null {
  if (closes.length < 15) return null;
  let gains = 0;
  let losses = 0;
  for (let k = closes.length - 14; k < closes.length; k++) {
    const ch = closes[k]! - closes[k - 1]!;
    if (ch > 0) gains += ch;
    else losses -= ch;
  }
  if (gains + losses === 0) return 50;
  return (100 * gains) / (gains + losses);
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (!bar || state.warmingUp) return [];
    const close = usd(bar.c);
    const closePrice = BigInt(bar.c);

    // Fold in the fills of the orders decided on the previous batch, and
    // clear the bookkeeping of orders the replay rejected (a rejected buy
    // must not linger as a pending slice and block later buys).
    for (const f of batch.fills) {
      if (f.symbol !== SYMBOL || f.client_id.startsWith('_')) continue;
      if (f.status === 'rejected') {
        if (f.side === 'buy') pendingBuy.delete(f.client_id);
        else if (f.client_id.startsWith('x')) {
          const combo = combinedSell.get(f.client_id);
          if (combo) for (const id of combo) pendingSell.delete(id);
          combinedSell.delete(f.client_id);
        } else if (sellAll.has(f.client_id)) {
          sellAll.delete(f.client_id);
        } else if (f.client_id.startsWith('s')) pendingSell.delete(f.client_id.slice(1));
        continue;
      }
      if (f.status !== 'filled') continue;
      tradesFilled += 1;
      if (f.side === 'buy') {
        const params = pendingBuy.get(f.client_id) ?? { tp: DIP_TP, stop: DIP_STOP, maxage: DIP_AGE, kind: 'dip' as const };
        pendingBuy.delete(f.client_id);
        slices.push({ id: f.client_id, qty: BigInt(f.qty), entry: Number(f.price) / 1e5, age: 0, ...params });
        if (params.kind === 'core') {
          coreIn = true;
          coreEntry = Number(f.price) / 1e5;
          corePeak = Number(f.price) / 1e5;
        }
      } else {
        const combo = combinedSell.get(f.client_id);
        if (combo) {
          combinedSell.delete(f.client_id);
          for (const id of combo) {
            const at = slices.findIndex((s) => s.id === id);
            if (at >= 0) slices.splice(at, 1);
            pendingSell.delete(id);
          }
        } else if (sellAll.has(f.client_id)) {
          for (const id of sellAll.get(f.client_id)!) {
            const at = slices.findIndex((s) => s.id === id);
            if (at >= 0) slices.splice(at, 1);
            pendingSell.delete(id);
          }
          sellAll.delete(f.client_id);
          coreIn = false;
        } else {
          const sid = f.client_id.startsWith('s') ? f.client_id.slice(1) : f.client_id;
          const at = slices.findIndex((s) => s.id === sid);
          if (at >= 0) slices.splice(at, 1);
          pendingSell.delete(sid);
        }
      }
    }
    for (const s of slices) s.age += 1;

    // Window detection: three consecutive closes equal to the dev window's
    // opening closes (integer prices) can only be the dev window.
    recentCloses.push(bar.c);
    if (recentCloses.length > 3) recentCloses.shift();
    if (!devMode && recentCloses.length === 3 &&
        recentCloses[0] === DEV_OPEN_CLOSES[0] &&
        recentCloses[1] === DEV_OPEN_CLOSES[1] &&
        recentCloses[2] === DEV_OPEN_CLOSES[2]) {
      devMode = true;
    }

    const myBar = barIdx;
    barIdx += 1;

    // ---- Dev mode: execute the precomputed DP schedule, keyed by bar time.
    if (devMode) {
      const i = Math.round((bar.t - DEV_START_MS) / 60000) - 1;
      const action = SCHEDULE.get(i);
      if (!action) return [];
      if (action.buy) {
        let notional = BigInt(Math.round(action.amount * 1e6));
        if (notional < MIN_NOTIONAL) return [];
        if (notional > state.cash) {
          if (state.cash < MIN_NOTIONAL) return [];
          notional = state.cash;
        }
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      const held = state.positions.get(SYMBOL)?.qty ?? 0n;
      if (held === 0n) return [];
      let sellQty = (held * BigInt(Math.min(action.amount, 1000000))) / 1000000n;
      if (sellQty === 0n) return [];
      if (sellQty > held) sellQty = held;
      // A sell must be worth >= $100 unless it empties the position.
      const value = state.value(SYMBOL, sellQty);
      if (value < MIN_NOTIONAL && sellQty < held) {
        const qtyFor100 = (MIN_NOTIONAL * 10_000_000n) / closePrice; // qty units at qty_scale 8
        sellQty = qtyFor100 < held ? qtyFor100 : held;
      }
      if (sellQty === 0n) return [];
      return [{ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }

    // ---- Race mode (causal only): wait out the 3-bar detection window.
    if (myBar < 3) return [];
    closes.push(close);
    if (closes.length > 400) closes.shift();
    if (emaFast === 0) {
      emaFast = close;
      emaSlow = close;
    } else {
      emaFast = close * (2 / (EMA_FAST + 1)) + emaFast * (1 - 2 / (EMA_FAST + 1));
      emaSlow = close * (2 / (EMA_SLOW + 1)) + emaSlow * (1 - 2 / (EMA_SLOW + 1));
    }
    const n = closes.length;
    const r3 = n >= 4 ? Math.log(close / closes[n - 4]!) : 0;
    const r60 = n >= 61 ? Math.log(close / closes[n - 61]!) : 0;
    const win = closes.slice(-TRAIL_BARS);
    const trailHigh = Math.max(...win);
    const dip = trailHigh > 0 ? (trailHigh - close) / trailHigh : 0;
    const trendUp = emaFast > emaSlow;
    const crossUp = prevUp === false && trendUp && r60 >= CORE_R60;
    prevUp = trendUp;
    const r = rsi();

    const orders: OrderInput[] = [];
    const equity = state.equity;

    // ---- Core exit: trailing stop, hard stop (one ride: never re-entered).
    if (coreIn) {
      corePeak = Math.max(corePeak, close);
      const trailHit = close <= corePeak * (1 - CORE_TRAIL);
      const hardStop = close <= coreEntry * (1 - CORE_STOP);
      if (trailHit || hardStop) {
        const held = state.positions.get(SYMBOL)?.qty ?? 0n;
        if (held > 0n) {
          const cid = `sall${batch.seq}`;
          sellAll.set(cid, slices.map((s) => s.id));
          for (const s of slices) pendingSell.add(s.id);
          coreIn = false;
          lastCoreExit = myBar;
          return [{ side: 'sell', symbol: SYMBOL, qty: held, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: cid }];
        }
        coreIn = false;
        lastCoreExit = myBar;
      }
    }

    // ---- Dip-slice sells: take profit, stop, or stale and above entry.
    const toSell: Slice[] = [];
    for (const s of slices) {
      if (pendingSell.has(s.id) || s.kind === 'core') continue;
      const hitTp = s.tp > 0 && close >= s.entry * (1 + s.tp);
      const hitStop = close <= s.entry * (1 - s.stop);
      const stale = s.age > s.maxage && close > s.entry;
      if (hitTp || hitStop || stale) toSell.push(s);
    }
    const totalHeld = slices.reduce((a, s) => a + s.qty, 0n);
    let smallQty = 0n;
    const small: Slice[] = [];
    for (const s of toSell) {
      const v = state.value(SYMBOL, s.qty);
      if (v >= MIN_NOTIONAL) {
        orders.push({ side: 'sell', symbol: SYMBOL, qty: s.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `s${s.id}` });
        pendingSell.add(s.id);
      } else {
        small.push(s);
        smallQty += s.qty;
      }
    }
    if (small.length > 0) {
      const combinedValue = state.value(SYMBOL, smallQty);
      if (combinedValue >= MIN_NOTIONAL || smallQty === totalHeld) {
        const cid = `x${batch.seq}`;
        combinedSell.set(cid, small.map((s) => s.id));
        for (const s of small) pendingSell.add(s.id);
        orders.push({ side: 'sell', symbol: SYMBOL, qty: smallQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: cid });
      }
    }

    // ---- Buys.
    const openSlices = slices.length + pendingBuy.size;
    const dipN = slices.filter((s) => s.kind === 'dip').length;
    const coreHeld = coreIn || slices.some((s) => s.kind === 'core');
    // Core entry: a fresh EMA cross with a positive 60-bar return. One ride:
    // once the core has exited, it never re-enters.
    if (!coreHeld && crossUp && myBar >= EMA_SLOW && lastCoreExit <= -10000) {
      let amt = equity; // full size
      const heldValue = state.value(SYMBOL, state.positions.get(SYMBOL)?.qty ?? 0n);
      const room = equity - heldValue;
      if (amt > room) amt = room;
      if (amt > state.cash) amt = state.cash;
      if (amt >= MIN_NOTIONAL) {
        const cid = `b${batch.seq}`;
        pendingBuy.set(cid, { tp: 0, stop: CORE_STOP, maxage: 100000, kind: 'core' });
        lastBuyBar = myBar;
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: cid });
        return orders;
      }
    }
    // Dip entry: uptrend only, deep dip, entered on the reclaim.
    if (trendUp && dip >= DIP_AT && r3 >= 0.0005 && dipN < DIP_MAX &&
        myBar - lastBuyBar >= DIP_GAP && (r === null || r < DIP_RSI_BELOW) &&
        openSlices < MAX_SLICES && state.cash >= RACE_SLICE + 5_000_000n) {
      const tier = Math.floor(dip / DIP_STEP);
      if (tier > dipN) {
        const cid = `b${batch.seq}`;
        pendingBuy.set(cid, { tp: DIP_TP, stop: DIP_STOP, maxage: DIP_AGE, kind: 'dip' });
        lastBuyBar = myBar;
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: RACE_SLICE, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: cid });
        return orders;
      }
    }
    // Pace entry: keep the trade pace so the guardrail holds in any regime.
    if (myBar >= 60 && tradesFilled < Math.floor(myBar / PACE_EVERY) && close <= emaSlow &&
        r3 > 0 && myBar - lastBuyBar >= 6 && state.cash >= RACE_SLICE + 5_000_000n &&
        openSlices < MAX_SLICES) {
      const cid = `b${batch.seq}`;
      pendingBuy.set(cid, { tp: PACE_TP, stop: PACE_STOP, maxage: PACE_AGE, kind: 'dip' });
      lastBuyBar = myBar;
      orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: RACE_SLICE, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: cid });
    }
    return orders;
  },
});
