'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const Module = require('node:module');

// Lightweight in-memory stub for `require('homey')` so device.js & driver.js can be tested cleanly.
class FakeHomeyBase {
  constructor() {
    this._settings = {};
    this._store = new Map();
    this._capabilities = new Map();
    this._available = true;
    this._unavailableReason = null;
    this._listeners = new Map();
    this._timers = new Set();
    this.homey = {
      setInterval: (fn, ms) => {
        const id = setInterval(fn, ms);
        id.unref?.();
        this._timers.add(id);
        return id;
      },
      clearInterval: (id) => {
        clearInterval(id);
        this._timers.delete(id);
      },
      setTimeout: (fn, ms) => {
        const id = setTimeout(fn, ms);
        id.unref?.();
        this._timers.add(id);
        return id;
      },
      clearTimeout: (id) => {
        clearTimeout(id);
        this._timers.delete(id);
      },
    };
  }

  log() {}
  error() {}
  getName() { return 'Marstek Venus E 3.0'; }
  getSettings() { return this._settings; }
  getStoreValue(key) { return this._store.get(key) ?? null; }
  async setStoreValue(key, val) { this._store.set(key, val); }
  hasCapability(id) { return this._capabilities.has(id); }
  async addCapability(id) { if (!this._capabilities.has(id)) this._capabilities.set(id, null); }
  getCapabilityValue(id) { return this._capabilities.get(id) ?? null; }
  async setCapabilityValue(id, value) { this._capabilities.set(id, value); }
  getAvailable() { return this._available; }
  async setAvailable() { this._available = true; this._unavailableReason = null; }
  async setUnavailable(reason) { this._available = false; this._unavailableReason = reason; }
  registerCapabilityListener(id, fn) { this._listeners.set(id, fn); }
}

const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === 'homey') {
    return { Device: FakeHomeyBase, Driver: FakeHomeyBase };
  }
  return originalLoad.apply(this, arguments);
};

const BatteryDevice = require('../drivers/battery/device');
const BatteryDriver = require('../drivers/battery/driver');

Module._load = originalLoad;

function createMockServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

test('BatteryDevice refreshes schedule on mode change and passes fresh reason to trigger', async (t) => {
  let mode = 'HOLD';
  let reason = 'Holding battery';
  let scheduleCalls = 0;

  const { server, baseUrl } = await createMockServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url === '/api/live' || req.url === '/api/status') {
      res.end(JSON.stringify({
        dry_run: false,
        active_mode: mode,
        ev_charging: false,
        override_active: false,
        alarms: { any_active: false },
        battery: { soc_pct: 55, ac_power_w: mode === 'CHARGE' ? 1200 : 0, voltage_v: 52.1 },
        savings_today_eur: 1.25,
      }));
      return;
    }
    if (req.url === '/api/schedule') {
      scheduleCalls += 1;
      const now = Date.now();
      res.end(JSON.stringify({
        slots: [{
          start_utc: new Date(now - 60000).toISOString(),
          end_utc: new Date(now + 600000).toISOString(),
          mode,
          reason,
          price_buy_eur: 0.15,
          price_sell_eur: 0.08,
          expected_soc_pct: 60,
          target_soc_pct: 80,
        }],
      }));
      return;
    }
    res.end('{}');
  });
  t.after(() => server.close());

  const triggers = [];
  const device = new BatteryDevice();
  device._settings = { url: baseUrl, poll_interval: 300, invert_power: false };
  device.driver = {
    async triggerOperatingModeChanged(_dev, newMode, prevMode, trigReason) {
      triggers.push({ newMode, prevMode, trigReason });
    },
    async triggerAlarmChanged() {},
  };

  await device.onInit();
  await device._activePollPromise;
  t.after(() => device.onUninit());

  assert.equal(device.getCapabilityValue('venuspilot_mode'), 'HOLD');
  assert.equal(device.getCapabilityValue('venuspilot_reason'), 'Holding battery');
  assert.equal(scheduleCalls, 1);

  // Switch mode on VenusPilot within the same 5-min window and same quarter
  mode = 'CHARGE';
  reason = 'Charging during cheap solar valley';
  await device.poll();

  assert.equal(scheduleCalls, 2);
  assert.equal(device.getCapabilityValue('venuspilot_reason'), 'Charging during cheap solar valley');
  assert.deepEqual(triggers, [{
    newMode: 'CHARGE',
    prevMode: 'HOLD',
    trigReason: 'Charging during cheap solar valley',
  }]);
});

