// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import {BUILD_CHANNEL, type BuildChannel} from '@electron/common/BuildChannel';
import {IS_OFFLINE_BUILD} from '@electron/common/OfflineBuild';
import {app} from 'electron';

interface UserDataPaths {
	readonly channel: BuildChannel;
	readonly directoryName: string;
	readonly base: string;
	readonly portable: boolean;
}

type ChannelStorageDirectoryMap = Record<BuildChannel, string>;

const channelStorageDirectoryMap: ChannelStorageDirectoryMap = {
	stable: 'fluxer',
	canary: 'fluxercanary',
	development: 'fluxerdevelopment',
};

class UserDataPathConflictError extends Error {
	public constructor(configured: string, requested: string) {
		super(`userData is already configured at ${configured} and cannot be reconfigured to ${requested}`);
		this.name = 'UserDataPathConflictError';
	}
}

let portableMode = false;
let configuredPaths: UserDataPaths | null = null;

function getPortableBasePath(): string {
	let appDir: string;
	if (process.platform === 'darwin') {
		const match = process.execPath.match(/^(.+?)\.app\//);
		appDir = match ? path.dirname(`${match[1]}.app`) : path.dirname(process.execPath);
	} else if (process.env.APPIMAGE) {
		appDir = path.dirname(process.env.APPIMAGE);
	} else {
		appDir = path.dirname(process.execPath);
	}
	return path.join(appDir, 'data');
}

function detectPortableMode(): boolean {
	if (process.argv.includes('--fluxer-portable')) return true;
	const envValue = process.env.FLUXER_PORTABLE;
	if (envValue && ['1', 'true', 'yes', 'on'].includes(envValue.trim().toLowerCase())) return true;
	const markerLocations = [path.join(path.dirname(process.execPath), '.portable')];
	if (process.platform === 'darwin') {
		const match = process.execPath.match(/^(.+?)\.app\//);
		if (match) {
			markerLocations.push(path.join(path.dirname(`${match[1]}.app`), '.portable'));
		}
	}
	if (process.env.APPIMAGE) {
		markerLocations.push(path.join(path.dirname(process.env.APPIMAGE), '.portable'));
	}
	return markerLocations.some((location) => {
		try {
			return fs.existsSync(location);
		} catch {
			return false;
		}
	});
}

function resolveUserDataPaths(channel: BuildChannel): {
	directoryName: string;
	base: string;
	portable: boolean;
} {
	const directoryName = IS_OFFLINE_BUILD
		? `${channelStorageDirectoryMap[channel]}-distro`
		: channelStorageDirectoryMap[channel];
	const portable = detectPortableMode();
	if (portable) {
		const base = path.join(getPortableBasePath(), directoryName);
		return {directoryName, base, portable};
	}
	const appDataPath = app.getPath('appData');
	const base = path.join(appDataPath, directoryName);
	return {directoryName, base, portable};
}

export function isPortableMode(): boolean {
	// Lazy detection: some callers (shortcut repair) run before
	// configureUserDataPath, and portable guards must hold there too.
	return portableMode || detectPortableMode();
}

export function configureUserDataPath(): UserDataPaths {
	const channel = BUILD_CHANNEL;
	const {directoryName, base, portable} = resolveUserDataPaths(channel);
	if (configuredPaths != null) {
		if (configuredPaths.base !== base) {
			throw new UserDataPathConflictError(configuredPaths.base, base);
		}
		return configuredPaths;
	}
	portableMode = portable;
	if (portable) {
		fs.mkdirSync(base, {recursive: true});
	}
	app.setPath('userData', base);
	if (portable) {
		// Complete portable: every writable Electron path lives inside the
		// app folder. Fail loudly instead of silently leaking to %APPDATA%.
		const sessionPath = path.join(base, 'session');
		fs.mkdirSync(sessionPath, {recursive: true});
		app.setPath('sessionData', sessionPath);
		const logsPath = path.join(base, 'logs');
		fs.mkdirSync(logsPath, {recursive: true});
		app.setPath('logs', logsPath);
		const crashDumpsPath = path.join(base, 'crash-dumps');
		fs.mkdirSync(crashDumpsPath, {recursive: true});
		app.setPath('crashDumps', crashDumpsPath);
		const tempPath = path.join(base, 'temp');
		fs.mkdirSync(tempPath, {recursive: true});
		app.setPath('temp', tempPath);
	}
	configuredPaths = {
		channel,
		directoryName,
		base,
		portable,
	};
	return configuredPaths;
}
