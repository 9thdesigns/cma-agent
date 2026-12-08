# MQL4 sources shipped with the companion

Everything here runs inside MetaTrader 4, not in Node.

| File | What it is |
|---|---|
| `cma_guard.mqh` | The in-terminal order guard. Every plan's orders, changes and deletes go through it (`CmaOrderSend`, `CmaOrderModify`, `CmaOrderClose`, `CmaOrderDelete`). |
| `cma_stats.mqh` | Per-rule counters for the backtest report (`CmaStatsHit`). |
| `CmaBridge.mq4` | The bridge EA: reports plan state, closes a plan's orders on request. |
| `ICT_OTE_EA.mq4` | The ICT OTE plan as an Expert Advisor. |

`cma_*.mqh` files are copied into `MQL4/Include` before every compile (`src/mt/includes.js`).

## ICT_OTE_EA.mq4

The original `ICT_OTE_EA.mq4` named in `docs/mt4/ict-ote-build-guide.md` was not available, so this file is **rebuilt from the guide**: every input of the section 3 table with its default, and the "Logic on each tick" steps 1 to 6 in order. It is the target the plan generator is compared against for the ICT OTE preset.

It differs from a hand-made EA in two ways, on purpose:

- every order, change and delete goes through `cma_guard.mqh`, so the plan's limits, its stop switch and "ask me first" apply;
- each block carries a `// RULE <id>` comment with the rule id from `test/fixtures/mt_plans/ict_ote.json`, and counts what the rule did with `CmaStatsHit`.

Both bugs the guide lists are avoided, with a comment at each place (`BUG 1`, `BUG 2` in `ManagePending`).

**Unverified.** No MetaEditor has compiled this file and no Strategy Tester has run it: there was no terminal when it was written (`docs/mt4-spikes.md`). The only check so far is the mock compiler (`#property strict`, balanced braces, only `cma_*.mqh` includes) and `test/mt_ict_ote_ea.test.js`. Until the spike runs on a real terminal, treat compile errors and differences from the guide's reference backtest as expected findings, not surprises.

Where the guide leaves a detail open, the file says so in a comment. The choices made:

- the leg runs from the latest swing low to the highest high since it (buys; the mirror for sells), so the leg's extreme does not have to be a confirmed fractal;
- one trade per pair at a time (no new setup while a trade is open on the chart's pair);
- `OTEDeepFib` is only used with `RequireFVG`: the fair value gap must overlap the zone from `EntryFib` to `OTEDeepFib`;
- "leg broken" means price went back through the swing where the leg started;
- the session hour inputs are `LondonStartHour`, `LondonEndHour`, `NewYorkStartHour`, `NewYorkEndHour` (the guide gives the hours but not the names);
- a pending order with no `ICTOTE_<magic>_<ticket>` variable (for example one placed after the owner said yes) gets its leg extreme back from the order's own entry and stop.