test('BatteryDevice getDashboardSnapshot awaits active poll and _destroyed guard blocks late writes', async (t) => {
  let releaseLive;
  const liveGate = new Promise((resolve) => { releaseLive = resolve; });

  const { server, baseUrl } = await createMockServer(async (req, res) => {
    if (req.url === '/api/live') {
      await liveGate;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url === '/api/schedule') {
      res.end(JSON.stringify({ slots: [] }));
      return;
    }
    res.end(JSON.stringify({
      dry_run: true,
      active_mode: 'HOLD',
      pv_charging: true,
      pv_charge_w: 850,
      alarms: { any_active: false },
      battery: { soc_pct: 72, ac_power_w: 850 },
      p1: { power_w: 450 },
      latest_pv_w: 1200,
      home_net_load_w: 1650,
      today: {
        charged_kwh: 4.2,
        discharged_kwh: 3.1,
        pv_kwh: 6.4,
        grid_import_kwh: 5.0,
        grid_export_kwh: 1.8,
        savings_eur: 1.45,
      },
    }));
  });
  t.after(() => server.close());

  const device = new BatteryDevice();
  device._settings = { url: baseUrl, poll_interval: 300, invert_power: false };
  device.driver = { async triggerOperatingModeChanged() {}, async triggerAlarmChanged() {} };

  await device.onInit();
  t.after(() => device.onUninit());

  // Call getDashboardSnapshot while initial poll is still in flight
  const snapPromise = device.getDashboardSnapshot({ maxHours: 12 });
  releaseLive();
  const snap = await snapPromise;

  assert.equal(snap.soc_pct, 72);
  assert.equal(snap.p1_power_w, 450);
  assert.equal(snap.pv_power_w, 1200);
  assert.equal(snap.home_net_load_w, 1650);
  assert.equal(snap.battery_capacity_kwh, 4.7);
  assert.equal(snap.usable_capacity_kwh, 4.7);
  assert.equal(snap.min_soc_pct, 12);
  assert.equal(snap.max_soc_pct, 100);
  assert.equal(snap.is_simulated, false);
  assert.equal(snap.p1_stale, false);
  assert.equal(snap.pv_charging, true);
  assert.equal(snap.pv_charge_w, 850);
  assert.equal(snap.today.charged_kwh, 4.2);
  assert.equal(snap.today.pv_kwh, 6.4);

  // Destroy device and ensure subsequent poll does nothing
  await device.onUninit();
  await device.poll({ forceFull: true });
  assert.equal(device._isPolling, false);
});

