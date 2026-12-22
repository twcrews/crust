import * as vscode from 'vscode';
import { errorMessage } from '../utils/errorMessage';
import type { SessionInfo } from './chatTypes';
import { formatSessionDate, truncate } from './chatPanelUtils';

export function getSessionTitle(session: SessionInfo): string {
	return session.name || truncate(session.firstMessage, 80) || 'Untitled session';
}

/**
 * Asks for confirmation and moves a Pi session file to the OS trash.
 * Sessions open in a Crust tab are never deleted: their Pi process would keep writing to the file.
 */
export async function confirmAndDeleteSession(session: SessionInfo, openSessionPaths: ReadonlySet<string>): Promise<boolean> {
	if (openSessionPaths.has(session.path)) {
		void vscode.window.showWarningMessage(`"${getSessionTitle(session)}" is open in a Crust tab. Close the tab before deleting the session.`);
		return false;
	}
	const deleteLabel = 'Delete';
	const choice = await vscode.window.showWarningMessage(
		`Delete the Pi session "${getSessionTitle(session)}"?`,
		{ modal: true, detail: `${session.messageCount} messages · ${formatSessionDate(session.modified)}\nThe session file will be moved to the trash.` },
		deleteLabel,
	);
	if (choice !== deleteLabel) {
		return false;
	}
	try {
		await vscode.workspace.fs.delete(vscode.Uri.file(session.path), { useTrash: true });
		return true;
	} catch (error) {
		void vscode.window.showErrorMessage(`Unable to delete the session: ${errorMessage(error)}`);
		return false;
	}
}

type SessionPickItem = vscode.QuickPickItem & { session: SessionInfo };

const deleteButton: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('trash'), tooltip: 'Delete session' };

/** Session quick pick with a per-item delete button (hidden for sessions open in a Crust tab). */
export function pickSession(sessions: SessionInfo[], getOpenSessionPaths: () => ReadonlySet<string>, onDeleted?: (session: SessionInfo) => void): Promise<SessionInfo | undefined> {
	return new Promise((resolve) => {
		let remaining = [...sessions];
		let settled = false;
		let confirmingDelete = false;
		const quickPick = vscode.window.createQuickPick<SessionPickItem>();
		quickPick.placeholder = 'Select a Pi session to restore';
		quickPick.matchOnDescription = true;
		quickPick.matchOnDetail = true;
		const updateItems = () => {
			const openSessionPaths = getOpenSessionPaths();
			quickPick.items = remaining.map((session) => {
				const isOpen = openSessionPaths.has(session.path);
				return {
					label: getSessionTitle(session),
					description: formatSessionDate(session.modified) + (isOpen ? ' · open' : ''),
					detail: `${session.messageCount} messages · ${session.path}`,
					buttons: isOpen ? [] : [deleteButton],
					session,
				};
			});
		};
		const finish = (session: SessionInfo | undefined) => {
			if (settled) {
				return;
			}
			settled = true;
			quickPick.dispose();
			resolve(session);
		};
		quickPick.onDidAccept(() => finish(quickPick.selectedItems[0]?.session));
		quickPick.onDidHide(() => {
			if (!confirmingDelete) {
				finish(undefined);
			}
		});
		quickPick.onDidTriggerItemButton(async (event) => {
			confirmingDelete = true;
			const deleted = await confirmAndDeleteSession(event.item.session, getOpenSessionPaths());
			confirmingDelete = false;
			if (settled) {
				return;
			}
			if (deleted) {
				remaining = remaining.filter((session) => session.path !== event.item.session.path);
				onDeleted?.(event.item.session);
				if (!remaining.length) {
					finish(undefined);
					return;
				}
			}
			updateItems();
			quickPick.show();
		});
		updateItems();
		quickPick.show();
	});
}
