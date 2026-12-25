'use strict';

const Homey = require('homey');
const {
  DEFAULT_TIMEOUT_MS,
  extractActiveScheduleSlot,
  extractAlarmDetail,
  extractAlarmState,
  getLive,
  getSchedule,
  getStatus,
  isFiniteNumber,
  mapScheduleToCapabilities,
  mapStatusToCapabilities,
  mapTelemetryToCapabilities,
  normalizeBaseUrl,
  postEvStatus,
  postOverride,
  postPvPower,
} = require('../../lib/venuspilot-api');

const MAX_CONSECUTIVE_FAILURES = 3;
const STATUS_POLL_INTERVAL_MS = 60 * 1000;
const SCHEDULE_POLL_INTERVAL_MS = 5 * 60 * 1000;
const QUARTER_HOUR_MS = 15 * 60 * 1000;

const REQUIRED_CAPABILITIES = [
  'measure_battery',
  'measure_power',
  'battery_charging_state',
  'meter_power.charged',
  'meter_power.discharged',
  'measure_voltage',
  'venuspilot_mode',
  'venuspilot_override_mode',
  'venuspilot_override_active',
  'venuspilot_ev_charging',
  'venuspilot_reason',
  'venuspilot_price_buy',
  'venuspilot_price_sell',
  'venuspilot_target_soc',
  'venuspilot_savings_today',
  'venuspilot_measured_rte',
  'venuspilot_days_since_balance',
  'venuspilot_tomorrow_prices',
  'venuspilot_dry_run',
  'alarm_generic',
  'venuspilot_alarm_detail',
];

class BatteryDevice extends Homey.Device {

  async onInit() {
    this._pollTimer = null;
    this._settingsPollTimer = null;
    this._isPolling = false;
    this._activePollPromise = null;
    this._pendingPoll = false;
    this._pendingFullPoll = false;
    this._destroyed = false;
    this._consecutiveFailures = 0;
    this._lastStatusPollAt = 0;
    this._lastSchedulePollAt = 0;
    this._lastScheduleQuarter = -1;
    this._liveEndpointAvailable = true;
    this._scheduleEndpointAvailable = true;
    this._latestLive = null;
    this._latestStatus = null;
    this._latestSchedule = null;

    await this._ensureCapabilities();

    this._lastKnownMode = this.getCapabilityValue('venuspilot_mode') || null;
    this._lastKnownAlarm = this.getCapabilityValue('alarm_generic');

    this.registerCapabilityListener('venuspilot_override_mode', async (mode) => {
      await this.setBatteryOverride(mode, {});
    });

    this._startPolling();
    this.poll({ forceFull: true }).catch((err) => this.error('Initial poll failed:', err.message));
    this.log('VenusPilot BatteryDevice initialized');
  }

  async _ensureCapabilities() {
    for (const capabilityId of REQUIRED_CAPABILITIES) {
      if (!this.hasCapability(capabilityId)) {
        await this.addCapability(capabilityId);
      }
    }
  }

  _getPollIntervalMs(settings = this.getSettings()) {
    const raw = Number(settings?.poll_interval);
    const seconds = Number.isFinite(raw) ? Math.min(300, Math.max(5, Math.round(raw))) : 10;
    return seconds * 1000;
  }

