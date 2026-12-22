import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as vscode from 'vscode';
import { getNonce } from '../utils/nonce';

export interface ChatWebviewOptions {
	allowRawHtml: boolean;
	includeIdeContextByDefault: boolean;
	initialSessionLoading?: boolean;
	allowRemoteImages?: boolean;
	cwd?: string;
}

export function getChatWebviewHtml(extensionUri: vscode.Uri, webview: vscode.Webview, options: ChatWebviewOptions = { allowRawHtml: false, includeIdeContextByDefault: false }): string {
	const nonce = getNonce();
	const cacheToken = encodeURIComponent(String(vscode.extensions.getExtension('crews.crust')?.packageJSON.version ?? Date.now()));
	const htmlPath = join(extensionUri.fsPath, 'media', 'chatWebview.html');
	const styleFiles = [
		'chatWebview.base.css',
		'chatWebview.header.css',
		'chatWebview.messages.css',
		'chatWebview.markdown.css',
		'chatWebview.tools.css',
		'chatWebview.controls.css',
		'chatWebview.navigation.css',
		'chatWebview.responsive.css',
	];
	const katexStyleUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', 'chatWebview', 'generated', 'katex', 'katex.min.css'));
	const styleTags = `<link rel="stylesheet" href="${katexStyleUri}?v=${cacheToken}">\n\t` + styleFiles
		.map((file) => {
			const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', 'chatWebview', file));
			return `<link rel="stylesheet" href="${styleUri}?v=${cacheToken}">`;
		})
		.join('\n\t');
	const scriptFiles = [
		'generated/markdown-it.bundle.js',
		'chatWebview.state.js',
		'chatWebview.logging.js',
		'chatWebview.rendering.js',
		'chatWebview.images.js',
		'chatWebview.autocomplete.js',
		'chatWebview.navigation.js',
		'chatWebview.main.js',
	];
	const initialSettingsScript = `<script nonce="${nonce}">window.crustInitialSettings = ${JSON.stringify({
		allowRawHtml: options.allowRawHtml,
		includeIdeContextByDefault: options.includeIdeContextByDefault,
		initialSessionLoading: options.initialSessionLoading === true,
		allowRemoteImages: options.allowRemoteImages === true,
		localResourceBaseUri: String(webview.asWebviewUri(vscode.Uri.file('/'))),
		cwd: options.cwd,
	}).replace(/</g, '\\u003c')};</script>`;
	const scriptTags = initialSettingsScript + '\n\t' + scriptFiles
		.map((file) => {
			const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', 'chatWebview', file));
			return `<script nonce="${nonce}" src="${scriptUri}?v=${cacheToken}"></script>`;
		})
		.join('\n\t');
	const iconUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'branding', 'icon.svg'));

	return readFileSync(htmlPath, 'utf8')
		.replace(/{{nonce}}/g, nonce)
		.replace(/{{styleTags}}/g, styleTags)
		.replace(/{{scriptTags}}/g, scriptTags)
		.replace(/{{iconUri}}/g, String(iconUri))
		.replace(/{{initialLoadingClass}}/g, options.initialSessionLoading === true ? ' loading-session' : '')
		.replace(/{{emptyStateText}}/g, options.initialSessionLoading === true ? 'Loading previous session…' : 'Ask Pi to inspect your workspace, explain code, or make a focused change.')
		.replace(/{{imageSources}}/g, getImageCspSources(webview, options.allowRemoteImages === true))
		.replace(/{{cspSource}}/g, webview.cspSource);
}

function getImageCspSources(webview: vscode.Webview, allowRemoteImages: boolean): string {
	// Remote images stay out of the CSP unless explicitly enabled: an agent that can render arbitrary
	// image URLs can be prompt-injected into exfiltrating data through the request URL.
	return [webview.cspSource, 'data:', ...(allowRemoteImages ? ['https:'] : [])].join(' ');
}
