# Tape Contract Datasource

The `tape-contract` datasource receives option-flow batches in the `tape.contract.csv.v1` format and exposes drained snapshots to dashboard widgets.

It is implemented as a main-process plugin under `src/plugins/tape-contract-datasource/`.

## Endpoint

When the app is running, the receiver listens on:

```text
POST http://127.0.0.1:8124/tape-contract/batch
```

Only `POST` is accepted. Opening the URL in a browser sends `GET` and returns `{"ok":false,"error":"Not found"}`.

Request body:

```json
{
  "schema": "tape.contract.csv.v1",
  "kind": "tape",
  "sentAt": "2026-10-12T18:24:29.329Z",
  "records": [
    {
      "timestamp": "21:24:14.000",
      "timezone": "America/New_York",
      "underlying": "SPX",
      "expiration": "2026-10-12",
      "strike": 7740,
      "call_put": "PUT",
      "trade_price": "$0.15",
      "size_contracts": 1,
      "underlying_price": "$7,799.8",
      "aggressor_buy_sell": "BUY",
      "trade_id_sequence": "9aaa808f-89fa-4738-9834-93ed96cf6eb6"
    }
  ]
}
```

Accepted envelope fields:

- `schema`: must be `tape.contract.csv.v1`.
- `kind`: `tape`, `contract`, `quote` or `calibration`.
- `sentAt`: valid ISO timestamp.
- `records`: array.

## Ingestion

Incoming records are normalized and deduped before the renderer can fetch them.

Tape dedupe key:

- preferred: `trade_id_sequence`
- fallback: `timestamp + underlying + expiration + strike + call_put + size_contracts + premium + aggressor_buy_sell`

Contract dedupe key:

- `underlying + expiration + strike + call_put`

Accepted records stay in memory as pending records. On each datasource poll, the renderer asks the plugin for a snapshot and the plugin drains all currently pending records into that snapshot.

If there are no new deduped records, the plugin returns a no-op snapshot. No-op snapshots are not added to tab history and do not create raw snapshot files.

## Storage

### Record daily Flow CSVs

On a Flow tab, expand **Data** and select **Tape Contract** in the data source settings. Under **Tape CSV recorder**, turn on **Record Tape Contract trades**, set the recording folder, file suffix and interval, and click **Save recorder settings**. The settings apply immediately across the app.

IS-VOL stores the settings in `Documents/IS-VOL/config.json`. You can also edit the `tapeDumpRecorder` property in that file and restart the app.

```json
{
  "tapeDumpRecorder": {
    "enabled": true,
    "directory": "",
    "suffix": "spx-all",
    "intervalSeconds": 60
  }
}
```

Recording is off by default. An empty `directory` uses `Documents/IS-VOL/Data/Tape Dumps`. You can supply an absolute path instead. The suffix accepts letters, digits and hyphens and must start with a letter or digit. The interval is a whole number of seconds and defaults to 60.

IS-VOL collects incoming executions even when no Flow tab is open. While recording is off, it holds the trades in memory for the current IS-VOL session. Each time you enable recording, it immediately queues those trades for the selected folder and suffix, then continues recording live trades. All trades go into the files for their receipt dates in the computer's local time zone.

IS-VOL flushes trades already queued for disk on normal exit. To save trades collected while recording was off, enable recording before closing IS-VOL. Trades without a resolvable execution timestamp or valid contract are skipped and logged. Stable trade IDs prevent repeat delivery from adding the same trade again to the same daily file after a restart.

To view `2026-12-09-spx-all-flow.csv`, point [Local. Tape Dumps](local-tape-dumps.md) at the recording folder and enter `spx-all` in **Flow Dump Suffix**. **Trade date** filters the execution date in each row. Use a single writer per recording folder and suffix.

### Snapshots and history

The datasource follows the same raw/compact rules as other providers:

- raw snapshot saving stores full non-empty drained batches
- compact history keeps only fields needed by widgets
- `keepPoints`, `pollSec`, and history persistence continue to apply

Compacted tape records keep:

- timestamp, timezone, underlying, expiration, strike
- call/put side and aggressor buy/sell side
- `size_contracts`, `premium`, `underlying_price`, `delta`
- `trade_id_sequence` and `_dedupeKey`
- `condition_flag` (preserved for the optional Flow trade filter)

## Flagged trade filter

All four `Flow.` widgets offer an **Exclude flagged trades** checkbox, stored independently
in each widget's `excludeFlaggedTrades` configuration (default: `false`). When enabled,
trades with a non-empty `String(condition_flag ?? '').trim()` are excluded from flow
calculations. Missing values, `null`, empty strings and whitespace-only strings pass.
Any other value is excluded; condition codes and `complex_order_id` are not interpreted.

