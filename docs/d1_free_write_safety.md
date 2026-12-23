# D1 free-tier write safety — staged collector cadence

**Status:** proposed source change only; not deployed. Do not activate automatically.
This is an operational cost amendment, not an amendment to the frozen paper-research study.

## Account-wide constraints

- D1 Workers Free allows **100,000 rows written per UTC day across all D1 databases in the account**, including index maintenance.
- A proposed **75,000 rows-written operating ceiling** leaves **25,000 rows** as a protected reserve for index amplification, audit writes, retries, unexpected collectors, and operational maintenance.
- The paper-research module's 6,000/day internal write budget is **not a separate Cloudflare allocation** and does not enforce the account total.
- Account-wide actual usage must be checked through Cloudflare billing/D1 analytics; module-internal counters and SQL Insights statements are not authoritative replacements.
- A shared enforceable real-time account governor does **not** exist in this patch. No additional D1 schema, secrets, billing plan, paid service, or infrastructure are introduced.

## Invariants: preserve research integrity

1. Keep the deployed minute cron `* * * * *` unchanged.
2. Always run the existing `collect()` first on every regular-session minute: preserve SPY/QQQ underlying bid/ask, the existing 0DTE/1DTE option snapshots, source-side timestamps, and coverage receipts.
3. Run the existing `runPaperResearch()` for every eligible minute, with the preregistered immutable strategy, 30-minute frozen-position tracking, no-fill outcomes, and daily report intact.
4. Keep the 26-symbol broad-equity and rotating broad-option snapshots on the existing 5-minute cadence.
5. Gate *only* the supplemental 7–21 DTE swing option branch behind the validated **Cloudflare scheduled event time**: minutes 02,07,12,...,57 UTC during verified exchange sessions. This deliberately avoids the five-minute paper decision times and the broad option burst. A late arrival must not shift the prescribed sampling regime.
6. Skipped swing minutes are **intentionally not sampled**; do not synthesize an audit row, backfill, interpolate, or call them provider errors. For full regular sessions, the *expected swing count* is 78 windows rather than 390. Existing saved historical quotes remain untouched.
7. Newly acquired swing quotes carry a distinct `..._v19_5min_not_executable` source tag, so analysis can distinguish historical every-minute swing observations from the new prospective five-minute regime. They must not be mixed without documenting a sampling-regime change.
8. No broker routes, orders, fills, trades, holdout access, credentials, or market-data redistribution are added.

## Acceptance criteria before any authorized deployment

- Static and synthetic unit tests confirm the primary collector executes *before* the optional swing skip, that the original paper path still runs at one-minute frequency, that holidays/early closes fail closed, and that source tags distinguish regimes.
- Confirm the tested repository commit matches the intended deployed Worker code and verify deployed version hashes.
- No database migrations, data deletions, or changes to the paper study registration.
- Obtain explicit authorization before deploying, modifying a database, or changing a scheduled production trading collector.
- On the **first subsequent real full trading session**, independently verify D1 production rows for 390 SPY minutes, 390 QQQ minutes, aligned primary options, paper runs/decisions and exact selected-leg exits; expect 78 *eligible* swing windows (some can be partial), with no fabricated rows.
- Reconcile actual complete **UTC-day account** writes from Cloudflare Billing/D1 Metrics, including all databases, against the 75,000 operating ceiling; monitor multiple sessions and peak conditions rather than treating a single modeled day as guaranteed.

## Conservative savings model

If `S` is the observed billed swing-write contribution from a typical full session and `W` is the pre-change account usage, then assuming the observed quote pattern persists and only swing quote writes scale, expected usage after switching swing from 390 to 78 windows is approximately `W - 0.8*S`. If an unrelated scheduled collector is also disabled, subtract its independently measured contribution without double counting. Index charges, failures, retries, and report overhead may not scale exactly; this is a model, **not production proof**.

This staged change preserves the frozen study's minute-level evidence. If minute-level swing snapshots are themselves a distinct frozen study requirement, do not activate this patch without an independently preregistered successor study or an explicit protocol assessment.

The proposed shared operating ceiling is a **planning guardrail only**, not a hard billing stop. Do not imply hard enforcement until measured accounting across *all* producers and databases exists.
