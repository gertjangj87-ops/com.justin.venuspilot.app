'use strict';

const DEFAULT_NIGHT_START_HOUR = 1;
const DEFAULT_NIGHT_END_HOUR = 6;
const DEFAULT_MIN_AWAY_HOURS = 18;
const DEFAULT_AWAY_TTL_HOURS = 36;
const DEFAULT_HEARTBEAT_HOURS = 24;
const DEFAULT_LEAVE_DEBOUNCE_MINUTES = 5;

const VALID_HOUSE_PRESENCE = new Set(['everyone_away', 'someone_home']);

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function createInitialAutoAwayState() {
  return {
    presence: 'home',
    pendingLeaveAtMs: null,
    unoccupiedSinceMs: null,
    awayActive: false,
    lastHeartbeatAtMs: null,
  };
}

function sanitizeAutoAwayState(raw) {
  if (!raw || typeof raw !== 'object') {
    return createInitialAutoAwayState();
  }
  const presence = raw.presence === 'away' ? 'away' : 'home';
  if (presence === 'home') {
    return createInitialAutoAwayState();
  }
  return {
    presence: 'away',
    pendingLeaveAtMs: isFiniteNumber(raw.pendingLeaveAtMs) ? raw.pendingLeaveAtMs : null,
    unoccupiedSinceMs: isFiniteNumber(raw.unoccupiedSinceMs) ? raw.unoccupiedSinceMs : null,
    awayActive: Boolean(raw.awayActive),
    lastHeartbeatAtMs: isFiniteNumber(raw.lastHeartbeatAtMs) ? raw.lastHeartbeatAtMs : null,
  };
}

function resolveAutoAwayConfig(settings = {}) {
  const rawMinHours = Number(settings?.auto_away_min_hours);
  const rawTtlHours = Number(settings?.auto_away_ttl_hours);
  const rawDebounceMin = Number(settings?.auto_away_debounce_minutes);

  return {
    enabled: settings?.auto_away_enabled !== false,
    minHours: Number.isFinite(rawMinHours)
      ? Math.min(72, Math.max(6, rawMinHours))
      : DEFAULT_MIN_AWAY_HOURS,
    ttlHours: Number.isFinite(rawTtlHours)
      ? Math.min(72, Math.max(28, rawTtlHours))
      : DEFAULT_AWAY_TTL_HOURS,
    debounceMinutes: Number.isFinite(rawDebounceMin)
      ? Math.min(30, Math.max(0, Math.round(rawDebounceMin)))
      : DEFAULT_LEAVE_DEBOUNCE_MINUTES,
    nightStartHour: DEFAULT_NIGHT_START_HOUR,
    nightEndHour: DEFAULT_NIGHT_END_HOUR,
    heartbeatHours: DEFAULT_HEARTBEAT_HOURS,
  };
}

function getLocalDateTimeParts(epochMs, timezone = 'Europe/Amsterdam') {
  const date = new Date(epochMs);
  let parts;
  try {
    const formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone || 'Europe/Amsterdam',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    parts = formatter.formatToParts(date);
  } catch (err) {
    const formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    parts = formatter.formatToParts(date);
  }

  const map = {};
  for (const part of parts) {
    if (part.type !== 'literal') {
      map[part.type] = part.value;
    }
  }
  const hour = Number(map.hour) % 24;
  const minute = Number(map.minute) || 0;
  return {
    ymd: `${map.year}-${map.month}-${map.day}`,
    minutesOfDay: hour * 60 + minute,
  };
}

function isOvernightUnoccupied(
  unoccupiedSinceMs,
  nowMs,
  timezone = 'Europe/Amsterdam',
  nightStartHour = DEFAULT_NIGHT_START_HOUR,
  nightEndHour = DEFAULT_NIGHT_END_HOUR,
) {
  if (!isFiniteNumber(unoccupiedSinceMs) || !isFiniteNumber(nowMs) || nowMs < unoccupiedSinceMs) {
    return false;
  }
  const nowLocal = getLocalDateTimeParts(nowMs, timezone);
  if (nowLocal.minutesOfDay < nightEndHour * 60) {
    return false;
  }
  const sinceLocal = getLocalDateTimeParts(unoccupiedSinceMs, timezone);
  if (sinceLocal.ymd < nowLocal.ymd) {
    return true;
  }
  if (sinceLocal.ymd === nowLocal.ymd && sinceLocal.minutesOfDay <= nightStartHour * 60) {
    return true;
  }
  return false;
}