  _stopPolling() {
    if (this._pollTimer) {
      this.homey.clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
    if (this._settingsPollTimer) {
      this.homey.clearTimeout(this._settingsPollTimer);
      this._settingsPollTimer = null;
    }
  }

  _startPolling(settings = this.getSettings()) {
    this._stopPolling();
    if (this._destroyed) return;
    const intervalMs = this._getPollIntervalMs(settings);
    this._pollTimer = this.homey.setInterval(() => {
      this.poll().catch((err) => this.error('Scheduled poll failed:', err.message));
    }, intervalMs);
  }

  async _safeSetCapability(capabilityId, value) {
    if (this._destroyed) return;
    if (!this.hasCapability(capabilityId)) return;
    if (this.getCapabilityValue(capabilityId) === value) return;
    await this.setCapabilityValue(capabilityId, value);
  }

  async _applyUpdates(updates) {
    for (const [capabilityId, value] of Object.entries(updates)) {
      if (this._destroyed) return;
      await this._safeSetCapability(capabilityId, value);
    }
  }

  async _fetchScheduleInto(settings, combinedUpdates) {
    if (!this._scheduleEndpointAvailable || this._destroyed) return;
    try {
      const schedule = await getSchedule(settings.url, DEFAULT_TIMEOUT_MS);
      this._latestSchedule = schedule;
      const now = Date.now();
      this._lastSchedulePollAt = now;
      this._lastScheduleQuarter = Math.floor(now / QUARTER_HOUR_MS);
      Object.assign(combinedUpdates, mapScheduleToCapabilities(schedule));
    } catch (err) {
      if (err?.statusCode === 404) {
        this._scheduleEndpointAvailable = false;
      } else {
        this.error('Schedule poll failed:', err.message);
      }
    }
  }

  async poll({ forceFull = false } = {}) {
    if (this._destroyed) return;

    if (this._isPolling) {
      this._pendingPoll = true;
      if (forceFull) {
        this._pendingFullPoll = true;
      }
      return;
    }

    this._isPolling = true;
    const pollPromise = this._executePoll({ forceFull });
    this._activePollPromise = pollPromise;
    await pollPromise;
  }

  async _executePoll({ forceFull = false } = {}) {
    const now = Date.now();
    const currentQuarter = Math.floor(now / QUARTER_HOUR_MS);
    const quarterChanged = currentQuarter !== this._lastScheduleQuarter;
    const shouldPollStatus = forceFull || (now - this._lastStatusPollAt >= STATUS_POLL_INTERVAL_MS);
    let schedulePolled = false;
    const shouldPollSchedule = forceFull
      || quarterChanged
      || (now - this._lastSchedulePollAt >= SCHEDULE_POLL_INTERVAL_MS);

    try {
      const settings = this.getSettings();
      const options = { invertPower: Boolean(settings.invert_power) };
      const previousMode = this._lastKnownMode;
      const previousAlarm = this._lastKnownAlarm;
      let combinedUpdates = {};

      if (this._liveEndpointAvailable) {
        try {
          const live = await getLive(settings.url, DEFAULT_TIMEOUT_MS);
          this._latestLive = live;
          Object.assign(combinedUpdates, mapTelemetryToCapabilities(live, options));
        } catch (err) {
          if (err?.statusCode === 404) {
            this._liveEndpointAvailable = false;
          } else if (!shouldPollStatus) {
            throw err;
          }
        }
      }

      if (shouldPollStatus || !this._liveEndpointAvailable) {
        const status = await getStatus(settings.url, DEFAULT_TIMEOUT_MS);
        this._latestStatus = status;
        this._lastStatusPollAt = Date.now();
        Object.assign(combinedUpdates, mapStatusToCapabilities(status, options));
      }

      const modeChanged = typeof combinedUpdates.venuspilot_mode === 'string'
        && previousMode !== null
        && previousMode !== combinedUpdates.venuspilot_mode;

      if ((shouldPollSchedule || modeChanged) && !schedulePolled) {
        schedulePolled = true;
        await this._fetchScheduleInto(settings, combinedUpdates);
      }

      if (this._destroyed) return;

      this._consecutiveFailures = 0;
      if (!this.getAvailable()) {
        await this.setAvailable();
      }

      await this._applyUpdates(combinedUpdates);

      if (this._destroyed) return;

      if (typeof combinedUpdates.venuspilot_mode === 'string') {
        this._lastKnownMode = combinedUpdates.venuspilot_mode;
        if (previousMode !== null && previousMode !== combinedUpdates.venuspilot_mode) {
          const reason = combinedUpdates.venuspilot_reason
            || this.getCapabilityValue('venuspilot_reason')
            || '';
          await this.driver.triggerOperatingModeChanged(
            this,
            combinedUpdates.venuspilot_mode,
            previousMode,
            reason,
          );
        }
      }

      if (typeof combinedUpdates.alarm_generic === 'boolean') {
        this._lastKnownAlarm = combinedUpdates.alarm_generic;
        if (previousAlarm !== null && previousAlarm !== undefined && previousAlarm !== combinedUpdates.alarm_generic) {
          await this.driver.triggerAlarmChanged(
            this,
            combinedUpdates.alarm_generic,
            combinedUpdates.venuspilot_alarm_detail || 'None',
          );
        }
      }
    } catch (err) {
      if (this._destroyed) return;
      this._consecutiveFailures += 1;
      this.error(`Poll error (${this._consecutiveFailures}/${MAX_CONSECUTIVE_FAILURES}):`, err.message);
      if (this._consecutiveFailures >= MAX_CONSECUTIVE_FAILURES && this.getAvailable()) {
        await this.setUnavailable(err.message);
      }
    } finally {
      this._isPolling = false;
      this._activePollPromise = null;
      if (this._pendingPoll && !this._destroyed) {
        const nextForceFull = this._pendingFullPoll;
        this._pendingPoll = false;
        this._pendingFullPoll = false;
        this.poll({ forceFull: nextForceFull }).catch((err) => this.error('Queued poll failed:', err.message));
      } else {
        this._pendingPoll = false;
        this._pendingFullPoll = false;
      }
    }
  }

  async getDashboardSnapshot({ maxHours = 24 } = {}) {
    if (!this._latestStatus && !this._latestLive) {
      if (this._activePollPromise) {
        await this._activePollPromise;
      } else {
        await this.poll({ forceFull: true });
      }
    }

    const live = this._latestLive || {};
    const status = this._latestStatus || {};
    const schedule = this._latestSchedule || {};
    const activeSlot = extractActiveScheduleSlot(schedule);
    const allSlots = Array.isArray(schedule.slots) ? schedule.slots : [];

    const nowMs = Date.now();
    const clampedHours = Math.min(36, Math.max(6, Number(maxHours) || 24));
    const maxSlots = clampedHours * 4;
    const futureOrCurrent = allSlots.filter((slot) => {
      const endMs = Date.parse(slot?.end_utc);
      return !Number.isFinite(endMs) || endMs > nowMs;
    });
    const visibleSlots = (futureOrCurrent.length > 0 ? futureOrCurrent : allSlots)
      .slice(0, maxSlots)
      .map((slot) => ({
        start_utc: slot.start_utc,
        end_utc: slot.end_utc,
        mode: slot.mode,
        expected_soc_pct: slot.expected_soc_pct,
        target_soc_pct: slot.target_soc_pct,
        price_buy_eur: slot.price_buy_eur,
        price_sell_eur: slot.price_sell_eur,
        reason: slot.reason,
      }));

    const sourceForAlarms = live.alarms ? live : status;
    const p1 = live.p1 || status.p1 || null;

    return {
      deviceName: this.getName(),
      available: this.getAvailable(),
      timestamp_utc: live.timestamp_utc || new Date().toISOString(),
      timezone: live.timezone || status.timezone || schedule.timezone || 'Europe/Amsterdam',
      dry_run: Boolean(live.dry_run ?? status.dry_run ?? this.getCapabilityValue('venuspilot_dry_run')),
      active_mode: this.getCapabilityValue('venuspilot_mode') || live.active_mode || status.active_mode || 'HOLD',
      override_active: Boolean(this.getCapabilityValue('venuspilot_override_active')),
      override_mode: this.getCapabilityValue('venuspilot_override_mode') || 'AUTO',
      override_until_utc: live.override?.until_utc || status.override?.until_utc || null,
      ev_charging: Boolean(this.getCapabilityValue('venuspilot_ev_charging')),
      alarm_active: extractAlarmState(sourceForAlarms),
      alarm_detail: extractAlarmDetail(sourceForAlarms),
      soc_pct: this.getCapabilityValue('measure_battery'),
      battery_power_w: this.getCapabilityValue('measure_power'),
      p1_power_w: isFiniteNumber(p1?.power_w) ? p1.power_w : null,
      pv_power_w: isFiniteNumber(live.latest_pv_w) ? live.latest_pv_w : null,
      home_net_load_w: isFiniteNumber(live.home_net_load_w) ? live.home_net_load_w : null,
      savings_today_eur: this.getCapabilityValue('venuspilot_savings_today'),
      price_buy_eur: activeSlot?.price_buy_eur ?? this.getCapabilityValue('venuspilot_price_buy'),
      price_sell_eur: activeSlot?.price_sell_eur ?? this.getCapabilityValue('venuspilot_price_sell'),
      reason: activeSlot?.reason || this.getCapabilityValue('venuspilot_reason') || '',
      tomorrow_available: Boolean(this.getCapabilityValue('venuspilot_tomorrow_prices')),
      measured_rte_pct: this.getCapabilityValue('venuspilot_measured_rte'),
      days_since_balance: this.getCapabilityValue('venuspilot_days_since_balance'),
      slots: visibleSlots,
    };
  }

  async notifyEvCharging(charging, powerW) {
    const { url, api_key: apiKey } = this.getSettings();
    await postEvStatus(url, apiKey, charging, powerW, DEFAULT_TIMEOUT_MS);
    this.poll({ forceFull: true }).catch((err) => this.error('Post-EV poll failed:', err.message));
  }

  async setBatteryOverride(mode, options = {}) {
    const { url, api_key: apiKey } = this.getSettings();
    await postOverride(url, apiKey, mode, options, DEFAULT_TIMEOUT_MS);
    this.poll({ forceFull: true }).catch((err) => this.error('Post-override poll failed:', err.message));
  }

  async pushPvPower(powerW) {
    const { url, api_key: apiKey } = this.getSettings();
    await postPvPower(url, apiKey, powerW, DEFAULT_TIMEOUT_MS);
  }

  applyUpdatedSettings(newSettings) {
    if (this._destroyed) return;
    this._liveEndpointAvailable = true;
    this._scheduleEndpointAvailable = true;
    this._startPolling(newSettings);
    this._settingsPollTimer = this.homey.setTimeout(() => {
      this._settingsPollTimer = null;
      this.poll({ forceFull: true }).catch((err) => this.error('Post-settings poll failed:', err.message));
    }, 250);
  }

  async onSettings({ newSettings, changedKeys }) {
    if (changedKeys.includes('url')) {
      normalizeBaseUrl(newSettings.url);
    }

    if (changedKeys.includes('poll_interval') || changedKeys.includes('url') || changedKeys.includes('invert_power')) {
      this.applyUpdatedSettings(newSettings);
    }
  }

  async onUninit() {
    this._destroyed = true;
    this._stopPolling();
  }

  async onDeleted() {
    this._destroyed = true;
    this._stopPolling();
  }

}

module.exports = BatteryDevice;
