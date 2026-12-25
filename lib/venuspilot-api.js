'use strict';

const DEFAULT_TIMEOUT_MS = 5000;
const CHARGING_DEADBAND_W = 25;
const VALID_OVERRIDE_MODES = new Set(['AUTO', 'HOLD', 'CHARGE', 'DISCHARGE', 'EXPORT']);

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function normalizeBaseUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('VenusPilot URL is required');
  }
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (err) {
    throw new Error('Invalid VenusPilot URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('VenusPilot URL must start with http:// or https://');
  }
  return trimmed;
}

function computePower(rawPowerW, invertPower = false) {
  if (!isFiniteNumber(rawPowerW)) {
    return null;
  }
  const value = invertPower ? rawPowerW * -1 : rawPowerW;
  return Object.is(value, -0) ? 0 : value;
}

function deriveChargingState(powerW) {
  if (!isFiniteNumber(powerW)) {
    return 'idle';
  }
  if (powerW > CHARGING_DEADBAND_W) {
    return 'charging';
  }
  if (powerW < -CHARGING_DEADBAND_W) {
    return 'discharging';
  }
  return 'idle';
}

function extractAlarmState(status) {
  return Boolean(
    status?.alarms?.any_active
    || status?.circuit_breaker_open
    || status?.battery?.circuit_breaker_open,
  );
}

function mapStatusToCapabilities(status, options = {}) {
  const { invertPower = false } = options;
  const battery = status?.battery || {};
  const updates = {};

  if (isFiniteNumber(battery.soc_pct)) {
    updates.measure_battery = Math.min(100, Math.max(0, battery.soc_pct));
  }

  const mappedPower = computePower(battery.ac_power_w, invertPower);
  if (mappedPower !== null) {
    updates.measure_power = mappedPower;
  }
  updates.battery_charging_state = deriveChargingState(mappedPower);

  if (isFiniteNumber(battery.total_charge_kwh)) {
    updates['meter_power.charged'] = battery.total_charge_kwh;
  }

  if (isFiniteNumber(battery.total_discharge_kwh)) {
    updates['meter_power.discharged'] = battery.total_discharge_kwh;
  }

  if (isFiniteNumber(battery.voltage_v)) {
    updates.measure_voltage = battery.voltage_v;
  }

  if (typeof status?.active_mode === 'string' && status.active_mode.length > 0) {
    updates.venuspilot_mode = status.active_mode;
  }

  if (isFiniteNumber(status?.savings_today_eur)) {
    updates.venuspilot_savings_today = status.savings_today_eur;
  }

  if (typeof status?.dry_run === 'boolean') {
    updates.venuspilot_dry_run = status.dry_run;
  }

  updates.alarm_generic = extractAlarmState(status);

  return updates;
}

function buildPostHeaders(apiKey) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (typeof apiKey === 'string' && apiKey.trim().length > 0) {
    headers['X-API-Key'] = apiKey.trim();
  }
  return headers;
}

async function parseErrorDetail(response) {
  try {
    const text = await response.text();
    if (!text) return `HTTP ${response.status}`;
    return `HTTP ${response.status}: ${text.slice(0, 200)}`;
  } catch (err) {
    return `HTTP ${response.status}`;
  }
}

async function getStatus(baseUrl, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const normalized = normalizeBaseUrl(baseUrl);
  const response = await fetch(`${normalized}/api/status`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) {
    throw new Error(await parseErrorDetail(response));
  }

  const data = await response.json();
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Unexpected response format from VenusPilot /api/status');
  }
  return data;
}

async function postJson(baseUrl, path, apiKey, payload, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const normalized = normalizeBaseUrl(baseUrl);
  const response = await fetch(`${normalized}${path}`, {
    method: 'POST',
    headers: buildPostHeaders(apiKey),
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) {
    throw new Error(await parseErrorDetail(response));
  }

  const contentType = response.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    return response.json();
  }
  return null;
}

async function postEvStatus(baseUrl, apiKey, charging, powerW, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const payload = { charging: Boolean(charging) };
  if (isFiniteNumber(powerW)) {
    payload.power_w = powerW;
  }
  return postJson(baseUrl, '/api/ev', apiKey, payload, timeoutMs);
}

async function postOverride(baseUrl, apiKey, mode, durationMinutes, timeoutMs = DEFAULT_TIMEOUT_MS) {
  if (typeof mode !== 'string' || !VALID_OVERRIDE_MODES.has(mode)) {
    throw new Error(`Invalid battery mode: ${mode}`);
  }
  const payload = { mode };
  if (mode !== 'AUTO') {
    const duration = isFiniteNumber(durationMinutes) && durationMinutes > 0
      ? Math.round(durationMinutes)
      : 60;
    payload.duration_minutes = duration;
  }
  return postJson(baseUrl, '/api/override', apiKey, payload, timeoutMs);
}

async function postPvPower(baseUrl, apiKey, powerW, timeoutMs = DEFAULT_TIMEOUT_MS) {
  if (!isFiniteNumber(powerW)) {
    throw new Error('Solar power (W) must be a valid number');
  }
  return postJson(baseUrl, '/api/pv', apiKey, { power_w: powerW }, timeoutMs);
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  CHARGING_DEADBAND_W,
  VALID_OVERRIDE_MODES,
  isFiniteNumber,
  normalizeBaseUrl,
  computePower,
  deriveChargingState,
  extractAlarmState,
  mapStatusToCapabilities,
  getStatus,
  postEvStatus,
  postOverride,
  postPvPower,
};