Toggling the checkbox recalculates available history, including cumulative, Linear and MA
modes. Underlying prices and observed strikes still use all source records. Older compact
history that did not retain `condition_flag` passes the filter as missing data; the original
flags cannot be recovered from that history.

## ATM Price

The datasource uses tape `underlying_price` as the primary ATM reference.

Formatted market values are accepted, for example `$7,799.8` and `23.73%`. The plugin attaches the latest valid `underlying_price` from each drained tape snapshot as `snapshot.px`.

No Yahoo lookup is used for this datasource.

## Flow. TICK Widget

The gamma widgets also use this datasource, with additional execution fields and analytical
quote/calibration records. See [Flow Gamma Widgets](option-flow-gamma-widgets.md).

`Flow. TICK` is the paired chart widget for `tape-contract` history.

It renders four cumulative lines:

- `Bought calls`
- `Sold calls`
- `Bought puts`
- `Sold puts`

The metric is `size_contracts`. Rows with invalid or missing `strike`, `size_contracts`, `call_put`, or `aggressor_buy_sell` are ignored. When those rows exceed 10% of trades in scope, **Skipped trades** shows their count and percentage.

The **Expiration** control offers **All** (default), **0DTE**, and **0DTE + All**. 0DTE includes trades whose expiration matches their execution date in New York. Comparison mode uses solid 0DTE lines and dashed, partially transparent All lines that exclude 0DTE trades. Both use the same observed strike window and display mode.

The widget control `ATM` accepts `3 / +3 / -5 / ALL`. Default is `3`:

- `3`: ATM plus up to three observed strikes on each side.
- `+3`: ATM plus up to three observed strikes above it.
- `-5`: ATM plus up to five observed strikes below it.
- `0`, `+0`, `-0`: ATM only.
- `ALL`: every observed strike, even without an underlying price.

Counts must be whole numbers. Leading/trailing whitespace is ignored; `ALL` is case-insensitive. Invalid or empty input keeps the previous setting. The `ATM` suffix is not accepted. The setting applies equally to calls and puts and recalculates retained history.

The widget control `Flow` selects display mode:

- `Cum`: cumulative totals since the start of retained history
- `Linear`: each point shows the tape increments for that execution minute
- `MA 1m`, `MA 3m`, `MA 5m`, `MA 15m`: trailing timestamp-window sums of tape increments

The display-only point-window controls trim rendered chart points after calculation:

- `From`: skip the first N calculated points. Empty is the default and means `0`.
- `Last`: show only the last N calculated points after `From` is applied. Empty is the default and means no limit.

These controls do not change cumulative totals, MA windows, or tooltip metadata values for retained points.

Flow. TICK and Flow. Balanced TICK group timestamped trades by execution minute in both live and archive tabs. A minute uses the latest valid underlying price by execution time and the strikes observed in that minute. Prints with unresolved execution times continue to use their original live snapshot. Compare the same range of retained trades and widget settings when checking live totals against an archive.

For each point, the widget:

1. Reads the underlying price from the tape.
2. Builds the sorted set of observed tape strikes for the point.
3. Selects the observed strike nearest to ATM (the lower strike wins a tie), unless `ALL` is selected.
4. Includes ATM and the configured count of observed strikes on both sides or only the signed side, or all strikes for `ALL`. Counts follow the sorted observed strikes, regardless of price gaps; insufficient strikes are used as available.
5. Adds matching record `size_contracts` into the matching call/put and buy/sell cumulative bucket.

Tooltips and runtime chart data include per-point metadata:

- timestamp
- ATM price
- strike window
- display mode and MA window, when selected
- allowed strikes
- matched record count
- per-series increments
- cumulative totals and displayed totals

## Flow. Balanced TICK Widget

`Flow. Balanced TICK` uses the same `tape-contract` history, ATM selection, observed strike-window filtering, and `size_contracts` metric as `Flow. TICK`.

It renders four balance lines:

- `Calls balance`: bought calls minus sold calls
- `Puts balance`: bought puts minus sold puts
- `Directional balance`: calls balance minus puts balance
- `Imbalance`: directional balance divided by total bought/sold call/put contracts

The widget controls `ATM`, `Flow`, `From`, and `Last` match `Flow. TICK`. In Linear mode, balances and imbalance are derived from the individual snapshot increments; imbalance is zero when total snapshot volume is zero. In MA modes, balances and imbalance are derived from trailing timestamp-window sums instead of cumulative totals.

Tooltips and runtime chart data include the same per-point metadata as `Flow. TICK`, plus cumulative and displayed `balances` for the rendered lines.

## Flow. Tape Widget

`Flow. Tape` plots traded contracts by strike, with separate lanes for Calls and Puts. SELL volume extends left and BUY volume extends right. In **Gross**, the hatched area shows the volume common to both sides. Hover over a bar to see its total volume, matched volume and net contracts (BUY minus SELL).

