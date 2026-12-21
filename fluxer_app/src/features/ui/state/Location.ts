// SPDX-License-Identifier: AGPL-3.0-or-later

import {makePersistent} from '@app/features/platform/utils/MobXPersistence';
import {initializeStore} from '@app/features/platform/utils/StoreInitialization';
import {makeAutoObservable} from 'mobx';

const RESTORABLE_CHANNEL_SCOPE_ROOTS: ReadonlySet<string> = new Set(['@me', '@favorites']);

function isRestorableLocation(location: string): boolean {
	if (!location.startsWith('/channels/')) return true;
	const root = location.split('/')[2] ?? '';
	return !root.startsWith('@') || RESTORABLE_CHANNEL_SCOPE_ROOTS.has(root);
}

class Location {
	lastLocation: string | null = null;
	isHydrated = false;

	constructor() {
		makeAutoObservable(this, {}, {autoBind: true});
		initializeStore(this, () => this.initPersistence());
	}

	private async initPersistence(): Promise<void> {
		await makePersistent(this, 'Location', ['lastLocation']);
		this.isHydrated = true;
	}

	getLastLocation(): string | null {
		return this.lastLocation != null && isRestorableLocation(this.lastLocation) ? this.lastLocation : null;
	}

	saveLocation(location: string): void {
		if (location && isRestorableLocation(location) && location !== this.lastLocation) {
			this.lastLocation = location;
		}
	}

	clearLastLocation(): void {
		this.lastLocation = null;
	}
}

export default new Location();
