# indepstate-vol

Electron dashboard for volatility analytics with pluggable data providers and pluggable widgets.

The standalone `SPX IV / RV` widget supports interchangeable local, FRED, Cboe, and Yahoo market-data providers. It can run in local, remote, or hybrid cached mode for VIX9D vs SPX RV 9D, VIX vs SPX RV 30D, and custom horizons.

`COR. Correlation HAR` forecasts the next 21 sessions of realized correlation using RC5, RC10, RC21 and EWMA10, with persistent issued forecasts and subsequent outcomes. See [COR. Correlation HAR](docs/correlation-har.md).

## Run

```bash
npm install
npm start
```

TradingView session cookies can be configured in `Documents/IS-VOL/config.json`, created automatically on first launch. See [TradingView configuration](docs/tradingview-configuration.md).

## Current Implementation

- **Provider abstraction**: the renderer keeps a `providers[providerKey]` map. The current live option-chain provider is `TradingViewProvider`.
- **Tape Contract datasource**: the `tape-contract` provider receives `tape.contract.csv.v1` option-flow batches over local HTTP and drains deduped records into tab history. Details: [Tape Contract Datasource](docs/tape-contract-datasource.md).
- **Local. Tape Dumps** loads saved SpotGamma CSV trades for a selected filter and date range on a Flow tab. See [Local. Tape Dumps](docs/local-tape-dumps.md).
- **Widget abstraction**: each widget lives in `src/renderer/widgets/` and is composed through the central widget registry.
- **Widget data outputs**: widgets can publish structured outputs for other widgets to consume. This makes derived widgets depend on widget contracts instead of recalculating upstream logic. Details: [Widget Data Contracts](docs/widget-data-contracts.md).
- **Widget events and plugins**: widgets declare interaction event contracts and publish demand-driven events through scoped event ports. App plugins subscribe to those events for side effects such as clipboard commands. Details: [Widget Event Contracts](docs/widget-event-contracts.md).
- **Widget plugin extensions**: renderer plugins can add per-widget controls and subscribe to widget data publish events without moving side effects into widgets. Details: [Widget Plugin Extensions](docs/widget-plugin-extensions.md).
- **nDate generic engine**: put/call nDate widgets are created from one generic parameterized implementation.
- **Metric abstraction**: metric definitions (`key` + `compute`) live in `src/renderer/widgets/metrics.js` and are passed into providers for calculation.
- **Dashboard tabs**: each tab stores its own provider config and widget list.
- **State persistence**: tab layout and config are saved to Electron `userData/dashboard-state.json` and restored on the next launch.
- **Open UI MCP proxy**: while the app is running, agents can inspect loaded dashboard tabs, widgets, and widget datasets through the local MCP endpoint. Details: [MCP Server](docs/mcp-server.md).
- **Profiling**: optional tick/render/I/O profiler for diagnosing live-session stalls. Details: [Profiling](docs/profiling.md).

## Included Widgets

- **Flow. Gamma Flow**: signed SPX 0DTE trade gamma with executed and revalued modes. **Flow. Gamma Imbalance**: raw imbalance, IV confirmation and relative convexity demand. Details: [Flow Gamma Widgets](docs/option-flow-gamma-widgets.md).

