// Vol-Scaled True-Anchor Washout Sniper V22-24h — BTC race bot (btc-race-24h-20261130-0200)
//
// 5-Layer Vol-Scaled True-Anchor Washout Sniper (varian V22-24h):
//   L1  vol60 = RMS(last 120 1m abs returns) * sqrt(60); dyn_dip = max(130 bps, 4.0 * vol60);
//       drop_hi = (1 - c / max_close_480) * 10000.
//   L2  anchor = min(open0, SMA360); arming: drop_hi >= dyn_dip DAN c <= anchor * (1 - 90/10000).
//       Entry bar 60-1350, maks 2 tembakan, cooldown 120 bar setelah exit.
//   L3  saat armed lacak trough; buy hanya jika i - trough_bar >= 8, rebound >= +20 bps,
//       r5 > 0, r30 >= -40 bps.
//   L4  staged 3 bar (~$333/bar), buy slip 15; exit: hard stop -170 bps, TP +270 bps,
//       trailing aktif setelah peak_gain >= +130 bps (keluar jika turun >= 80 bps dari peak).
//   L5  bar 1436, trades == 0, cash >= $2.00 -> micro-buy $1.50 (jaminan guardrail >= 1 trade).
//
// Deterministik penuh (float64 IEEE 754 + bigint, tanpa clock/env/random). Client_id
// deterministik per shot/stage/bar. Indikator di-seed dari bar warmup juga.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYM = 'CBBTC';
const K_VOL = 4.0;
const ANCHOR_OFFSET_BPS = 90;
const TP_BPS = 270n;
const SL_BPS = 170n;
const TRAIL_ARM_BPS = 130n;
const TRAIL_DROP_BPS = 80n;
const BUY_SLIP = 15;
const SELL_SLIP = 500;
const MICRO_SLIP = 100;
const TROUGH_MIN_BARS = 8;
const REBOUND_BPS = 20;
const MAX_SHOTS = 2;
const COOLDOWN_BARS = 120;
const ENTRY_MIN = 60;
const ENTRY_MAX = 1350;
const ARM_STALE_BARS = 240;
const MICRO_BAR = 1436;
const MICRO_USD = 1_500_000n;
const MICRO_MIN_CASH = 2_000_000n;
const STAGE_AMOUNTS = [333_000_000n, 333_000_000n, 334_000_000n];
const MAX_STAGE_ATTEMPTS = 6;
const MIN_NOTIONAL = 1_000_000n;

// ---------------------------------------------------------------- state

/** Close semua bar CBBTC yang dilihat (warmup + scored), urutan waktu. */
const closes: number[] = [];
/** Abs return antar close berurutan (fraksi), sejajar dengan closes (rets[k] = |c[k+1]-c[k]|/c[k]). */
const rets: number[] = [];
let sum360 = 0;
/** Open bar scored pertama (anchor memakai ini). */
let open0: number | null = null;
/** Jumlah bar scored CBBTC yang sudah dilihat; indeks scored bar ini = scored sebelum naik. */
let scored = 0;
/** Jumlah order yang terisi sejauh ini (dari fills tiap batch). */
let trades = 0;

let armed = false;
let armedBar = -1;
let trough = 0;
let troughBar = -1;
let shotsUsed = 0;
let cooldownUntil = -1;
/** Peak gain (bps) posisi aktif; direset tiap tembakan baru. */
let peakGainBps = -1000000n;
/** Staging yang sedang berjalan (null kalau tidak ada). */
let staging: { shot: number; stage: number; attempts: number; pendingId: string | null } | null = null;

// ---------------------------------------------------------------- indikator

function pushClose(c: number): void {
  if (closes.length > 0) {
    const prev = closes[closes.length - 1];
    rets.push(Math.abs(c - prev) / prev);
  }
  closes.push(c);
  sum360 += c;
  if (closes.length > 360) sum360 -= closes[closes.length - 361];
}

function sma360(): number {
  const n = Math.min(360, closes.length);
  return n === 0 ? 0 : sum360 / n;
}

function maxClose480(): number {
  let m = -Infinity;
  const start = Math.max(0, closes.length - 480);
  for (let k = start; k < closes.length; k++) if (closes[k] > m) m = closes[k];
  return m;
}

/** vol60 dalam bps: RMS 120 abs return terakhir (fraksi) * sqrt(60) * 10000. */
function vol60Bps(): number {
  const n = Math.min(120, rets.length);
  if (n === 0) return 0;
  let s = 0;
  for (let k = rets.length - n; k < rets.length; k++) s += rets[k] * rets[k];
  return Math.sqrt(s / n) * Math.sqrt(60) * 10000;
}

/** Return (bps) close sekarang vs close `back` bar lalu; null kalau histori kurang. */
function retBps(back: number): number | null {
  if (closes.length <= back) return null;
  const c = closes[closes.length - 1];
  const old = closes[closes.length - 1 - back];
  return ((c - old) / old) * 10000;
}

// ---------------------------------------------------------------- staging

