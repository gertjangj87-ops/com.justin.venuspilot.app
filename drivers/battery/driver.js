'use strict';

const crypto = require('crypto');
const Homey = require('homey');
const {
  getStatus,
  normalizeBaseUrl,
  verifyApiKey,
} = require('../../lib/venuspilot-api');

function clampPollInterval(raw) {
  const num = Number(raw);
  return Number.isFinite(num) ? Math.min(300, Math.max(5, Math.round(num))) : 10;
}

class BatteryDriver extends Homey.Driver {

  async onInit() {
    this._modeChangedTrigger = this.homey.flow.getDeviceTriggerCard('operating_mode_changed');
    this._alarmChangedTrigger = this.homey.flow.getDeviceTriggerCard('venuspilot_alarm_changed');
    this._curtailPvTrigger = this.homey.flow.getDeviceTriggerCard('curtail_pv_changed');

    this.homey.flow.getConditionCard('is_operating_mode').registerRunListener(async (args) => {
      return args.device.getCapabilityValue('venuspilot_mode') === args.mode;
    });

    this.homey.flow.getConditionCard('is_override_active').registerRunListener(async (args) => {
      return Boolean(args.device.getCapabilityValue('venuspilot_override_active'));
    });

    this.homey.flow.getConditionCard('is_ev_charging').registerRunListener(async (args) => {
      return Boolean(args.device.getCapabilityValue('venuspilot_ev_charging'));
    });

    this.homey.flow.getConditionCard('are_tomorrow_prices_available').registerRunListener(async (args) => {
      return Boolean(args.device.getCapabilityValue('venuspilot_tomorrow_prices'));
    });

    this.homey.flow.getConditionCard('is_alarm_active').registerRunListener(async (args) => {
      return Boolean(args.device.getCapabilityValue('alarm_generic'));
    });

    this.homey.flow.getConditionCard('is_curtail_pv_recommended').registerRunListener(async (args) => {
      return Boolean(args.device.getCapabilityValue('venuspilot_curtail_pv'));
    });

    this.homey.flow.getConditionCard('is_home_state').registerRunListener(async (args) => {
      return (args.device.getCapabilityValue('venuspilot_home_state') || 'home') === args.state;
    });

    this.homey.flow.getActionCard('notify_ev_charging').registerRunListener(async (args) => {
      const charging = args.charging === 'true' || args.charging === true;
      const powerW = typeof args.power_w === 'number' && Number.isFinite(args.power_w)
        ? args.power_w
        : undefined;
      await args.device.notifyEvCharging(charging, powerW);
      return true;
    });

    this.homey.flow.getActionCard('set_battery_override').registerRunListener(async (args) => {
      const options = {
        durationMinutes: typeof args.duration_minutes === 'number' && Number.isFinite(args.duration_minutes)
          ? args.duration_minutes
          : undefined,
        chargePowerW: typeof args.charge_power_w === 'number' && Number.isFinite(args.charge_power_w)
          ? args.charge_power_w
          : undefined,
        dischargePowerW: typeof args.discharge_power_w === 'number' && Number.isFinite(args.discharge_power_w)
          ? args.discharge_power_w
          : undefined,
        targetSocPct: typeof args.target_soc_pct === 'number' && Number.isFinite(args.target_soc_pct)
          ? args.target_soc_pct
          : undefined,
        force: args.force === 'true' || args.force === true,
      };
      await args.device.setBatteryOverride(args.mode, options);
      return true;
    });

    this.homey.flow.getActionCard('push_pv_power').registerRunListener(async (args) => {
      await args.device.pushPvPower(args.power_w);
      return true;
    });

    this.homey.flow.getActionCard('set_home_state').registerRunListener(async (args) => {
      const ttlHours = typeof args.ttl_hours === 'number' && Number.isFinite(args.ttl_hours)
        ? args.ttl_hours
        : undefined;
      await args.device.setHomeState(args.state, ttlHours);
      return true;
    });

    this.homey.flow.getActionCard('report_house_presence').registerRunListener(async (args) => {
      await args.device.reportHousePresence(args.presence);
      return true;
    });

    this.log('VenusPilot BatteryDriver initialized');
  }

