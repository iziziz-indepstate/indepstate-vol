# Local. Tape Dumps

Use **Local. Tape Dumps** to view archived trades in the dashboard's Flow widgets. Each tab can use one dump suffix and its own trade date range. Keep a second tab on [Tape Contract](tape-contract-datasource.md) to view live data alongside the archive.

## Set up an archive tab

1. Add any **Flow.** widget to the tab and expand **Data**.
2. Set **Flow data source** to **Local. Tape Dumps**. This applies to every Flow widget on the tab.
3. In **Tape dumps folder**, enter the absolute path to the folder containing the export files. The SpotGamma Tape Dump skill normally writes them to the `x. Data` folder in the `indepstate` repository.
4. In **Flow Dump Suffix**, enter the part of the filename between the capture date and `-flow.csv`. For `2026-12-11-weekly-50k-flow.csv`, enter `weekly-50k`, which is also the default. Another example is `spx-1dte-50k`.
5. Set **Trade date from** and **Trade date through**. Both dates are inclusive. Supply one bound to leave the other end open. Clear both fields to load the latest trade date available for the selected filter.

6. Click **Refresh once** to load the archive.

The app restores the archive settings on restart. Use **Refresh once** to load data after opening the app, changing settings, or adding exports to the folder.

## Dates and chart behavior

The source selects trades by the execution date in each CSV row. The date at the start of the filename identifies the capture. For example, a trade dated December 10 in `2026-12-11-weekly-50k-flow.csv` appears when December 10 is selected.

Flow charts use the whole selected range. Time series spanning multiple days show dates and times on the horizontal axis, with dashed vertical lines at day boundaries. **Flow. Delta** and **Flow. Strike Centroids** use New York time (ET). Other time series use the dashboard computer's local time. Where a widget offers a **Session** window, its calculation starts fresh at each session boundary.

| Widget | Archive behavior |
| --- | --- |
| Flow. TICK and Flow. Balanced TICK | Use the executed trades and the observed strikes in the selected filter. |
| Flow. Tape | Combines traded contracts by strike, Call or Put, and BUY or SELL across the selected range. With 0DTE enabled, expiration must match the trade's execution date in New York. |
| Flow. Delta | Uses signed USD delta for eligible SPX and SPXW trades in the regular session. Each session has its own cumulative series. |
| Flow. Strike Centroids | Uses the full source slice and fits a separate projection for each session. SPX candles use the prices in the archived tape. |
| Flow. Gamma Flow | Uses **Executed Gamma** from the saved trades. |
| Flow. Gamma Imbalance | Shows **Raw B** from executed gamma. Revaluation and IV confirmation require historical quotes and calibrations and remain available through the live source. |

## Supported files

Use the current SpotGamma Flow Data CSV format with filenames of the form `YYYY-MM-DD-{filter}-flow.csv`. The loader reads files directly in the configured folder. It uses the current headers, including `gamma`, `oi` and `tape_id`, and dated execution timestamps such as `2026-12-10 23:53:55`. The dashboard reports older versions as unsupported. Paired `-contract.csv` files contain capture-time aggregates and are optional for the archive.

The adapter normalizes trade fields, merges overlapping captures using trade contents, and groups executions into minute snapshots for the Flow widgets. It preserves the `ETH` segment marker and interprets those wall-clock timestamps using the capture's time zone, with `Asia/Nicosia` as the exporter default.

If the dashboard reports no trades, check that the filter matches the filename and that the range includes dates from the trade rows. The source status also reports unsupported CSV files and unreadable rows.
