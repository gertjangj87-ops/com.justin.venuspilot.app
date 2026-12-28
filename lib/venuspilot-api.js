'use strict';

const DEFAULT_TIMEOUT_MS = 5000;
const CHARGING_DEADBAND_W = 25;
const MAX_PV_POWER_W = 100000;
const VALID_OPERATING_MODES = new Set(['CHARGE', 'HOLD', 'DISCHARGE', 'EXPORT', 'EV_PAUSE']);
const VALID_OVERRIDE_MODES = new Set(['AUTO', 'HOLD', 'CHARGE', 'DISCHARGE', 'EXPORT']);
const VALID_HOME_STATES = new Set(['home', 'away']);

const ALARM_FLAG_LABELS = [
  ['battery_unreachable', 'Battery unreachable'],
  ['circuit_breaker_open', 'Circuit breaker open'],
  ['meter_stale', 'Smart meter stale'],
  ['epex_fallback', 'EPEX price fallback'],
  ['planner_error', 'Planner error'],
];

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

function extractAlarmState(data) {
  return Boolean(
    data?.alarms?.any_active
    || data?.circuit_breaker_open
    || data?.battery?.circuit_breaker_open,
  );
}

function extractAlarmDetail(data) {
  const flags = data?.alarms || {};
  const active = [];
  for (const [key, label] of ALARM_FLAG_LABELS) {
    if (flags[key]) {
      active.push(label);
    }
  }
  if (
    !flags.circuit_breaker_open
    && (data?.circuit_breaker_open || data?.battery?.circuit_breaker_open)
  ) {
    active.push('Circuit breaker open');
  }
  return active.length > 0 ? active.join(', ') : 'None';
}

function extractActiveScheduleSlot(schedule, nowMs = Date.now()) {
  const slots = Array.isArray(schedule?.slots) ? schedule.slots : [];
  if (slots.length === 0) return null;

  let hasValidTimestamps = false;
  for (const slot of slots) {
    const start = Date.parse(slot?.start_utc);
    const end = Date.parse(slot?.end_utc);
    if (Number.isFinite(start) && Number.isFinite(end)) {
      hasValidTimestamps = true;
      if (nowMs >= start && nowMs < end) {
        return slot;
      }
    }
  }

  if (!hasValidTimestamps) {
    return slots[0];
  }

  // If the first slot starts slightly in the future (clock skew), use it;
  // if all slots are expired in the past, return null instead of stale data.
  const firstStart = Date.parse(slots[0]?.start_utc);
  if (Number.isFinite(firstStart) && firstStart > nowMs) {
    return slots[0];
  }
  return null;
}

function formatUtcTimeLocal(isoUtc, timezone = 'Europe/Amsterdam') {
  if (typeof isoUtc !== 'string' || !isoUtc) return '';
  const ts = Date.parse(isoUtc);
  if (!Number.isFinite(ts)) return '';
  try {
    return new Date(ts).toLocaleTimeString('nl-NL', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: timezone || 'Europe/Amsterdam',
    });
  } catch (err) {
    return new Date(ts).toISOString().slice(11, 16);
  }
}

function resolveEffectiveReason({
  activeMode,
  overrideActive = false,
  override = null,
  evCharging = false,
  slotReason = '',
  timezone = 'Europe/Amsterdam',
} = {}) {
  if (overrideActive && typeof override?.mode === 'string' && override.mode.length > 0) {
    const untilText = formatUtcTimeLocal(override.until_utc, timezone);
    return untilText
      ? `Manual override: ${override.mode} (until ${untilText})`
      : `Manual override: ${override.mode}`;
  }
  if (activeMode === 'EV_PAUSE' || evCharging === true) {
    return 'EV charging active — battery discharge paused';
  }
  return typeof slotReason === 'string' ? slotReason : '';
}

