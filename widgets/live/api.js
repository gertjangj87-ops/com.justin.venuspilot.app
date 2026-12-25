'use strict';

function getPrimaryBatteryDevice(homey) {
  const driver = homey.drivers.getDriver('battery');
  const devices = driver ? driver.getDevices() : [];
  if (devices.length === 0) return null;
  return devices.find((d) => typeof d.getAvailable === 'function' && d.getAvailable()) || devices[0];
}

function toLivePayload(snapshot) {
  const { slots, ...rest } = snapshot;
  return {
    configured: true,
    ...rest,
  };
}

module.exports = {
  async getLive({ homey }) {
    const device = getPrimaryBatteryDevice(homey);
    if (!device) {
      return { configured: false };
    }
    const snapshot = await device.getDashboardSnapshot({ maxHours: 6 });
    return toLivePayload(snapshot);
  },

  async setOverride({ homey, body }) {
    const device = getPrimaryBatteryDevice(homey);
    if (!device) {
      throw new Error('No VenusPilot battery device paired');
    }

    const mode = typeof body?.mode === 'string' ? body.mode.trim().toUpperCase() : '';
    const durationMinutes = typeof body?.duration_minutes === 'number' && Number.isFinite(body.duration_minutes)
      ? body.duration_minutes
      : 60;

    await device.setBatteryOverride(mode, { durationMinutes });
    const snapshot = await device.getDashboardSnapshot({ maxHours: 6 });
    return toLivePayload(snapshot);
  },
};
