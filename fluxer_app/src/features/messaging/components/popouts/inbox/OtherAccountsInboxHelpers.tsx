// SPDX-License-Identifier: AGPL-3.0-or-later

import AccountEngine from '@app/features/account_engine/state/AccountEngine';
import {useAccountAvatarURL} from '@app/features/auth/AccountAvatarUtils';
import {
	ACCOUNT_DETAILS_UNAVAILABLE_DESCRIPTOR,
	getAccountDisplayLabels,
	resolveAccountInstanceKey,
} from '@app/features/auth/AccountDisplayUtils';
import {getAccountKey} from '@app/features/auth/state/AccountStorageKey';
import Accounts from '@app/features/auth/state/Accounts';
import {switchToSavedAccount} from '@app/features/auth/utils/AccountSwitcherModalUtils';
import {ChannelIcon} from '@app/features/channel/components/ChannelIcon';
import {isDesktopTabsActive} from '@app/features/desktop_tabs/state/DesktopTabsMode';
import TabsOtherAccounts from '@app/features/desktop_tabs/state/TabsOtherAccounts';
import styles from '@app/features/messaging/components/popouts/inbox/OtherAccountsInboxHelpers.module.css';
import * as RouterUtils from '@app/features/navigation/utils/RouterUtils';
import type {Account} from '@app/features/platform/state/AuthSession';
import {MockAvatar} from '@app/features/ui/components/MockAvatar';
import {formatNameForStreamerMode, getDisplayName} from '@app/features/user/utils/NicknameUtils';
import {ChannelTypes} from '@fluxer/constants/src/ChannelConstants';
import type {MediaProxyImageSize} from '@fluxer/constants/src/MediaProxyImageSizes';
import type {
	AccountEngineChannelActivity,
	AccountEngineUser,
} from '@fluxer/desktop_ipc/src/AccountEngineContract';
import type {I18n} from '@lingui/core';
import {msg} from '@lingui/core/macro';
import {AtIcon, UsersIcon, UsersThreeIcon} from '@phosphor-icons/react';
import {clsx} from 'clsx';
import {observer} from 'mobx-react-lite';

const UNNAMED_CHANNEL_DESCRIPTOR = msg({
	message: 'Unnamed channel',
	comment: 'Fallback name for a channel on another account when its name is not known yet.',
});

export async function switchToOtherAccount(accountKey: string, redirectAfterSwitch?: string): Promise<void> {
	if (isDesktopTabsActive()) {
		TabsOtherAccounts.open(accountKey, redirectAfterSwitch ?? null);
		return;
	}
	await switchToSavedAccount({
		accountKey,
		redirectAfterSwitch,
		onSelectCurrent: redirectAfterSwitch === undefined ? null : () => RouterUtils.transitionTo(redirectAfterSwitch),
	});
}

function userName(user: AccountEngineUser): string {
	return formatNameForStreamerMode(
		user.globalName != null && user.globalName.length > 0 ? user.globalName : user.username,
	);
}

export function accountChannelTitle(channel: AccountEngineChannelActivity, i18n: I18n): string {
	if (channel.name != null && channel.name.length > 0) return channel.name;
	if (channel.recipients.length > 0) return channel.recipients.map(userName).join(', ');
	return i18n._(UNNAMED_CHANNEL_DESCRIPTOR);
}

export function accountsSpanSeveralInstances(accounts: ReadonlyArray<Account>): boolean {
	const instanceKeys = new Set<string>();
	for (const account of accounts) {
		const instanceKey = resolveAccountInstanceKey(account);
		if (instanceKey != null) instanceKeys.add(instanceKey);
		if (instanceKeys.size > 1) return true;
	}
	return false;
}

export function otherAccountDisplayName(account: Account, i18n: I18n): string {
	const labels = getAccountDisplayLabels(account);
	if (labels.available) return labels.displayLabel;
	const user = AccountEngine.getSummary(getAccountKey(account))?.user ?? null;
	if (user != null) return getDisplayName(user);
	return i18n._(ACCOUNT_DETAILS_UNAVAILABLE_DESCRIPTOR);
}

type OtherAccountAvatarSize = 16 | 24 | 32;

const IMAGE_SIZE: Record<OtherAccountAvatarSize, MediaProxyImageSize> = {16: 32, 24: 48, 32: 64};

const AccountAvatarImage = ({account, size}: {account: Account; size: OtherAccountAvatarSize}) => {
	const avatarUrl = useAccountAvatarURL(account, IMAGE_SIZE[size]);
	return (
		<MockAvatar
			size={size}
			avatarUrl={avatarUrl}
			userTag={account.userData?.username ?? account.userId}
			data-flx="messaging.inbox.other-accounts.avatar.mock-avatar"
		/>
	);
};

export const OtherAccountAvatar = observer(({accountKey, size}: {accountKey: string; size: OtherAccountAvatarSize}) => {
	const account = Accounts.getAccount(accountKey);
	if (account == null) {
		const tabsAccount = TabsOtherAccounts.getAccount(accountKey);
		return (
			<MockAvatar
				size={size}
				avatarUrl={tabsAccount?.avatarDataUrl ?? undefined}
				userTag={tabsAccount?.username}
				data-flx="messaging.inbox.other-accounts.avatar.fallback"
			/>
		);
	}
	return <AccountAvatarImage account={account} size={size} data-flx="messaging.inbox.other-accounts.avatar.image" />;
});

function channelTypeIcon(channelType: number | null) {
	if (channelType === null) {
		return (
			<UsersThreeIcon
				weight="bold"
				className={styles.badgeIcon}
				data-flx="messaging.inbox.other-accounts.channel-icon.users-three-icon"
			/>
		);
	}
	if (channelType === ChannelTypes.DM) {
		return (
			<AtIcon weight="bold" className={styles.badgeIcon} data-flx="messaging.inbox.other-accounts.channel-icon.at-icon" />
		);
	}
	if (channelType === ChannelTypes.GROUP_DM) {
		return (
			<UsersIcon
				weight="bold"
				className={styles.badgeIcon}
				data-flx="messaging.inbox.other-accounts.channel-icon.users-icon"
			/>
		);
	}
	return (
		<ChannelIcon
			channel={{type: channelType}}
			className={styles.badgeIcon}
			data-flx="messaging.inbox.other-accounts.channel-icon.badge-icon"
		/>
	);
}

export const OtherAccountChannelIcon = ({
	accountKey,
	channelType,
	highlighted,
}: {
	accountKey: string;
	channelType: number | null;
	highlighted: boolean;
}) => (
	<div className={styles.frame} data-flx="messaging.inbox.other-accounts.channel-icon.frame">
		<div className={styles.cutout} data-flx="messaging.inbox.other-accounts.channel-icon.cutout">
			<OtherAccountAvatar accountKey={accountKey} size={24} data-flx="messaging.inbox.other-accounts.channel-icon.avatar" />
		</div>
		<div
			className={clsx(styles.badge, highlighted && styles.badgeHighlighted)}
			data-flx="messaging.inbox.other-accounts.channel-icon.badge"
		>
			{channelTypeIcon(channelType)}
		</div>
	</div>
);