  async triggerOperatingModeChanged(device, mode, previousMode, reason) {
    if (!this._modeChangedTrigger) return;
    await this._modeChangedTrigger.trigger(device, {
      mode: mode || '',
      previous_mode: previousMode || '',
      reason: reason || '',
    });
  }

  async triggerAlarmChanged(device, alarmActive, reason) {
    if (!this._alarmChangedTrigger) return;
    await this._alarmChangedTrigger.trigger(device, {
      alarm_active: Boolean(alarmActive),
      reason: reason || 'None',
    });
  }

  async triggerCurtailPvChanged(device, curtailRecommended, priceSell, socPct) {
    if (!this._curtailPvTrigger) return;
    await this._curtailPvTrigger.trigger(device, {
      curtail_recommended: Boolean(curtailRecommended),
      price_sell: typeof priceSell === 'number' && Number.isFinite(priceSell) ? priceSell : 0,
      soc_pct: typeof socPct === 'number' && Number.isFinite(socPct) ? socPct : 0,
    });
  }

  async _validateConnection(data) {
    const normalizedUrl = normalizeBaseUrl(data?.url);
    const status = await getStatus(normalizedUrl);
    const apiKey = typeof data?.api_key === 'string' ? data.api_key.trim() : '';
    let warning = '';

    if (apiKey.length > 0) {
      try {
        await verifyApiKey(normalizedUrl, apiKey);
      } catch (err) {
        if (err?.statusCode === 401 || err?.statusCode === 503) {
          throw new Error(`API key rejected (${err.message})`);
        }
        throw err;
      }
    } else if (status?.webhook_secret_configured === true) {
      warning = 'Warning: VenusPilot has WEBHOOK_SECRET configured. Fill in your API key or POST actions will fail with HTTP 401.';
    } else if (status?.dry_run === false) {
      warning = 'Warning: VenusPilot is in live mode without an API key configured. POST actions may fail with HTTP 503.';
    }

    return {
      normalizedUrl,
      apiKey,
      pollInterval: clampPollInterval(data?.poll_interval),
      invertPower: Boolean(data?.invert_power),
      warning,
    };
  }

  async onPair(session) {
    session.setHandler('get_initial_settings', async () => ({ repair: false }));

    session.setHandler('test_connection', async (data) => {
      const checked = await this._validateConnection(data);
      const deviceName = typeof data?.name === 'string' && data.name.trim().length > 0
        ? data.name.trim()
        : 'Marstek Venus E 3.0';

      return {
        warning: checked.warning,
        device: {
          name: deviceName,
          data: {
            id: crypto.randomUUID(),
          },
          settings: {
            url: checked.normalizedUrl,
            api_key: checked.apiKey,
            poll_interval: checked.pollInterval,
            invert_power: checked.invertPower,
          },
        },
      };
    });
  }

  async onRepair(session, device) {
    session.setHandler('get_initial_settings', async () => {
      const settings = device.getSettings();
      return {
        repair: true,
        url: settings.url || '',
        api_key: settings.api_key || '',
        poll_interval: clampPollInterval(settings.poll_interval),
        invert_power: Boolean(settings.invert_power),
      };
    });

    session.setHandler('test_connection', async (data) => {
      const checked = await this._validateConnection(data);
      await device.setSettings({
        url: checked.normalizedUrl,
        api_key: checked.apiKey,
        poll_interval: checked.pollInterval,
        invert_power: checked.invertPower,
      });
      device.applyUpdatedSettings(device.getSettings());

      return {
        warning: checked.warning,
      };
    });
  }

}

module.exports = BatteryDriver;
