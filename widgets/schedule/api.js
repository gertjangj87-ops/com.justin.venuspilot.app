'use strict';

function getPrimaryBatteryDevice(homey) {
  const driver = homey.drivers.getDriver('battery');
  const devices = driver ? driver.getDevices() : [];
  if (devices.length === 0) return null;
  return devices.find((d) => typeof d.getAvailable === 'function' && d.getAvailable()) || devices[0];
}

module.exports = {
  async getForecast({ homey, query }) {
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
};
