# VenusPilot for Homey (`com.justin.venuspilot.app`)

Minimalist **Homey SDK 3** app in pure Node.js (zero runtime npm dependencies, built-in `fetch`) that integrates a VenusPilot-managed home battery as a first-class **Home Battery** in Homey and **Homey Energy**.

## Architecture

- Communicates **exclusively via local HTTP** with the VenusPilot REST API (default `http://192.168.1.62:8080`).
- **No** Modbus TCP (`:502`), **no** direct connection to the Marstek battery, and **no** competing optimization logic. VenusPilot remains the single controller and Modbus client.

## Features

- Official Homey Energy `homeBattery` support (`meter_power.charged` / `meter_power.discharged`, `measure_battery`, `measure_power`, `battery_charging_state`).
- Null-safe polling (`GET /api/status`) with 5 s timeout and availability tracking (marks unavailable after 3 consecutive failures).
- Custom capabilities for operating mode (`venuspilot_mode`), daily savings (`venuspilot_savings_today`), Shadow Mode (`venuspilot_dry_run`), and circuit breaker / system alarm (`alarm_generic`).
- Flow cards:
  - **When:** VenusPilot mode changed (`venuspilot_mode_changed`)
  - **Then:** Report EV charging status (`notify_ev_charging` → `POST /api/ev`)
  - **Then:** Set manual battery mode (`set_battery_override` → `POST /api/override`)
  - **Then:** Send current solar power (`push_pv_power` → `POST /api/pv`)

## Development & Validation

```bash
npm test
npx homey app build && npx homey app validate --level publish
```
