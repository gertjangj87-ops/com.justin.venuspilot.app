'use strict';

const crypto = require('crypto');
const Homey = require('homey');
const {
  getStatus,
  normalizeBaseUrl,
} = require('../../lib/venuspilot-api');

class BatteryDriver extends Homey.Driver {

  async onInit() {
    this._modeChangedTrigger = this.homey.flow.getDeviceTriggerCard('venuspilot_mode_changed');

    this.homey.flow.getActionCard('notify_ev_charging').registerRunListener(async (args) => {
      const charging = args.charging === 'true' || args.charging === true;
      const powerW = typeof args.power_w === 'number' && Number.isFinite(args.power_w)
        ? args.power_w
        : undefined;
      await args.device.notifyEvCharging(charging, powerW);
      return true;
    });

    this.homey.flow.getActionCard('set_battery_override').registerRunListener(async (args) => {
      const durationMinutes = typeof args.duration_minutes === 'number' && Number.isFinite(args.duration_minutes)
        ? args.duration_minutes
        : undefined;
      await args.device.setBatteryOverride(args.mode, durationMinutes);
      return true;
    });

    this.homey.flow.getActionCard('push_pv_power').registerRunListener(async (args) => {
      await args.device.pushPvPower(args.power_w);
      return true;
    });

    this.log('VenusPilot BatteryDriver initialized');
  }

  async triggerModeChanged(device, mode) {
    if (!this._modeChangedTrigger) return;
    await this._modeChangedTrigger.trigger(device, { mode });
  }

  async onPair(session) {
    session.setHandler('test_connection', async (data) => {
      const normalizedUrl = normalizeBaseUrl(data?.url);
      await getStatus(normalizedUrl);

      const rawInterval = Number(data?.poll_interval);
      const pollInterval = Number.isFinite(rawInterval)
        ? Math.min(300, Math.max(5, Math.round(rawInterval)))
        : 30;

      const deviceName = typeof data?.name === 'string' && data.name.trim().length > 0
        ? data.name.trim()
        : 'Marstek Venus E 3.0';

      return {
        name: deviceName,
        data: {
          id: crypto.randomUUID(),
        },
        settings: {
          url: normalizedUrl,
          api_key: typeof data?.api_key === 'string' ? data.api_key : '',
          poll_interval: pollInterval,
          invert_power: Boolean(data?.invert_power),
        },
      };
    });
  }

}

module.exports = BatteryDriver;
