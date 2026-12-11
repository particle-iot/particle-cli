'use strict';
const proxyquire = require('proxyquire');
const { expect, sinon } = require('../../test/setup');

describe('USB Utilities', () => {
	afterEach(() => {
		sinon.restore();
	});

	/**
	 * @param {string} id
	 * @param {number} platformId
	 * @returns {object} minimal stand-in for a particle-usb device
	 */
	function fakeUsbDevice(id, platformId) {
		const device = {
			_id: id,
			_info: { id: platformId },
			isOpen: false,
			isInDfuMode: false,
			getDeviceMode: sinon.stub().resolves('NORMAL')
		};
		device.open = sinon.stub().callsFake(async () => {
			device.isOpen = true;
		});
		device.close = sinon.stub().callsFake(async () => {
			device.isOpen = false;
		});
		return device;
	}

	/**
	 * @param {object[]} devices devices reported as attached over USB
	 * @returns {object} the usb-util module with its USB and cloud lookups stubbed
	 */
	function loadUsbUtils(devices) {
		return proxyquire('./usb-util', {
			'particle-usb': {
				getDevices: sinon.stub().resolves(devices),
				openDeviceById: sinon.stub().callsFake(async (id) => devices.find(d => d._id === id))
			},
			'./device-util': { getDevice: sinon.stub().resolves({ name: 'my-device' }) }
		});
	}

	describe('getOneUsbDevice()', () => {
		const argon = { id: 'e00fce68aaaaaaaaaaaaaaaa', platformId: 12 };
		const p2 = { id: '0a10acedbbbbbbbbbbbbbbbb', platformId: 32 };
		let devices;

		beforeEach(() => {
			devices = [fakeUsbDevice(argon.id, argon.platformId), fakeUsbDevice(p2.id, p2.platformId)];
		});

		it('asks which device to use when several are attached', async () => {
			const usbUtils = loadUsbUtils(devices);
			const ui = { prompt: sinon.stub().resolves({ device: devices[0] }) };

			const device = await usbUtils.getOneUsbDevice({ ui });

			expect(device).to.equal(devices[0]);
			expect(ui.prompt).to.have.property('callCount', 1);
			const [[question]] = ui.prompt.firstCall.args;
			expect(question.choices().map(c => c.name)).to.eql([
				`my-device [${p2.id}] (Photon 2 / P2)`,
				`my-device [${argon.id}] (Argon)`
			]);
		});

		it('still prompts when several devices are attached and the caller passes no ui', async () => {
			const usbUtils = loadUsbUtils(devices);
			const UI = require('../lib/ui');
			const prompt = sinon.stub(UI.prototype, 'prompt').resolves({ device: devices[1] });

			const device = await usbUtils.getOneUsbDevice({});

			expect(device).to.equal(devices[1]);
			expect(prompt).to.have.property('callCount', 1);
		});

		it('explains the required mode when a device chosen by id is in the wrong mode and the caller passes no ui', async () => {
			const usbUtils = loadUsbUtils(devices);
			const UI = require('../lib/ui');
			const logDFUModeRequired = sinon.stub(UI.prototype, 'logDFUModeRequired');

			const result = usbUtils.getOneUsbDevice({ idOrName: argon.id, flashMode: 'DFU' });

			await expect(result).to.be.rejectedWith('Put the device in DFU mode and try again');
			expect(logDFUModeRequired).to.have.property('callCount', 1);
		});

		it('returns the only attached device without prompting', async () => {
			const usbUtils = loadUsbUtils([devices[0]]);

			const device = await usbUtils.getOneUsbDevice({});

			expect(device).to.equal(devices[0]);
			expect(device.isOpen).to.equal(true);
		});
	});
});
