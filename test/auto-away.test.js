'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createInitialAutoAwayState,
  evaluateAutoAway,
  handleHousePresenceEvent,
  isOvernightUnoccupied,
  markAutoAwaySent,
  resolveAutoAwayConfig,
} = require('../lib/auto-away');

const TZ = 'Europe/Amsterdam';
const HOUR = 60 * 60 * 1000;
const MIN = 60 * 1000;

test('Short absence (workday or errands) never triggers away', () => {
  const config = resolveAutoAwayConfig({});
  // Leave at 08:00 CET (UTC+1 in winter: 07:00Z)
  const leaveAt = Date.parse('2026-12-29T07:00:00Z');
  let res = handleHousePresenceEvent(createInitialAutoAwayState(), 'everyone_away', leaveAt, { timezone: TZ, config });
  assert.equal(res.action, null);
  assert.equal(res.state.pendingLeaveAtMs, leaveAt);
  assert.equal(res.state.unoccupiedSinceMs, null);

  // After 4 min: still in debounce
  res = evaluateAutoAway(res.state, leaveAt + 4 * MIN, { timezone: TZ, config });
  assert.equal(res.action, null);
  assert.equal(res.state.unoccupiedSinceMs, null);

  // After 5 min: debounce clears, unoccupiedSinceMs preserves original leave timestamp
  res = evaluateAutoAway(res.state, leaveAt + 5 * MIN, { timezone: TZ, config });
  assert.equal(res.action, null);
  assert.equal(res.state.unoccupiedSinceMs, leaveAt);

  // At 17:30 CET (9.5h later, same day): still home mode on VenusPilot
  const evening = Date.parse('2026-12-29T16:30:00Z');
  res = evaluateAutoAway(res.state, evening, { timezone: TZ, config });
  assert.equal(res.action, null);
  assert.equal(res.state.awayActive, false);
});

test('Departure geofence debounce cancels cleanly on quick return and sends home immediately', () => {
  const config = resolveAutoAwayConfig({ auto_away_debounce_minutes: 5 });
  const t0 = Date.parse('2026-12-29T13:00:00Z');

  let res = handleHousePresenceEvent(createInitialAutoAwayState(), 'everyone_away', t0, { timezone: TZ, config });
  assert.equal(res.state.pendingLeaveAtMs, t0);
  assert.equal(res.action, null);

  // Quick return 3 minutes later -> cancels debounce and immediately posts home
  res = handleHousePresenceEvent(res.state, 'someone_home', t0 + 3 * MIN, { timezone: TZ, config });
  assert.deepEqual(res.action, { type: 'post_home' });
  assert.equal(res.state.presence, 'home');
  assert.equal(res.state.pendingLeaveAtMs, null);
  assert.equal(res.state.unoccupiedSinceMs, null);
});

test('Overnight window (01:00-06:00 local) triggers away at 06:00 with 36h TTL', () => {
  const config = resolveAutoAwayConfig({});
  // Leave at 22:00 CET on Dec 29 (21:00Z)
  const leaveAt = Date.parse('2026-12-29T21:00:00Z');
  let res = handleHousePresenceEvent(createInitialAutoAwayState(), 'everyone_away', leaveAt, { timezone: TZ, config });
  res = evaluateAutoAway(res.state, leaveAt + 5 * MIN, { timezone: TZ, config });
  assert.equal(res.action, null);

  // 05:59 CET on Dec 30 (04:59Z) -> not yet 06:00
  const beforeSix = Date.parse('2026-12-30T04:59:00Z');
  res = evaluateAutoAway(res.state, beforeSix, { timezone: TZ, config });
  assert.equal(res.action, null);

  // 06:00 CET on Dec 30 (05:00Z) -> triggers away via overnight rule
  const atSix = Date.parse('2026-12-30T05:00:00Z');
  res = evaluateAutoAway(res.state, atSix, { timezone: TZ, config });
  assert.deepEqual(res.action, { type: 'post_away', ttlHours: 36, reason: 'overnight' });

  // Leaving at 00:55 CET also qualifies at 06:00 CET, whereas 01:30 CET does not
  assert.equal(
    isOvernightUnoccupied(Date.parse('2026-12-29T23:55:00Z'), atSix, TZ, 1, 6),
    true,
  );
  assert.equal(
    isOvernightUnoccupied(Date.parse('2026-12-30T00:30:00Z'), atSix, TZ, 1, 6),
    false,
  );
});

test('Long continuous absence (>= 18h) triggers away even before 06:00, and repeats 24h heartbeat', () => {
  const config = resolveAutoAwayConfig({ auto_away_min_hours: 18, auto_away_ttl_hours: 36 });
  // Leave at 08:00 CET on Dec 29 (07:00Z)
  const leaveAt = Date.parse('2026-12-29T07:00:00Z');
  let res = handleHousePresenceEvent(createInitialAutoAwayState(), 'everyone_away', leaveAt, { timezone: TZ, config });
  res = evaluateAutoAway(res.state, leaveAt + 5 * MIN, { timezone: TZ, config });

  // Repeated everyone_away event must be idempotent and keep original timestamp
  const dup = handleHousePresenceEvent(res.state, 'everyone_away', leaveAt + 3 * HOUR, { timezone: TZ, config });
  assert.equal(dup.state.unoccupiedSinceMs, leaveAt);
  assert.equal(dup.action, null);

  // 17h59m later (01:59 CET Dec 30): not yet 18h and not yet 06:00
  res = evaluateAutoAway(dup.state, leaveAt + 18 * HOUR - MIN, { timezone: TZ, config });
  assert.equal(res.action, null);

  // 18h00m later (02:00 CET Dec 30): triggers away via duration rule
  const at18h = leaveAt + 18 * HOUR;
  res = evaluateAutoAway(res.state, at18h, { timezone: TZ, config });
  assert.deepEqual(res.action, { type: 'post_away', ttlHours: 36, reason: 'duration' });

  // Mark sent, then verify heartbeat fires only after 24h
  let sentState = markAutoAwaySent(res.state, at18h);
  res = evaluateAutoAway(sentState, at18h + 23 * HOUR + 59 * MIN, { timezone: TZ, config });
  assert.equal(res.action, null);

  res = evaluateAutoAway(sentState, at18h + 24 * HOUR, { timezone: TZ, config });
  assert.deepEqual(res.action, { type: 'post_away', ttlHours: 36, reason: 'heartbeat' });

  // Someone comes home -> immediately posts home and clears state
  sentState = markAutoAwaySent(res.state, at18h + 24 * HOUR);
  res = handleHousePresenceEvent(sentState, 'someone_home', at18h + 25 * HOUR, { timezone: TZ, config });
  assert.deepEqual(res.action, { type: 'post_home' });
  assert.equal(res.state.presence, 'home');
  assert.equal(res.state.awayActive, false);
});

test('Auto-away does nothing when disabled in settings', () => {
  const config = resolveAutoAwayConfig({ auto_away_enabled: false });
  const t0 = Date.parse('2026-12-29T07:00:00Z');
  let res = handleHousePresenceEvent(createInitialAutoAwayState(), 'everyone_away', t0, { timezone: TZ, config });
  assert.equal(res.action, null);
  res = evaluateAutoAway(res.state, t0 + 24 * HOUR, { timezone: TZ, config });
  assert.equal(res.action, null);
  res = handleHousePresenceEvent(res.state, 'someone_home', t0 + 25 * HOUR, { timezone: TZ, config });
  assert.equal(res.action, null);
});