function evaluateAutoAway(rawState, nowMs = Date.now(), { timezone = 'Europe/Amsterdam', config: rawConfig = {} } = {}) {
  const state = sanitizeAutoAwayState(rawState);
  const config = {
    enabled: rawConfig.enabled !== false,
    minHours: isFiniteNumber(rawConfig.minHours) ? rawConfig.minHours : DEFAULT_MIN_AWAY_HOURS,
    ttlHours: isFiniteNumber(rawConfig.ttlHours) ? rawConfig.ttlHours : DEFAULT_AWAY_TTL_HOURS,
    debounceMinutes: isFiniteNumber(rawConfig.debounceMinutes) ? rawConfig.debounceMinutes : DEFAULT_LEAVE_DEBOUNCE_MINUTES,
    nightStartHour: isFiniteNumber(rawConfig.nightStartHour) ? rawConfig.nightStartHour : DEFAULT_NIGHT_START_HOUR,
    nightEndHour: isFiniteNumber(rawConfig.nightEndHour) ? rawConfig.nightEndHour : DEFAULT_NIGHT_END_HOUR,
    heartbeatHours: isFiniteNumber(rawConfig.heartbeatHours) ? rawConfig.heartbeatHours : DEFAULT_HEARTBEAT_HOURS,
  };

  if (!config.enabled || state.presence !== 'away') {
    return { state, action: null };
  }

  const next = { ...state };
  const debounceMs = Math.max(0, config.debounceMinutes) * 60 * 1000;

  if (next.unoccupiedSinceMs === null && next.pendingLeaveAtMs !== null) {
    if (nowMs - next.pendingLeaveAtMs >= debounceMs) {
      next.unoccupiedSinceMs = next.pendingLeaveAtMs;
      next.pendingLeaveAtMs = null;
    } else {
      return { state: next, action: null };
    }
  }

  if (next.unoccupiedSinceMs === null) {
    return { state: next, action: null };
  }

  const heartbeatMs = Math.max(1, config.heartbeatHours) * 60 * 60 * 1000;
  if (next.awayActive) {
    if (next.lastHeartbeatAtMs === null || (nowMs - next.lastHeartbeatAtMs >= heartbeatMs)) {
      return {
        state: next,
        action: {
          type: 'post_away',
          ttlHours: config.ttlHours,
          reason: 'heartbeat',
        },
      };
    }
    return { state: next, action: null };
  }

  const minDurationMs = Math.max(1, config.minHours) * 60 * 60 * 1000;
  const byOvernight = isOvernightUnoccupied(
    next.unoccupiedSinceMs,
    nowMs,
    timezone,
    config.nightStartHour,
    config.nightEndHour,
  );
  const byDuration = (nowMs - next.unoccupiedSinceMs) >= minDurationMs;

  if (byOvernight || byDuration) {
    return {
      state: next,
      action: {
        type: 'post_away',
        ttlHours: config.ttlHours,
        reason: byOvernight ? 'overnight' : 'duration',
      },
    };
  }

  return { state: next, action: null };
}

function handleHousePresenceEvent(
  rawState,
  presence,
  nowMs = Date.now(),
  { timezone = 'Europe/Amsterdam', config: rawConfig = {} } = {},
) {
  const normalized = typeof presence === 'string' ? presence.trim().toLowerCase() : '';
  if (!VALID_HOUSE_PRESENCE.has(normalized)) {
    throw new Error(`Invalid house presence: ${presence}`);
  }

  const state = sanitizeAutoAwayState(rawState);
  const enabled = rawConfig.enabled !== false;
  const debounceMinutes = isFiniteNumber(rawConfig.debounceMinutes)
    ? rawConfig.debounceMinutes
    : DEFAULT_LEAVE_DEBOUNCE_MINUTES;

  if (normalized === 'someone_home') {
    const nextState = createInitialAutoAwayState();
    return {
      state: nextState,
      action: enabled ? { type: 'post_home' } : null,
    };
  }

  // everyone_away — keep original leave timestamp if already away (idempotent)
  if (state.presence === 'away' && (state.pendingLeaveAtMs !== null || state.unoccupiedSinceMs !== null)) {
    return evaluateAutoAway(state, nowMs, { timezone, config: rawConfig });
  }

  const nextState = {
    presence: 'away',
    pendingLeaveAtMs: debounceMinutes > 0 ? nowMs : null,
    unoccupiedSinceMs: debounceMinutes > 0 ? null : nowMs,
    awayActive: false,
    lastHeartbeatAtMs: null,
  };

  return evaluateAutoAway(nextState, nowMs, { timezone, config: rawConfig });
}

function markAutoAwaySent(rawState, nowMs = Date.now()) {
  const state = sanitizeAutoAwayState(rawState);
  return {
    ...state,
    awayActive: true,
    lastHeartbeatAtMs: nowMs,
  };
}

module.exports = {
  DEFAULT_NIGHT_START_HOUR,
  DEFAULT_NIGHT_END_HOUR,
  DEFAULT_MIN_AWAY_HOURS,
  DEFAULT_AWAY_TTL_HOURS,
  DEFAULT_HEARTBEAT_HOURS,
  DEFAULT_LEAVE_DEBOUNCE_MINUTES,
  VALID_HOUSE_PRESENCE,
  createInitialAutoAwayState,
  sanitizeAutoAwayState,
  resolveAutoAwayConfig,
  getLocalDateTimeParts,
  isOvernightUnoccupied,
  evaluateAutoAway,
  handleHousePresenceEvent,
  markAutoAwaySent,
};
