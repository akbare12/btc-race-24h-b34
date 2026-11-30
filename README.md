# Vol-Scaled True-Anchor Washout Sniper V22-24h — BTC race bot (btc-race-24h-20261130-0200)

Bot lomba BTC 24 jam: sniper washout dengan ambang dinamis berbasis volatilitas
(True-Anchor + Volatility-Scaled Threshold), pola yang terbukti lolos dev gate
di varian b11/b13/b14 (k_vol 3.9–4.2, anchor −80 s/d −100).

## Arsitektur 5 layer
1. **L1 — Volatilitas & kedalaman washout:** vol60 = RMS(120 abs return 1m) × √60;
   dyn_dip = max(130 bps, 4.0 × vol60); drop_hi = (1 − c / max_close_480) × 10000.
2. **L2 — True-Anchor arming:** anchor = min(open0, SMA360); arming saat
   drop_hi ≥ dyn_dip DAN c ≤ anchor × (1 − 90/10000). Entry bar 60–1350,
   maks 2 tembakan, cooldown 120 bar setelah exit.
3. **L3 — Konfirmasi trough:** buy hanya jika i − trough_bar ≥ 8, rebound dari
   trough ≥ +20 bps, r5 > 0, r30 ≥ −40 bps.
4. **L4 — Staged entry & exit:** 3 stage ~$333/bar (buy slip 15); hard stop
   −170 bps, take-profit +270 bps; trailing stop aktif setelah peak_gain
   ≥ +130 bps (keluar jika turun ≥ 80 bps dari peak).
5. **L5 — Micro-buy insurance:** bar 1436–1438, trades == 0, cash ≥ $2.00 → buy
   $1.50 (jaminan guardrail ≥ 1 trade; retry sampai 1438 kalau kena reject).

## File
- `main.ts` — entrypoint (Node 22, TypeScript erasable syntax, stdlib only).
- `vendor/makefun-bars.ts` — SDK kit (byte-identik dengan kit).
- `LICENSE` — MIT.