function mapTelemetryToCapabilities(data, options = {}) {
  const { invertPower = false, blockSimulatorEnergy = true } = options;
  const battery = data?.battery || {};
  const isSimulated = Boolean(battery.simulated);
  const blockEnergy = isSimulated && blockSimulatorEnergy;
  const updates = {};

  updates.venuspilot_simulated = isSimulated;

  if (blockEnergy) {
    updates.measure_battery = null;
    updates.measure_power = null;
    updates['meter_power.charged'] = null;
    updates['meter_power.discharged'] = null;
    updates.battery_charging_state = 'idle';
  } else {
    if (isFiniteNumber(battery.soc_pct)) {
      updates.measure_battery = Math.min(100, Math.max(0, battery.soc_pct));
    }

    const mappedPower = computePower(battery.ac_power_w, invertPower);
    if (mappedPower !== null) {
      updates.measure_power = mappedPower;
    }
    updates.battery_charging_state = deriveChargingState(mappedPower);

    if (isFiniteNumber(battery.total_charge_kwh)) {
      updates['meter_power.charged'] = Math.round(battery.total_charge_kwh * 100) / 100;
    }

    if (isFiniteNumber(battery.total_discharge_kwh)) {
      updates['meter_power.discharged'] = Math.round(battery.total_discharge_kwh * 100) / 100;
    }
  }

  if (isFiniteNumber(battery.voltage_v)) {
    updates.measure_voltage = battery.voltage_v;
  }

  if (typeof data?.active_mode === 'string') {
    const normalizedMode = data.active_mode.trim().toUpperCase();
    if (VALID_OPERATING_MODES.has(normalizedMode)) {
      updates.venuspilot_mode = normalizedMode;
    }
  }

  const overrideActive = Boolean(data?.override_active);
  updates.venuspilot_override_active = overrideActive;
  const overrideMode = typeof data?.override?.mode === 'string'
    ? data.override.mode.trim().toUpperCase()
    : '';
  if (overrideActive && VALID_OVERRIDE_MODES.has(overrideMode)) {
    updates.venuspilot_override_mode = overrideMode;
  } else {
    updates.venuspilot_override_mode = 'AUTO';
  }

  if (typeof data?.ev_charging === 'boolean') {
    updates.venuspilot_ev_charging = data.ev_charging;
  }

  if (typeof data?.home_state === 'string') {
    const normalizedHomeState = data.home_state.trim().toLowerCase();
    if (VALID_HOME_STATES.has(normalizedHomeState)) {
      updates.venuspilot_home_state = normalizedHomeState;
    }
  }

  if (typeof data?.curtail_pv_recommended === 'boolean') {
    updates.venuspilot_curtail_pv = data.curtail_pv_recommended;
  }

  if (isFiniteNumber(data?.marginal_energy_value_eur_kwh)) {
    updates.venuspilot_energy_value = data.marginal_energy_value_eur_kwh;
  }

  if (typeof data?.dry_run === 'boolean') {
    updates.venuspilot_dry_run = data.dry_run;
  }

  updates.alarm_generic = extractAlarmState(data);
  updates.venuspilot_alarm_detail = extractAlarmDetail(data);

  return updates;
}

function mapStatusToCapabilities(status, options = {}) {
  const updates = mapTelemetryToCapabilities(status, options);

  if (isFiniteNumber(status?.savings_today_eur)) {
    updates.venuspilot_savings_today = status.savings_today_eur;
  }

  if (isFiniteNumber(status?.expected_solar_spill_today_kwh)) {
    updates.venuspilot_solar_spill_today = status.expected_solar_spill_today_kwh;
  }

  if (typeof status?.tomorrow_prices_available === 'boolean') {
    updates.venuspilot_tomorrow_prices = status.tomorrow_prices_available;
  }

  const measuredRtePct = status?.calibration?.measured_rte_pct;
  if (isFiniteNumber(measuredRtePct)) {
    updates.venuspilot_measured_rte = measuredRtePct;
  }

  const daysSinceBalance = isFiniteNumber(status?.days_since_balance)
    ? status.days_since_balance
    : status?.calibration?.days_since_balance;
  if (isFiniteNumber(daysSinceBalance)) {
    updates.venuspilot_days_since_balance = daysSinceBalance;
  }

  return updates;
}

function mapScheduleToCapabilities(schedule, nowMs = Date.now()) {
  const updates = {};

  if (isFiniteNumber(schedule?.marginal_energy_value_eur_kwh)) {
    updates.venuspilot_energy_value = schedule.marginal_energy_value_eur_kwh;
  }

  if (isFiniteNumber(schedule?.expected_solar_spill_today_kwh)) {
    updates.venuspilot_solar_spill_today = schedule.expected_solar_spill_today_kwh;
  }

  const slot = extractActiveScheduleSlot(schedule, nowMs);
  if (!slot) return updates;

  if (isFiniteNumber(slot.marginal_energy_value_eur_kwh)) {
    updates.venuspilot_energy_value = slot.marginal_energy_value_eur_kwh;
  }

  if (typeof slot.reason === 'string' && slot.reason.length > 0) {
    updates.venuspilot_reason = slot.reason;
  }

  if (isFiniteNumber(slot.price_buy_eur)) {
    updates.venuspilot_price_buy = slot.price_buy_eur;
  }

  if (isFiniteNumber(slot.price_sell_eur)) {
    updates.venuspilot_price_sell = slot.price_sell_eur;
  }

  if (isFiniteNumber(slot.target_soc_pct)) {
    updates.venuspilot_target_soc = Math.min(100, Math.max(0, slot.target_soc_pct));
  }

  return updates;
}