Use **NET** to plot only BUY minus SELL for each Call and Put at each strike. Positive balances extend right and negative balances extend left. A zero balance has no bar. **Gross** shows both sides and their overlap.

**Track** processes trades in execution order for each Call and Put at each strike. Each trade adds its full size to its own bar and reduces the opposite bar by the same amount, down to zero. A buy of 100 followed by a sell of 20 leaves 80 on the right and 20 on the left. A subsequent buy of 10 leaves 90 on the right and 10 on the left.

In live **NET**, green, yellow, and red dots show the bar values from 10, 20, and 30 minutes ago by default. Clear **Lookback (min)** to hide all historical dots, or set a color's interval to **0** to hide just that color. Active intervals range from 1 to 60 minutes. **Min contracts** sets the minimum absolute net balance for each historical dot and defaults to **10**. The threshold applies separately to Calls and Puts at each strike and lookback. Set it to **0** to remove the minimum. A strike can stay visible at zero current balance while it has a qualifying historical dot.

Live **Track** uses the same lookback settings and shows a dot at the end of each historical bar that meets the minimum. For example, an earlier sell bar of 20 and buy bar of 80 produce dots at −20 and +80. **Decay** runs independently on each side. A buy restores the brightness of the right bar, and a sell restores the brightness of the left bar. The opposite bar keeps fading even as its volume shrinks.

Hover over the strike row to see the current Call and Put net contracts alongside the values for each active interval, including values below the dot threshold and known zeros. The tooltip shows `—` when history is unavailable in the current session.

The legend shows the latest available underlying price from the tape. A yellow dashed line marks that price on the strike scale when it falls within the displayed strikes. With archived tape, the price comes from the selected date range.

Use **Min** and **Max** to limit the displayed strikes. **All strikes** temporarily ignores both bounds. The live **0DTE** filter includes contracts expiring on the current New York date. The live profile uses retained Tape Contract history. [Local. Tape Dumps](local-tape-dumps.md) builds the same profile from archived trades in the tab's selected range.

## Flow. Delta Widget

`Flow. Delta` sums the signed USD deltas published by SpotGamma for SPX and SPXW. **All** includes all expirations and is the default expiration mode. **0DTE** includes only trades whose expiration matches their execution date in New York. **0DTE + All** compares 0DTE trades with the remaining trades on the same timeline and USD scale. The All series in comparison mode uses dashed, partially transparent lines. Changing modes rebuilds the line from that session's first available trade.

The **View** control switches between **Total** (the default) and **Put / Call**. Split mode shows blue puts and orange calls on the same USD scale. Trades without an option type contribute to Total. The widget reports how many are omitted in split mode.

The receiver accepts SpotGamma amounts with currency notation or K, M and B suffixes. Producers can also send a numeric `signed_delta_usd` or set `delta_unit` to `usd` for a numeric `delta`. The contribution already reflects trade direction and size. For dated replay, supply a dated `executed_at` or `timestamp`. A live time-only timestamp uses the sender's local date when it agrees with the receipt date. The legacy SpotGamma publisher can label browser-local times as New York. IS-VOL uses the machine's time zone for that batch when a recent print is in the future in New York and is consistent with the local clock.

**Strike |Δ|** defaults to **All strikes**. **OTM** includes values below 0.45, **ATM** includes 0.45 through 0.55, and **ITM** includes values above 0.55. Enter an inclusive range such as `0.15-0.35` under **Custom**. Both bounds must be between 0 and 1, with the smaller value first. The filter uses the same absolute delta bounds for calls and puts and applies before summing signed USD amounts.

Choose **OTM + ATM + ITM** to plot all three slices together. In **Total**, OTM is sky blue, ATM is amber, and ITM is violet. In **Put / Call**, puts use sky blue, blue, and violet, and calls use yellow, amber, and orange in OTM, ATM, ITM order. In **0DTE + All**, each solid line shows 0DTE and its dashed counterpart shows the remaining expirations. Hover over a legend swatch to see its label, or click it to hide or show its line.

The combined preset defaults to **Scale → Compressed**. All lines share a USD axis that stays nearly linear close to zero and compresses larger magnitudes in both directions. Use **Linear** for evenly spaced dollar intervals. Changing the scale preserves the totals and the visible lines.

Hover over the information icon next to the legend to see the latest cumulative USD totals for each slice. The tooltip follows the selected expiration and view settings.

Hover near a line to see its slice, expiration group, and cumulative signed delta in USD at the nearest plotted observation. Both tooltips abbreviate amounts using K, M, and B. The displayed amount is the same on compressed and linear scales.

