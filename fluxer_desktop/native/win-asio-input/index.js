// SPDX-License-Identifier: AGPL-3.0-or-later

const {existsSync} = require('node:fs');
const {join, sep} = require('node:path');
const {createNativeLoadError, loadNativeBinding} = require('./loader-diagnostics.cjs');
const MODULE_NAME = '@fluxer/win-asio-input';

function resolveNativeRoot() {
	const asarSegment = `${sep}app.asar${sep}`;
	if (!__dirname.includes(asarSegment)) return __dirname;
	const unpackedDir = __dirname.replace(asarSegment, `${sep}app.asar.unpacked${sep}`);
	return existsSync(unpackedDir) ? unpackedDir : __dirname;
}

function nativeFileName(arch) {
	switch (arch) {
		case 'x64':
			return 'win-asio-input.win32-x64-msvc.node';
		case 'arm64':
			return 'win-asio-input.win32-arm64-msvc.node';
		default:
			return null;
	}
}

let binding = null;
let loadError = null;

if (process.platform === 'win32') {
	const nativeRoot = resolveNativeRoot();
	const fileName = nativeFileName(process.arch);
	if (!fileName) {
		loadError = createNativeLoadError({
			moduleName: MODULE_NAME,
			nativeRoot,
			packageDir: __dirname,
			reason: `unsupported Windows architecture: ${process.arch}`,
		});
		throw loadError;
	} else {
		const nativePath = join(nativeRoot, fileName);
		const loaded = loadNativeBinding({
			moduleName: MODULE_NAME,
			nativePath,
			nativeRoot,
			packageDir: __dirname,
			probe: false,
		});
		binding = loaded.binding;
		loadError = loaded.loadError;
		if (loadError) throw loadError;
	}
} else {
	// ASIO is a Windows driver model. Loading this module elsewhere is
	// not an error: the driver list is empty and startCapture throws an
	// explicit unsupported error, so callers can state the reason
	// instead of faking a selectable device.
	loadError = createNativeLoadError({
		moduleName: MODULE_NAME,
		nativeRoot: resolveNativeRoot(),
		packageDir: __dirname,
		reason: `not supported on platform ${process.platform}`,
	});
}

function isSupported() {
	if (!binding) return false;
	try {
		return Boolean(binding.isSupported());
	} catch {
		return false;
	}
}

function listDrivers() {
	if (!binding) return [];
	return binding.listDrivers();
}

function requireBinding() {
	if (!binding) {
		throw new Error(
			process.platform !== 'win32'
				? `ASIO入力はWindows専用です（このOS ${process.platform} では利用できません）`
				: `@fluxer/win-asio-input native binary unavailable: ${loadError?.message ?? 'unknown reason'}`,
		);
	}
	return binding;
}

function startCapture(clsid) {
	return requireBinding().startCapture(clsid);
}

function drainSamples(sessionId, maxFrames) {
	return requireBinding().drainSamples(sessionId, maxFrames);
}

function getStats(sessionId) {
	return requireBinding().getStats(sessionId);
}

function stopCapture(sessionId) {
	if (!binding) return false;
	return binding.stopCapture(sessionId);
}

module.exports = {
	isSupported,
	listDrivers,
	startCapture,
	drainSamples,
	getStats,
	stopCapture,
	get loadError() {
		return loadError;
	},
};