function buildHeaders(apiKey, includeJsonContentType = false) {
  const headers = {
    Accept: 'application/json',
  };
  if (includeJsonContentType) {
    headers['Content-Type'] = 'application/json';
  }
  if (typeof apiKey === 'string' && apiKey.trim().length > 0) {
    headers['X-API-Key'] = apiKey.trim();
  }
  return headers;
}

async function parseErrorDetail(response) {
  try {
    const text = await response.text();
    if (!text) return `HTTP ${response.status}`;
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed.detail === 'string' && parsed.detail.trim().length > 0) {
        return `HTTP ${response.status}: ${parsed.detail.trim().slice(0, 200)}`;
      }
    } catch (jsonErr) {
      // Fall through to raw text
    }
    return `HTTP ${response.status}: ${text.slice(0, 200)}`;
  } catch (err) {
    return `HTTP ${response.status}`;
  }
}

async function getJson(baseUrl, path, apiKey = '', timeoutMs = DEFAULT_TIMEOUT_MS) {
  const normalized = normalizeBaseUrl(baseUrl);
  const response = await fetch(`${normalized}${path}`, {
    method: 'GET',
    headers: buildHeaders(apiKey, false),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) {
    const error = new Error(await parseErrorDetail(response));
    error.statusCode = response.status;
    throw error;
  }

  const data = await response.json();
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`Unexpected response format from VenusPilot ${path}`);
  }
  return data;
}

async function getLive(baseUrl, timeoutMs = DEFAULT_TIMEOUT_MS) {
  return getJson(baseUrl, '/api/live', '', timeoutMs);
}

async function getStatus(baseUrl, timeoutMs = DEFAULT_TIMEOUT_MS) {
  return getJson(baseUrl, '/api/status', '', timeoutMs);
}

async function getSchedule(baseUrl, timeoutMs = DEFAULT_TIMEOUT_MS) {
  return getJson(baseUrl, '/api/schedule', '', timeoutMs);
}

async function verifyApiKey(baseUrl, apiKey, timeoutMs = DEFAULT_TIMEOUT_MS) {
  await getJson(baseUrl, '/api/logs?limit=1', apiKey, timeoutMs);
  return true;
}

