'use strict';

const Homey = require('homey');
const {
  DEFAULT_TIMEOUT_MS,
  getLive,
  getSchedule,
  getStatus,
  mapScheduleToCapabilities,
  mapStatusToCapabilities,
  mapTelemetryToCapabilities,
  normalizeBaseUrl,
  postEvStatus,
  postOverride,
  postPvPower,
} = require('../../lib/venuspilot-api');

const MAX_CONSECUTIVE_FAILURES = 3;
const SLOW_POLL_INTERVAL_MS = 60 * 1000;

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
    this._pendingPoll = false;
    this._pendingFullPoll = false;
    this._consecutiveFailures = 0;
    this._lastSlowPollAt = 0;
    this._liveEndpointAvailable = true;
    this._scheduleEndpointAvailable = true;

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
    const intervalMs = this._getPollIntervalMs(settings);
    this._pollTimer = this.homey.setInterval(() => {
      this.poll().catch((err) => this.error('Scheduled poll failed:', err.message));
    }, intervalMs);
  }

  async _safeSetCapability(capabilityId, value) {
    if (!this.hasCapability(capabilityId)) return;
    if (this.getCapabilityValue(capabilityId) === value) return;
    await this.setCapabilityValue(capabilityId, value);
  }

  async _applyUpdates(updates) {
    for (const [capabilityId, value] of Object.entries(updates)) {
      await this._safeSetCapability(capabilityId, value);
    }
  }

  async poll({ forceFull = false } = {}) {
    if (this._isPolling) {
      this._pendingPoll = true;
      if (forceFull) {
        this._pendingFullPoll = true;
      }
      return;
    }

    this._isPolling = true;
    const shouldRunFull = forceFull || (Date.now() - this._lastSlowPollAt >= SLOW_POLL_INTERVAL_MS);

    try {
      const settings = this.getSettings();
      const options = { invertPower: Boolean(settings.invert_power) };
      const previousMode = this._lastKnownMode;
      const previousAlarm = this._lastKnownAlarm;
      let combinedUpdates = {};

      if (this._liveEndpointAvailable && !shouldRunFull) {
        try {
          const live = await getLive(settings.url, DEFAULT_TIMEOUT_MS);
          combinedUpdates = mapTelemetryToCapabilities(live, options);
        } catch (err) {
          if (err?.statusCode === 404) {
            this._liveEndpointAvailable = false;
            const status = await getStatus(settings.url, DEFAULT_TIMEOUT_MS);
            combinedUpdates = mapStatusToCapabilities(status, options);
          } else {
            throw err;
          }
        }
      } else {
        const status = await getStatus(settings.url, DEFAULT_TIMEOUT_MS);
        combinedUpdates = mapStatusToCapabilities(status, options);
        this._lastSlowPollAt = Date.now();

        if (this._scheduleEndpointAvailable) {
          try {
            const schedule = await getSchedule(settings.url, DEFAULT_TIMEOUT_MS);
            Object.assign(combinedUpdates, mapScheduleToCapabilities(schedule));
          } catch (err) {
            if (err?.statusCode === 404) {
              this._scheduleEndpointAvailable = false;
            } else {
              this.error('Schedule poll failed:', err.message);
            }
          }
        }
      }

      this._consecutiveFailures = 0;
      if (!this.getAvailable()) {
        await this.setAvailable();
      }

      await this._applyUpdates(combinedUpdates);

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
      this._consecutiveFailures += 1;
      this.error(`Poll error (${this._consecutiveFailures}/${MAX_CONSECUTIVE_FAILURES}):`, err.message);
      if (this._consecutiveFailures >= MAX_CONSECUTIVE_FAILURES && this.getAvailable()) {
        await this.setUnavailable(err.message);
      }
    } finally {
      this._isPolling = false;
      if (this._pendingPoll) {
        const nextForceFull = this._pendingFullPoll;
        this._pendingPoll = false;
        this._pendingFullPoll = false;
        this.poll({ forceFull: nextForceFull }).catch((err) => this.error('Queued poll failed:', err.message));
      }
    }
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
    this._stopPolling();
  }

  async onDeleted() {
    this._stopPolling();
  }

}

module.exports = BatteryDevice;