function stageBuy(state: BarsState, i: number): (BuyInput | SellInput)[] {
  if (staging === null || staging.stage >= STAGE_AMOUNTS.length) return [];
  if (staging.attempts >= MAX_STAGE_ATTEMPTS) {
    staging = null;
    armed = false;
    cooldownUntil = i + COOLDOWN_BARS;
    return [];
  }
  let amount = STAGE_AMOUNTS[staging.stage];
  const room = state.weightRoom(SYM);
  if (amount > room) amount = room;
  if (amount > state.cash) amount = state.cash;
  if (amount < MIN_NOTIONAL) {
    staging = null;
    armed = false;
    cooldownUntil = i + COOLDOWN_BARS;
    return [];
  }
  const id = `s${staging.shot}b${staging.stage}i${i}`;
  staging.pendingId = id;
  return [{ side: 'buy', symbol: SYM, notional_quote_units: amount, max_slippage_bps: BUY_SLIP, client_id: id }];
}

// ---------------------------------------------------------------- bot

await runBars({
  onBatch(state, batch: Batch) {
    const bar = batch.bars.find((b) => b.symbol === SYM);
    // Rekonsiliasi fill batch ini (order dari batch sebelumnya) sebelum memutuskan.
    for (const f of batch.fills) {
      if (f.status === 'filled') trades++;
    }
    if (staging !== null && staging.pendingId !== null) {
      const f = batch.fills.find((x) => x.client_id === staging.pendingId);
      if (f !== undefined) {
        if (f.status === 'filled') {
          staging.stage++;
          staging.attempts = 0;
          staging.pendingId = null;
          if (staging.stage >= STAGE_AMOUNTS.length) staging = null;
        } else {
          staging.attempts++;
          staging.pendingId = null;
        }
      }
    }
    if (bar === undefined) return [];
    if (state.warmingUp) {
      pushClose(Number(bar.c));
      return [];
    }
    // Bar scored.
    if (open0 === null) open0 = Number(bar.o);
    pushClose(Number(bar.c));
    const i = scored;
    scored++;
    const c = closes[closes.length - 1];
    const held = state.positions.get(SYM);

    // --- Kelola posisi: exit lebih dulu (juga saat staging parsial) ---
    if (held !== undefined && held.qty > 0n) {
      const value = state.value(SYM, held.qty);
      const gainBps = ((value - held.cost) * 10000n) / held.cost;
      if (gainBps > peakGainBps) peakGainBps = gainBps;
      const trailing = peakGainBps >= TRAIL_ARM_BPS && gainBps <= peakGainBps - TRAIL_DROP_BPS;
      if (gainBps <= -SL_BPS || gainBps >= TP_BPS || trailing) {
        staging = null;
        armed = false;
        cooldownUntil = i + COOLDOWN_BARS;
        return [{ side: 'sell', symbol: SYM, qty: held.qty, max_slippage_bps: SELL_SLIP, client_id: `x${shotsUsed}i${i}` }];
      }
      if (staging !== null) return stageBuy(state, i);
      return [];
    }

    // Flat tapi staging masih jalan (stage 0 belum terisi / kena reject): lanjutkan stage.
    if (staging !== null) return stageBuy(state, i);

    // --- L5: micro-buy jaminan guardrail (retry bar 1436-1438 kalau kena reject;
    // order di bar 1439 pasti ditolak after_end, jadi tidak dicoba) ---
    if (i >= MICRO_BAR && i <= 1438 && trades === 0 && state.cash >= MICRO_MIN_CASH) {
      return [{ side: 'buy', symbol: SYM, notional_quote_units: MICRO_USD, max_slippage_bps: MICRO_SLIP, client_id: `m${i}` }];
    }

    // --- L1/L2: arming ---
    const anchor = Math.min(open0, sma360());
    const dropHi = (1 - c / maxClose480()) * 10000;
    const dynDip = Math.max(130, K_VOL * vol60Bps());
    if (!armed) {
      if (i >= ENTRY_MIN && i <= ENTRY_MAX && shotsUsed < MAX_SHOTS && i >= cooldownUntil &&
          dropHi >= dynDip && c <= anchor * (1 - ANCHOR_OFFSET_BPS / 10000)) {
        armed = true;
        armedBar = i;
        trough = c;
        troughBar = i;
      }
      return [];
    }

    // --- L3: lacak trough, cek basi / pulih, cek trigger ---
    if (c < trough) { trough = c; troughBar = i; }
    if (c > anchor || i - armedBar > ARM_STALE_BARS || i > ENTRY_MAX) {
      armed = false;
      return [];
    }
    const r5 = retBps(5);
    const r30 = retBps(30);
    const rebound = ((c - trough) / trough) * 10000;
    if (i - troughBar >= TROUGH_MIN_BARS && rebound >= REBOUND_BPS && r5 !== null && r5 > 0 && r30 !== null && r30 >= -40) {
      shotsUsed++;
      peakGainBps = -1000000n;
      staging = { shot: shotsUsed, stage: 0, attempts: 0, pendingId: null };
      armed = false;
      return stageBuy(state, i);
    }
    return [];
  },
});
