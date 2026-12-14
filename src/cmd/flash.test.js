'use strict';
const { expect, sinon } = require('../../test/setup');
const fs = require('fs-extra');
const nock = require('nock');
const temp = require('temp').track();
const path = require('path');
const FlashCommand = require('./flash');
const BundleCommand = require('./bundle');
const { PATH_TMP_DIR } = require('../../test/lib/env');
const deviceOsUtils = require('../lib/device-os-version-util');
const settings = require('../../settings');
const { startProxyRecorder } = require('../../test/lib/proxy-recorder');
const { firmwareTestHelper, createAssetModule, ModuleInfo, HalModuleParser } = require('@particle/binary-version-reader');

describe('FlashCommand', () => {
	let flash;
	const originalEnv = process.env;
	const originalCwd = process.cwd;

	// returns a list of HalModule objects
	const createModules = async () => {
		const parser = new HalModuleParser();
		const preBootloaderBuffer = await firmwareTestHelper.createFirmwareBinary({
			moduleFunction: ModuleInfo.FunctionType.BOOTLOADER,
			platformId: 6,
			moduleIndex: 0,
			moduleVersion: 1200,
			deps: []
		});
		const preBootloader = await parser.parseBuffer({ fileBuffer: preBootloaderBuffer });
		const bootloaderBuffer = await firmwareTestHelper.createFirmwareBinary({
			moduleFunction: ModuleInfo.FunctionType.BOOTLOADER,
			moduleIndex: 2,
			platformId: 6,
			moduleVersion: 1210,
			deps: [
				{ func: ModuleInfo.FunctionType.BOOTLOADER, index: 0, version: 1200 }
			]
		});
		const bootloader = await parser.parseBuffer({ fileBuffer: bootloaderBuffer });
		const systemPart1Buffer = await firmwareTestHelper.createFirmwareBinary({
			moduleFunction: ModuleInfo.FunctionType.SYSTEM_PART,
			moduleIndex: 1,
			platformId: 6,
			moduleVersion: 4100,
			deps: [
				{ func: ModuleInfo.FunctionType.BOOTLOADER, index: 1, version: 1210 }
			]
		});
		const systemPart1 = await parser.parseBuffer({ fileBuffer: systemPart1Buffer });
		const systemPart2Buffer = await firmwareTestHelper.createFirmwareBinary({
			moduleFunction: ModuleInfo.FunctionType.SYSTEM_PART,
			moduleIndex: 2,
			platformId: 6,
			moduleVersion: 4100,
			deps: [
				{ func: ModuleInfo.FunctionType.SYSTEM_PART, index: 1, version: 4100 }
			]
		});
		const systemPart2 = await parser.parseBuffer({ fileBuffer: systemPart2Buffer });
		const userPart1Buffer = await firmwareTestHelper.createFirmwareBinary({
			moduleFunction: ModuleInfo.FunctionType.USER_PART,
			moduleIndex: 1,
			platformId: 6,
			moduleVersion: 4100,
			deps: [
				{ func: ModuleInfo.FunctionType.SYSTEM_PART, index: 2, version: 4100 }
			]
		});
		const userPart1 = await parser.parseBuffer({ fileBuffer: userPart1Buffer });
		return [
			{ filename: 'preBootloader.bin', ...preBootloader },
			{ filename: 'bootloader.bin', ...bootloader },
			{ filename: 'systemPart1.bin', ...systemPart1 },
			{ filename: 'systemPart2.bin', ...systemPart2 },
			{ filename: 'userPart1.bin', ...userPart1 }
		];
	};

	const createAssetModules = async() => {
		const parser = new HalModuleParser();
		const asset1Buffer = await createAssetModule(Buffer.from('asset1'), 'asset1.txt');
		const asset1 = await parser.parseBuffer({ fileBuffer: asset1Buffer });
		const asset2Buffer = await createAssetModule(Buffer.from('asset2'), 'asset2.txt');
		const asset2 = await parser.parseBuffer({ fileBuffer: asset2Buffer });
		return [
			{ filename: 'asset1.bin', ...asset1 },
			{ filename: 'asset2.bin', ...asset2 }
		];
	};

	beforeEach(() => {
		process.env = {
			...originalEnv,
			home: PATH_TMP_DIR,
		};
		flash = new FlashCommand();
	});

	afterEach(() => {
		sinon.restore();
		process.cwd = originalCwd;
	});

	describe('_analyzeFiles', () => {
		it('returns the current directory if no arguments are passed', async () => {
			const files = [];

			const result = await flash._analyzeFiles(files);

			expect(result).to.eql({ files: ['.'], deviceIdOrName: null, knownApp: null });
		});

		it('returns the known app if it is the first argument', async () => {
			const files = ['tinker'];

			const result = await flash._analyzeFiles(files);

			expect(result).to.eql({ files: [], deviceIdOrName: null, knownApp: 'tinker' });
		});

		it('returns the device name and known app if they are the first 2 arguments', async () => {
			const files = ['my-device', 'tinker'];

			const result = await flash._analyzeFiles(files);

			expect(result).to.eql({ files: [], deviceIdOrName: 'my-device', knownApp: 'tinker' });
		});

		it('returns the first argument as part of files if it exists in the filesystem', async () => {
			const files = ['firmware.bin'];
			sinon.stub(fs, 'stat');

			const result = await flash._analyzeFiles(files);

			expect(result).to.eql({ files: ['firmware.bin'], deviceIdOrName: null, knownApp: null });
		});

		it('returns the first argument as device if it does not exist in the filesystem', async () => {
			const files = ['my-device', 'firmware.bin'];
			const error = new Error('File not found');
			sinon.stub(fs, 'stat').rejects(error);

			const result = await flash._analyzeFiles(files);

			expect(result).to.eql({ files: ['firmware.bin'], deviceIdOrName: 'my-device', knownApp: null });
		});
	});

	describe('_prepareFilesToFlash', () => {
		it('returns the known app binary if it exists', async () => {
			const knownApp = 'tinker';
			const platformName = 'photon';

			const result = await flash._prepareFilesToFlash({ knownApp, platformName });

			expect(result).to.have.property('skipDeviceOSFlash', true);
			expect(result).to.have.property('files').with.lengthOf(1);
			expect(result.files[0]).to.match(/tinker.*-photon.bin$/);
		});

		it('throws an error if there is no known app binary for the platform', async () => {
			const knownApp = 'doctor';
			const platformName = 'p2';

			let error;
			try {
				await flash._prepareFilesToFlash({ knownApp, platformName });
			} catch (e) {
				error = e;
			}

			expect(error).to.have.property('message', 'Known app doctor is not available for p2');
		});

		it('returns a list of binaries in the directory if there are no source files', async () => {
			const dir = await temp.mkdir();
			await fs.writeFile(path.join(dir, 'firmware.bin'), 'binary data');
			await fs.writeFile(path.join(dir, 'system-part1.bin'), 'binary data');

			const result = await flash._prepareFilesToFlash({ parsedFiles: [dir] });

			expect(result).to.eql({
				skipDeviceOSFlash: false,
				files: [
					path.join(dir, 'firmware.bin'),
					path.join(dir, 'system-part1.bin')
				]
			});
		});

		it('compiles and returns the binary if there are source files in the directory', async () => {
			const dir = await temp.mkdir();
			await fs.writeFile(path.join(dir, 'firmware.bin'), 'binary data');
			await fs.writeFile(path.join(dir, 'project.properties'), 'project');
			const stub = sinon.stub(flash, '_compileCode').resolves(['compiled.bin']);

			const result = await flash._prepareFilesToFlash({ parsedFiles: [dir] });

			expect(result).to.eql({
				skipDeviceOSFlash: false,
				files: [
					'compiled.bin'
				]
			});
			expect(stub).to.have.been.called;
		});

		it('throws an error if the directory is empty', async () => {
			const dir = await temp.mkdir();

			let error;
			try {
				await flash._prepareFilesToFlash({ parsedFiles: [dir] });
			} catch (e) {
				error = e;
			}

			expect(error).to.have.property('message', 'No files found to flash');
		});

		it('returns a list of binaries if binaries are passed', async () => {
			const bin = await temp.path({ suffix: '.bin' });
			await fs.writeFile(bin, 'binary data');
			const dir = await temp.mkdir();
			await fs.writeFile(path.join(dir, 'system-part1.bin'), 'binary data');

			const result = await flash._prepareFilesToFlash({ parsedFiles: [bin, dir] });

			expect(result).to.eql({
				skipDeviceOSFlash: false,
				files: [
					bin,
					path.join(dir, 'system-part1.bin')
				]
			});
		});

		it('compiles and returns the binary if passed a source file', async () => {
			const source = await temp.path({ suffix: '.cpp' });
			await fs.writeFile(source, 'source code');
			const dir = await temp.mkdir();
			await fs.writeFile(path.join(dir, 'project.properties'), 'project');
			const stub = sinon.stub(flash, '_compileCode').resolves(['compiled.bin']);

			const result = await flash._prepareFilesToFlash({ parsedFiles: [source, dir] });

			expect(result).to.eql({
				skipDeviceOSFlash: false,
				files: [
					'compiled.bin'
				]
			});
			expect(stub).to.have.been.called;
		});
	});


	describe('--compiler forwarding', () => {
		it('hands --compiler to the compile step for a source directory', async () => {
			const dir = await temp.mkdir();
			await fs.writeFile(path.join(dir, 'app.ino'), 'void setup(){}');
			const stub = sinon.stub(flash, '_compileCode').resolves(['compiled.bin']);

			await flash._prepareFilesToFlash({ parsedFiles: [dir], platformId: 12, target: '6.4.1', compiler: 'local' });

			expect(stub).to.have.been.calledWith({ parsedFiles: [dir], platformId: 12, target: '6.4.1', compiler: 'local' });
		});

		it('hands --compiler to compileCodeImpl', async () => {
			const CloudCommand = require('./cloud');
			const stub = sinon.stub(CloudCommand.prototype, 'compileCodeImpl').resolves({ filename: '/out/app.bin', isBundle: false });

			const result = await flash._compileCode({ parsedFiles: ['.'], platformId: 12, target: '6.4.1', compiler: 'local' });

			expect(result).to.eql(['/out/app.bin']);
			expect(stub.firstCall.args[0]).to.deep.include({ platformId: 12, target: '6.4.1', compiler: 'local', files: ['.'] });
		});

		it('warns that --compiler local is ignored when flashing a binary', async () => {
			const write = sinon.stub(flash.ui, 'write');
			const bin = await temp.path({ suffix: '.bin' });
			await fs.writeFile(bin, 'binary data');

			await flash._prepareFilesToFlash({ parsedFiles: [bin], compiler: 'local' });

			expect(write).to.have.been.calledWith(`--compiler local is ignored: ${path.basename(bin)} is a binary, nothing is compiled`);
		});

		it('says nothing about the default compiler when flashing a binary', async () => {
			const write = sinon.stub(flash.ui, 'write');
			const bin = await temp.path({ suffix: '.bin' });
			await fs.writeFile(bin, 'binary data');

			await flash._prepareFilesToFlash({ parsedFiles: [bin] });

			expect(write).to.not.have.been.called;
		});

		it('passes --compiler to the USB and over-the-air paths', async () => {
			sinon.stub(flash.ui, 'logFirstTimeFlashWarning');
			const local = sinon.stub(flash, 'flashLocal').resolves();
			const cloud = sinon.stub(flash, 'flashCloud').resolves();

			await flash.flash(undefined, undefined, [], { local: true, target: '6.4.1', compiler: 'local' });
			expect(local).to.have.been.calledWith({ files: [], applicationOnly: undefined, target: '6.4.1', compiler: 'local' });

			await flash.flash('red', undefined, [], { compiler: 'local' });
			expect(cloud).to.have.been.calledWith({ device: 'red', files: [], target: undefined, compiler: 'local' });
		});

		it('warns when --compiler local meets --usb', async () => {
			sinon.stub(flash.ui, 'logFirstTimeFlashWarning');
			const write = sinon.stub(flash.ui, 'write');
			sinon.stub(flash, 'flashOverUsb').resolves();

			await flash.flash(undefined, 'app.bin', [], { usb: true, compiler: 'local' });

			expect(write).to.have.been.calledWith('--compiler local is ignored: --usb flashes a binary, nothing is compiled');
		});
	});

	describe('_processBundle', () => {
		it('returns a flat list of filenames after extracting bundles', async () => {
			const filesToFlash = ['system-part1.bin', 'bundle.zip', 'system-part2.bin'];
			sinon.stub(BundleCommand.prototype, 'extractModulesFromBundle').resolves(['application.bin', 'asset.txt']);

			const result = await flash._processBundle({ filesToFlash });

			expect(result).to.eql(['system-part1.bin', 'application.bin', 'asset.txt', 'system-part2.bin']);
		});
	});

	describe('_validateModulesForPlatform', async () => {
		let modules;
		beforeEach(async () => {
			modules = await createModules();
		});
		it('throws an error if a module is not for the target platform', async () => {
			let error;
			try {
				await flash._validateModulesForPlatform({ modules, platformId: 32, platformName: 'p2' });
			} catch (e) {
				error = e;
			}
			expect(error).to.have.property('message', 'Module preBootloader.bin is not compatible with platform p2');
		});
		it('pass in case the modules are intended for the target platform', async () => {
			let error;
			try {
				await flash._validateModulesForPlatform({ modules, platformId: 6, platformName: 'photon' });
			} catch (e) {
				error = e;
			}
			expect(error).to.be.undefined;
		});
		it('allows asset modules for any platform', async () => {
			modules = await createAssetModules();
			let error;
			try {
				await flash._validateModulesForPlatform({ modules, platformId: 6, platformName: 'photon' });
			} catch (e) {
				error = e;
			}
			expect(error).to.be.undefined;
		});
		it('throws an error if a module fails the CRC check', async () => {
			modules[0].crc.ok = false;
			let error;
			try {
				await flash._validateModulesForPlatform({ modules, platformId: 32, platformName: 'p2' });
			} catch (e) {
				error = e;
			}
			expect(error).to.have.property('message', 'CRC check failed for module preBootloader.bin');
		});
	});

	describe('_getDeviceOsBinaries', () => {
		it('returns empty if there is no application binary', async () => {
			const modules = await createModules();
			const systemPart = modules.find(m => m.filename === 'systemPart1.bin');
			const deviceOsBinaries = await flash._getDeviceOsBinaries({
				currentDeviceOsVersion: '0.7.0',
				modules: [systemPart]
			});
			expect(deviceOsBinaries).to.eql([]);
		});
		it('returns empty list if applicationOnly is true', async () => {
			nock('https://api.particle.io')
				.intercept('/v1/device-os/versions/4100?platform_id=6', 'GET')
				.reply(200, {
					version: '2.3.1'
				});
			const modules = await createModules();
			const userPart = modules.find(m => m.filename === 'userPart1.bin');
			const binaries = await flash._getDeviceOsBinaries({
				applicationOnly: true,
				currentDeviceOsVersion: '0.7.0',
				modules: [userPart]
			});
			expect(binaries).to.eql([]);
		});

		it('returns empty if there is no target and skipDeviceOSFlash is true', async () => {
			nock('https://api.particle.io')
				.intercept('/v1/device-os/versions/1213?platform_id=12', 'GET')
				.reply(200, {
					version: '2.3.1'
				});
			const modules = await createModules();
			const userPart = modules.find(m => m.filename === 'userPart1.bin');
			const binaries = await flash._getDeviceOsBinaries({
				skipDeviceOSFlash: true,
				currentDeviceOsVersion: '0.7.0',
				modules: [userPart]
			});
			expect(binaries).to.eql([]);
		});

		it('returns a list of files if there is a target', async () => {
			const modules = await createModules();
			const userPart = modules.find(m => m.filename === 'userPart1.bin');
			nock('https://api.particle.io')
				.intercept('/v1/device-os/versions/4100?platform_id=6', 'GET')
				.reply(200, {
					version: '4.1.0'
				});
			const stub = sinon.stub(deviceOsUtils, 'downloadDeviceOsVersionBinaries').returns([
				'photon-bootloader@4.1.0+lto.bin',
				'photon-system-part1@4.1.0.bin'
			]);
			const binaries = await flash._getDeviceOsBinaries({
				target: '4.1.0',
				currentDeviceOsVersion: '0.7.0',
				modules: [userPart],
				platformId: 6
			});
			expect(binaries.some(file => file.includes('photon-bootloader@4.1.0+lto.bin'))).to.be.true;
			expect(binaries.some(file => file.includes('photon-system-part1@4.1.0.bin'))).to.be.true;
			expect(binaries).to.have.lengthOf(2);
			expect(stub).to.have.been.calledOnce;
		});

		it('returns a list of files if Device OS is outdated based on the user-part dependency binary', async () => {
			const modules = await createModules();
			const userPart = modules.find(m => m.filename === 'userPart1.bin');
			nock('https://api.particle.io')
				.intercept('/v1/device-os/versions/4100?platform_id=6', 'GET')
				.reply(200, {
					version: '4.1.0'
				});
			const stub = sinon.stub(deviceOsUtils, 'downloadDeviceOsVersionBinaries').returns([
				'photon-bootloader@4.1.0+lto.bin',
				'photon-system-part1@4.1.0.bin'
			]);
			const binaries = await flash._getDeviceOsBinaries({
				platformId: 6,
				currentDeviceOsVersion: '0.7.0',
				modules: [userPart],
			});
			expect(binaries.some(file => file.includes('photon-bootloader@4.1.0+lto.bin'))).to.be.true;
			expect(binaries.some(file => file.includes('photon-system-part1@4.1.0.bin'))).to.be.true;
			expect(binaries).to.have.lengthOf(2);
			expect(stub).to.have.been.calledOnce;
		});

		it('returns empty if Device OS is up to date based on the user-part dependency binary', async () => {
			const modules = await createModules();
			const userPart = modules.find(m => m.filename === 'userPart1.bin');
			const binaries = await flash._getDeviceOsBinaries({
				platformId: 6,
				currentDeviceOsVersion: '4.1.0',
				modules: [userPart],
			});
			expect(binaries).to.eql([]);
		});

		it('returns empty if the Device OS version is unknown', async () => {
			const modules = await createModules();
			const userPart = modules.find(m => m.filename === 'userPart1.bin');
			const binaries = await flash._getDeviceOsBinaries({
				platformId: 6,
				currentDeviceOsVersion: null,
				modules: [userPart],
			});
			expect(binaries).to.eql([]);
		});
	});

	describe('_isUrl', () => {
		it('returns true for http URLs', () => {
			expect(flash._isUrl('http://example.com/file.zip')).to.be.true;
		});

		it('returns true for https URLs', () => {
			expect(flash._isUrl('https://example.com/file.zip')).to.be.true;
		});

		it('returns false for local file paths', () => {
			expect(flash._isUrl('/path/to/file.zip')).to.be.false;
		});

		it('returns false for relative paths', () => {
			expect(flash._isUrl('file.zip')).to.be.false;
		});

		it('returns falsy for null/undefined', () => {
			expect(flash._isUrl(null)).to.not.be.ok;
			expect(flash._isUrl(undefined)).to.not.be.ok;
		});
	});

	describe('_downloadIfUrl', () => {
		it('returns input unchanged if not a URL', async () => {
			const result = await flash._downloadIfUrl('/path/to/file.zip');
			expect(result).to.equal('/path/to/file.zip');
		});

		it('returns cached file path if file already exists locally', async () => {
			const dir = await temp.mkdir();
			process.cwd = () => dir;
			const existingFile = path.join(dir, 'test-file.zip');
			await fs.writeFile(existingFile, 'test content');
			sinon.stub(flash.ui, 'write');

			const result = await flash._downloadIfUrl('https://example.com/test-file.zip');

			expect(result).to.equal(existingFile);
			expect(flash.ui.write).to.have.been.calledWith(sinon.match(/Found cached file/));
		});

		it('downloads file to current directory if not cached', async () => {
			const dir = await temp.mkdir();
			process.cwd = () => dir;
			sinon.stub(flash.ui, 'write');
			sinon.stub(flash.ui, 'createProgressBar').returns(null);

			const scope = nock('https://example.com')
				.get('/test-download.zip')
				.reply(200, 'file content', { 'content-length': '12' });

			const result = await flash._downloadIfUrl('https://example.com/test-download.zip');

			expect(result).to.equal(path.join(dir, 'test-download.zip'));
			expect(await fs.readFile(result, 'utf8')).to.equal('file content');
			scope.done();
		});

		it('cleans up partial downloads on error', async () => {
			const dir = await temp.mkdir();
			process.cwd = () => dir;
			sinon.stub(flash.ui, 'write');
			sinon.stub(flash.ui, 'createProgressBar').returns(null);

			nock('https://example.com')
				.get('/fail-download.zip')
				.reply(500, 'Server error');

			let error;
			try {
				await flash._downloadIfUrl('https://example.com/fail-download.zip');
			} catch (e) {
				error = e;
			}

			expect(error).to.exist;
			expect(fs.existsSync(path.join(dir, 'fail-download.zip'))).to.be.false;
			expect(fs.existsSync(path.join(dir, 'fail-download.zip.progress'))).to.be.false;
		});

		describe('proxy', () => {
			const originalProxyUrl = settings.proxyUrl;
			let proxy;

			beforeEach(async () => {
				process.cwd = () => PATH_TMP_DIR;
				sinon.stub(flash.ui, 'write');
				sinon.stub(flash.ui, 'createProgressBar').returns(null);
			});

			afterEach(async () => {
				settings.proxyUrl = originalProxyUrl;
				await proxy.close();
			});

			it('routes the download through HTTPS_PROXY', async () => {
				proxy = await startProxyRecorder();
				await expect(flash._downloadIfUrl('https://example.com/proxied.zip')).to.be.rejected;
				expect(proxy.requests).to.have.lengthOf(1);
				expect(proxy.requests[0]).to.match(/^CONNECT example\.com:443 /);
			});

			it('routes the download through the profile proxyUrl', async () => {
				proxy = await startProxyRecorder({ setEnv: false });
				settings.proxyUrl = proxy.url;
				await expect(flash._downloadIfUrl('https://example.com/proxied.zip')).to.be.rejected;
				expect(proxy.requests).to.have.lengthOf(1);
				expect(proxy.requests[0]).to.match(/^CONNECT example\.com:443 /);
			});
		});
	});
});