test('BatteryDevice marks unavailable after 3 failures and recovers, with 404 /api/live fallback', async (t) => {
  let failMode = false;
  let live404 = true;

  const { server, baseUrl } = await createMockServer((req, res) => {
    if (failMode) {
      res.writeHead(500);
      res.end('Internal error');
      return;
    }
    if (req.url === '/api/live' && live404) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url === '/api/schedule') {
      res.end(JSON.stringify({ slots: [] }));
      return;
    }
    res.end(JSON.stringify({
      dry_run: true,
      active_mode: 'HOLD',
      alarms: { any_active: false },
      battery: { soc_pct: 40, ac_power_w: 0 },
    }));
  });
  t.after(() => server.close());

  const device = new BatteryDevice();
  device._settings = { url: baseUrl, poll_interval: 300, invert_power: false };
  device.driver = { async triggerOperatingModeChanged() {}, async triggerAlarmChanged() {} };

  await device.onInit();
  await device._activePollPromise;
  t.after(() => device.onUninit());

  // 404 on /api/live should fall back cleanly to /api/status
  assert.equal(device._liveEndpointAvailable, false);
  assert.equal(device.getCapabilityValue('measure_battery'), 40);
  assert.equal(device.getAvailable(), true);

  // 2 consecutive failures keep device available; 3rd marks unavailable
  failMode = true;
  await device.poll();
  assert.equal(device.getAvailable(), true);
  await device.poll();
  assert.equal(device.getAvailable(), true);
  await device.poll();
  assert.equal(device.getAvailable(), false);

  // Next success restores availability
  failMode = false;
  await device.poll();
  assert.equal(device.getAvailable(), true);
});

test('BatteryDriver._validateConnection validates API key and warns on live mode without key', async (t) => {
  let dryRun = false;

  const { server, baseUrl } = await createMockServer((req, res) => {
    if (req.url === '/api/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ dry_run: dryRun, active_mode: 'HOLD' }));
      return;
    }
    if (req.url === '/api/logs?limit=1') {
      if (req.headers['x-api-key'] !== 'good-key') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ detail: 'Invalid key' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ source: 'all', count: 0, items: [] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  t.after(() => server.close());

  const driver = new BatteryDriver();

  // Live mode without API key returns warning
  const noKey = await driver._validateConnection({ url: baseUrl, api_key: '' });
  assert.match(noKey.warning, /HTTP 503/);

  // Valid API key succeeds with empty warning
  const ok = await driver._validateConnection({ url: baseUrl, api_key: 'good-key' });
  assert.equal(ok.warning, '');

  // Wrong API key rejects with clear message
  await assert.rejects(
    () => driver._validateConnection({ url: baseUrl, api_key: 'bad-key' }),
    /API key rejected/i,
  );
});

test('BatteryDevice setBatteryOverride awaits fresh poll and onSettings rejects bad API key', async (t) => {
  let overrideActive = false;
  let activeMode = 'HOLD';

  const { server, baseUrl } = await createMockServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (req.url === '/api/override' && req.method === 'POST') {
        const parsed = JSON.parse(body);
        overrideActive = parsed.mode !== 'AUTO';
        activeMode = parsed.mode === 'AUTO' ? 'HOLD' : parsed.mode;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ active_mode: activeMode, override: overrideActive ? { mode: activeMode, until_utc: '2026-12-25T23:55:00Z' } : null }));
        return;
      }
      if (req.url === '/api/logs?limit=1') {
        if (req.headers['x-api-key'] !== 'good-key') {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ detail: 'Invalid or missing X-API-Key header' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ source: 'all', count: 0, items: [] }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url === '/api/schedule') {
        res.end(JSON.stringify({ slots: [] }));
        return;
      }
      res.end(JSON.stringify({
        dry_run: true,
        active_mode: activeMode,
        override_active: overrideActive,
        override: overrideActive ? { mode: activeMode, until_utc: '2026-12-25T23:55:00Z' } : null,
        alarms: { any_active: false },
        battery: { soc_pct: 60, ac_power_w: overrideActive ? 1200 : 0 },
      }));
    });
  });
  t.after(() => server.close());

  const device = new BatteryDevice();
  device._settings = { url: baseUrl, api_key: 'good-key', poll_interval: 300, invert_power: false };
  device.driver = { async triggerOperatingModeChanged() {}, async triggerAlarmChanged() {} };

  await device.onInit();
  await device._activePollPromise;
  t.after(() => device.onUninit());

  await device.setBatteryOverride('CHARGE', { durationMinutes: 60 });
  const snap = await device.getDashboardSnapshot({ maxHours: 12 });
  assert.equal(snap.active_mode, 'CHARGE');
  assert.equal(snap.override_active, true);
  assert.match(snap.reason, /Manual override: CHARGE/);

  await assert.rejects(
    () => device.onSettings({
      newSettings: { url: baseUrl, api_key: 'wrong-key', poll_interval: 300, invert_power: false },
      changedKeys: ['api_key'],
    }),
    /API key rejected/i,
  );
});

