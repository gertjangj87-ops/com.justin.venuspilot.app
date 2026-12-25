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
  mapStatusToCapabilities,
  getStatus,
  postEvStatus,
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

test('extractAlarmState checks alarms.any_active and circuit_breaker_open flags', () => {
  assert.equal(extractAlarmState({}), false);
  assert.equal(extractAlarmState({ alarms: { any_active: true } }), true);
  assert.equal(extractAlarmState({ circuit_breaker_open: true }), true);
  assert.equal(extractAlarmState({ battery: { circuit_breaker_open: true } }), true);
  assert.equal(extractAlarmState({ alarms: { any_active: false }, circuit_breaker_open: false, battery: { circuit_breaker_open: false } }), false);
});

test('mapStatusToCapabilities is null-safe when physical battery is not yet connected', () => {
  const preHardwarePayload = {
    dry_run: true,
    active_mode: 'HOLD',
    ev_charging: false,
    override_active: false,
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
  };

  const mapped = mapStatusToCapabilities(preHardwarePayload);
  assert.equal('measure_battery' in mapped, false);
  assert.equal('measure_power' in mapped, false);
  assert.equal('measure_voltage' in mapped, false);
  assert.equal('meter_power.charged' in mapped, false);
  assert.equal('meter_power.discharged' in mapped, false);
  assert.equal(mapped.battery_charging_state, 'idle');
  assert.equal(mapped.venuspilot_mode, 'HOLD');
  assert.equal(mapped.venuspilot_savings_today, 0);
  assert.equal(mapped.venuspilot_dry_run, true);
  assert.equal(mapped.alarm_generic, false);
});

test('mapStatusToCapabilities maps full payload and supports invertPower', () => {
  const payload = {
    dry_run: false,
    active_mode: 'CHARGE',
    alarms: { any_active: true },
    battery: {
      soc_pct: 64.5,
      ac_power_w: 1500,
      voltage_v: 52.4,
      total_charge_kwh: 123.45,
      total_discharge_kwh: 98.76,
      circuit_breaker_open: false,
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
  assert.equal(normal.venuspilot_savings_today, 2.34);
  assert.equal(normal.venuspilot_dry_run, false);
  assert.equal(normal.alarm_generic, true);

  const inverted = mapStatusToCapabilities(payload, { invertPower: true });
  assert.equal(inverted.measure_power, -1500);
  assert.equal(inverted.battery_charging_state, 'discharging');
});

test('HTTP client calls /api/status, /api/ev, /api/override, and /api/pv with X-API-Key', async (t) => {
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

      if (req.url === '/api/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ active_mode: 'HOLD', dry_run: true }));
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

  const status = await getStatus(baseUrl);
  assert.equal(status.active_mode, 'HOLD');

  await postEvStatus(baseUrl, 'secret-123', true, 7400);
  await postEvStatus(baseUrl, '', false);
  await postOverride(baseUrl, 'secret-123', 'CHARGE', 90);
  await postOverride(baseUrl, 'secret-123', 'AUTO', 90);
  await postPvPower(baseUrl, 'secret-123', 3150);

  assert.deepEqual(received[1], {
    method: 'POST',
    url: '/api/ev',
    apiKey: 'secret-123',
    body: { charging: true, power_w: 7400 },
  });
  assert.deepEqual(received[2], {
    method: 'POST',
    url: '/api/ev',
    apiKey: null,
    body: { charging: false },
  });
  assert.deepEqual(received[3], {
    method: 'POST',
    url: '/api/override',
    apiKey: 'secret-123',
    body: { mode: 'CHARGE', duration_minutes: 90 },
  });
  assert.deepEqual(received[4], {
    method: 'POST',
    url: '/api/override',
    apiKey: 'secret-123',
    body: { mode: 'AUTO' },
  });
  assert.deepEqual(received[5], {
    method: 'POST',
    url: '/api/pv',
    apiKey: 'secret-123',
    body: { power_w: 3150 },
  });
});

test('pair HTML does not use innerHTML and package.json has zero runtime dependencies', () => {
  const html = fs.readFileSync(
    path.join(__dirname, '..', 'drivers', 'battery', 'pair', 'configure.html'),
    'utf8',
  );
  assert.equal(html.includes('innerHTML'), false);

  const pkg = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'),
  );
  assert.deepEqual(pkg.dependencies || {}, {});
});
