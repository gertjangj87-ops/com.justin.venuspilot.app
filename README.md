# VenusPilot for Homey (`com.justin.venuspilot.app`)

Minimalist **Homey SDK 3** app in pure Node.js (zero runtime npm dependencies, built-in `fetch`) that integrates a VenusPilot-managed home battery as a first-class **Home Battery** in Homey and **Homey Energy**.

## Architecture

- Communicates **exclusively via local HTTP** with the VenusPilot REST API (e.g. `http://192.168.1.x:8080`).
- **No** Modbus TCP (`:502`), **no** direct connection to the battery, and **no** competing optimization logic. VenusPilot remains the single controller and Modbus client.
- Multi-tier polling: lightweight `/api/live` (default every `10 s`), `/api/status` (every `60 s`), and `/api/schedule` (every `5 min` or immediately on mode/quarter change), with automatic `404` fallback for older VenusPilot versions.

## Features

- **Official Homey Energy `homeBattery` support:** `measure_battery`, `measure_power`, `battery_charging_state`, `meter_power.charged`, `meter_power.discharged`, and `measure_voltage`.
- **Simulator-safe Energy protection:** Optional `block_simulator_energy` setting (enabled by default) actively clears Homey Energy capabilities to `null` while VenusPilot runs in simulator mode, keeping Homey Energy & Insights clean while dashboard widgets still display simulated values.
- **Full VenusPilot insights:** Operating mode (`venuspilot_mode`), manual override picker (`venuspilot_override_mode`), decision reason, buy/sell EPEX prices, target SoC, battery marginal energy value (`€/kWh`), expected solar spill today (`kWh`), PV curtailment recommendation (`venuspilot_curtail_pv`), Home/Away state (`venuspilot_home_state`), daily savings, measured RTE, days since 100% balance, Shadow Mode, and detailed system alarms.
- **Two read-only Native Homey Dashboard Widgets** (with multi-device picker, dark/light theme, and offline/stale detection):
  - **VenusPilot Live:** Real-time animated SVG energy flow hub (Solar, Grid, Home, Battery), PV-charging indicator, ETA, and daily totals.
  - **VenusPilot Forecast:** Interactive `12h`/`24h`/`36h` LP schedule chart with Fritsch–Carlson monotone SoC curve, PV forecast overlay, buy/export price toggle, and mobile touch scrubbing.
- **Flow Cards:**
  - **When (Triggers):** Operating mode changed (`operating_mode_changed`), System alarm changed (`venuspilot_alarm_changed`), PV curtailment advice changed (`curtail_pv_changed`).
  - **And (Conditions):** Operating mode is, Manual override active, EV charging pause active, Tomorrow prices available, System alarm active, PV curtailment recommended, Home/Away state is.
  - **Then (Actions):** Report EV charging status (`notify_ev_charging` → `POST /api/ev`), Set manual battery mode (`set_battery_override` → `POST /api/override`), Send current solar power (`push_pv_power` → `POST /api/pv`), Set Home/Away presence (`set_home_state` → `POST /api/state`).
- **Pairing & Repair:** Validates both connectivity (`GET /api/status`) and `X-API-Key` authentication (`GET /api/logs?limit=1`) during pairing and repair.

## Development & Validation

```bash
npm test
npx homey app build && npx homey app validate --level publish
```
