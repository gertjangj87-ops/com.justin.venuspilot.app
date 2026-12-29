'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const {
  normalizeBaseUrl,
  computePower,
  deriveChargingState,
  extractAlarmState,
  extractAlarmDetail,
  extractBatteryLimits,
  formatPowerLimits,
  extractActiveScheduleSlot,
  resolveEffectiveReason,
  mapTelemetryToCapabilities,
  mapStatusToCapabilities,
  mapScheduleToCapabilities,
  getLive,
  getStatus,
  getSchedule,
  verifyApiKey,
  postEvStatus,
  postHomeState,
  postOverride,
  postPvPower,
} = require('../lib/venuspilot-api');

test('normalizeBaseUrl strips trailing slashes and validates protocol', () => {
  assert.equal(normalizeBaseUrl('http://192.168.1.62:8080/'), 'http://192.168.1.62:8080');
  assert.equal(normalizeBaseUrl('  https://vp.local:8443///  '), 'https://vp.local:8443');
  assert.throws(() => normalizeBaseUrl(''), /required/i);
  assert.throws(() => normalizeBaseUrl('ftp://192.168.1.62'), /http/i);
  assert.throws(() => normalizeBaseUrl('not-a-url'), /invalid/i);
});

test('computePower handles invertPower, zero, negative zero, and null', () => {
  assert.equal(computePower(1200, false), 1200);
  assert.equal(computePower(-800, false), -800);
  assert.equal(computePower(1200, true), -1200);
  assert.equal(computePower(-800, true), 800);
  assert.equal(Object.is(computePower(0, true), 0), true);
  assert.equal(computePower(null, false), null);
  assert.equal(computePower(undefined, true), null);
  assert.equal(computePower(Number.NaN, false), null);
});

test('deriveChargingState applies 25 W deadband and null safety', () => {
  assert.equal(deriveChargingState(26), 'charging');
  assert.equal(deriveChargingState(25), 'idle');
  assert.equal(deriveChargingState(0), 'idle');
  assert.equal(deriveChargingState(-25), 'idle');
  assert.equal(deriveChargingState(-26), 'discharging');
  assert.equal(deriveChargingState(null), 'idle');
});

test('extractAlarmState and extractAlarmDetail report structured flags', () => {
  assert.equal(extractAlarmState({}), false);
  assert.equal(extractAlarmDetail({}), 'None');

  const multi = {
    alarms: {
      any_active: true,
      battery_unreachable: true,
      meter_stale: true,
      epex_fallback: false,
    },
    circuit_breaker_open: true,
  };
  assert.equal(extractAlarmState(multi), true);
  assert.equal(
    extractAlarmDetail(multi),
    'Battery unreachable, Smart meter stale, Circuit breaker open',
  );
});

test('mapStatusToCapabilities is null-safe when physical battery is not yet connected', () => {
  const preHardwarePayload = {
    dry_run: true,
    active_mode: 'HOLD',
    ev_charging: false,
    override_active: false,
    override: null,
    circuit_breaker_open: false,
    battery: {
      soc_pct: null,
      ac_power_w: null,
      voltage_v: null,
      total_charge_kwh: null,
      total_discharge_kwh: null,
      circuit_breaker_open: false,
    },
    savings_today_eur: 0.0,
    tomorrow_prices_available: false,
  };

  const mapped = mapStatusToCapabilities(preHardwarePayload);
  assert.equal('measure_battery' in mapped, false);
  assert.equal('measure_power' in mapped, false);
  assert.equal('measure_voltage' in mapped, false);
  assert.equal('meter_power.charged' in mapped, false);
  assert.equal('meter_power.discharged' in mapped, false);
  assert.equal(mapped.battery_charging_state, 'idle');
  assert.equal(mapped.venuspilot_mode, 'HOLD');
  assert.equal(mapped.venuspilot_override_mode, 'AUTO');
  assert.equal(mapped.venuspilot_override_active, false);
  assert.equal(mapped.venuspilot_ev_charging, false);
  assert.equal(mapped.venuspilot_savings_today, 0);
  assert.equal(mapped.venuspilot_tomorrow_prices, false);
  assert.equal(mapped.venuspilot_dry_run, true);
  assert.equal(mapped.alarm_generic, false);
  assert.equal(mapped.venuspilot_alarm_detail, 'None');
});

