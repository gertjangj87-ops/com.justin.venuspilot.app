'use strict';

const Homey = require('homey');
const {
  DEFAULT_TIMEOUT_MS,
  computePower,
  deriveChargingState,
  extractActiveScheduleSlot,
  extractAlarmDetail,
  extractAlarmState,
  extractBatteryLimits,
  getLive,
  getSchedule,
  getStatus,
  isFiniteNumber,
  mapScheduleToCapabilities,
  mapStatusToCapabilities,
  mapTelemetryToCapabilities,
  normalizeBaseUrl,
  postEvStatus,
  postHomeState,
  postOverride,
  postPvPower,
  resolveEffectiveReason,
  verifyApiKey,
} = require('../../lib/venuspilot-api');

const {
  evaluateAutoAway,
  handleHousePresenceEvent,
  markAutoAwaySent,
  resolveAutoAwayConfig,
  sanitizeAutoAwayState,
} = require('../../lib/auto-away');

const MAX_CONSECUTIVE_FAILURES = 3;
const STATUS_POLL_INTERVAL_MS = 60 * 1000;
const SCHEDULE_POLL_INTERVAL_MS = 5 * 60 * 1000;
const AUTO_AWAY_TICK_INTERVAL_MS = 60 * 1000;
const AUTO_AWAY_STORE_KEY = 'auto_away_state';
const QUARTER_HOUR_MS = 15 * 60 * 1000;
const PLANNER_QUARTER_OFFSET_MS = 7 * 1000;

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
  'venuspilot_home_state',
  'venuspilot_curtail_pv',
  'venuspilot_solar_spill_today',
  'venuspilot_energy_value',
  'venuspilot_reason',
  'venuspilot_price_buy',
  'venuspilot_price_sell',
  'venuspilot_target_soc',
  'venuspilot_savings_today',
  'venuspilot_measured_rte',
  'venuspilot_days_since_balance',
  'venuspilot_tomorrow_prices',
  'venuspilot_dry_run',
  'venuspilot_simulated',
  'alarm_generic',
  'venuspilot_alarm_detail',
];

class BatteryDevice extends Homey.Device {

