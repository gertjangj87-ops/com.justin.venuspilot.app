'use strict';

const Homey = require('homey');

class VenusPilotApp extends Homey.App {

  async onInit() {
    this.log('VenusPilot app initialized');
  }

}

module.exports = VenusPilotApp;
