'use strict';

function getBatteryDevice(homey, requestedDeviceId) {
  const driver = homey.drivers.getDriver('battery');
  const devices = driver ? driver.getDevices() : [];
  if (devices.length === 0) return null;

  if (typeof requestedDeviceId === 'string' && requestedDeviceId.trim().length > 0) {
    const targetId = requestedDeviceId.trim();
    const matched = devices.find((d) => (
      (typeof d.getId === 'function' && d.getId() === targetId)
      || (typeof d.getData === 'function' && d.getData()?.id === targetId)
    ));
    if (matched) return matched;
  }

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
  async getLive({ homey, query }) {
    const device = getBatteryDevice(homey, query?.device_id);
    if (!device) {
      return { configured: false };
    }
    const snapshot = await device.getDashboardSnapshot({ maxHours: 6 });
    return toLivePayload(snapshot);
  },
};
