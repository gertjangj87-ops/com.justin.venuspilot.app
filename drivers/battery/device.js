'use strict';

const Homey = require('homey');
const {
  DEFAULT_TIMEOUT_MS,
  getStatus,
  mapStatusToCapabilities,
  normalizeBaseUrl,
  postEvStatus,
  postOverride,
  postPvPower,
} = require('../../lib/venuspilot-api');

const MAX_CONSECUTIVE_FAILURES = 3;

class BatteryDevice extends Homey.Device {

  async onInit() {
    this._pollTimer = null;
    this._isPolling = false;
    this._consecutiveFailures = 0;
    this._lastKnownMode = this.getCapabilityValue('venuspilot_mode') || null;

    this._startPolling();
    this.poll().catch((err) => this.error('Initial poll failed:', err.message));
    this.log('VenusPilot BatteryDevice initialized');
  }

  _getPollIntervalMs(settings = this.getSettings()) {
    const raw = Number(settings?.poll_interval);
    const seconds = Number.isFinite(raw) ? Math.min(300, Math.max(5, Math.round(raw))) : 30;
    return seconds * 1000;
  }

  _stopPolling() {
    if (this._pollTimer) {
      this.homey.clearInterval(this._pollTimer);
      this._pollTimer = null;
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

  async poll() {
    if (this._isPolling) return;
    this._isPolling = true;

    try {
      const settings = this.getSettings();
      const status = await getStatus(settings.url, DEFAULT_TIMEOUT_MS);

      this._consecutiveFailures = 0;
      if (!this.getAvailable()) {
        await this.setAvailable();
      }

      const updates = mapStatusToCapabilities(status, {
        invertPower: Boolean(settings.invert_power),
      });

      const previousMode = this._lastKnownMode;

      for (const [capabilityId, value] of Object.entries(updates)) {
        await this._safeSetCapability(capabilityId, value);
      }

      if (typeof updates.venuspilot_mode === 'string') {
        this._lastKnownMode = updates.venuspilot_mode;
        if (previousMode !== null && previousMode !== updates.venuspilot_mode) {
          await this.driver.triggerModeChanged(this, updates.venuspilot_mode);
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
    }
  }

  async notifyEvCharging(charging, powerW) {
    const { url, api_key: apiKey } = this.getSettings();
    await postEvStatus(url, apiKey, charging, powerW, DEFAULT_TIMEOUT_MS);
    this.poll().catch((err) => this.error('Post-EV poll failed:', err.message));
  }

  async setBatteryOverride(mode, durationMinutes) {
    const { url, api_key: apiKey } = this.getSettings();
    await postOverride(url, apiKey, mode, durationMinutes, DEFAULT_TIMEOUT_MS);
    this.poll().catch((err) => this.error('Post-override poll failed:', err.message));
  }

  async pushPvPower(powerW) {
    const { url, api_key: apiKey } = this.getSettings();
    await postPvPower(url, apiKey, powerW, DEFAULT_TIMEOUT_MS);
  }

  async onSettings({ newSettings, changedKeys }) {
    if (changedKeys.includes('url')) {
      normalizeBaseUrl(newSettings.url);
    }

    if (changedKeys.includes('poll_interval') || changedKeys.includes('url') || changedKeys.includes('invert_power')) {
      this._startPolling(newSettings);
      this.homey.setTimeout(() => {
        this.poll().catch((err) => this.error('Post-settings poll failed:', err.message));
      }, 250);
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