- **Straddle. ATM**: text widget for the selected symbol and expiry tenor. It selects expiry, picks the ATM call/put pair, calculates the ATM straddle, implied move, expected range, ATM IV, quote quality, and comparison state. `ATM K` accepts an exact strike or `ATM`. Optional snapshot persistence is provided by the [ATM Straddle Snapshot Plugin](docs/atm-straddle-snapshot-plugin.md). Details: [Straddle. ATM Widget](docs/atm-straddle-widget.md).
- **Straddle. Daily Price**: chart widget from persisted ATM straddle snapshots. It plots one point per day for each configured tenor + local `HH:mm` line. Details: [ATM Straddle Snapshot Plugin](docs/atm-straddle-snapshot-plugin.md).
- **Straddle. Dynamics**: chart widget from persisted ATM straddle snapshots. It overlays intraday straddle price paths for saved days in a date range and optional local time window. Details: [ATM Straddle Snapshot Plugin](docs/atm-straddle-snapshot-plugin.md).
- **Vol Upfront**: chart and table widget that reads Straddle. ATM widgets on the same tab and calculates adjacent forward volatility segments. Details: [Vol Upfront Widget](docs/vol-upfront-widget.md).
- **ATM Call-Put Skew**: time series for `dAtm = callATM.iv - putATM.iv`.
- **+/-3 Strike Put-Call Skew**: time series for `dTail = put(-steps).bid_iv - call(+steps).bid_iv`.
- **nDate Put Skew**: put `bid_iv` by a configurable strike ladder from a base strike, with `E1`, `E2`, and `SR` controls for expiry range and strike pattern. `S` accepts an exact strike or `ATM`. History overlay details: [nDate History Overlays](docs/ndate-history-overlays.md).
- **nDate Call Skew**: call-side counterpart of nDate Put Skew. `S` accepts an exact strike or `ATM`.
- **nDate Skew Bid Put / Call**: nDate skew variants that chart option bid values instead of bid IV. `S` accepts an exact strike or `ATM`.
- **nDate Skew BidIV Ratio**: ratio widget for symmetric strikes around a reference level: `(putBid / putIV) / (callBid / callIV)`. `S` accepts an exact strike or `ATM`.
- **IV Current**: time series for IV at a selected strike. The `S` control accepts an exact strike or `ATM`.
- **IV Dynamics**: heatmap widget for intraday changes in IV or IV minus ATM across configurable put/call deltas.
- **Skew. 0DTE**: intraday put-minus-call IV skew and both wings relative to ATM, with configurable symmetric delta. Details: [Skew. 0DTE](docs/zero-dte-skew.md).
- **Skew. Multi-Expiry**: skew lines for fixed expiration dates with shared delta and automatic history persistence across restarts and datasource resets. Details: [Skew. Multi-Expiry](docs/multi-expiry-skew.md).
- **Skew. Overview** shows the latest TradingView smile, term structure, and strike table with ATM, skew, butterfly, and slope metrics. [Skew. Overview](docs/skew-overview.md)
- **Spread Optimizer**: table widget that ranks candidate vertical spreads by configurable risk, liquidity, and regime inputs.
- **SPX IV / RV**: standalone table and chart widget for implied-vs-realized volatility comparisons.
- **COR. Realized Correlation**: standalone RC5/RC10/RC21 and configurable EWMA charts for the current Top 50 IVV basket, with COR1M and correlation spread. Details: [COR. Realized Correlation](docs/realized-correlation.md).
- **VIX. Response** shows daily actual and expected VIX changes given the SPX return, plus the residual. Details in [VIX. Response](docs/vix-response.md).
- **VIX. VIXEQ Dynamics** shows VIXEQ, VIX, their spread and COR1M, with a market regime panel linked to same-tab VIX Response. Details in [VIX. VIXEQ Dynamics](docs/vixeq-dynamics.md).
- **Analysis. Sell-off Exhaustion Monitor** compares selling pressure in SPX with volatility, credit and breadth from local journal notes. Details in [Sell-off Exhaustion Monitor](docs/sell-off-exhaustion-monitor.md).
- **Flow. TICK**: four-line option-flow chart for bought/sold calls and puts from `tape-contract` snapshots, filtered by observed strikes around tape `underlying_price`, with cumulative/trailing MA modes and display-only point window controls. Details: [Tape Contract Datasource](docs/tape-contract-datasource.md).
- **Flow. Balanced TICK**: four-line option-flow balance chart for calls, puts, directional balance (`Calls balance - Puts balance`), and imbalance ratio over the same ATM strike window as `Flow. TICK`, with cumulative/trailing MA modes and display-only point window controls. Details: [Tape Contract Datasource](docs/tape-contract-datasource.md).
- **Flow. Delta** shows cumulative signed SpotGamma delta in USD for SPX/SPXW, with All and 0DTE modes and a session coverage status. [Tape Contract Datasource](docs/tape-contract-datasource.md#flow-delta-widget)
- **Flow. Strike Centroids** shows SPX candles, 0DTE call and put centroids, and projections to each session close. [Tape Contract Datasource](docs/tape-contract-datasource.md#flow-strike-centroids-widget)
- **Flow. Tape** shows BUY, SELL and net traded contracts by strike for Calls and Puts using live or archived tape. [Tape Contract Datasource](docs/tape-contract-datasource.md#flow-tape-widget)

Tabs support multiple providers with automatic widget routing and separate source settings. See [Multiple data sources](docs/multiple-data-sources.md).

Widgets automatically fill free space beside taller cards while retaining their existing widths. On narrow screens they form one column; drag order sets placement priority, and later cards may move up to fill gaps.

## Tests

```bash
npm test
```
