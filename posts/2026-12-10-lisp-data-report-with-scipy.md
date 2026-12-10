---
title: "A data report in Lisp: DuckDB, Arrow, scipy and a PDF"
date: 2026-12-10 15:20
tags: [lisp, cl-stack, python, data, ai]
---

python-backend-cffi landed this week: CPython running inside SBCL, through CFFI only. The obvious next question was whether I can do a real piece of data work from Lisp with it. So I asked the agents for a demo: load real datasets into DuckDB, look at them as Arrow on the Lisp side, hand the columns to numpy and scipy without copying, and make the charts and a PDF report in Lisp. Python does the maths and nothing else: no matplotlib, no pandas, no pyarrow.

<!--more-->

![Page 1 of the report](images/python-data-report-page-1.png)

The demo is [harness/python-data-report](https://github.com/egao1980/cl-stack-demos/tree/main/harness/python-data-report) in cl-stack-demos. As usual, the agents did the typing and I did the herding. It is all alpha, but it runs, and the numbers below come from the committed run.

## The data

Three open datasets:
- one month of NYC yellow taxi trips (January 2024, about 3M rows of Parquet, 50 MB);
- Palmer Penguins (344 rows, CC0);
- an ECG from MIT-BIH, record 208, which scipy itself downloads with `scipy.datasets.electrocardiogram()`.

The taxi file comes down with the stack's own HTTP client (http-backend-async on libuv), goes to a cache and gets its SHA-256 checked. DuckDB reads it with `read_parquet`.

## Setup is one .asd

asdf-python makes the venv when the system loads. There is no init code in the demo:

```lisp
:components ((:python-requirements "python" :packages ("numpy" "scipy" "pooch")
                                   :python-version "3.14"
                                   :venv "harness-demos-python-data-report")
             (:cffi-python "python-cffi")
             ...)
```

`uv` has to be on `PATH`; it fetches Python 3.14 if it is missing.

## How it flows

1. **DuckDB → Arrow.** `query-arrow ... :storage :foreign` from cl-stack-duckdb gives 2,869,620 cleaned trips as 1,403 Arrow batches in about 40 ms. The column buffers are DuckDB's own memory.
2. **Arrow → numpy, no copy.** Each buffer goes to numpy as a memoryview. For all 1,403 batches numpy's `ctypes.data` is the Arrow buffer's address. For one contiguous column, `table-column :storage :static` copies the batches into a static vector, one `memcpy` each (10 ms for three columns), and numpy reads that in place.
3. **scipy, checked against SQL.** `describe`, `linregress`, `pearsonr`, `spearmanr` and `zscore` over all 2.9M fares take 0.6 s. Lisp checks every result that SQL can also compute against DuckDB (`avg`, `var_samp`, `regr_slope`, `corr` and so on), and they agree to about 1e-14. A fare is $6.36 plus $3.684 a mile, r = 0.945, and the FFT of hourly pickups finds the 24 h and 12 h cycles.
4. **The ECG round trip.** The numpy array comes to Lisp with no copy, goes into DuckDB as an Arrow table (108,000 rows in 2.8 ms), and a SQL window average matches `numpy.convolve` to 1.8e-15. Then scipy filters it, finds the 500 heartbeats, and the filtered signal comes back to Lisp, again with no copy.
5. **Charts and PDF in Lisp.** canvas-backend-svg draws eight SVG charts, html-protocol lays out an A4 page with a summary table and a findings paragraph written from the numbers, and browser-protocol prints it to PDF on headless Chrome.

![Page 2 of the report: hourly trips and the distance histogram](images/python-data-report-page-2.png)

55 checks, 0 mismatches.

## What it found

Demo-driven AI development keeps paying off. Asking agents to build something real on top of the stack is a great way to find issues, bugs and ideas for new features. This one turned up gaps in arrow-protocol, buffer-protocol and canvas-protocol, and on the way a CCL bug that went upstream as a comment on [Clozure/ccl#440](https://github.com/Clozure/ccl/issues/440). The stack fixes are already published, and the demo uses them.

## Try it

```bash
cd harness/python-data-report
cl-repo run -- sbcl --non-interactive --no-userinit --eval '(require "asdf")' \
  --eval '(asdf:load-system "harness-demos-python-data-report")' \
  --eval '(harness-demos-python-data-report:run-demos)'
```

It needs `uv`, and a network connection the first time. Chrome is optional; without it the PDF step is skipped. The README walks through every section. python-backend-cffi runs on SBCL today; CCL, ECL and ABCL are next.