The filter uses the execution's `option_delta` when the producer supplies a delta from −1 to 1. Otherwise it estimates delta from the trade's underlying price, strike, IV, and time to settlement using Black–Scholes with zero rates and dividend yield. It assumes PM settlement for SPXW and for SPX-labeled prints on nonstandard monthly expiration dates or during the regular session on their expiration date. Live and archived trades use the same estimate. Trades with usable USD amounts and missing option delta are counted separately when a slice is selected.

**RTH Only** is enabled by default and uses regular New York trading hours with the SPXW expiration cutoff and the standard early closes. Turn it off to include trades at every hour available in the source. Live mode uses the latest eligible New York date in retained history. Archive totals restart on each New York date. Each plotted point is the running total at the last eligible trade of its minute.

**Skipped trades** shows the count and percentage of trades with unusable execution times or delta amounts when they exceed 10% of trades in scope.

Clearing the source clears this widget. When `keepPoints` drops old snapshots, their trades drop out of the running total as well. The widget reads the same live history as other tape widgets, so a separate delta journal cannot restore old data after a reset or restart.

## Flow. Strike Centroids Widget

The widget uses either Tape Contract or Local. Tape Dumps. It plots five-minute SPX candles from the first, highest, lowest and last `underlying_price` observed in each interval. Index values between tape observations may be absent from the candles.

The call and put lines each show the average strike weighted by traded contracts, using SPX and SPXW options that expire on their execution date in New York. Move over a point to see its price and contract volume or the projected centroid at that time. Missing observations leave gaps in the candles and observed centroids.

Use **Projection** to choose how the dashed call and put lines are calculated through the regular or early session close. The choice is saved per widget.

- **Linear** (default) uses equally weighted linear regression with at least two populated intervals per side. The line starts at the first populated interval and keeps a constant fitted slope until it reaches a strike bound.
- **Decaying** needs at least three populated intervals per side. Observation weights halve for every 30 minutes of age. The line starts at the latest observed centroid, and its fitted slope halves every 30 minutes from that point.

Each projection stays between the lowest and highest strikes with eligible traded volume for its own side in the selected session slice. A flat segment at a boundary means the fitted trend has reached that limit.

**Last** shows up to 100 five-minute chart slots by default. It keeps recent observations and fills the remaining slots with the projection up to the session close. If observations fill the window, the chart leaves one slot for the projection when one is available and the limit is at least two. The calculation and cash-close projections use the full source slice. Set the field to zero or leave it empty to see the full chart.

Chart slots start at the left of the plot and retain their spacing when the window resizes. Scroll horizontally when the selected range is wider than the card.

The widget includes extended-hours tape by default. Enable **RTH Only** to limit the chart and the projection fit to regular cash-index hours. With extended hours enabled, tape prices may carry the last reported index value, and prints at or after the cash close do not enter that day's projection.

## Runtime Data

Both option-flow widgets use the normal `timeseries-custom` / uPlot path. MCP/open-runtime inspection exposes them as chart runtime data with `pointMeta` arrays.

The datasource itself is exposed through the generic preload bridge:

```js
window.appBridge.getDataSourceSnapshot('tape-contract', config)
```

The main-process IPC handler is registered by the datasource plugin as:

```text
tape-contract:get-snapshot
```

## Tests

Relevant tests:

- `test/tape-contract-receiver.test.cjs`
- `test/option-flow-tick-calculations.test.mjs`
- `test/snapshot-trim.test.mjs`

Useful checks:

```bash
node --check src\plugins\tape-contract-datasource\main.cjs
node --check src\plugins\tape-contract-datasource\receiver.cjs
node --check src\renderer\app.js
npm test
```


## Underlying price overlay and time axis

All four Flow widgets (TICK, Balanced TICK, Gamma Flow and Gamma Imbalance)
provide a `BA` checkbox backed by `config.showUnderlying` (boolean, default `false`).
The setting is saved separately for each widget. When enabled, runtime datasets
append an `Underlying` series (`seriesKey: "underlying"`, `yAxisID: "underlying"`)
without changing the indices of existing flow series. Its `pointMeta` matches the
flow observations. The renderer draws this muted gray line behind the flow on an
independent right price axis with two decimal places and no additional grid.
The checkbox controls its visibility; it has no separate legend toggle.
Gamma Imbalance retains its separate IV Pressure Z axis alongside the price axis.

TICK and Balanced TICK use each point's calculated `px`; Gamma widgets use
`currentSpot`. Flow filters, cumulative mode and moving-window sums do not
transform the underlying price. Missing prices remain `null`, with gaps in the
line and no zero substitution or additional forward filling. TICK's `From` and
`Last` controls trim all series together.

The X axis displays local computer time as `HH:mm:ss` from the original point
`timestamp`, including on Gamma widgets. Labels are thinned automatically to fit
the chart width and only mark whole observation indices. Observations remain
equally spaced, even when elapsed time between them differs.