test('mapStatusToCapabilities and mapTelemetryToCapabilities map insights and invertPower', () => {
  const payload = {
    dry_run: false,
    active_mode: 'CHARGE',
    ev_charging: false,
    override_active: true,
    override: { mode: 'CHARGE', until_utc: '2026-12-25T16:00:00Z' },
    days_since_balance: 5.4,
    tomorrow_prices_available: true,
    alarms: { any_active: true, epex_fallback: true },
    battery: {
      soc_pct: 64.5,
      ac_power_w: 1500,
      voltage_v: 52.4,
      total_charge_kwh: 123.45,
      total_discharge_kwh: 98.76,
      circuit_breaker_open: false,
    },
    calibration: {
      measured_rte_pct: 81.2,
    },
    savings_today_eur: 2.34,
  };

  const normal = mapStatusToCapabilities(payload, { invertPower: false });
  assert.equal(normal.measure_battery, 64.5);
  assert.equal(normal.measure_power, 1500);
  assert.equal(normal.battery_charging_state, 'charging');
  assert.equal(normal['meter_power.charged'], 123.45);
  assert.equal(normal['meter_power.discharged'], 98.76);
  assert.equal(normal.measure_voltage, 52.4);
  assert.equal(normal.venuspilot_mode, 'CHARGE');
  assert.equal(normal.venuspilot_override_mode, 'CHARGE');
  assert.equal(normal.venuspilot_override_active, true);
  assert.equal(normal.venuspilot_measured_rte, 81.2);
  assert.equal(normal.venuspilot_days_since_balance, 5.4);
  assert.equal(normal.venuspilot_tomorrow_prices, true);
  assert.equal(normal.venuspilot_savings_today, 2.34);
  assert.equal(normal.venuspilot_dry_run, false);
  assert.equal(normal.alarm_generic, true);
  assert.equal(normal.venuspilot_alarm_detail, 'EPEX price fallback');

  const inverted = mapTelemetryToCapabilities(payload, { invertPower: true });
  assert.equal(inverted.measure_power, -1500);
  assert.equal(inverted.battery_charging_state, 'discharging');
});

test('mapScheduleToCapabilities extracts active slot reason, prices, and target SoC', () => {
  const now = Date.now();
  const schedule = {
    slots: [
      {
        start_utc: new Date(now - 10 * 60 * 1000).toISOString(),
        end_utc: new Date(now + 5 * 60 * 1000).toISOString(),
        reason: 'Charging in cheap valley',
        price_buy_eur: 0.182,
        price_sell_eur: 0.095,
        target_soc_pct: 90,
      },
      {
        start_utc: new Date(now + 5 * 60 * 1000).toISOString(),
        end_utc: new Date(now + 20 * 60 * 1000).toISOString(),
        reason: 'Later slot',
        price_buy_eur: 0.4,
        price_sell_eur: 0.25,
        target_soc_pct: 40,
      },
    ],
  };

  const mapped = mapScheduleToCapabilities(schedule);
  assert.deepEqual(mapped, {
    venuspilot_reason: 'Charging in cheap valley',
    venuspilot_price_buy: 0.182,
    venuspilot_price_sell: 0.095,
    venuspilot_target_soc: 90,
  });
});

