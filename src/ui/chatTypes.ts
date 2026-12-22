import type { Dirent } from 'node:fs';

import { parsePromptImages, PromptImage } from './promptImages';

export type WebviewMessage =
	| { type: 'submit'; text: string; includeIdeContext: boolean; images: PromptImage[] }
	| { type: 'steer'; text: string; images: PromptImage[] }
	| { type: 'pickImages' }
	| { type: 'attachImageUris'; uris: string[] }
	| { type: 'forkFromPrompt'; text: string; occurrence: number; images: PromptImage[]; checkpointId?: string }
	| { type: 'openImage'; source: string }
	| { type: 'cancel' }
	| { type: 'selectModel'; modelKey: string | undefined }
	| { type: 'showHistory' }
	| { type: 'newChat' }
	| { type: 'slashCommand'; commandName: string; commandText: string }
	| { type: 'pathAutocomplete'; requestId: number; query: string }
	| { type: 'openProjectFile'; path: string }
	| { type: 'validateFileReferences'; requestId: number; references: string[] }
	| { type: 'refreshSlashCommands' }
	| { type: 'requestResetToCheckpoint'; checkpointId: string; skipConfirmation: boolean }
	| { type: 'resetDialogResponse'; requestId: number; action: 'confirm' | 'cancel' | 'alternate'; selectedValue?: string }
	| { type: 'webviewLog'; message: string; details: unknown; level: 'info' | 'warn' | 'error' };

export function parseWebviewMessage(value: unknown): WebviewMessage | undefined {
	if (typeof value !== 'object' || value === null) {
		return undefined;
	}

	const message = value as Record<string, unknown>;
	if (typeof message.type !== 'string') {
		return undefined;
	}

	switch (message.type) {
		case 'submit':
			return typeof message.text === 'string'
				? { type: 'submit', text: message.text, includeIdeContext: message.includeIdeContext === true, images: parsePromptImages(message.images) }
				: undefined;
		case 'steer':
			return typeof message.text === 'string' ? { type: 'steer', text: message.text, images: parsePromptImages(message.images) } : undefined;
		case 'attachImageUris':
			return Array.isArray(message.uris)
				? { type: 'attachImageUris', uris: message.uris.filter((uri): uri is string => typeof uri === 'string') }
				: undefined;
		case 'forkFromPrompt':
			return typeof message.text === 'string'
				? {
					type: 'forkFromPrompt',
					text: message.text,
					occurrence: typeof message.occurrence === 'number' && Number.isInteger(message.occurrence) && message.occurrence >= 0 ? message.occurrence : 0,
					images: parsePromptImages(message.images),
					...(typeof message.checkpointId === 'string' && message.checkpointId ? { checkpointId: message.checkpointId } : {}),
				}
				: undefined;
		case 'openImage':
			return typeof message.source === 'string' && message.source.trim() ? { type: 'openImage', source: message.source } : undefined;
		case 'pickImages':
		case 'cancel':
		case 'showHistory':
		case 'newChat':
		case 'refreshSlashCommands':
			return { type: message.type };
		case 'requestResetToCheckpoint':
			return typeof message.checkpointId === 'string' ? { type: 'requestResetToCheckpoint', checkpointId: message.checkpointId, skipConfirmation: message.skipConfirmation === true } : undefined;
		case 'resetDialogResponse':
			if (typeof message.requestId !== 'number' || (message.action !== 'confirm' && message.action !== 'cancel' && message.action !== 'alternate')) {
				return undefined;
			}
			return typeof message.selectedValue === 'string'
				? { type: 'resetDialogResponse', requestId: message.requestId, action: message.action, selectedValue: message.selectedValue }
				: { type: 'resetDialogResponse', requestId: message.requestId, action: message.action };
		case 'selectModel':
			return message.modelKey === undefined || typeof message.modelKey === 'string'
				? { type: 'selectModel', modelKey: message.modelKey }
				: undefined;
		case 'slashCommand':
			return typeof message.commandName === 'string' && typeof message.commandText === 'string'
				? { type: 'slashCommand', commandName: message.commandName, commandText: message.commandText }
				: undefined;
		case 'pathAutocomplete':
			return typeof message.requestId === 'number' && typeof message.query === 'string'
				? { type: 'pathAutocomplete', requestId: message.requestId, query: message.query }
				: undefined;
		case 'openProjectFile':
			return typeof message.path === 'string' ? { type: 'openProjectFile', path: message.path } : undefined;
		case 'validateFileReferences':
			return typeof message.requestId === 'number' && Array.isArray(message.references)
				? { type: 'validateFileReferences', requestId: message.requestId, references: message.references.filter((reference): reference is string => typeof reference === 'string') }
				: undefined;
		case 'webviewLog': {
			const level = message.level === 'warn' || message.level === 'error' ? message.level : 'info';
			return typeof message.message === 'string'
				? { type: 'webviewLog', message: message.message, details: message.details, level }
				: undefined;
		}
		default:
			return undefined;
	}
}

export type IdeContext = {
	label: string;
	filePath: string;
	languageId: string;
	selectionRange?: string;
	selectedText?: string;
};

export type SessionInfo = {
	path: string;
	name?: string;
	firstMessage: string;
	modified: Date;
	messageCount: number;
};

export type UsageStats = {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	contextTokens: number;
	cost: number;
};

export type PathSuggestion = { path: string; name: string; isDirectory: boolean };
export type ScoredPathSuggestion = PathSuggestion & { score: number };
export type FsDirent = Dirent;