test('BatteryDevice actively clears Homey Energy capabilities to null in simulator mode while keeping widget RAM data', async (t) => {
  const { server, baseUrl } = await createMockServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url === '/api/schedule') {
      res.end(JSON.stringify({ slots: [] }));
      return;
    }
    res.end(JSON.stringify({
      dry_run: true,
      active_mode: 'DISCHARGE',
      alarms: { any_active: false },
      battery: {
        simulated: true,
        soc_pct: 14,
        ac_power_w: -800,
        total_charge_kwh: 0.3,
        total_discharge_kwh: 2.062,
      },
      p1: { power_w: 842 },
      home_net_load_w: 842,
    }));
  });
  t.after(() => server.close());

  const device = new BatteryDevice();
  device._settings = { url: baseUrl, poll_interval: 300, invert_power: false, block_simulator_energy: true };
  device.driver = { async triggerOperatingModeChanged() {}, async triggerAlarmChanged() {} };

  // Seed previously written non-null values to prove they get actively cleared to null
  await device.addCapability('measure_battery');
  await device.addCapability('measure_power');
  await device.addCapability('meter_power.charged');
  await device.addCapability('meter_power.discharged');
  await device.setCapabilityValue('measure_battery', 50);
  await device.setCapabilityValue('measure_power', -800);
  await device.setCapabilityValue('meter_power.charged', 0.3);
  await device.setCapabilityValue('meter_power.discharged', 2.062);

  await device.onInit();
  await device._activePollPromise;
  t.after(() => device.onUninit());

  assert.equal(device.getCapabilityValue('venuspilot_simulated'), true);
  assert.equal(device.getCapabilityValue('measure_battery'), null);
  assert.equal(device.getCapabilityValue('measure_power'), null);
  assert.equal(device.getCapabilityValue('meter_power.charged'), null);
  assert.equal(device.getCapabilityValue('meter_power.discharged'), null);

  // Widget snapshot still receives the live simulated RAM values!
  const snap = await device.getDashboardSnapshot({ maxHours: 12 });
  assert.equal(snap.is_simulated, true);
  assert.equal(snap.soc_pct, 14);
  assert.equal(snap.battery_power_w, -800);
  assert.equal(snap.charging_state, 'discharging');
});