  async onInit() {
    this._pollTimer = null;
    this._settingsPollTimer = null;
    this._autoAwayTimer = null;
    this._isPolling = false;
    this._isEvaluatingAutoAway = false;
    this._activePollPromise = null;
    this._pendingPoll = false;
    this._pendingFullPoll = false;
    this._pendingPollDeferred = null;
    this._destroyed = false;
    this._consecutiveFailures = 0;
    this._lastPollSuccessAt = 0;
    this._lastStatusPollAt = 0;
    this._lastSchedulePollAt = 0;
    this._lastScheduleQuarter = -1;
    this._liveEndpointAvailable = true;
    this._scheduleEndpointAvailable = true;
    this._latestLive = null;
    this._latestStatus = null;
    this._latestSchedule = null;
    this._autoAwayState = sanitizeAutoAwayState(
      typeof this.getStoreValue === 'function' ? this.getStoreValue(AUTO_AWAY_STORE_KEY) : null,
    );

    await this._ensureCapabilities();

    this._lastKnownMode = this.getCapabilityValue('venuspilot_mode') || null;
    this._lastKnownAlarm = this.getCapabilityValue('alarm_generic');
    this._lastKnownCurtailPv = this.getCapabilityValue('venuspilot_curtail_pv');

    this.registerCapabilityListener('venuspilot_override_mode', async (mode) => {
      try {
        await this.setBatteryOverride(mode, {});
      } catch (err) {
        if (err?.statusCode === 409) {
          const msg = this.homey.__?.('errors.ev_override_blocked')
            || 'Cannot change battery mode while EV charging is active (use the Flow card with Force enabled to bypass).';
          throw new Error(msg);
        }
        throw err;
      }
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
    if (this._autoAwayTimer) {
      this.homey.clearInterval(this._autoAwayTimer);
      this._autoAwayTimer = null;
    }
  }

  _startPolling(settings = this.getSettings()) {
    this._stopPolling();
    if (this._destroyed) return;
    const intervalMs = this._getPollIntervalMs(settings);
    this._pollTimer = this.homey.setInterval(() => {
      this.poll().catch((err) => this.error('Scheduled poll failed:', err.message));
    }, intervalMs);
    this._autoAwayTimer = this.homey.setInterval(() => {
      this.evaluateAutoAwayState().catch((err) => this.error('Auto-away check failed:', err.message));
    }, AUTO_AWAY_TICK_INTERVAL_MS);
  }

  async _safeSetCapability(capabilityId, value) {
    if (this._destroyed) return;
    if (!this.hasCapability(capabilityId)) return;
    if (this.getCapabilityValue(capabilityId) === value) return;
    try {
      await this.setCapabilityValue(capabilityId, value);
    } catch (err) {
      this.error(`Failed to update capability ${capabilityId}:`, err.message);
    }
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
      this._lastScheduleQuarter = Math.floor((now - PLANNER_QUARTER_OFFSET_MS) / QUARTER_HOUR_MS);
      Object.assign(combinedUpdates, mapScheduleToCapabilities(schedule, now));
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
      if (!this._pendingPollDeferred) {
        let resolve;
        const promise = new Promise((res) => {
          resolve = res;
        });
        this._pendingPollDeferred = { promise, resolve };
      }
      return this._pendingPollDeferred.promise;
    }

    this._isPolling = true;
    const pollPromise = this._executePoll({ forceFull });
    this._activePollPromise = pollPromise;
    return pollPromise;
  }

  async _executePoll({ forceFull = false } = {}) {
    const now = Date.now();
    const currentPlannerQuarter = Math.floor((now - PLANNER_QUARTER_OFFSET_MS) / QUARTER_HOUR_MS);
    const quarterChanged = currentPlannerQuarter !== this._lastScheduleQuarter;
    const shouldPollStatus = forceFull || (now - this._lastStatusPollAt >= STATUS_POLL_INTERVAL_MS);
    let schedulePolled = false;
    const shouldPollSchedule = forceFull
      || quarterChanged
      || (now - this._lastSchedulePollAt >= SCHEDULE_POLL_INTERVAL_MS);

    try {
      const settings = this.getSettings();
      const options = {
        invertPower: Boolean(settings.invert_power),
        blockSimulatorEnergy: settings.block_simulator_energy !== false,
      };
      const previousMode = this._lastKnownMode;
      const previousAlarm = this._lastKnownAlarm;
      const previousCurtailPv = this._lastKnownCurtailPv;
      let combinedUpdates = {};

      if (this._liveEndpointAvailable) {
        try {
          const live = await getLive(settings.url, DEFAULT_TIMEOUT_MS);
          this._latestLive = live;
          Object.assign(combinedUpdates, mapTelemetryToCapabilities(live, options));
        } catch (err) {
          if (err?.statusCode === 404) {
            this._liveEndpointAvailable = false;
          } else {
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
      } else if (this._latestSchedule) {
        // Keep active slot price/target/reason aligned in-memory on quarter rollover
        Object.assign(combinedUpdates, mapScheduleToCapabilities(this._latestSchedule, Date.now()));
      }

      // Override reason when manual override or EV_PAUSE supersedes the LP schedule slot
      const latestTelemetry = this._latestLive || this._latestStatus || {};
      const effectiveReason = resolveEffectiveReason({
        activeMode: combinedUpdates.venuspilot_mode || latestTelemetry.active_mode,
        overrideActive: Boolean(combinedUpdates.venuspilot_override_active),
        override: latestTelemetry.override || this._latestStatus?.override || null,
        evCharging: Boolean(combinedUpdates.venuspilot_ev_charging),
        slotReason: combinedUpdates.venuspilot_reason || '',
        timezone: latestTelemetry.timezone || this._latestStatus?.timezone || 'Europe/Amsterdam',
      });
      if (effectiveReason) {
        combinedUpdates.venuspilot_reason = effectiveReason;
      }

      if (this._destroyed) return;

      this._consecutiveFailures = 0;
      this._lastPollSuccessAt = Date.now();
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

      if (typeof combinedUpdates.venuspilot_curtail_pv === 'boolean') {
        this._lastKnownCurtailPv = combinedUpdates.venuspilot_curtail_pv;
        if (
          previousCurtailPv !== null
          && previousCurtailPv !== undefined
          && previousCurtailPv !== combinedUpdates.venuspilot_curtail_pv
          && typeof this.driver.triggerCurtailPvChanged === 'function'
        ) {
          const priceSell = combinedUpdates.venuspilot_price_sell ?? this.getCapabilityValue('venuspilot_price_sell') ?? 0;
          const rawSoc = this._latestLive?.battery?.soc_pct ?? this._latestStatus?.battery?.soc_pct ?? this.getCapabilityValue('measure_battery') ?? 0;
          await this.driver.triggerCurtailPvChanged(
            this,
            combinedUpdates.venuspilot_curtail_pv,
            priceSell,
            rawSoc,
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
      const deferred = this._pendingPollDeferred;
      if (this._pendingPoll && !this._destroyed) {
        const nextForceFull = this._pendingFullPoll;
        this._pendingPoll = false;
        this._pendingFullPoll = false;
        this._pendingPollDeferred = null;
        this.poll({ forceFull: nextForceFull })
          .catch((err) => this.error('Queued poll failed:', err.message))
          .finally(() => deferred?.resolve());
      } else {
        this._pendingPoll = false;
        this._pendingFullPoll = false;
        this._pendingPollDeferred = null;
        deferred?.resolve();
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
    const nowMs = Date.now();
    const activeSlot = extractActiveScheduleSlot(schedule, nowMs);
    const allSlots = Array.isArray(schedule.slots) ? schedule.slots : [];

    const clampedHours = Math.min(48, Math.max(6, Number(maxHours) || 24));
    const maxSlots = clampedHours * 4;
    const futureOrCurrent = allSlots.filter((slot) => {
      const endMs = Date.parse(slot?.end_utc);
      return !Number.isFinite(endMs) || endMs > nowMs;
    });
    const visibleSlots = futureOrCurrent
      .slice(0, maxSlots)
      .map((slot) => ({
        start_utc: slot.start_utc,
        end_utc: slot.end_utc,
        mode: slot.mode,
        expected_soc_pct: slot.expected_soc_pct,
        target_soc_pct: slot.target_soc_pct,
        target_charge_w: slot.target_charge_w,
        target_discharge_w: slot.target_discharge_w,
        price_spot_eur: slot.price_spot_eur,
        price_buy_eur: slot.price_buy_eur,
        price_sell_eur: slot.price_sell_eur,
        marginal_energy_value_eur_kwh: slot.marginal_energy_value_eur_kwh,
        pv_pred_w: slot.pv_pred_w,
        base_load_w: slot.base_load_w,
        is_predicted: Boolean(slot.is_predicted),
        reason: slot.reason,
      }));

    const sourceForAlarms = live.alarms ? live : status;
    const p1 = live.p1 || status.p1 || null;
    const battObj = live.battery || status.battery || {};
    const statusBatt = status.battery || {};
    const schedBatt = schedule.battery || {};
    const batteryLimits = extractBatteryLimits(live.battery)
      || extractBatteryLimits(statusBatt)
      || extractBatteryLimits(schedBatt);
    const settings = this.getSettings() || {};
    const isSimulated = Boolean(battObj.simulated ?? statusBatt.simulated ?? this.getCapabilityValue('venuspilot_simulated'));

    const rawUsableCap = isFiniteNumber(statusBatt.usable_capacity_kwh)
      ? statusBatt.usable_capacity_kwh
      : Number(settings.battery_capacity_kwh);
    const usableCapacityKwh = Number.isFinite(rawUsableCap) && rawUsableCap >= 1 ? rawUsableCap : 4.7;

    const rawMinSoc = isFiniteNumber(statusBatt.min_soc_pct)
      ? statusBatt.min_soc_pct
      : Number(settings.min_soc_pct);
    const minSocPct = Number.isFinite(rawMinSoc) ? Math.min(50, Math.max(0, rawMinSoc)) : 12;

    const rawMaxSoc = isFiniteNumber(statusBatt.max_soc_pct)
      ? statusBatt.max_soc_pct
      : Number(settings.max_soc_pct);
    const maxSocPct = Number.isFinite(rawMaxSoc) ? Math.min(100, Math.max(minSocPct + 10, rawMaxSoc)) : 100;

    const timezone = live.timezone || status.timezone || schedule.timezone || 'Europe/Amsterdam';
    const activeMode = this.getCapabilityValue('venuspilot_mode') || live.active_mode || status.active_mode || 'HOLD';
    const overrideActive = Boolean(this.getCapabilityValue('venuspilot_override_active'));
    const override = live.override || status.override || null;
    const evCharging = Boolean(this.getCapabilityValue('venuspilot_ev_charging'));

    // Read live battery SoC/power directly from RAM telemetry so widgets still show simulator values
    // even when Homey Energy capabilities are cleared to null during simulator mode.
    const rawSoc = isFiniteNumber(battObj.soc_pct)
      ? Math.min(100, Math.max(0, battObj.soc_pct))
      : this.getCapabilityValue('measure_battery');
    const socPct = isFiniteNumber(rawSoc) ? rawSoc : null;
    const ramPowerW = computePower(battObj.ac_power_w, Boolean(settings.invert_power));
    const batPowerW = ramPowerW !== null ? ramPowerW : this.getCapabilityValue('measure_power');
    const chargingState = ramPowerW !== null
      ? deriveChargingState(ramPowerW)
      : (this.getCapabilityValue('battery_charging_state') || 'idle');
    const pvPowerW = isFiniteNumber(live.latest_pv_w) ? live.latest_pv_w : null;
    const pvCharging = typeof live.pv_charging === 'boolean'
      ? live.pv_charging
      : (isFiniteNumber(batPowerW) && batPowerW > 25 && isFiniteNumber(pvPowerW) && pvPowerW > 25);
    const pvChargeW = isFiniteNumber(live.pv_charge_w)
      ? live.pv_charge_w
      : (pvCharging && isFiniteNumber(batPowerW) && isFiniteNumber(pvPowerW)
        ? Math.min(batPowerW, pvPowerW)
        : 0);

    const rawToday = status.today && typeof status.today === 'object' ? status.today : null;
    const today = rawToday
      ? {
        charged_kwh: isFiniteNumber(rawToday.charged_kwh) ? rawToday.charged_kwh : null,
        discharged_kwh: isFiniteNumber(rawToday.discharged_kwh) ? rawToday.discharged_kwh : null,
        pv_kwh: isFiniteNumber(rawToday.pv_kwh) ? rawToday.pv_kwh : null,
        grid_import_kwh: isFiniteNumber(rawToday.grid_import_kwh) ? rawToday.grid_import_kwh : null,
        grid_export_kwh: isFiniteNumber(rawToday.grid_export_kwh) ? rawToday.grid_export_kwh : null,
        savings_eur: isFiniteNumber(rawToday.savings_eur) ? rawToday.savings_eur : null,
      }
      : null;

    const reason = resolveEffectiveReason({
      activeMode,
      overrideActive,
      override,
      evCharging,
      slotReason: activeSlot?.reason || this.getCapabilityValue('venuspilot_reason') || '',
      timezone,
    });

    const snapshotAgeS = this._lastPollSuccessAt > 0
      ? Math.max(0, Math.round((nowMs - this._lastPollSuccessAt) / 1000))
      : null;

    return {
      deviceName: this.getName(),
      available: this.getAvailable(),
      snapshot_age_s: snapshotAgeS,
      timestamp_utc: live.timestamp_utc || new Date().toISOString(),
      timezone,
      is_simulated: isSimulated,
      dry_run: Boolean(live.dry_run ?? status.dry_run ?? this.getCapabilityValue('venuspilot_dry_run')),
      active_mode: activeMode,
      charging_state: chargingState,
      pv_charging: pvCharging,
      pv_charge_w: pvChargeW,
      block_pv_charge: Boolean(live.block_pv_charge ?? status.block_pv_charge),
      home_state: live.home_state || status.home_state || this.getCapabilityValue('venuspilot_home_state') || 'home',
      home_state_until_utc: live.home_state_until_utc || status.home_state_until_utc || null,
      curtail_pv_recommended: Boolean(live.curtail_pv_recommended ?? status.curtail_pv_recommended ?? this.getCapabilityValue('venuspilot_curtail_pv')),
      marginal_energy_value_eur_kwh: isFiniteNumber(live.marginal_energy_value_eur_kwh)
        ? live.marginal_energy_value_eur_kwh
        : (isFiniteNumber(status.marginal_energy_value_eur_kwh)
          ? status.marginal_energy_value_eur_kwh
          : (isFiniteNumber(schedule.marginal_energy_value_eur_kwh)
            ? schedule.marginal_energy_value_eur_kwh
            : this.getCapabilityValue('venuspilot_energy_value'))),
      expected_solar_spill_today_kwh: isFiniteNumber(status.expected_solar_spill_today_kwh)
        ? status.expected_solar_spill_today_kwh
        : (isFiniteNumber(schedule.expected_solar_spill_today_kwh)
          ? schedule.expected_solar_spill_today_kwh
          : this.getCapabilityValue('venuspilot_solar_spill_today')),
      override_active: overrideActive,
      override_mode: this.getCapabilityValue('venuspilot_override_mode') || 'AUTO',
      override_until_utc: override?.until_utc || null,
      ev_charging: evCharging,
      ev_power_w: isFiniteNumber(live.ev_power_w)
        ? live.ev_power_w
        : (isFiniteNumber(status.ev_power_w) ? status.ev_power_w : null),
      alarm_active: extractAlarmState(sourceForAlarms),
      alarm_detail: extractAlarmDetail(sourceForAlarms),
      battery_configured: Boolean(battObj.configured ?? (socPct !== null)),
      battery_age_s: isFiniteNumber(battObj.age_s) ? battObj.age_s : null,
      battery_capacity_kwh: usableCapacityKwh,
      usable_capacity_kwh: usableCapacityKwh,
      min_soc_pct: minSocPct,
      max_soc_pct: maxSocPct,
      battery_limits: batteryLimits,
      p1_stale: Boolean(p1?.stale),
      soc_pct: socPct,
      target_soc_pct: activeSlot?.target_soc_pct ?? this.getCapabilityValue('venuspilot_target_soc'),
      battery_power_w: batPowerW,
      p1_power_w: isFiniteNumber(p1?.power_w) ? p1.power_w : null,
      pv_power_w: pvPowerW,
      pv_forecast_now_w: isFiniteNumber(activeSlot?.pv_pred_w) ? activeSlot.pv_pred_w : null,
      home_net_load_w: isFiniteNumber(live.home_net_load_w) ? live.home_net_load_w : null,
      savings_today_eur: this.getCapabilityValue('venuspilot_savings_today'),
      today,
      price_spot_eur: isFiniteNumber(activeSlot?.price_spot_eur) ? activeSlot.price_spot_eur : null,
      price_buy_eur: activeSlot?.price_buy_eur ?? this.getCapabilityValue('venuspilot_price_buy'),
      price_sell_eur: activeSlot?.price_sell_eur ?? this.getCapabilityValue('venuspilot_price_sell'),
      balancing_active: Boolean(schedule.balancing_active),
      terminal_value_eur_kwh: isFiniteNumber(schedule.terminal_value_eur_kwh)
        ? schedule.terminal_value_eur_kwh
        : null,
      reason,
      tomorrow_available: Boolean(this.getCapabilityValue('venuspilot_tomorrow_prices')),
      horizon_quarters: isFiniteNumber(schedule.horizon_quarters)
        ? Math.max(0, Math.round(schedule.horizon_quarters))
        : allSlots.length,
      predicted_quarters: isFiniteNumber(schedule.predicted_quarters)
        ? Math.max(0, Math.round(schedule.predicted_quarters))
        : 0,
      measured_rte_pct: this.getCapabilityValue('venuspilot_measured_rte'),
      days_since_balance: this.getCapabilityValue('venuspilot_days_since_balance'),
      slots: visibleSlots,
    };
  }

  async notifyEvCharging(charging, powerW) {
    const { url, api_key: apiKey } = this.getSettings();
    await postEvStatus(url, apiKey, charging, powerW, DEFAULT_TIMEOUT_MS);
    await this.poll({ forceFull: true }).catch((err) => this.error('Post-EV poll failed:', err.message));
  }

  async setBatteryOverride(mode, options = {}) {
    const { url, api_key: apiKey } = this.getSettings();
    await postOverride(url, apiKey, mode, options, DEFAULT_TIMEOUT_MS);
    await this.poll({ forceFull: true }).catch((err) => this.error('Post-override poll failed:', err.message));
  }

  async pushPvPower(powerW) {
    const { url, api_key: apiKey } = this.getSettings();
    await postPvPower(url, apiKey, powerW, DEFAULT_TIMEOUT_MS);
  }

  async setHomeState(state, ttlHours) {
    const { url, api_key: apiKey } = this.getSettings();
    await postHomeState(url, apiKey, state, ttlHours, DEFAULT_TIMEOUT_MS);
    await this.poll({ forceFull: true }).catch((err) => this.error('Post-state poll failed:', err.message));
  }

  _getEffectiveTimezone() {
    return this._latestLive?.timezone
      || this._latestStatus?.timezone
      || this._latestSchedule?.timezone
      || 'Europe/Amsterdam';
  }

  async _persistAutoAwayState(nextState) {
    this._autoAwayState = nextState;
    if (typeof this.setStoreValue === 'function' && !this._destroyed) {
      try {
        await this.setStoreValue(AUTO_AWAY_STORE_KEY, nextState);
      } catch (err) {
        this.error('Failed to persist auto-away state:', err.message);
      }
    }
  }

  async _executeAutoAwayAction(action, stateAfterEval, nowMs) {
    if (!action || this._destroyed) return;
    const { url, api_key: apiKey } = this.getSettings();
    if (action.type === 'post_home') {
      await postHomeState(url, apiKey, 'home', undefined, DEFAULT_TIMEOUT_MS);
      await this.poll({ forceFull: true }).catch((err) => this.error('Post-home poll failed:', err.message));
      return;
    }
    if (action.type === 'post_away') {
      await postHomeState(url, apiKey, 'away', action.ttlHours, DEFAULT_TIMEOUT_MS);
      const sentState = markAutoAwaySent(stateAfterEval, nowMs);
      await this._persistAutoAwayState(sentState);
      this.log(`Auto-away triggered (${action.reason}), sent away with TTL ${action.ttlHours}h`);
      await this.poll({ forceFull: true }).catch((err) => this.error('Post-away poll failed:', err.message));
    }
  }

  async reportHousePresence(presence, nowMs = Date.now()) {
    const settings = this.getSettings();
    const config = resolveAutoAwayConfig(settings);
    const { state: nextState, action } = handleHousePresenceEvent(
      this._autoAwayState,
      presence,
      nowMs,
      { timezone: this._getEffectiveTimezone(), config },
    );
    await this._persistAutoAwayState(nextState);
    if (action) {
      await this._executeAutoAwayAction(action, nextState, nowMs);
    }
  }

  async evaluateAutoAwayState(nowMs = Date.now(), settingsOverride = null) {
    if (this._destroyed || this._isEvaluatingAutoAway) return;
    this._isEvaluatingAutoAway = true;
    try {
      const settings = settingsOverride || this.getSettings();
      const config = resolveAutoAwayConfig(settings);
      const prev = this._autoAwayState;
      const { state: nextState, action } = evaluateAutoAway(
        prev,
        nowMs,
        { timezone: this._getEffectiveTimezone(), config },
      );
      if (
        nextState.presence !== prev?.presence
        || nextState.pendingLeaveAtMs !== prev?.pendingLeaveAtMs
        || nextState.unoccupiedSinceMs !== prev?.unoccupiedSinceMs
        || nextState.awayActive !== prev?.awayActive
        || nextState.lastHeartbeatAtMs !== prev?.lastHeartbeatAtMs
      ) {
        await this._persistAutoAwayState(nextState);
      }
      if (action) {
        await this._executeAutoAwayAction(action, nextState, nowMs);
      }
    } finally {
      this._isEvaluatingAutoAway = false;
    }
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
    const urlChanged = changedKeys.includes('url');
    const keyChanged = changedKeys.includes('api_key');

    const minSoc = Number(newSettings.min_soc_pct);
    const maxSoc = Number(newSettings.max_soc_pct);
    if (Number.isFinite(minSoc) && Number.isFinite(maxSoc) && minSoc >= maxSoc) {
      const msg = this.homey.__?.('errors.invalid_soc_range')
        || 'Minimum SoC must be strictly lower than Maximum SoC.';
      throw new Error(msg);
    }

    let fetchedStatus = null;
    if (urlChanged) {
      const normalized = normalizeBaseUrl(newSettings.url);
      fetchedStatus = await getStatus(normalized, DEFAULT_TIMEOUT_MS);
    }

    if (urlChanged || keyChanged) {
      const apiKey = typeof newSettings.api_key === 'string' ? newSettings.api_key.trim() : '';
      if (apiKey.length > 0) {
        const normalized = normalizeBaseUrl(newSettings.url);
        try {
          await verifyApiKey(normalized, apiKey, DEFAULT_TIMEOUT_MS);
        } catch (err) {
          if (err?.statusCode === 401 || err?.statusCode === 503) {
            throw new Error(`API key rejected (${err.message})`);
          }
          throw err;
        }
      } else {
        const statusRef = fetchedStatus || this._latestStatus || null;
        if (statusRef && (statusRef.webhook_secret_configured === true || statusRef.dry_run === false)) {
          const msg = this.homey.__?.('errors.api_key_required')
            || 'API key cannot be empty while VenusPilot requires authentication (WEBHOOK_SECRET configured or Live Mode active).';
          throw new Error(msg);
        }
      }
    }

    if (
      changedKeys.includes('poll_interval')
      || urlChanged
      || changedKeys.includes('invert_power')
      || changedKeys.includes('block_simulator_energy')
      || changedKeys.includes('battery_capacity_kwh')
      || changedKeys.includes('min_soc_pct')
      || changedKeys.includes('max_soc_pct')
    ) {
      this.applyUpdatedSettings(newSettings);
    }

    if (
      changedKeys.includes('auto_away_enabled')
      || changedKeys.includes('auto_away_min_hours')
      || changedKeys.includes('auto_away_ttl_hours')
      || changedKeys.includes('auto_away_debounce_minutes')
    ) {
      this.evaluateAutoAwayState(Date.now(), newSettings).catch((err) => this.error('Post-settings auto-away check failed:', err.message));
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
