// SPDX-License-Identifier: AGPL-3.0-or-later

export interface MainWindowRendererGoneContext {
	platform: NodeJS.Platform;
	isQuitting: boolean;
	isMainWindowHidden: boolean;
	hideOnCloseEnabled: boolean;
	reloadedRecently: boolean;
}

export type MainWindowRendererGoneAction = 'reload' | 'defer-reload' | 'ignore' | 'quit';

function isRecoverableHiddenWindowReason(details: Electron.RenderProcessGoneDetails): boolean {
	return details.reason === 'clean-exit' || details.reason === 'killed';
}

function shouldKeepHiddenWindowAlive(context: MainWindowRendererGoneContext): boolean {
	return (
		context.platform === 'darwin' && !context.isQuitting && context.isMainWindowHidden && context.hideOnCloseEnabled
	);
}

export function getMainWindowRendererGoneAction(
	details: Electron.RenderProcessGoneDetails,
	context: MainWindowRendererGoneContext,
): MainWindowRendererGoneAction {
	if (context.isQuitting) {
		return 'ignore';
	}
	if (shouldKeepHiddenWindowAlive(context)) {
		if (context.reloadedRecently) {
			return 'defer-reload';
		}
		if (isRecoverableHiddenWindowReason(details)) {
			return 'reload';
		}
	}
	if (details.reason === 'killed' || context.reloadedRecently) {
		return 'quit';
	}
	if (details.reason === 'clean-exit') {
		return 'ignore';
	}
	return 'reload';
}