test('BatteryDevice setHomeState posts /api/state and triggers curtail_pv_changed on state flip', async (t) => {
  let curtail = false;
  let homeState = 'home';

  const { server, baseUrl } = await createMockServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (req.url === '/api/state' && req.method === 'POST') {
        const parsed = JSON.parse(body);
        homeState = parsed.state;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, home_state: homeState }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url === '/api/schedule') {
        res.end(JSON.stringify({ slots: [] }));
        return;
      }
      res.end(JSON.stringify({
        dry_run: true,
        active_mode: 'HOLD',
        home_state: homeState,
        curtail_pv_recommended: curtail,
        marginal_energy_value_eur_kwh: 0.2984,
        expected_solar_spill_today_kwh: 1.75,
        alarms: { any_active: false },
        battery: { soc_pct: 99, ac_power_w: 0 },
      }));
    });
  });
  t.after(() => server.close());

  const curtailEvents = [];
  const device = new BatteryDevice();
  device._settings = { url: baseUrl, api_key: 'sec', poll_interval: 300, invert_power: false };
  device.driver = {
    async triggerOperatingModeChanged() {},
    async triggerAlarmChanged() {},
    async triggerCurtailPvChanged(_dev, rec, sell, soc) {
      curtailEvents.push({ rec, sell, soc });
    },
  };

  await device.onInit();
  await device._activePollPromise;
  t.after(() => device.onUninit());

  assert.equal(device.getCapabilityValue('venuspilot_home_state'), 'home');
  assert.equal(curtailEvents.length, 0);

  curtail = true;
  await device.setHomeState('away', 48);

  assert.equal(device.getCapabilityValue('venuspilot_home_state'), 'away');
  assert.equal(device.getCapabilityValue('venuspilot_curtail_pv'), true);
  assert.equal(curtailEvents.length, 1);
  assert.equal(curtailEvents[0].rec, true);
  assert.equal(curtailEvents[0].soc, 99);

  const snap = await device.getDashboardSnapshot({ maxHours: 12 });
  assert.equal(snap.home_state, 'away');
  assert.equal(snap.curtail_pv_recommended, true);
  assert.equal(snap.marginal_energy_value_eur_kwh, 0.2984);
  assert.equal(snap.expected_solar_spill_today_kwh, 1.75);
  assert.equal(typeof snap.snapshot_age_s, 'number');
  assert.equal(snap.snapshot_age_s >= 0, true);
});

test('BatteryDevice validates SoC range, empty API key when required, and translates HTTP 409 on picker override', async (t) => {
  const { server, baseUrl } = await createMockServer((req, res) => {
    if (req.url === '/api/override' && req.method === 'POST') {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ detail: 'EV charging active' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url === '/api/schedule') {
      res.end(JSON.stringify({ slots: [] }));
      return;
    }
    res.end(JSON.stringify({
      dry_run: false,
      webhook_secret_configured: true,
      active_mode: 'EV_PAUSE',
      ev_charging: true,
      alarms: { any_active: false },
      battery: { soc_pct: 55, ac_power_w: 0 },
    }));
  });
  t.after(() => server.close());

  const device = new BatteryDevice();
  device._settings = { url: baseUrl, api_key: 'secret', poll_interval: 300, min_soc_pct: 12, max_soc_pct: 100 };
  device.driver = { async triggerOperatingModeChanged() {}, async triggerAlarmChanged() {}, async triggerCurtailPvChanged() {} };

  await device.onInit();
  await device._activePollPromise;
  t.after(() => device.onUninit());

  // APP-M1: reject min_soc_pct >= max_soc_pct
  await assert.rejects(
    () => device.onSettings({
      newSettings: { ...device._settings, min_soc_pct: 80, max_soc_pct: 80 },
      changedKeys: ['min_soc_pct', 'max_soc_pct'],
    }),
    /Minimum SoC must be strictly lower/i,
  );

  // APP-M1: reject clearing api_key when backend requires auth
  await assert.rejects(
    () => device.onSettings({
      newSettings: { ...device._settings, api_key: '' },
      changedKeys: ['api_key'],
    }),
    /API key cannot be empty/i,
  );

  // APP-L3: picker translates HTTP 409 into friendly EV-guard error
  const pickerListener = device._listeners.get('venuspilot_override_mode');
  assert.equal(typeof pickerListener, 'function');
  await assert.rejects(
    () => pickerListener('DISCHARGE'),
    /EV charging is active/i,
  );
});

test('BatteryDriver.onRepair preserves existing device settings when applying updates', async (t) => {
  const { server, baseUrl } = await createMockServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ dry_run: true, active_mode: 'HOLD' }));
  });
  t.after(() => server.close());

  const driver = new BatteryDriver();
  const handlers = new Map();
  const fakeSession = { setHandler: (name, fn) => handlers.set(name, fn) };
  let appliedSettings = null;
  const fakeDevice = {
    _settings: { url: 'http://old:8080', api_key: '', poll_interval: 10, invert_power: false, block_simulator_energy: true },
    getSettings() { return this._settings; },
    async setSettings(patch) { this._settings = { ...this._settings, ...patch }; },
    applyUpdatedSettings(s) { appliedSettings = s; },
  };

  await driver.onRepair(fakeSession, fakeDevice);
  const testHandler = handlers.get('test_connection');
  await testHandler({ url: baseUrl, api_key: '', poll_interval: 15, invert_power: false });

  assert.equal(appliedSettings.url, baseUrl);
  assert.equal(appliedSettings.poll_interval, 15);
  assert.equal(appliedSettings.block_simulator_energy, true);
});

