// SPDX-License-Identifier: AGPL-3.0-or-later

import {ResettableStates} from '@app/features/app/state/ResettableStates';
import FavoriteItems from '@app/features/favorites/state/FavoriteItems';
import {openFavoritesPicker} from '@app/features/favorites/utils/OpenFavoritesPicker';
import {initializeStore} from '@app/features/platform/utils/StoreInitialization';
import ModalState from '@app/features/ui/state/Modal';
import {makeSyncedField} from '@app/features/user/state/SyncedField';
import {DismissedUpsellsSchema} from '@fluxer/schema/src/gen/fluxer/user/preferences/v1/preferences_pb';
import {type IReactionDisposer, makeAutoObservable, when} from 'mobx';

class FavoritesIntroState {
	pendingItemId: string | null = null;
	shownItemId: string | null = null;
	favoritesIntroSeen = false;
	private waitForModal: IReactionDisposer | null = null;

	constructor() {
		makeAutoObservable<this, 'waitForModal'>(this, {waitForModal: false}, {autoBind: true});
		initializeStore(this, () => this.initPersistence());
	}

	private async initPersistence(): Promise<void> {
		await makeSyncedField(this, {
			field: 'dismissedUpsells',
			schema: DismissedUpsellsSchema,
			persist: ['favoritesIntroSeen'],
			toMessage: (s) => ({favoritesIntro: s.favoritesIntroSeen}),
			applyMessage: (s, m) => {
				s.favoritesIntroSeen = m.favoritesIntro;
			},
		});
	}

	get seen(): boolean {
		return this.favoritesIntroSeen;
	}

	noteConfirmedAdd(itemId: string): void {
		if (this.seen || this.pendingItemId !== null || this.shownItemId !== null) return;
		this.pendingItemId = itemId;
		this.stopWaiting();
		this.waitForModal = when(
			() => !ModalState.hasModalOpen(),
			() => {
				this.waitForModal = null;
				if (this.pendingItemId === itemId) openFavoritesPicker();
			},
		);
	}

	noteRemoved(itemIds: ReadonlyArray<string>): void {
		if (this.pendingItemId !== null && itemIds.includes(this.pendingItemId)) {
			this.pendingItemId = null;
			this.stopWaiting();
		}
		if (this.shownItemId !== null && itemIds.includes(this.shownItemId)) this.shownItemId = null;
	}

	private stopWaiting(): void {
		this.waitForModal?.();
		this.waitForModal = null;
	}

	claimForPicker(): string | null {
		const itemId = this.pendingItemId;
		if (itemId === null || this.seen) return null;
		if (FavoriteItems.get(itemId) === null) {
			this.pendingItemId = null;
			return null;
		}
		this.pendingItemId = null;
		this.stopWaiting();
		this.shownItemId = itemId;
		this.favoritesIntroSeen = true;
		return itemId;
	}

	dismiss(): void {
		this.shownItemId = null;
	}

	reset(): void {
		this.stopWaiting();
		this.pendingItemId = null;
		this.shownItemId = null;
	}
}

const FavoritesIntro = new FavoritesIntroState();

ResettableStates.register(FavoritesIntro, () => FavoritesIntro.reset());

export default FavoritesIntro;
