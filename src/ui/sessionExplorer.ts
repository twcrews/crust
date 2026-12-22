import * as vscode from 'vscode';
import { getCrustOutputChannel } from '../utils/crustLogger';
import { errorMessage } from '../utils/errorMessage';
import { getNonce } from '../utils/nonce';
import type { SessionInfo } from './chatTypes';
import { formatSessionDate, getInitialCwd, truncate } from './chatPanelUtils';
import { confirmAndDeleteSession, getSessionTitle, pickSession } from './sessionDeletion';
import { getSessionDirectoryForCwd, listSessionsForCwd } from './sessionHistory';
import { CrustChatPanel } from './chatPanel';
import { CrustTerminalView, getUseTerminalViewByDefaultSetting } from './terminalView';

type SessionWebviewMessage = { type: 'openSession'; path: string } | { type: 'deleteSession'; path: string } | { type: 'refresh' };

function escapeHtml(value: string): string {
	return value.replace(/[&<>"']/g, (character) => ({
		'&': '&amp;',
		'<': '&lt;',
		'>': '&gt;',
		'"': '&quot;',
		"'": '&#39;',
	}[character] ?? character));
}

function renderInlineMarkdown(value: string): string {
	return value.split(/(`+[^`]*`+)/g).map((segment) => {
		const codeMatch = segment.match(/^(`+)([^`]*?)\1$/);
		if (codeMatch) {
			return `<code>${escapeHtml(codeMatch[2])}</code>`;
		}
		return escapeHtml(segment)
			.replace(/\*\*([^*]+?)\*\*/g, '<strong>$1</strong>')
			.replace(/__([^_]+?)__/g, '<strong>$1</strong>')
			.replace(/\*([^*]+?)\*/g, '<em>$1</em>')
			.replace(/_([^_]+?)_/g, '<em>$1</em>')
			.replace(/~~([^~]+?)~~/g, '<s>$1</s>');
	}).join('');
}

const trashIconSvg = '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M2.75 4.25h10.5M6.25 4.25V2.75h3.5v1.5M4.25 4.25l.6 8.6a1 1 0 0 0 1 .9h4.3a1 1 0 0 0 1-.9l.6-8.6M6.75 6.75v4.5M9.25 6.75v4.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

export class CrustSessionExplorer implements vscode.WebviewViewProvider, vscode.Disposable {
	private readonly output = getCrustOutputChannel();
	private readonly disposables: vscode.Disposable[] = [];
	private sessions: SessionInfo[] = [];
	private loading = false;
	private view: vscode.WebviewView | undefined;
	private sessionDirectoryWatcher: vscode.FileSystemWatcher | undefined;
	private refreshTimer: NodeJS.Timeout | undefined;
	private watchedSessionDirectory: string | undefined;
	private webviewHtmlInitialized = false;

	constructor(private readonly context: vscode.ExtensionContext) {}

	static register(context: vscode.ExtensionContext): vscode.Disposable {
		const provider = new CrustSessionExplorer(context);
		return vscode.Disposable.from(
			provider,
			vscode.window.registerWebviewViewProvider('crust.sessions', provider, { webviewOptions: { retainContextWhenHidden: true } }),
			vscode.workspace.onDidChangeWorkspaceFolders(() => provider.refresh()),
			CrustChatPanel.onDidChangeOpenSessions(() => provider.scheduleRefresh()),
			CrustTerminalView.onDidChangeOpenSessions(() => provider.scheduleRefresh()),
			vscode.commands.registerCommand('crust.sessions.refresh', () => provider.refresh()),
			vscode.commands.registerCommand('crust.sessions.new', () => provider.newSession()),
			vscode.commands.registerCommand('crust.sessions.open', (session?: SessionInfo) => provider.openSession(session)),
			vscode.commands.registerCommand('crust.restoreSession', () => provider.showSessionQuickPick()),
		);
	}

	dispose(): void {
		if (this.refreshTimer) {
			clearTimeout(this.refreshTimer);
			this.refreshTimer = undefined;
		}
		this.sessionDirectoryWatcher?.dispose();
		this.sessionDirectoryWatcher = undefined;
		while (this.disposables.length) {
			this.disposables.pop()?.dispose();
		}
	}

	resolveWebviewView(webviewView: vscode.WebviewView): void {
		this.view = webviewView;
		this.webviewHtmlInitialized = false;
		webviewView.webview.options = { enableScripts: true };
		this.disposables.push(
			webviewView.webview.onDidReceiveMessage((message: unknown) => this.handleMessage(message)),
			webviewView.onDidChangeVisibility(() => {
				if (webviewView.visible) {
					void this.refresh();
				}
			}),
		);
		void this.refresh();
	}

	async showSessionQuickPick(): Promise<void> {
		try {
			const sessions = await listSessionsForCwd(getInitialCwd());
			if (!sessions.length) {
				void vscode.window.showInformationMessage('No previous Pi sessions found.');
				return;
			}

			const selected = await pickSession(sessions, () => CrustChatPanel.getAllOpenSessionPaths(), () => this.scheduleRefresh(0));
			if (!selected) {
				return;
			}

			await this.openSession(selected);
		} catch (error) {
			this.output.appendLine(`[sessionExplorer] Failed to show session selector: ${errorMessage(error)}`);
			void vscode.window.showErrorMessage(`Unable to load Pi sessions: ${errorMessage(error)}`);
		}
	}

	async newSession(): Promise<void> {
		if (getUseTerminalViewByDefaultSetting()) {
			await CrustTerminalView.show(this.context);
		} else {
			await CrustChatPanel.newSession(this.context);
		}
		void this.refresh();
	}

	scheduleRefresh(delay = 500): void {
		if (this.refreshTimer) {
			clearTimeout(this.refreshTimer);
		}
		this.refreshTimer = setTimeout(() => {
			this.refreshTimer = undefined;
			if (this.view && !this.view.visible) {
				return;
			}
			void this.refresh();
		}, delay);
	}

	async refresh(): Promise<void> {
		this.watchSessionDirectory();
		if (!this.sessions.length) {
			this.loading = true;
			this.render();
		}
		try {
			this.sessions = await listSessionsForCwd(getInitialCwd());
		} catch (error) {
			this.output.appendLine(`[sessionExplorer] Failed to list sessions: ${errorMessage(error)}`);
			this.sessions = [];
		} finally {
			this.loading = false;
			this.render();
		}
	}

	private watchSessionDirectory(): void {
		const sessionDirectory = getSessionDirectoryForCwd(getInitialCwd());
		if (this.watchedSessionDirectory === sessionDirectory) {
			return;
		}
		this.sessionDirectoryWatcher?.dispose();
		this.sessionDirectoryWatcher = undefined;
		this.watchedSessionDirectory = sessionDirectory;
		if (!sessionDirectory) {
			return;
		}
		const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(sessionDirectory, '*.jsonl'));
		this.sessionDirectoryWatcher = watcher;
		this.disposables.push(
			watcher.onDidCreate(() => this.scheduleRefresh()),
			watcher.onDidChange(() => this.scheduleRefresh(1500)),
			watcher.onDidDelete(() => this.scheduleRefresh()),
		);
	}

	private handleMessage(message: unknown): void {
		const parsed = this.parseMessage(message);
		if (!parsed) {
			return;
		}
		if (parsed.type === 'refresh') {
			void this.refresh();
			return;
		}
		const session = this.sessions.find((candidate) => candidate.path === parsed.path);
		if (parsed.type === 'deleteSession') {
			void this.deleteSession(session);
			return;
		}
		void this.openSession(session);
	}

	private async deleteSession(session?: SessionInfo): Promise<void> {
		if (!session) {
			return;
		}
		if (await confirmAndDeleteSession(session, CrustChatPanel.getAllOpenSessionPaths())) {
			this.output.appendLine(`[sessionExplorer] Deleted session ${session.path}`);
			this.sessions = this.sessions.filter((candidate) => candidate.path !== session.path);
			this.render();
			void this.refresh();
		}
	}

	private parseMessage(message: unknown): SessionWebviewMessage | undefined {
		if (typeof message !== 'object' || message === null) {
			return undefined;
		}
		const record = message as Record<string, unknown>;
		if (record.type === 'refresh') {
			return { type: 'refresh' };
		}
		return (record.type === 'openSession' || record.type === 'deleteSession') && typeof record.path === 'string'
			? { type: record.type, path: record.path }
			: undefined;
	}

	private render(): void {
		if (!this.view) {
			return;
		}
		const content = this.getContentHtml();
		if (!this.webviewHtmlInitialized) {
			this.view.webview.html = this.getHtml(this.view.webview, content);
			this.webviewHtmlInitialized = true;
			return;
		}
		void this.view.webview.postMessage({ type: 'sessionsHtml', html: content });
	}

	private getHtml(webview: vscode.Webview, content: string): string {
		const nonce = getNonce();
		return `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="UTF-8">
	<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
	<meta name="viewport" content="width=device-width, initial-scale=1.0">
	<style>
		body { margin: 0; padding: 4px 0; color: var(--vscode-foreground); font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); }
		.message { padding: 8px 12px; color: var(--vscode-descriptionForeground); }
		.session-row { position: relative; }
		.session { display: block; width: 100%; box-sizing: border-box; padding: 7px 12px 8px; border: 0; background: transparent; color: inherit; text-align: left; cursor: pointer; font: inherit; }
		.session-row:hover .session { background: var(--vscode-list-hoverBackground); }
		.session-row.deletable:hover .session { padding-right: 36px; }
		.session.open { background: var(--vscode-list-inactiveSelectionBackground); color: var(--vscode-list-inactiveSelectionForeground); }
		.delete-session { position: absolute; top: 50%; right: 8px; transform: translateY(-50%); display: none; align-items: center; justify-content: center; width: 22px; height: 22px; padding: 0; border: 0; border-radius: 4px; background: transparent; color: var(--vscode-icon-foreground, var(--vscode-foreground)); cursor: pointer; }
		.session-row:hover .delete-session, .delete-session:focus-visible { display: inline-flex; }
		.delete-session:hover { background: var(--vscode-toolbar-hoverBackground); color: var(--vscode-errorForeground); }
		.delete-session:focus-visible { outline: 1px solid var(--vscode-focusBorder); }
		.session.open .date { color: var(--vscode-list-inactiveSelectionForeground); opacity: 0.85; }
		.session:focus { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
		.title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
		.date { margin-top: 2px; color: var(--vscode-descriptionForeground); font-size: 0.9em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
		.title code { padding: 0 2px; border-radius: 3px; background: var(--vscode-textCodeBlock-background); font-family: var(--vscode-editor-font-family); font-size: 0.95em; }
		.title strong { font-weight: 600; }
		.title em { font-style: italic; }
	</style>
</head>
<body>
	<div id="sessions">${content}</div>
	<script nonce="${nonce}">
		const vscode = acquireVsCodeApi();
		const sessions = document.getElementById('sessions');
		function attachSessionListeners() {
			document.querySelectorAll('.session[data-path]').forEach((button) => {
				button.addEventListener('click', () => vscode.postMessage({ type: 'openSession', path: button.dataset.path }));
			});
			document.querySelectorAll('.delete-session[data-path]').forEach((button) => {
				button.addEventListener('click', (event) => {
					event.stopPropagation();
					vscode.postMessage({ type: 'deleteSession', path: button.dataset.path });
				});
			});
		}
		attachSessionListeners();
		window.addEventListener('message', (event) => {
			const message = event.data;
			if (!message || message.type !== 'sessionsHtml' || typeof message.html !== 'string') {
				return;
			}
			sessions.innerHTML = message.html;
			attachSessionListeners();
		});
	</script>
</body>
</html>`;
	}

	private getContentHtml(): string {
		if (this.loading) {
			return '<div class="message">Loading Pi sessions...</div>';
		}
		if (!this.sessions.length) {
			return '<div class="message">No Pi sessions found</div>';
		}
		const openSessionPaths = CrustChatPanel.getAllOpenSessionPaths();
		return this.sessions.map((session) => {
			const title = session.name || truncate(session.firstMessage, 80);
			const tooltip = [title, session.firstMessage, `${session.messageCount} messages`, session.path].filter(Boolean).join('\n');
			const isOpen = openSessionPaths.has(session.path);
			const className = isOpen ? 'session open' : 'session';
			const messageLabel = `${session.messageCount} ${session.messageCount === 1 ? 'message' : 'messages'}`;
			const path = escapeHtml(session.path);
			const sessionButton = `<button type="button" class="${className}" data-path="${path}" title="${escapeHtml(tooltip)}"><div class="title">${renderInlineMarkdown(title)}</div><div class="date">${escapeHtml(formatSessionDate(session.modified))} · ${escapeHtml(messageLabel)}</div></button>`;
			// Open sessions cannot be deleted: their Pi process still writes to the session file.
			const deleteButton = isOpen ? '' : `<button type="button" class="delete-session" data-path="${path}" title="Delete session" aria-label="Delete session ${escapeHtml(getSessionTitle(session))}">${trashIconSvg}</button>`;
			return `<div class="session-row${isOpen ? '' : ' deletable'}">${sessionButton}${deleteButton}</div>`;
		}).join('');
	}

	private async openSession(session?: SessionInfo): Promise<void> {
		if (!session) {
			return;
		}
		if (CrustTerminalView.focusSession(session.path)) {
			return;
		}
		if (CrustChatPanel.hasOpenPanel()) {
			await CrustChatPanel.openSession(this.context, session.path);
			return;
		}
		if (getUseTerminalViewByDefaultSetting()) {
			if (CrustTerminalView.hasOpenTerminal()) {
				await CrustTerminalView.replaceSession(this.context, session.path);
				return;
			}
			await CrustTerminalView.show(this.context, session.path);
			return;
		}
		await CrustChatPanel.openSession(this.context, session.path);
	}
}