async function postJson(baseUrl, path, apiKey, payload, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const normalized = normalizeBaseUrl(baseUrl);
  const response = await fetch(`${normalized}${path}`, {
    method: 'POST',
    headers: buildHeaders(apiKey, true),
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) {
    const error = new Error(await parseErrorDetail(response));
    error.statusCode = response.status;
    throw error;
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
    payload.power_w = Math.max(0, powerW);
  }
  return postJson(baseUrl, '/api/ev', apiKey, payload, timeoutMs);
}

async function postOverride(baseUrl, apiKey, mode, options = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const normalizedMode = typeof mode === 'string' ? mode.trim().toUpperCase() : '';
  if (!VALID_OVERRIDE_MODES.has(normalizedMode)) {
    throw new Error(`Invalid battery mode: ${mode}`);
  }

  const opts = typeof options === 'number'
    ? { durationMinutes: options }
    : (options || {});

  const payload = { mode: normalizedMode };
  if (normalizedMode !== 'AUTO') {
    const duration = isFiniteNumber(opts.durationMinutes) && opts.durationMinutes > 0
      ? Math.round(opts.durationMinutes)
      : 60;
    payload.duration_minutes = duration;

    if (isFiniteNumber(opts.chargePowerW) && opts.chargePowerW > 0) {
      payload.charge_power_w = Math.round(opts.chargePowerW);
    }
    if (isFiniteNumber(opts.dischargePowerW) && opts.dischargePowerW > 0) {
      payload.discharge_power_w = Math.round(opts.dischargePowerW);
    }
    if (isFiniteNumber(opts.targetSocPct)) {
      payload.target_soc_pct = Math.min(100, Math.max(10, Math.round(opts.targetSocPct)));
    }
    if (opts.force === true) {
      payload.force = true;
    }
  }
  return postJson(baseUrl, '/api/override', apiKey, payload, timeoutMs);
}

async function postPvPower(baseUrl, apiKey, powerW, timeoutMs = DEFAULT_TIMEOUT_MS) {
  if (!isFiniteNumber(powerW)) {
    throw new Error('Solar power (W) must be a valid number');
  }
  const clampedPower = Math.min(MAX_PV_POWER_W, Math.max(0, powerW));
  return postJson(baseUrl, '/api/pv', apiKey, { power_w: clampedPower }, timeoutMs);
}

async function postHomeState(baseUrl, apiKey, state, ttlHours, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const normalized = typeof state === 'string' ? state.trim().toLowerCase() : '';
  if (!VALID_HOME_STATES.has(normalized)) {
    throw new Error(`Invalid home state: ${state}`);
  }
  const payload = { state: normalized };
  if (normalized === 'away' && isFiniteNumber(ttlHours) && ttlHours > 0) {
    payload.ttl_hours = Math.min(720, Math.max(0.25, ttlHours));
  }
  return postJson(baseUrl, '/api/state', apiKey, payload, timeoutMs);
}

function extractBatteryLimits(battery) {
  if (!battery || typeof battery !== 'object') return null;
  const maxChargeW = isFiniteNumber(battery.max_charge_w) && battery.max_charge_w > 0
    ? Math.round(battery.max_charge_w)
    : null;
  const maxDischargeW = isFiniteNumber(battery.max_discharge_w) && battery.max_discharge_w > 0
    ? Math.round(battery.max_discharge_w)
    : null;
  if (maxChargeW === null && maxDischargeW === null) {
    return null;
  }
  return {
    max_charge_w: maxChargeW,
    max_discharge_w: maxDischargeW,
    charge_low_tier_w: isFiniteNumber(battery.charge_low_tier_w) && battery.charge_low_tier_w > 0
      ? Math.round(battery.charge_low_tier_w)
      : null,
    charge_high_tier_rte_penalty: isFiniteNumber(battery.charge_high_tier_rte_penalty) && battery.charge_high_tier_rte_penalty > 0
      ? battery.charge_high_tier_rte_penalty
      : 0,
    discharge_low_tier_w: isFiniteNumber(battery.discharge_low_tier_w) && battery.discharge_low_tier_w > 0
      ? Math.round(battery.discharge_low_tier_w)
      : null,
    discharge_high_tier_rte_penalty: isFiniteNumber(battery.discharge_high_tier_rte_penalty) && battery.discharge_high_tier_rte_penalty > 0
      ? battery.discharge_high_tier_rte_penalty
      : 0,
  };
}

function formatDirectionLimit(maxW, lowTierW, penalty) {
  if (!isFiniteNumber(maxW) || maxW <= 0) return null;
  const roundedMax = Math.round(maxW);
  if (
    isFiniteNumber(penalty)
    && penalty > 0
    && isFiniteNumber(lowTierW)
    && lowTierW > 0
    && lowTierW < maxW
  ) {
    const pct = Math.round(penalty * 100);
    return `${Math.round(lowTierW)}/${roundedMax}W (-${pct}%)`;
  }
  return `${roundedMax}W`;
}

function formatPowerLimits(battery, labels = {}) {
  const limits = extractBatteryLimits(battery);
  if (!limits) return null;
  const chgLabel = labels.chg || 'Chg';
  const disLabel = labels.dis || 'Dis';
  const parts = [];
  const chgStr = formatDirectionLimit(
    limits.max_charge_w,
    limits.charge_low_tier_w,
    limits.charge_high_tier_rte_penalty,
  );
  if (chgStr) parts.push(`${chgLabel} ${chgStr}`);
  const disStr = formatDirectionLimit(
    limits.max_discharge_w,
    limits.discharge_low_tier_w,
    limits.discharge_high_tier_rte_penalty,
  );
  if (disStr) parts.push(`${disLabel} ${disStr}`);
  return parts.length > 0 ? parts.join(' · ') : null;
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  CHARGING_DEADBAND_W,
  MAX_PV_POWER_W,
  VALID_OPERATING_MODES,
  VALID_OVERRIDE_MODES,
  VALID_HOME_STATES,
  isFiniteNumber,
  normalizeBaseUrl,
  computePower,
  deriveChargingState,
  extractAlarmState,
  extractAlarmDetail,
  extractBatteryLimits,
  formatPowerLimits,
  extractActiveScheduleSlot,
  formatUtcTimeLocal,
  resolveEffectiveReason,
  mapTelemetryToCapabilities,
  mapStatusToCapabilities,
  mapScheduleToCapabilities,
  getLive,
  getStatus,
  getSchedule,
  verifyApiKey,
  postEvStatus,
  postOverride,
  postPvPower,
  postHomeState,
};
