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
};
