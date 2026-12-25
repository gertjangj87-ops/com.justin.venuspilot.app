'use strict';

function getPrimaryBatteryDevice(homey) {
  const driver = homey.drivers.getDriver('battery');
  const devices = driver ? driver.getDevices() : [];
  return devices.length > 0 ? devices[0] : null;
}

module.exports = {
  async getOverview({ homey, query }) {
    const device = getPrimaryBatteryDevice(homey);
    if (!device) {
      return { configured: false };
    }

    const maxHours = Number(query?.hours) || 24;
    const snapshot = await device.getDashboardSnapshot({ maxHours });
    return {
      configured: true,
      ...snapshot,
    };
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
    const snapshot = await device.getDashboardSnapshot({ maxHours: Number(body?.hours) || 24 });
    return {
      configured: true,
      ...snapshot,
    };
  },
};