test('BatteryDevice.getDashboardSnapshot exposes rc.20 battery_limits when present', async (t) => {
  const { server, baseUrl } = await createMockServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url === '/api/schedule') {
      res.end(JSON.stringify({ slots: [] }));
      return;
    }
    res.end(JSON.stringify({
      dry_run: true,
      active_mode: 'HOLD',
      alarms: { any_active: false },
      battery: {
        soc_pct: 60,
        ac_power_w: 0,
        max_charge_w: 2500,
        max_discharge_w: 1200,
        charge_low_tier_w: 1500,
        charge_high_tier_rte_penalty: 0.03,
        discharge_low_tier_w: 1500,
        discharge_high_tier_rte_penalty: 0.03,
      },
    }));
  });
  t.after(() => server.close());

  const device = new BatteryDevice();
  device._settings = { url: baseUrl, poll_interval: 300 };
  device.driver = { async triggerOperatingModeChanged() {}, async triggerAlarmChanged() {}, async triggerCurtailPvChanged() {} };

  await device.onInit();
  await device._activePollPromise;
  t.after(() => device.onUninit());

  const snap = await device.getDashboardSnapshot({ maxHours: 12 });
  assert.deepEqual(snap.battery_limits, {
    max_charge_w: 2500,
    max_discharge_w: 1200,
    charge_low_tier_w: 1500,
    charge_high_tier_rte_penalty: 0.03,
    discharge_low_tier_w: 1500,
    discharge_high_tier_rte_penalty: 0.03,
  });
});

test('BatteryDevice.getDashboardSnapshot slices 72h schedules cleanly and maps rc.24+ is_predicted flags', async (t) => {
  const now = Date.now();
  const slots288 = Array.from({ length: 288 }, (_, i) => ({
    start_utc: new Date(now + i * 15 * 60 * 1000).toISOString(),
    end_utc: new Date(now + (i + 1) * 15 * 60 * 1000).toISOString(),
    mode: i >= 55 ? 'CHARGE' : 'HOLD',
    expected_soc_pct: 50,
    price_buy_eur: 0.22,
    price_sell_eur: 0.11,
    is_predicted: i >= 55,
    reason: 'Test slot',
  }));

  const { server, baseUrl } = await createMockServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url === '/api/schedule') {
      res.end(JSON.stringify({
        horizon_quarters: 288,
        predicted_quarters: 233,
        tomorrow_available: false,
        slots: slots288,
      }));
      return;
    }
    res.end(JSON.stringify({
      dry_run: true,
      active_mode: 'HOLD',
      alarms: { any_active: false },
      battery: { soc_pct: 50, ac_power_w: 0 },
    }));
  });
  t.after(() => server.close());

  const device = new BatteryDevice();
  device._settings = { url: baseUrl, poll_interval: 300 };
  device.driver = { async triggerOperatingModeChanged() {}, async triggerAlarmChanged() {}, async triggerCurtailPvChanged() {} };

  await device.onInit();
  await device._activePollPromise;
  t.after(() => device.onUninit());

  // Default 24h slices 288 slots to 96 quarters
  const snap24 = await device.getDashboardSnapshot({ maxHours: 24 });
  assert.equal(snap24.horizon_quarters, 288);
  assert.equal(snap24.predicted_quarters, 233);
  assert.equal(snap24.slots.length, 96);
  assert.equal(snap24.slots[0].is_predicted, false);
  assert.equal(snap24.slots[54].is_predicted, false);
  assert.equal(snap24.slots[55].is_predicted, true);

  // 48h slices to 192 quarters; >48h clamps to 48h (192)
  const snap48 = await device.getDashboardSnapshot({ maxHours: 72 });
  assert.equal(snap48.slots.length, 192);
});

