# png-squeeze-01-run-20261127

[![png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/wl0502749-code/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/wl0502749-code/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

Lossless PNG minimiser for the make.fun competition
`png-squeeze-01-run-20261127`: it compresses 1280×720 screenshots to the
smallest PNG that decodes back pixel-for-pixel (every channel, including a
fully transparent pixel's RGB).

## How it works

`solve.js` exports `run({ rgba, width, height })` and returns the PNG file:

1. **Analyse** — opaque? grey? at most 256 colours?
2. **Forms** — palette by count and by luminance (transparent entries
   first, so `tRNS` stays short), grey / grey+alpha / RGB / RGBA, with a
   `tRNS` key when one fully transparent value is the only non-opaque
   colour.
3. **Filters** — per row: one fixed filter, the minimum-sum heuristic, the
   fewest-distinct-pairs heuristic, and brute force (each of the five
   filters weighed by zlib at level 4 after the 32 KiB written before the
   row). Every choice is screened at zlib level 6; the smallest wins,
   PLTE/`tRNS` chunk bytes included.
4. **Encode** — the winner's filtered data is encoded four ways and the
   smallest file is kept: zlib level 9 (default and filtered strategies,
   plus level 6), a chunked raw deflate with a fresh Huffman table every
   256 KiB (`Z_SYNC_FLUSH` boundaries), and an optimal-parsing deflate
   (longest matches by hash chains, two-pass dynamic-programming parse,
   one dynamic-Huffman block per 256 KiB segment).

`main.ts` is IO only: it reads `/input/<id>/image.png`, decodes it to RGBA
(own minimal decoder: colour types 0/2/3/4/6, filters 0–4), calls `run()`,
and writes `/output/<id>/image.png`.

## Properties

- **Lossless** — the output decodes to exactly the input pixels.
- **Deterministic** — no clock, no randomness; two runs produce identical
  bytes.
- **Fast** — the 8-image practice set finishes well inside the 60 s limit
  on one CPU.

## Local run

```sh
mkdir -p out
MAKEFUN_INPUT_DIR=../png-squeeze-01-run-20261127-kit/practice/input \
MAKEFUN_OUTPUT_DIR=out node main.ts
```

## Practice set (measured 2026-11-28, two runs, byte-identical)

Total **719,886** points (house baseline fixed-paeth: 420,399), 8/8 exact,
one run 26.9 s / 27.3 s on one CPU.

| instance | theme | bytes | points |
| --- | --- | --- | --- |
| i001 | flat | 12,329 | 726.6 |
| i002 | rich | 51,345 | 711.7 |
| i003 | alpha | 101,000 | 709.3 |
| i004 | grey | 101,116 | 723.4 |
| i005 | flat | 16,356 | 749.3 |
| i006 | rich | 172,977 | 711.0 |
| i007 | alpha | 60,626 | 704.6 |
| i008 | grey | 24,528 | 723.3 |

---

*Built for the make.fun bounty
[png-squeeze-01-run-20261127](https://make.fun/bounty/png-squeeze-01-run-20261127?ref=4rzbqkgp)*