test('HTTP client supports /api/live, /api/status, /api/schedule, /api/logs, /api/ev, /api/override, and /api/pv', async (t) => {
  const received = [];

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      received.push({
        method: req.method,
        url: req.url,
        apiKey: req.headers['x-api-key'] || null,
        body: body ? JSON.parse(body) : null,
      });

      if (req.url === '/api/logs?limit=1') {
        if (req.headers['x-api-key'] !== 'secret-123') {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ detail: 'Invalid API key' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ source: 'all', count: 0, items: [] }));
        return;
      }

      if (req.url === '/api/live') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ active_mode: 'HOLD', dry_run: true }));
        return;
      }

      if (req.url === '/api/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ active_mode: 'HOLD', dry_run: true }));
        return;
      }

      if (req.url === '/api/schedule') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ slots: [] }));
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/`;

  assert.equal((await getLive(baseUrl)).active_mode, 'HOLD');
  assert.equal((await getStatus(baseUrl)).active_mode, 'HOLD');
  assert.deepEqual(await getSchedule(baseUrl), { slots: [] });

  assert.equal(await verifyApiKey(baseUrl, 'secret-123'), true);
  await assert.rejects(() => verifyApiKey(baseUrl, 'wrong'), /401/);

  await postEvStatus(baseUrl, 'secret-123', true, 7400);
  await postEvStatus(baseUrl, '', false);
  await postOverride(baseUrl, 'secret-123', 'CHARGE', {
    durationMinutes: 90,
    chargePowerW: 800,
    targetSocPct: 95,
    force: true,
  });
  await postOverride(baseUrl, 'secret-123', 'AUTO', { durationMinutes: 90 });
  await postPvPower(baseUrl, 'secret-123', 3150);

  const posts = received.filter((item) => item.method === 'POST');
  assert.deepEqual(posts, [
    {
      method: 'POST',
      url: '/api/ev',
      apiKey: 'secret-123',
      body: { charging: true, power_w: 7400 },
    },
    {
      method: 'POST',
      url: '/api/ev',
      apiKey: null,
      body: { charging: false },
    },
    {
      method: 'POST',
      url: '/api/override',
      apiKey: 'secret-123',
      body: {
        mode: 'CHARGE',
        duration_minutes: 90,
        charge_power_w: 800,
        target_soc_pct: 95,
        force: true,
      },
    },
    {
      method: 'POST',
      url: '/api/override',
      apiKey: 'secret-123',
      body: { mode: 'AUTO' },
    },
    {
      method: 'POST',
      url: '/api/pv',
      apiKey: 'secret-123',
      body: { power_w: 3150 },
    },
  ]);
});

test('repo hygiene, pair HTML safety, and Flow trigger non-collision', () => {
  const html = fs.readFileSync(
    path.join(__dirname, '..', 'drivers', 'battery', 'pair', 'configure.html'),
    'utf8',
  );
  assert.equal(html.includes('innerHTML'), false);
  assert.equal(html.includes('192.168.1.62'), false);

  const settings = fs.readFileSync(
    path.join(__dirname, '..', 'drivers', 'battery', 'driver.settings.compose.json'),
    'utf8',
  );
  assert.equal(settings.includes('192.168.1.62'), false);

  const flow = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'drivers', 'battery', 'driver.flow.compose.json'), 'utf8'),
  );
  const triggerIds = flow.triggers.map((t) => t.id);
  assert.equal(triggerIds.includes('venuspilot_mode_changed'), false);
  assert.equal(triggerIds.includes('operating_mode_changed'), true);
  assert.equal(triggerIds.includes('venuspilot_alarm_changed'), true);
  assert.equal(triggerIds.includes('curtail_pv_changed'), true);
  assert.equal(flow.conditions.length, 7);

  const pkg = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'),
  );
  assert.deepEqual(pkg.dependencies || {}, {});

  const widgetHtml = fs.readFileSync(
    path.join(__dirname, '..', 'widgets', 'schedule', 'public', 'index.html'),
    'utf8',
  );
  assert.equal(widgetHtml.includes('innerHTML'), false);
  assert.equal(widgetHtml.includes('touch-action: pan-y'), true);
  assert.equal(widgetHtml.includes('pointercancel'), true);
  assert.equal(widgetHtml.includes('visibilitychange'), true);
  assert.equal(widgetHtml.includes('is_predicted'), true);

  const liveWidgetHtml = fs.readFileSync(
    path.join(__dirname, '..', 'widgets', 'live', 'public', 'index.html'),
    'utf8',
  );
  assert.equal(liveWidgetHtml.includes('innerHTML'), false);
  assert.equal(liveWidgetHtml.includes('visibilitychange'), true);
});

test('postPvPower clamps negative standby Watts to 0 and rejects unknown enum modes in telemetry', async (t) => {
  const bodies = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      bodies.push(body ? JSON.parse(body) : null);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  await postPvPower(baseUrl, 'k', -4.5);
  await postPvPower(baseUrl, 'k', 250000);
  assert.deepEqual(bodies, [{ power_w: 0 }, { power_w: 100000 }]);

  // Simulator mode with blockSimulatorEnergy=true actively clears Homey Energy capabilities to null
  const simBlocked = mapTelemetryToCapabilities({
    active_mode: 'DISCHARGE',
    battery: {
      simulated: true,
      soc_pct: 14,
      ac_power_w: -800,
      total_charge_kwh: 0.3,
      total_discharge_kwh: 2.062,
    },
  }, { blockSimulatorEnergy: true });
  assert.equal(simBlocked.venuspilot_simulated, true);
  assert.equal(simBlocked.measure_battery, null);
  assert.equal(simBlocked.measure_power, null);
  assert.equal(simBlocked['meter_power.charged'], null);
  assert.equal(simBlocked['meter_power.discharged'], null);
  assert.equal(simBlocked.battery_charging_state, 'idle');

  // Simulator mode with blockSimulatorEnergy=false writes values rounded to 2 decimals
  const simAllowed = mapTelemetryToCapabilities({
    active_mode: 'DISCHARGE',
    battery: {
      simulated: true,
      soc_pct: 14,
      ac_power_w: -800,
      total_charge_kwh: 0.3,
      total_discharge_kwh: 2.062,
    },
  }, { blockSimulatorEnergy: false });
  assert.equal(simAllowed.measure_battery, 14);
  assert.equal(simAllowed.measure_power, -800);
  assert.equal(simAllowed['meter_power.discharged'], 2.06);

  // Unknown future mode should be ignored instead of breaking Homey enum capability
  const mappedUnknown = mapTelemetryToCapabilities({ active_mode: 'FUTURE_MODE' });
  assert.equal('venuspilot_mode' in mappedUnknown, false);

  // Expired schedule slots return null instead of stale prices
  const expired = extractActiveScheduleSlot({
    slots: [{
      start_utc: '2020-01-01T00:00:00Z',
      end_utc: '2020-01-01T00:15:00Z',
      reason: 'Ancient slot',
    }],
  });
  assert.equal(expired, null);

  // Effective reason reflects manual override & EV_PAUSE
  assert.match(
    resolveEffectiveReason({
      activeMode: 'CHARGE',
      overrideActive: true,
      override: { mode: 'CHARGE', until_utc: '2026-12-25T23:45:00Z' },
      slotReason: 'Holding for evening peak',
      timezone: 'UTC',
    }),
    /Manual override: CHARGE \(until 23:45\)/,
  );
  assert.match(
    resolveEffectiveReason({ activeMode: 'EV_PAUSE', evCharging: true, slotReason: 'Holding' }),
    /EV charging active/i,
  );
});

test('both Live and Forecast widget APIs are read-only and support device_id selection with fallback', async () => {
  const liveApi = require('../widgets/live/api');
  const forecastApi = require('../widgets/schedule/api');

  const fakeDevice1 = {
    getId: () => 'dev-1',
    getData: () => ({ id: 'dev-1' }),
    getAvailable: () => true,
    async getDashboardSnapshot({ maxHours }) {
      return {
        device_name: 'Battery 1',
        active_mode: 'HOLD',
        pv_charging: true,
        pv_charge_w: 850,
        today: { charged_kwh: 4.2, discharged_kwh: 3.1, pv_kwh: 6.4, grid_import_kwh: 5.0, grid_export_kwh: 1.8, savings_eur: 1.45 },
        maxHours,
        slots: [{ mode: 'HOLD' }],
      };
    },
  };
  const fakeDevice2 = {
    getId: () => 'dev-2',
    getData: () => ({ id: 'dev-2' }),
    getAvailable: () => true,
    async getDashboardSnapshot({ maxHours }) {
      return {
        device_name: 'Battery 2',
        active_mode: 'CHARGE',
        pv_charging: false,
        pv_charge_w: 0,
        today: { charged_kwh: 1.0, discharged_kwh: 0.5, pv_kwh: 0.0, grid_import_kwh: 2.0, grid_export_kwh: 0.0, savings_eur: 0.25 },
        maxHours,
        slots: [{ mode: 'CHARGE' }],
      };
    },
  };
  const fakeHomey = {
    drivers: {
      getDriver(id) {
        assert.equal(id, 'battery');
        return { getDevices: () => [fakeDevice1, fakeDevice2] };
      },
    },
  };

  assert.equal('setOverride' in liveApi, false);
  assert.equal('setOverride' in forecastApi, false);

  // Fallback to first available device when device_id is omitted
  const live = await liveApi.getLive({ homey: fakeHomey });
  assert.equal(live.configured, true);
  assert.equal(live.device_name, 'Battery 1');
  assert.equal('slots' in live, false);
  assert.equal(live.pv_charging, true);
  assert.equal(live.pv_charge_w, 850);
  assert.equal(live.today.pv_kwh, 6.4);

  // Explicit device_id picks the matching battery device
  const live2 = await liveApi.getLive({ homey: fakeHomey, query: { device_id: 'dev-2' } });
  assert.equal(live2.device_name, 'Battery 2');
  assert.equal(live2.active_mode, 'CHARGE');

  const forecast = await forecastApi.getForecast({ homey: fakeHomey, query: { hours: '36', device_id: 'dev-2' } });
  assert.equal(forecast.configured, true);
  assert.equal(forecast.device_name, 'Battery 2');
  assert.equal(forecast.maxHours, 36);
  assert.equal(forecast.slots.length, 1);
});

test('postHomeState and rc.14 status/live fields map cleanly and validate enum values', async (t) => {
  const received = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      received.push({ url: req.url, key: req.headers['x-api-key'], body: body ? JSON.parse(body) : null });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, home_state: 'away' }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  await postHomeState(baseUrl, 'sec', 'away', 48);
  await postHomeState(baseUrl, 'sec', 'home', 48);
  await assert.rejects(() => postHomeState(baseUrl, 'sec', 'vacation'), /Invalid home state/i);

  assert.deepEqual(received, [
    { url: '/api/state', key: 'sec', body: { state: 'away', ttl_hours: 48 } },
    { url: '/api/state', key: 'sec', body: { state: 'home' } },
  ]);

  const mapped = mapStatusToCapabilities({
    active_mode: 'HOLD',
    home_state: 'away',
    curtail_pv_recommended: true,
    marginal_energy_value_eur_kwh: 0.2984,
    expected_solar_spill_today_kwh: 2.45,
  });
  assert.equal(mapped.venuspilot_home_state, 'away');
  assert.equal(mapped.venuspilot_curtail_pv, true);
  assert.equal(mapped.venuspilot_energy_value, 0.2984);
  assert.equal(mapped.venuspilot_solar_spill_today, 2.45);

  const unknownState = mapTelemetryToCapabilities({ home_state: 'invalid_state' });
  assert.equal('venuspilot_home_state' in unknownState, false);
});

test('rc.20 battery 2-tier power limits extract and format accurately with < rc.20 fallback', () => {
  // 2-tier charge + 1-tier discharge (low_tier_w >= max_discharge_w)
  const mixed = {
    max_charge_w: 2500,
    max_discharge_w: 1200,
    charge_low_tier_w: 1500,
    charge_high_tier_rte_penalty: 0.03,
    discharge_low_tier_w: 1500,
    discharge_high_tier_rte_penalty: 0.03,
  };
  assert.equal(formatPowerLimits(mixed), 'Chg 1500/2500W (-3%) · Dis 1200W');
  assert.equal(formatPowerLimits(mixed, { chg: 'Laad', dis: 'Ontl' }), 'Laad 1500/2500W (-3%) · Ontl 1200W');

  // 1-tier when penalty === 0
  assert.equal(
    formatPowerLimits({
      max_charge_w: 2500,
      max_discharge_w: 2500,
      charge_low_tier_w: 1500,
      charge_high_tier_rte_penalty: 0,
      discharge_low_tier_w: 1500,
      discharge_high_tier_rte_penalty: 0,
    }),
    'Chg 2500W · Dis 2500W',
  );

  // 2-tier both directions
  assert.equal(
    formatPowerLimits({
      max_charge_w: 2500,
      max_discharge_w: 2500,
      charge_low_tier_w: 1500,
      charge_high_tier_rte_penalty: 0.03,
      discharge_low_tier_w: 1500,
      discharge_high_tier_rte_penalty: 0.04,
    }),
    'Chg 1500/2500W (-3%) · Dis 1500/2500W (-4%)',
  );

  // Older backend (< rc.20) omits max_charge_w / max_discharge_w
  assert.equal(extractBatteryLimits({ soc_pct: 50 }), null);
  assert.equal(formatPowerLimits({ soc_pct: 50 }), null);
  assert.equal(formatPowerLimits(null), null);
});