test('BatteryDevice Auto-Away handles overnight absence, persists across restart, sends 24h heartbeat, and returns home immediately', async (t) => {
  const postedStates = [];
  let homeState = 'home';

  const { server, baseUrl } = await createMockServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (req.url === '/api/state' && req.method === 'POST') {
        const parsed = JSON.parse(body);
        postedStates.push(parsed);
        homeState = parsed.state;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, home_state: homeState }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url === '/api/schedule') {
        res.end(JSON.stringify({ slots: [] }));
        return;
      }
      res.end(JSON.stringify({
        timezone: 'Europe/Amsterdam',
        dry_run: true,
        active_mode: 'HOLD',
        home_state: homeState,
        alarms: { any_active: false },
        battery: { soc_pct: 55, ac_power_w: 0 },
      }));
    });
  });
  t.after(() => server.close());

  const device = new BatteryDevice();
  device._settings = {
    url: baseUrl,
    api_key: 'secret',
    poll_interval: 300,
    auto_away_enabled: true,
    auto_away_min_hours: 18,
    auto_away_ttl_hours: 36,
    auto_away_debounce_minutes: 5,
  };
  device.driver = { async triggerOperatingModeChanged() {}, async triggerAlarmChanged() {}, async triggerCurtailPvChanged() {} };

  await device.onInit();
  await device._activePollPromise;
  t.after(() => device.onUninit());

  // Everyone leaves at 22:00 CET (21:00Z)
  const leaveAt = Date.parse('2026-12-29T21:00:00Z');
  await device.reportHousePresence('everyone_away', leaveAt);
  assert.equal(postedStates.length, 0);

  // Debounce clears at 22:05 CET -> persisted in store, still no POST
  await device.evaluateAutoAwayState(leaveAt + 5 * 60 * 1000);
  assert.equal(postedStates.length, 0);
  const persisted = device.getStoreValue('auto_away_state');
  assert.equal(persisted.presence, 'away');
  assert.equal(persisted.unoccupiedSinceMs, leaveAt);

  // Simulate Homey restart: new BatteryDevice instance seeded with the persisted store
  await device.onUninit();
  const restarted = new BatteryDevice();
  restarted._settings = { ...device._settings };
  restarted._store.set('auto_away_state', persisted);
  restarted.driver = device.driver;
  await restarted.onInit();
  await restarted._activePollPromise;
  t.after(() => restarted.onUninit());

  // At 06:00 CET next morning (05:00Z) -> triggers away with ttl_hours: 36
  const atSix = Date.parse('2026-12-30T05:00:00Z');
  await restarted.evaluateAutoAwayState(atSix);
  assert.deepEqual(postedStates, [{ state: 'away', ttl_hours: 36 }]);
  assert.equal(restarted.getCapabilityValue('venuspilot_home_state'), 'away');

  // 24h later -> repeats heartbeat with ttl_hours: 36
  await restarted.evaluateAutoAwayState(atSix + 24 * 60 * 60 * 1000);
  assert.equal(postedStates.length, 2);
  assert.deepEqual(postedStates[1], { state: 'away', ttl_hours: 36 });

  // First person comes home -> immediately sends home
  await restarted.reportHousePresence('someone_home', atSix + 25 * 60 * 60 * 1000);
  assert.equal(postedStates.length, 3);
  assert.deepEqual(postedStates[2], { state: 'home' });
  assert.equal(restarted.getCapabilityValue('venuspilot_home_state'), 'home');
});
