import * as assert from 'assert';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import * as vscode from 'vscode';
import { PiRpcClient } from '../pi/piRpcClient';
import { isRpcEvent, isRpcResponse, isSlashCommand, isToolResult, normalizeSlashCommand } from '../pi/rpcTypes';
import { findForkEntryId, formatErrorForChat, getAssistantErrorMessage, getLastModelFromSessionText } from '../ui/chatPanelUtils';
import { createConversationState } from '../ui/conversationState';
import { buildPromptWithIdeContext, extractRestoredPrompt, formatSelectionRange, getIdeContext } from '../ui/ideContext';
import { getMessageContent, getBlockText, getBlockType, getEntryTimestamp, getMessageRole, getMessageText, getMessageTimestamp, parseJsonObject } from '../ui/messageUtils';
import { restoreSessionMessages } from '../ui/sessionRestoreRenderer';
import { getBuiltinSlashCommands, getPiChangelogMarkdown, markUnsupportedBuiltinSlashCommands, orderSlashCommands } from '../ui/slashCommands';
import { StreamingEventRenderer } from '../ui/streamingEventRenderer';
import { getPathSuggestions } from '../ui/pathAutocomplete';
import { countLines, hashContent, ReversionManager } from '../ui/reversionManager';
import { getSessionDirectoryForCwd, listSessions, listSessionsForCwd } from '../ui/sessionHistory';
import { getChatWebviewHtml } from '../ui/chatWebview';
import { getMessageImages, loadPromptImageFiles, parsePromptImages, resolveImageOpenTarget, toRpcImages } from '../ui/promptImages';
import { markdownItImages, resolveImageSource } from '../webview/markdownImages';
import { markdownItMath } from '../webview/markdownMath';
import { parseWebviewMessage } from '../ui/chatTypes';
import { getToolBody, getToolHeaderDetail, getToolPath, getToolResultText, isFileTool, isRenderableTool } from '../ui/toolUtils';
import { formatUsageStatus } from '../ui/usageStatus';
import { errorMessage } from '../utils/errorMessage';
import { getNonce } from '../utils/nonce';

suite('RPC type guards', () => {
	test('identifies valid responses and rejects malformed responses', () => {
		assert.strictEqual(isRpcResponse({ type: 'response', command: 'get_state', success: true }), true);
		assert.strictEqual(isRpcResponse({ type: 'response', command: 'get_state' }), false);
		assert.strictEqual(isRpcResponse({ type: 'event', command: 'get_state', success: true }), false);
		assert.strictEqual(isRpcResponse(null), false);
	});

	test('validates known RPC event shapes', () => {
		assert.strictEqual(isRpcEvent({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'hello' } }), true);
		assert.strictEqual(isRpcEvent({ type: 'model_select', model: { id: 'gpt-5', provider: 'openai' } }), true);
		assert.strictEqual(isRpcEvent({ type: 'assistant_message', assistantMessageEvent: { type: 'delta' } }), false);
		assert.strictEqual(isRpcEvent({ type: 'model_select', model: { id: 'missing provider' } }), false);
		assert.strictEqual(isRpcEvent({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 42 } }), false);
		assert.strictEqual(isRpcEvent({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'provider failed' } }), true);
		assert.strictEqual(isRpcEvent({ type: 'message_end', message: 'not a message' }), false);
		assert.strictEqual(isRpcEvent({ type: 42 }), false);
		assert.strictEqual(isRpcEvent(undefined), false);
	});

	test('normalizes slash command sourceInfo from Pi RPC', () => {
		const command = normalizeSlashCommand({
			name: 'project:fix',
			description: 'Fix something',
			source: 'custom',
			sourceInfo: {
				path: '/repo/.pi/commands/fix.md',
				source: 'filesystem',
				scope: 'project',
				origin: 'top-level',
			},
		});

		assert.deepStrictEqual(command, {
			name: 'project:fix',
			description: 'Fix something',
			source: 'custom',
			location: 'project',
			path: '/repo/.pi/commands/fix.md',
			sourceInfo: {
				path: '/repo/.pi/commands/fix.md',
				source: 'filesystem',
				scope: 'project',
				origin: 'top-level',
			},
		});
		assert.strictEqual(normalizeSlashCommand({ name: 'bad', sourceInfo: { path: '/tmp/cmd.md' } }), undefined);
		assert.strictEqual(isSlashCommand({ name: 'bad', path: 1 }), false);
	});

	test('validates typed tool results used by tool execution events', () => {
		assert.strictEqual(isToolResult({ content: [{ type: 'text', text: 'ok' }], details: { diff: '--- a' } }), true);
		assert.strictEqual(isToolResult({ content: [{ type: 'image' }] }), true);
		assert.strictEqual(isToolResult({ content: [{ type: 'text', text: 42 }] }), false);
		assert.strictEqual(isToolResult({ content: 'plain text' }), false);
		assert.strictEqual(isToolResult({ details: 'not an object' }), false);

		assert.strictEqual(isRpcEvent({ type: 'tool_execution_update', partialResult: { content: [{ type: 'text', text: 'partial' }] } }), true);
		assert.strictEqual(isRpcEvent({ type: 'tool_execution_update', partialResult: { content: 'bad' } }), false);
		assert.strictEqual(isRpcEvent({ type: 'tool_execution_end', result: { details: { stdout: 'done' } }, isError: false }), true);
		assert.strictEqual(isRpcEvent({ type: 'tool_execution_end', result: { details: 1 } }), false);
	});
});

suite('Pi RPC client', () => {
	test('sends steer and abort RPC commands', async () => {
		type TestableClient = {
			start: () => Promise<void>;
			process?: { stdin: { write: (payload: string, callback: (error?: Error) => void) => void } };
			handleStdout: (chunk: string) => void;
		};

		const client = new PiRpcClient(undefined);
		const testable = client as unknown as TestableClient;
		const sentTypes: string[] = [];
		const sentCommands: Record<string, unknown>[] = [];

		testable.start = async () => {
			testable.process = {
				stdin: {
					write: (payload, callback) => {
						const command = JSON.parse(payload) as { id: string; type: string };
						sentTypes.push(command.type);
						sentCommands.push(command);
						callback();
						testable.handleStdout(`${JSON.stringify({ type: 'response', id: command.id, command: command.type, success: true })}\n`);
					},
				},
			};
		};

		await client.steer('adjust course');
		await client.abort();
		await client.prompt('describe', undefined, [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }]);
		await client.steer('look', [{ type: 'image', data: 'BBBB', mimeType: 'image/jpeg' }]);

		assert.deepStrictEqual(sentTypes, ['steer', 'abort', 'prompt', 'steer']);
		assert.strictEqual('images' in sentCommands[0], false);
		assert.deepStrictEqual(sentCommands[2].images, [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }]);
		assert.deepStrictEqual(sentCommands[3].images, [{ type: 'image', data: 'BBBB', mimeType: 'image/jpeg' }]);
	});

	test('returns compact response data from Pi RPC', async () => {
		type TestableClient = {
			start: () => Promise<void>;
			process?: { stdin: { write: (payload: string, callback: (error?: Error) => void) => void } };
			handleStdout: (chunk: string) => void;
		};

		const client = new PiRpcClient(undefined);
		const testable = client as unknown as TestableClient;
		const sent: unknown[] = [];
		testable.start = async () => {
			testable.process = {
				stdin: {
					write: (payload, callback) => {
						const command = JSON.parse(payload) as { id: string; type: string; customInstructions?: string };
						sent.push(command);
						callback();
						testable.handleStdout(`${JSON.stringify({ type: 'response', id: command.id, command: command.type, success: true, data: { summary: 'Kept important context', tokensBefore: 12345 } })}\n`);
					},
				},
			};
		};

		const result = await client.compact('focus on tests');

		assert.deepStrictEqual(result, { summary: 'Kept important context', tokensBefore: 12345 });
		assert.deepStrictEqual(sent, [{ id: (sent[0] as { id: string }).id, type: 'compact', customInstructions: 'focus on tests' }]);
	});

	test('returns clone cancellation state from Pi RPC', async () => {
		type TestableClient = {
			start: () => Promise<void>;
			process?: { stdin: { write: (payload: string, callback: (error?: Error) => void) => void } };
			handleStdout: (chunk: string) => void;
		};

		const client = new PiRpcClient(undefined);
		const testable = client as unknown as TestableClient;
		const sentTypes: string[] = [];
		testable.start = async () => {
			testable.process = {
				stdin: {
					write: (payload, callback) => {
						const command = JSON.parse(payload) as { id: string; type: string };
						sentTypes.push(command.type);
						callback();
						testable.handleStdout(`${JSON.stringify({ type: 'response', id: command.id, command: command.type, success: true, data: { cancelled: true } })}\n`);
					},
				},
			};
		};

		assert.strictEqual(await client.clone(), false);
		assert.deepStrictEqual(sentTypes, ['clone']);
	});

	test('returns fork messages and forks by entry id from Pi RPC', async () => {
		type TestableClient = {
			start: () => Promise<void>;
			process?: { stdin: { write: (payload: string, callback: (error?: Error) => void) => void } };
			handleStdout: (chunk: string) => void;
		};

		const client = new PiRpcClient(undefined);
		const testable = client as unknown as TestableClient;
		const sent: unknown[] = [];
		testable.start = async () => {
			testable.process = {
				stdin: {
					write: (payload, callback) => {
						const command = JSON.parse(payload) as { id: string; type: string; entryId?: string };
						sent.push(command);
						callback();
						const data = command.type === 'get_fork_messages'
							? { messages: [{ entryId: 'entry-1', text: 'First prompt' }, { entryId: 2, text: 'bad' }] }
							: { cancelled: false };
						testable.handleStdout(`${JSON.stringify({ type: 'response', id: command.id, command: command.type, success: true, data })}\n`);
					},
				},
			};
		};

		assert.deepStrictEqual(await client.getForkMessages(), [{ entryId: 'entry-1', text: 'First prompt' }]);
		assert.strictEqual(await client.fork('entry-1'), true);
		assert.deepStrictEqual(sent.map((command) => ({ type: (command as { type: string }).type, entryId: (command as { entryId?: string }).entryId })), [
			{ type: 'get_fork_messages', entryId: undefined },
			{ type: 'fork', entryId: 'entry-1' },
		]);
	});

	test('returns exported HTML path from Pi RPC', async () => {
		type TestableClient = {
			start: () => Promise<void>;
			process?: { stdin: { write: (payload: string, callback: (error?: Error) => void) => void } };
			handleStdout: (chunk: string) => void;
		};

		const client = new PiRpcClient(undefined);
		const testable = client as unknown as TestableClient;
		const sent: unknown[] = [];
		testable.start = async () => {
			testable.process = {
				stdin: {
					write: (payload, callback) => {
						const command = JSON.parse(payload) as { id: string; type: string; outputPath?: string };
						sent.push(command);
						callback();
						testable.handleStdout(`${JSON.stringify({ type: 'response', id: command.id, command: command.type, success: true, data: { path: '/tmp/session.html' } })}\n`);
					},
				},
			};
		};

		assert.strictEqual(await client.exportHtml('/tmp/session.html'), '/tmp/session.html');
		assert.deepStrictEqual(sent, [{ id: (sent[0] as { id: string }).id, type: 'export_html', outputPath: '/tmp/session.html' }]);
	});
});

suite('Slash commands', () => {
	test('falls back to built-in commands when Pi slash metadata cannot be loaded', async () => {
		const originalPath = process.env.PATH;
		process.env.PATH = '';
		try {
			const commands = await getBuiltinSlashCommands(() => undefined);
			assert.deepStrictEqual(commands.map((command) => command.name), ['new', 'compact', 'clone', 'fork', 'export', 'name', 'session', 'resume', 'model', 'copy', 'changelog', 'reload', 'quit']);
			assert.ok(commands.every((command) => command.source === 'builtin'));
		} finally {
			process.env.PATH = originalPath;
		}
	});

	test('marks unsupported built-in slash commands disabled and orders them last', () => {
		const commands = markUnsupportedBuiltinSlashCommands([
			{ name: 'compact', description: 'Compact context', source: 'builtin' },
			{ name: 'clone', description: 'Clone session', source: 'builtin' },
			{ name: 'help', description: 'Show help', source: 'builtin' },
			{ name: 'project:fix', description: 'Fix', source: 'custom' },
		]);

		assert.deepStrictEqual(commands, [
			{ name: 'compact', description: 'Compact context', source: 'builtin' },
			{ name: 'clone', description: 'Clone session', source: 'builtin' },
			{ name: 'help', description: 'not supported yet', source: 'builtin', disabled: true },
			{ name: 'project:fix', description: 'Fix', source: 'custom' },
		]);

		assert.deepStrictEqual(orderSlashCommands([
			{ name: 'new', source: 'builtin' },
			{ name: 'clone', source: 'builtin' },
			{ name: 'export', source: 'builtin' },
			{ name: 'copy', source: 'builtin' },
			{ name: 'session', source: 'builtin' },
			{ name: 'changelog', source: 'builtin' },
			{ name: 'reload', source: 'builtin' },
			{ name: 'help', description: 'Show help', source: 'builtin' },
			{ name: 'doctor', description: 'Diagnose', source: 'builtin' },
		], [
			{ name: 'skill:fix', source: 'custom' },
			{ name: 'project:review', source: 'custom' },
		]).map((command) => command.name), ['new', 'clone', 'export', 'copy', 'session', 'changelog', 'reload', 'skill:fix', 'project:review', 'help', 'doctor']);
	});

	test('returns fallback text when Pi changelog cannot be loaded', async () => {
		const originalPath = process.env.PATH;
		process.env.PATH = '';
		try {
			assert.strictEqual(await getPiChangelogMarkdown(() => undefined), 'No changelog entries found.');
		} finally {
			process.env.PATH = originalPath;
		}
	});
});

suite('Webview message parsing', () => {
	test('accepts known webview messages and normalizes optional fields', () => {
		assert.deepStrictEqual(parseWebviewMessage({ type: 'submit', text: 'hello' }), { type: 'submit', text: 'hello', includeIdeContext: false, images: [] });
		assert.deepStrictEqual(parseWebviewMessage({ type: 'submit', text: 'hello', includeIdeContext: true }), { type: 'submit', text: 'hello', includeIdeContext: true, images: [] });
		assert.deepStrictEqual(
			parseWebviewMessage({ type: 'submit', text: '', images: [{ data: 'iVBORw0KGgo=', mimeType: 'image/png', name: 'shot.png' }, { data: 'not base64!', mimeType: 'image/png' }, { data: 'AAAA', mimeType: 'image/svg+xml' }, 'bad'] }),
			{ type: 'submit', text: '', includeIdeContext: false, images: [{ data: 'iVBORw0KGgo=', mimeType: 'image/png', name: 'shot.png' }] },
		);
		assert.deepStrictEqual(parseWebviewMessage({ type: 'steer', text: 'x', images: [{ data: 'AAAA', mimeType: 'image/webp' }] }), { type: 'steer', text: 'x', images: [{ data: 'AAAA', mimeType: 'image/webp' }] });
		assert.deepStrictEqual(parseWebviewMessage({ type: 'pickImages' }), { type: 'pickImages' });
		assert.deepStrictEqual(parseWebviewMessage({ type: 'forkFromPrompt', text: 'Qn plus', occurrence: 1 }), { type: 'forkFromPrompt', text: 'Qn plus', occurrence: 1, images: [] });
		assert.deepStrictEqual(parseWebviewMessage({ type: 'forkFromPrompt', text: 'x', occurrence: -3, checkpointId: 'cp-1' }), { type: 'forkFromPrompt', text: 'x', occurrence: 0, images: [], checkpointId: 'cp-1' });
		assert.deepStrictEqual(parseWebviewMessage({ type: 'resetDialogResponse', requestId: 3, action: 'alternate' }), { type: 'resetDialogResponse', requestId: 3, action: 'alternate' });
		assert.deepStrictEqual(parseWebviewMessage({ type: 'openImage', source: 'branding/icon.png' }), { type: 'openImage', source: 'branding/icon.png' });
		assert.strictEqual(parseWebviewMessage({ type: 'openImage', source: ' ' }), undefined);
		assert.strictEqual(parseWebviewMessage({ type: 'forkFromPrompt' }), undefined);
		assert.deepStrictEqual(parseWebviewMessage({ type: 'attachImageUris', uris: ['file:///tmp/a.png', 3] }), { type: 'attachImageUris', uris: ['file:///tmp/a.png'] });
		assert.deepStrictEqual(parseWebviewMessage({ type: 'selectModel' }), { type: 'selectModel', modelKey: undefined });
		assert.deepStrictEqual(parseWebviewMessage({ type: 'openProjectFile', path: 'src/ui/chatPanel.ts:12' }), { type: 'openProjectFile', path: 'src/ui/chatPanel.ts:12' });
		assert.deepStrictEqual(parseWebviewMessage({ type: 'validateFileReferences', requestId: 1, references: ['src/ui/chatPanel.ts', 2] }), { type: 'validateFileReferences', requestId: 1, references: ['src/ui/chatPanel.ts'] });
		assert.deepStrictEqual(parseWebviewMessage({ type: 'requestResetToCheckpoint', checkpointId: 'checkpoint-1' }), { type: 'requestResetToCheckpoint', checkpointId: 'checkpoint-1', skipConfirmation: false });
		assert.deepStrictEqual(parseWebviewMessage({ type: 'requestResetToCheckpoint', checkpointId: 'checkpoint-1', skipConfirmation: true }), { type: 'requestResetToCheckpoint', checkpointId: 'checkpoint-1', skipConfirmation: true });
		assert.deepStrictEqual(parseWebviewMessage({ type: 'resetDialogResponse', requestId: 7, action: 'confirm' }), { type: 'resetDialogResponse', requestId: 7, action: 'confirm' });
		assert.deepStrictEqual(parseWebviewMessage({ type: 'webviewLog', message: 'loaded', details: { ok: true }, level: 'debug' }), { type: 'webviewLog', message: 'loaded', details: { ok: true }, level: 'info' });
		assert.deepStrictEqual(parseWebviewMessage({ type: 'webviewLog', message: 'failed', level: 'error' }), { type: 'webviewLog', message: 'failed', details: undefined, level: 'error' });
	});

	test('rejects malformed or unknown webview messages', () => {
		assert.strictEqual(parseWebviewMessage(undefined), undefined);
		assert.strictEqual(parseWebviewMessage({ type: 'submit' }), undefined);
		assert.strictEqual(parseWebviewMessage({ type: 'steer', text: 1 }), undefined);
		assert.strictEqual(parseWebviewMessage({ type: 'selectModel', modelKey: 1 }), undefined);
		assert.strictEqual(parseWebviewMessage({ type: 'pathAutocomplete', requestId: '1', query: 'src' }), undefined);
		assert.strictEqual(parseWebviewMessage({ type: 'openProjectFile', path: 1 }), undefined);
		assert.strictEqual(parseWebviewMessage({ type: 'validateFileReferences', requestId: '1', references: [] }), undefined);
		assert.strictEqual(parseWebviewMessage({ type: 'requestResetToCheckpoint', checkpointId: 1 }), undefined);
		assert.strictEqual(parseWebviewMessage({ type: 'resetDialogResponse', requestId: '7', action: 'confirm' }), undefined);
		assert.strictEqual(parseWebviewMessage({ type: 'resetDialogResponse', requestId: 7, action: 'close' }), undefined);
		assert.strictEqual(parseWebviewMessage({ type: 'unknown' }), undefined);
	});
});

suite('Message utilities', () => {
	test('safely reads message and block fields', () => {
		const message = { role: 'assistant', content: [{ type: 'text', text: 'hello' }, { type: 'thinking', thinking: 'hmm' }], timestamp: 123 };
		assert.deepStrictEqual(getMessageContent(message), message.content);
		assert.strictEqual(getMessageRole(message), 'assistant');
		assert.strictEqual(getMessageTimestamp(message), 123);
		assert.strictEqual(getBlockType(message.content[0]), 'text');
		assert.strictEqual(getBlockText(message.content[0], 'text'), 'hello');
		assert.strictEqual(getBlockText(message.content[1], 'thinking'), 'hmm');
	});

	test('extracts text from string and text block content only', () => {
		assert.strictEqual(getMessageText({ content: 'plain text' }), 'plain text');
		assert.strictEqual(getMessageText({ content: [{ type: 'text', text: 'one' }, { type: 'tool_use', text: 'skip' }, { type: 'text', text: 'two' }] }), 'one\ntwo');
		assert.strictEqual(getMessageText({ content: [{ type: 'text' }] }), '');
		assert.strictEqual(getMessageText('not a message'), '');
	});

	test('parses JSON object lines and timestamps defensively', () => {
		assert.deepStrictEqual(parseJsonObject('{"type":"message"}'), { type: 'message' });
		assert.strictEqual(parseJsonObject('[]'), undefined);
		assert.strictEqual(parseJsonObject('not-json'), undefined);
		assert.strictEqual(getEntryTimestamp({ timestamp: '2024-01-02T03:04:05.000Z' }), Date.UTC(2024, 0, 2, 3, 4, 5));
		assert.strictEqual(getEntryTimestamp({ timestamp: 'invalid' }), undefined);
	});
});

suite('Chat panel helpers', () => {
	test('pretty-prints JSON provider errors for chat', () => {
		assert.strictEqual(formatErrorForChat('plain failure'), 'Error: plain failure');
		assert.strictEqual(formatErrorForChat('provider failed {"error":{"message":"quota","code":429}}'), [
			'Error: provider failed',
			'',
			'```json',
			'{',
			'  "error": {',
			'    "message": "quota",',
			'    "code": 429',
			'  }',
			'}',
			'```',
		].join('\n'));
	});

	test('detects explicit assistant errors without scanning arbitrary text', () => {
		assert.strictEqual(getAssistantErrorMessage({ role: 'assistant', content: 'Error: harmless text' }), undefined);
		assert.strictEqual(getAssistantErrorMessage({ role: 'assistant', stopReason: 'error', errorMessage: 'provider failed' }), 'provider failed');
		assert.strictEqual(getAssistantErrorMessage({ role: 'assistant', stopReason: 'error' }), 'Unknown error');
		assert.strictEqual(getAssistantErrorMessage({ role: 'user', stopReason: 'error', errorMessage: 'ignore' }), undefined);
	});

	test('reads the latest model from model changes and assistant session messages', () => {
		const knownModel = { provider: 'anthropic', id: 'claude-4', name: 'Claude 4' };
		const sessionText = [
			JSON.stringify({ type: 'model_change', provider: 'openai', modelId: 'gpt-5' }),
			JSON.stringify({ type: 'message', message: { role: 'assistant', provider: 'anthropic', model: 'claude-4', content: 'hello' } }),
		].join('\n');

		assert.deepStrictEqual(getLastModelFromSessionText(sessionText, [knownModel]), knownModel);
		assert.deepStrictEqual(getLastModelFromSessionText('{"type":"model_change","provider":"x","modelId":"y"}', []), { provider: 'x', id: 'y' });
	});
});

suite('Streaming event renderer', () => {
	function createRenderer() {
		const state = createConversationState();
		const posts: unknown[] = [];
		const processing: boolean[] = [];
		const finalizedUsage: unknown[] = [];
		const callbacks = {
			post: (message: unknown) => posts.push(message),
			setProcessing: (isProcessing: boolean) => processing.push(isProcessing),
			setCurrentModel: () => undefined,
			finalizeUsageStatus: (message: unknown) => finalizedUsage.push(message),
			postCurrentUsageStatus: () => posts.push({ type: 'usage' }),
			postCurrentSessionPath: () => posts.push({ type: 'sessionPath' }),
			refreshCurrentModel: () => posts.push({ type: 'refreshModel' }),
		};
		return { state, posts, processing, finalizedUsage, renderer: new StreamingEventRenderer(state, callbacks) };
	}

	test('renders provider failures from message_end events', () => {
		const { renderer, posts, finalizedUsage } = createRenderer();
		const message = { role: 'assistant', stopReason: 'error', errorMessage: 'provider failed {"status":500}' };

		renderer.handlePiEvent({ type: 'message_end', message });

		assert.deepStrictEqual(posts[0], { type: 'addMessage', id: (posts[0] as { id: string }).id, role: 'assistant', text: '' });
		assert.deepStrictEqual(posts[1], { type: 'appendMessage', id: (posts[0] as { id: string }).id, text: '\nError: provider failed\n\n```json\n{\n  "status": 500\n}\n```', error: true });
		assert.deepStrictEqual(finalizedUsage, [message]);
	});

	test('does not duplicate assistant errors across update and end events', () => {
		const { renderer, posts } = createRenderer();
		const message = { role: 'assistant', stopReason: 'error', errorMessage: 'first failure' };

		renderer.handlePiEvent({ type: 'message_update', message, assistantMessageEvent: { type: 'error', reason: 'fallback', contentIndex: 0 } });
		renderer.handlePiEvent({ type: 'agent_end', message });

		assert.strictEqual(posts.filter((post) => (post as { type?: string }).type === 'appendMessage').length, 1);
		assert.ok(posts.some((post) => (post as { type?: string }).type === 'sessionPath'));
		assert.ok(posts.some((post) => (post as { type?: string }).type === 'refreshModel'));
	});

	test('streams text after tool use as a new chronological message segment', () => {
		const { renderer, posts } = createRenderer();

		renderer.handlePiEvent({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Before tool.', contentIndex: 0 } });
		renderer.handlePiEvent({
			type: 'message_update',
			assistantMessageEvent: {
				type: 'toolcall_end',
				contentIndex: 1,
				toolCall: { id: 'call-1', name: 'bash', arguments: { command: 'echo hi' } },
			},
		});
		renderer.handlePiEvent({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'After tool.', contentIndex: 0 } });

		const addMessages = posts.filter((post) => (post as { type?: string }).type === 'addMessage');
		const appendMessages = posts.filter((post) => (post as { type?: string }).type === 'appendMessage');
		const toolIndex = posts.findIndex((post) => (post as { type?: string }).type === 'upsertTool');
		const secondAddIndex = posts.findIndex((post) => (post as { type?: string; id?: string }).type === 'addMessage' && (post as { id?: string }).id === (appendMessages[1] as { id?: string }).id);

		assert.strictEqual(addMessages.length, 2);
		assert.notStrictEqual((appendMessages[0] as { id?: string }).id, (appendMessages[1] as { id?: string }).id);
		assert.ok(toolIndex >= 0);
		assert.ok(secondAddIndex > toolIndex);
	});

	test('renders abort indicators and clears streaming state on agent end', () => {
		const { renderer, state, posts, processing } = createRenderer();
		state.activeToolCallIds.set('id:old', 'tool-old');

		renderer.handlePiEvent({ type: 'agent_start' });
		renderer.handlePiEvent({ type: 'agent_end', message: { role: 'assistant', stopReason: 'aborted', errorMessage: 'Stopped by user' } });

		assert.deepStrictEqual(processing, [true, false]);
		assert.strictEqual(state.isStreaming, false);
		assert.strictEqual(state.activeToolCallIds.size, 0);
		assert.ok(posts.some((post) => (post as { text?: string; secondary?: boolean }).text === '_Stopped by user_' && (post as { secondary?: boolean }).secondary));
	});
});

suite('Prompt images', () => {
	test('limits image count and extracts image blocks from session messages', () => {
		const many = Array.from({ length: 12 }, () => ({ data: 'AAAA', mimeType: 'image/png' }));
		assert.strictEqual(parsePromptImages(many).length, 10);
		assert.deepStrictEqual(parsePromptImages('nope'), []);
		assert.deepStrictEqual(toRpcImages([{ data: 'AAAA', mimeType: 'image/png', name: 'a.png' }]), [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }]);
		assert.deepStrictEqual(getMessageImages({ role: 'user', content: [
			{ type: 'text', text: 'hi' },
			{ type: 'image', data: 'AAAA', mimeType: 'image/png' },
			{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'BBBB' } },
			{ type: 'image', data: 'CCCC', mimeType: 'text/html' },
		] }), [{ data: 'AAAA', mimeType: 'image/png' }, { data: 'BBBB', mimeType: 'image/jpeg' }]);
		assert.deepStrictEqual(getMessageImages({ role: 'user', content: 'text only' }), []);
	});

	test('loads supported image files and reports unsupported ones', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'crust-images-'));
		try {
			await writeFile(join(dir, 'shot.PNG'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
			await writeFile(join(dir, 'notes.txt'), 'hello');
			const { images, errors } = await loadPromptImageFiles([join(dir, 'shot.PNG'), join(dir, 'notes.txt'), join(dir, 'missing.png')]);
			assert.deepStrictEqual(images, [{ data: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64'), mimeType: 'image/png', name: 'shot.PNG' }]);
			assert.strictEqual(errors.length, 2);
			assert.match(errors[0], /notes\.txt: unsupported image type/);
			assert.match(errors[1], /missing\.png/);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	test('resolves image sources to open in a tab or the browser', () => {
		assert.deepStrictEqual(resolveImageOpenTarget('branding/icon.png', '/repo'), { kind: 'file', path: resolve('/repo', 'branding/icon.png') });
		assert.deepStrictEqual(resolveImageOpenTarget('../a%20b.png?x=1', '/repo/sub'), { kind: 'file', path: resolve('/repo/sub', '../a b.png') });
		assert.deepStrictEqual(resolveImageOpenTarget('/abs/x.png', '/repo'), { kind: 'file', path: '/abs/x.png' });
		assert.deepStrictEqual(resolveImageOpenTarget('https://example.com/a.png', '/repo'), { kind: 'external', url: 'https://example.com/a.png' });
		assert.deepStrictEqual(resolveImageOpenTarget('data:image/png;base64,AAAA', '/repo'), { kind: 'data', image: { mimeType: 'image/png', data: 'AAAA' } });
		assert.strictEqual(resolveImageOpenTarget('data:text/html;base64,AAAA', '/repo'), undefined);
		assert.strictEqual(resolveImageOpenTarget('javascript:alert(1)', '/repo'), undefined);
		assert.strictEqual(resolveImageOpenTarget('relative.png', undefined), undefined);
	});

	test('restores user images, including image-only prompts', () => {
		const posts: Record<string, unknown>[] = [];
		restoreSessionMessages([
			{ role: 'user', content: [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }] },
			{ role: 'user', content: [{ type: 'text', text: 'What is this?' }, { type: 'image', data: 'BBBB', mimeType: 'image/gif' }] },
		], undefined, (message) => posts.push(message as Record<string, unknown>), () => undefined);
		assert.deepStrictEqual(posts.map((post) => [post.text, post.images]), [
			['', [{ data: 'AAAA', mimeType: 'image/png' }]],
			['What is this?', [{ data: 'BBBB', mimeType: 'image/gif' }]],
		]);
	});

	test('wires paste, drop, picker, pending thumbnails, and message images into the webview', async () => {
		const imagesSource = await readFile(resolve(__dirname, '..', '..', 'media', 'chatWebview', 'chatWebview.images.js'), 'utf8');
		const mainSource = await readFile(resolve(__dirname, '..', '..', 'media', 'chatWebview', 'chatWebview.main.js'), 'utf8');
		const html = await readFile(resolve(__dirname, '..', '..', 'media', 'chatWebview.html'), 'utf8');
		assert.match(imagesSource, /prompt\.addEventListener\("paste"/);
		assert.match(imagesSource, /form\.addEventListener\("drop"[\s\S]*type: "attachImageUris"/);
		assert.match(imagesSource, /attachImage\.addEventListener\("click"[\s\S]*type: "pickImages"/);
		assert.match(imagesSource, /function createImageDataUrl\(image\)[\s\S]*PROMPT_IMAGE_MIME_TYPES\.includes\(image\.mimeType\)/);
		assert.match(mainSource, /vscode\.postMessage\(\{ type: "submit", text, images,/);
		assert.match(mainSource, /vscode\.postMessage\(\{ type: "steer", text, images \}\)/);
		assert.match(mainSource, /case "addPromptImages":[\s\S]*addPendingPromptImages\(message\.images\)/);
		assert.ok(html.includes('id="prompt-images"'));
		assert.ok(html.includes('id="attach-image"'));
		assert.match(imagesSource, /function enhanceMarkdownImages\(element\)[\s\S]*createImageFrame\(null, img\.dataset\.originalSrc/);
		assert.match(imagesSource, /button\.className = "image-open-button";[\s\S]*type: "openImage", source: openSource/);
		assert.match(mainSource, /case "setPrompt":[\s\S]*setPromptDraft\(message\.text, message\.images\)/);
	});
});

suite('Fork from prompt', () => {
	test('matches fork entries by displayed prompt text and occurrence', () => {
		const forkMessages = [
			{ entryId: 'a', text: 'Bonjour' },
			{ entryId: 'b', text: '<ide_context>\nFile: src/a.ts\n</ide_context>\n\nQn plus, test' },
			{ entryId: 'c', text: 'Bonjour' },
		];
		assert.strictEqual(findForkEntryId(forkMessages, 'Qn plus, test', 0), 'b');
		assert.strictEqual(findForkEntryId(forkMessages, 'Bonjour', 0), 'a');
		assert.strictEqual(findForkEntryId(forkMessages, 'Bonjour', 1), 'c');
		assert.strictEqual(findForkEntryId(forkMessages, 'Bonjour', 5), undefined);
		assert.strictEqual(findForkEntryId(forkMessages, 'missing', 0), undefined);
	});

	test('renders fork buttons on user prompts and opens the fork in a new panel', async () => {
		const renderingSource = await readFile(resolve(__dirname, '..', '..', 'media', 'chatWebview', 'chatWebview.rendering.js'), 'utf8');
		const panelSource = await readFile(resolve(__dirname, '..', '..', 'src', 'ui', 'chatPanel.ts'), 'utf8');
		assert.match(renderingSource, /if \(text \|\| attachedImages\.length\) \{[\s\S]*createForkPromptButton\(element, attachedImages\)/);
		assert.match(renderingSource, /type: "forkFromPrompt", text, occurrence: Math\.max\(occurrence, 0\), images/);
		assert.match(panelSource, /CrustChatPanel\.open\(this\.context, undefined, false, \{ sessionPath, entryId, promptText: text, images \}, this\.panel\.viewColumn/);
		assert.match(panelSource, /if \(this\.forkRequest\) \{\s*forked = await this\.forkFromRequest/);
		assert.match(panelSource, /type: 'setPrompt', text: this\.forkRequest\.promptText, images: this\.forkRequest\.images/);
	});
});

suite('Session restore rendering', () => {
	test('restores text, thinking, tool calls, results, slash labels, and aborts', () => {
		const posts: unknown[] = [];
		const result = restoreSessionMessages([
			{ role: 'user', content: '/compact' },
			{ role: 'assistant', content: [
				{ type: 'thinking', thinking: 'considering' },
				{ type: 'text', text: 'Answer' },
				{ type: 'toolCall', id: 'call-1', name: 'edit', arguments: { path: 'src/a.ts', edits: [{ oldText: 'old', newText: 'new' }] } },
			] },
			{ role: 'toolResult', toolCallId: 'call-1', toolName: 'edit', details: { diff: '--- a\n+++ b' } },
			{ role: 'assistant', stopReason: 'aborted', errorMessage: 'Interrupted', content: '' },
			{ role: 'compactionSummary', summary: 'Short summary\n\n---\n\nFull details', tokensBefore: 12000 },
		], undefined, (message) => posts.push(message), (text) => text === '/compact' ? '/compact' : undefined);

		assert.deepStrictEqual(result, { title: '/compact', hasSessionTitle: true });
		assert.ok(posts.some((post) => (post as { slashCommandLabel?: string }).slashCommandLabel === '/compact'));
		assert.ok(posts.some((post) => (post as { type?: string }).type === 'addThinking'));
		assert.ok(posts.some((post) => (post as { type?: string; text?: string }).type === 'addMessage' && (post as { text?: string }).text === 'Answer'));
		assert.ok(posts.some((post) => (post as { type?: string; status?: string; isDiff?: boolean }).type === 'upsertTool' && (post as { status?: string }).status === 'done' && (post as { isDiff?: boolean }).isDiff));
		assert.ok(posts.some((post) => (post as { text?: string; secondary?: boolean }).text === '_Interrupted_' && (post as { secondary?: boolean }).secondary));
		assert.ok(posts.some((post) => (post as { compaction?: boolean; text?: string }).compaction === true && (post as { text?: string }).text?.includes('12k tokens summarized')));
	});

	test('reattaches checkpoint ids to restored user prompts by zero-based prompt index', () => {
		const posts: unknown[] = [];
		restoreSessionMessages([
			{ role: 'user', content: 'First' },
			{ role: 'assistant', content: 'Answer' },
			{ role: 'user', content: 'Second' },
		], undefined, (message) => posts.push(message), () => undefined, (promptIndex) => promptIndex === 1 ? 'checkpoint-2' : undefined);

		const userMessages = posts.filter((post) => (post as { role?: string }).role === 'user');
		assert.strictEqual((userMessages[0] as { checkpointId?: string }).checkpointId, undefined);
		assert.strictEqual((userMessages[1] as { checkpointId?: string }).checkpointId, 'checkpoint-2');
	});

	test('passes restored prompt text when reattaching checkpoints', () => {
		const posts: unknown[] = [];
		restoreSessionMessages([
			{ role: 'user', content: 'Find me by text' },
		], undefined, (message) => posts.push(message), () => undefined, (_promptIndex, promptText) => promptText === 'Find me by text' ? 'checkpoint-by-text' : undefined);

		const userMessages = posts.filter((post) => (post as { role?: string }).role === 'user');
		assert.strictEqual((userMessages[0] as { checkpointId?: string }).checkpointId, 'checkpoint-by-text');
	});
});

suite('IDE context utilities', () => {
	test('formats selections using VS Code one-based line numbers', () => {
		assert.strictEqual(formatSelectionRange(new vscode.Selection(0, 0, 0, 5)), '1');
		assert.strictEqual(formatSelectionRange(new vscode.Selection(0, 0, 2, 3)), '1-3');
		assert.strictEqual(formatSelectionRange(new vscode.Selection(0, 0, 2, 0)), '1-2');
	});

	test('builds and strips prompt wrappers with selected text metadata', () => {
		const prompt = buildPromptWithIdeContext('Fix this', {
			label: 'example.ts:2-3',
			filePath: 'src/example.ts',
			languageId: 'typescript',
			selectionRange: '2-3',
			selectedText: 'const x = 1;',
		});

		assert.ok(prompt.startsWith('<ide_context>\nCurrent file: src/example.ts\nSelected lines: 2-3'));
		assert.ok(prompt.includes('```typescript\nconst x = 1;\n```'));
		assert.strictEqual(prompt.endsWith('\n\nFix this'), true);
		assert.deepStrictEqual(extractRestoredPrompt(prompt), { text: 'Fix this', ideContextLabel: 'example.ts:2-3', skillLabel: undefined });
		assert.deepStrictEqual(extractRestoredPrompt('No wrapper'), { text: 'No wrapper', ideContextLabel: undefined, skillLabel: undefined });
	});

	test('strips restored skill wrappers and preserves user text', () => {
		const skillPrompt = [
			'<skill name="review" location="/repo/.pi/skills/review.md">',
			'Skill instructions',
			'</skill>',
			'',
			'User: Review this file',
		].join('\n');

		assert.deepStrictEqual(extractRestoredPrompt(skillPrompt), { text: 'Review this file', ideContextLabel: undefined, skillLabel: '/skill:review' });
		assert.deepStrictEqual(extractRestoredPrompt(skillPrompt.replace('\n\nUser: Review this file', '')), { text: '', ideContextLabel: undefined, skillLabel: '/skill:review' });
	});

	test('strips IDE context before restored skill wrappers', () => {
		const prompt = `${buildPromptWithIdeContext('', { label: 'example.ts', filePath: 'src/example.ts', languageId: 'typescript' }).trim()}\n<skill name="fix" location="/repo/.pi/skills/fix.md">\nSkill instructions\n</skill>\n\nUser: Fix this`;

		assert.deepStrictEqual(extractRestoredPrompt(prompt), { text: 'Fix this', ideContextLabel: 'example.ts', skillLabel: '/skill:fix' });
	});

	test('gets file and selection context from an editor', async () => {
		const document = await vscode.workspace.openTextDocument({ content: 'alpha\nbeta\ngamma\n', language: 'plaintext' });
		const editor = await vscode.window.showTextDocument(document);
		editor.selection = new vscode.Selection(1, 0, 2, 0);

		const context = getIdeContext(editor);
		assert.strictEqual(context?.label, `${document.fileName}:2`);
		assert.strictEqual(context?.filePath, document.fileName);
		assert.strictEqual(context?.languageId, 'plaintext');
		assert.strictEqual(context?.selectionRange, '2');
		assert.strictEqual(context?.selectedText, 'beta\n');
	});
});

suite('Tool utilities', () => {
	test('recognizes file tools and extracts paths from args', () => {
		assert.strictEqual(isFileTool('read'), true);
		assert.strictEqual(isFileTool('write'), true);
		assert.strictEqual(isFileTool('edit'), true);
		assert.strictEqual(isFileTool('bash'), false);
		assert.strictEqual(isRenderableTool('bash'), true);
		assert.strictEqual(getToolPath({ path: 'src/a.ts' }), 'src/a.ts');
		assert.strictEqual(getToolPath({ file_path: 'src/b.ts' }), 'src/b.ts');
		assert.strictEqual(getToolPath({ path: 1 }), undefined);
		assert.strictEqual(getToolHeaderDetail('read', { path: 'src/a.ts' }), 'src/a.ts');
		assert.strictEqual(getToolHeaderDetail('read', { path: 'src/a.ts', offset: 8, limit: 1 }), 'src/a.ts line 8');
		assert.strictEqual(getToolHeaderDetail('read', { path: 'src/a.ts', offset: 55, limit: 17 }), 'src/a.ts lines 55-71');
		assert.strictEqual(getToolHeaderDetail('read', { path: 'src/a.ts', limit: 10 }), 'src/a.ts lines 1-10');
		assert.strictEqual(getToolHeaderDetail('read', { path: 'src/a.ts', limit: 10 }, { content: [{ type: 'text', text: 'entire file' }] }), 'src/a.ts');
		assert.strictEqual(getToolHeaderDetail('read', { path: 'src/a.ts', limit: 10 }, { content: [{ type: 'text', text: 'partial\n\n[5 more lines in file. Use offset=11 to continue.]' }] }), 'src/a.ts lines 1-10');
		assert.strictEqual(getToolHeaderDetail('bash', { command: 'npm test' }), 'npm test');
		assert.strictEqual(getToolHeaderDetail('bash', { cmd: 'pnpm test' }), 'pnpm test');
	});

	test('builds previews for write and edit tools', () => {
		assert.strictEqual(getToolBody('read', { path: 'src/a.ts' }), undefined);
		assert.strictEqual(getToolBody('write', { content: 'new content' }), 'new content');
		assert.strictEqual(getToolBody('edit', { edits: [{ oldText: 'old\ntext', newText: 'new' }] }), '@@ edit 1 @@\n-old\n-text\n+new');
		assert.strictEqual(getToolBody('bash', { command: 'npm test' }), '$ npm test');
		assert.strictEqual(getToolBody('bash', { cmd: 'pnpm test' }), '$ pnpm test');
		assert.strictEqual(getToolBody('edit', { edits: 'invalid' }), undefined);
	});

	test('extracts text-only tool result content', () => {
		assert.strictEqual(getToolResultText({ content: [{ type: 'text', text: ' first ' }, { type: 'image', text: 'skip' }, { type: 'text', text: 'second' }] }), 'first \nsecond');
		assert.strictEqual(getToolResultText({ content: [{ type: 'image', text: 'skip' }] }), undefined);
		assert.strictEqual(getToolResultText({ details: { stdout: 'out', stderr: 'err' } }), 'out\nerr');
		assert.strictEqual(getToolResultText({ details: { output: 'out', stdout: 'ignored?' } }), 'out\nignored?');
		assert.strictEqual(getToolResultText(undefined), undefined);
	});
});

suite('Reversion manager', () => {
	let directory: string;
	let storageDirectory: string;
	let manager: ReversionManager;

	setup(async () => {
		directory = await mkdtemp(join(tmpdir(), 'crust-reversion-workspace-'));
		storageDirectory = await mkdtemp(join(tmpdir(), 'crust-reversion-storage-'));
		manager = new ReversionManager({
			globalStorageUri: vscode.Uri.file(join(storageDirectory, 'global')),
			workspaceStorageUri: vscode.Uri.file(join(storageDirectory, 'workspace')),
		}, directory);
	});

	teardown(async () => {
		await rm(directory, { recursive: true, force: true });
		await rm(storageDirectory, { recursive: true, force: true });
	});

	test('creates and persists prompt checkpoints', async () => {
		const first = await manager.createCheckpoint({ sessionPath: '/tmp/session.jsonl', promptMessageId: 'user-1', promptText: 'First prompt', promptIndex: 0 });
		const second = await manager.createCheckpoint({ sessionPath: '/tmp/session.jsonl', promptMessageId: 'user-2', promptText: 'Second prompt', promptIndex: 1 });

		assert.strictEqual(first.promptText, 'First prompt');
		assert.strictEqual(first.workspaceRoot, directory);
		assert.strictEqual(first.mutationCount, 0);
		assert.strictEqual(first.unsafeMutationCount, 0);

		const restored = await manager.getCheckpoint(first.id);
		assert.strictEqual(restored?.id, first.id);
		assert.deepStrictEqual(restored?.mutations, []);
		assert.deepStrictEqual(restored?.unsafeMutations, []);

		const reloaded = new ReversionManager({
			globalStorageUri: vscode.Uri.file(join(storageDirectory, 'global')),
			workspaceStorageUri: vscode.Uri.file(join(storageDirectory, 'workspace')),
		}, directory);
		const checkpoints = await reloaded.listCheckpoints('/tmp/session.jsonl');
		assert.deepStrictEqual(checkpoints.map((checkpoint) => checkpoint.id), [first.id, second.id]);
	});

	test('migrates legacy one-based prompt indexes to zero-based prompt indexes', async () => {
		const reversionDirectory = join(storageDirectory, 'workspace', 'reversion');
		const checkpointDirectory = join(reversionDirectory, 'checkpoints');
		await mkdir(checkpointDirectory, { recursive: true });
		const sessionPath = '/tmp/legacy-session.jsonl';
		const checkpoint = {
			version: 1,
			id: 'checkpoint-legacy',
			sessionPath,
			promptMessageId: 'user-legacy',
			promptText: 'Legacy prompt',
			promptIndex: 2,
			createdAt: '2026-01-01T00:00:00.000Z',
			workspaceRoot: directory,
			mutationCount: 0,
			unsafeMutationCount: 0,
			mutations: [],
			unsafeMutations: [],
		};
		await writeFile(join(checkpointDirectory, 'checkpoint-legacy.json'), `${JSON.stringify(checkpoint)}\n`, 'utf8');
		await writeFile(join(reversionDirectory, 'index.json'), `${JSON.stringify({
			version: 1,
			workspaces: {
				[hashContent(directory)]: {
					workspaceRoot: directory,
					sessions: {
						[hashContent(sessionPath)]: { sessionPath, checkpoints: [checkpoint] },
					},
				},
			},
		})}\n`, 'utf8');

		assert.strictEqual((await manager.listCheckpoints(sessionPath))[0]?.promptIndex, 1);
		assert.strictEqual((await manager.getCheckpoint('checkpoint-legacy'))?.promptIndex, 1);
	});

	test('keeps reset safety checkpoints out of restored prompt indexes', async () => {
		const sessionPath = join(directory, 'session.jsonl');
		await writeFile(sessionPath, [
			JSON.stringify({ type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'First prompt' }] } }),
			JSON.stringify({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'Done' }] } }),
			JSON.stringify({ type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'Second prompt' }] } }),
		].join('\n'), 'utf8');
		await manager.createCheckpoint({ sessionPath, promptMessageId: 'user-1', promptText: 'First prompt', promptIndex: 0 });
		await manager.createCheckpoint({ sessionPath, promptMessageId: 'user-2', promptText: 'Second prompt', promptIndex: 1 });
		const safety = await manager.createCheckpoint({ sessionPath, promptText: 'Before reset to prompt 2', promptIndex: 0 });

		const checkpoints = await manager.listCheckpoints(sessionPath);
		const safetySummary = checkpoints.find((checkpoint) => checkpoint.id === safety.id);
		assert.strictEqual(safetySummary?.promptIndex, 2);
		assert.strictEqual((await manager.getCheckpoint(safety.id))?.promptIndex, 2);
	});

	test('repairs bad version-two prompt indexes from session prompt text', async () => {
		const sessionPath = join(directory, 'session.jsonl');
		await writeFile(sessionPath, [
			JSON.stringify({ type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'First prompt' }] } }),
			JSON.stringify({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'Done' }] } }),
			JSON.stringify({ type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'Second prompt' }] } }),
		].join('\n'), 'utf8');
		const badFirst = await manager.createCheckpoint({ sessionPath, promptMessageId: 'user-1', promptText: 'First prompt', promptIndex: 2 });
		const second = await manager.createCheckpoint({ sessionPath, promptMessageId: 'user-2', promptText: 'Second prompt', promptIndex: 1 });

		const checkpoints = await manager.listCheckpoints(sessionPath);
		assert.deepStrictEqual(checkpoints.map((checkpoint) => [checkpoint.promptText, checkpoint.promptIndex]), [['First prompt', 0], ['Second prompt', 1]]);
		assert.strictEqual((await manager.getCheckpoint(badFirst.id))?.promptIndex, 0);
		assert.strictEqual((await manager.getCheckpoint(second.id))?.promptIndex, 1);
	});

	test('reads file snapshots with hashes and line counts', async () => {
		const file = join(directory, 'example.txt');
		await writeFile(file, 'alpha\nbeta\n');

		const snapshot = await manager.readFileSnapshot(file);
		assert.strictEqual(snapshot.exists, true);
		assert.strictEqual(snapshot.content, 'alpha\nbeta\n');
		assert.strictEqual(snapshot.hash, hashContent('alpha\nbeta\n'));
		assert.strictEqual(snapshot.lineCount, 2);
		assert.strictEqual(countLines('one\ntwo'), 2);
		assert.strictEqual(countLines('one\ntwo\n'), 2);
		assert.deepStrictEqual(await manager.readFileSnapshot(join(directory, 'missing.txt')), { exists: false });
	});

	test('records file mutation before and after snapshots', async () => {
		const file = join(directory, 'src', 'example.ts');
		await mkdir(join(directory, 'src'), { recursive: true });
		await writeFile(file, 'old\n');
		const checkpoint = await manager.createCheckpoint({ sessionPath: '/tmp/session.jsonl', promptMessageId: 'user-1', promptText: 'Change file', promptIndex: 0 });

		await manager.recordFileMutationStart(checkpoint.id, { toolCallId: 'call-1', toolName: 'edit', filePath: 'src/example.ts' });
		await writeFile(file, 'new\nline\n');
		await manager.recordFileMutationEnd(checkpoint.id, { toolCallId: 'call-1', toolName: 'edit', filePath: 'src/example.ts' });

		const restored = await manager.getCheckpoint(checkpoint.id);
		assert.strictEqual(restored?.mutationCount, 1);
		assert.strictEqual(restored?.mutations[0]?.path, 'src/example.ts');
		assert.strictEqual(restored?.mutations[0]?.before.content, 'old\n');
		assert.strictEqual(restored?.mutations[0]?.after?.content, 'new\nline\n');
		assert.strictEqual(restored?.mutations[0]?.after?.lineCount, 2);

		const summaries = await manager.listCheckpoints('/tmp/session.jsonl');
		assert.strictEqual(summaries[0]?.mutationCount, 1);
	});

	test('records unsafe mutations once per tool call', async () => {
		const checkpoint = await manager.createCheckpoint({ sessionPath: '/tmp/session.jsonl', promptMessageId: 'user-1', promptText: 'Run shell', promptIndex: 0 });

		await manager.recordUnsafeMutation(checkpoint.id, { toolCallId: 'call-1', toolName: 'bash', description: 'npm test' });
		await manager.recordUnsafeMutation(checkpoint.id, { toolCallId: 'call-1', toolName: 'bash', description: 'npm test' });

		const restored = await manager.getCheckpoint(checkpoint.id);
		assert.strictEqual(restored?.unsafeMutationCount, 1);
		assert.strictEqual(restored?.unsafeMutations[0]?.description, 'npm test');
		assert.strictEqual((await manager.listCheckpoints('/tmp/session.jsonl'))[0]?.unsafeMutationCount, 1);
	});

	test('builds reset plans with affected file and line stats', async () => {
		const file = join(directory, 'example.ts');
		await writeFile(file, 'alpha\n');
		const first = await manager.createCheckpoint({ sessionPath: '/tmp/session.jsonl', promptMessageId: 'user-1', promptText: 'First change', promptIndex: 0 });
		await manager.recordFileMutationStart(first.id, { toolCallId: 'call-1', toolName: 'edit', filePath: 'example.ts' });
		await writeFile(file, 'alpha\nbeta\n');
		await manager.recordFileMutationEnd(first.id, { toolCallId: 'call-1', toolName: 'edit', filePath: 'example.ts' });

		const second = await manager.createCheckpoint({ sessionPath: '/tmp/session.jsonl', promptMessageId: 'user-2', promptText: 'Second change', promptIndex: 1 });
		await manager.recordFileMutationStart(second.id, { toolCallId: 'call-2', toolName: 'edit', filePath: 'example.ts' });
		await writeFile(file, 'alpha\nbeta\ngamma\n');
		await manager.recordFileMutationEnd(second.id, { toolCallId: 'call-2', toolName: 'edit', filePath: 'example.ts' });

		const plan = await manager.buildResetPlan(first.id);
		assert.strictEqual(plan.checkpointId, first.id);
		assert.strictEqual(plan.stats.affectedFileCount, 1);
		assert.strictEqual(plan.stats.addedLineCount, 0);
		assert.strictEqual(plan.stats.removedLineCount, 2);
		assert.strictEqual(plan.conflicts.length, 0);
		assert.strictEqual(plan.affectedFiles[0]?.target.content, 'alpha\n');
		assert.strictEqual(plan.affectedFiles[0]?.expectedCurrent?.content, 'alpha\nbeta\ngamma\n');
	});

	test('builds reset plans from detail files when the session index is incomplete', async () => {
		const file = join(directory, 'example.ts');
		const sessionPath = '/tmp/session.jsonl';
		await writeFile(file, 'alpha\n');
		const first = await manager.createCheckpoint({ sessionPath, promptMessageId: 'user-1', promptText: 'First change', promptIndex: 0 });
		await manager.recordFileMutationStart(first.id, { toolCallId: 'call-1', toolName: 'edit', filePath: 'example.ts' });
		await writeFile(file, 'alpha\nbeta\n');
		await manager.recordFileMutationEnd(first.id, { toolCallId: 'call-1', toolName: 'edit', filePath: 'example.ts' });
		const second = await manager.createCheckpoint({ sessionPath, promptMessageId: 'user-2', promptText: 'Second change', promptIndex: 1 });
		await manager.recordFileMutationStart(second.id, { toolCallId: 'call-2', toolName: 'edit', filePath: 'example.ts' });
		await writeFile(file, 'alpha\nbeta\ngamma\n');
		await manager.recordFileMutationEnd(second.id, { toolCallId: 'call-2', toolName: 'edit', filePath: 'example.ts' });
		await writeFile(join(storageDirectory, 'workspace', 'reversion', 'index.json'), `${JSON.stringify({ version: 2, workspaces: {} })}\n`, 'utf8');

		const plan = await manager.buildResetPlan(first.id);
		assert.strictEqual(plan.conflicts.length, 0);
		assert.strictEqual(plan.stats.affectedFileCount, 1);
		assert.strictEqual(plan.affectedFiles[0]?.target.content, 'alpha\n');
		assert.strictEqual(plan.affectedFiles[0]?.expectedCurrent?.content, 'alpha\nbeta\ngamma\n');
	});

	test('excludes reset safety checkpoints from normal prompt reset planning', async () => {
		const file = join(directory, 'example.ts');
		const sessionPath = '/tmp/session.jsonl';
		await writeFile(file, 'base\n');
		const first = await manager.createCheckpoint({ sessionPath, promptMessageId: 'user-1', promptText: 'First change', promptIndex: 0 });
		await manager.recordFileMutationStart(first.id, { toolCallId: 'call-1', toolName: 'edit', filePath: 'example.ts' });
		await writeFile(file, 'first\n');
		await manager.recordFileMutationEnd(first.id, { toolCallId: 'call-1', toolName: 'edit', filePath: 'example.ts' });
		const second = await manager.createCheckpoint({ sessionPath, promptMessageId: 'user-2', promptText: 'Second change', promptIndex: 1 });
		await manager.recordFileMutationStart(second.id, { toolCallId: 'call-2', toolName: 'edit', filePath: 'example.ts' });
		await writeFile(file, 'second\n');
		await manager.recordFileMutationEnd(second.id, { toolCallId: 'call-2', toolName: 'edit', filePath: 'example.ts' });
		const safety = await manager.createCheckpoint({ sessionPath, promptText: 'Before reset to prompt 1', promptIndex: 2 });
		await manager.recordFileMutationStart(safety.id, { toolCallId: 'reset:example.ts', toolName: 'edit', filePath: 'example.ts' });
		await writeFile(file, 'base\n');
		await manager.recordFileMutationEnd(safety.id, { toolCallId: 'reset:example.ts', toolName: 'edit', filePath: 'example.ts' });
		const third = await manager.createCheckpoint({ sessionPath, promptMessageId: 'user-3', promptText: 'Third change', promptIndex: 2 });
		await manager.recordFileMutationStart(third.id, { toolCallId: 'call-3', toolName: 'edit', filePath: 'example.ts' });
		await writeFile(file, 'third\n');
		await manager.recordFileMutationEnd(third.id, { toolCallId: 'call-3', toolName: 'edit', filePath: 'example.ts' });

		const plan = await manager.buildResetPlan(first.id);
		assert.strictEqual(plan.conflicts.length, 0);
		assert.strictEqual(plan.stats.affectedFileCount, 1);
		assert.strictEqual(plan.affectedFiles[0]?.target.content, 'base\n');
		assert.strictEqual(plan.affectedFiles[0]?.expectedCurrent?.content, 'third\n');
	});

	test('builds reset plans from a single safety checkpoint for undo', async () => {
		const file = join(directory, 'example.ts');
		const sessionPath = '/tmp/session.jsonl';
		await writeFile(file, 'latest\n');
		const safety = await manager.createCheckpoint({ sessionPath, promptText: 'Before reset to prompt 1', promptIndex: 2 });
		await manager.recordFileMutationStart(safety.id, { toolCallId: 'reset:example.ts', toolName: 'edit', filePath: 'example.ts' });
		await writeFile(file, 'base\n');
		await manager.recordFileMutationEnd(safety.id, { toolCallId: 'reset:example.ts', toolName: 'edit', filePath: 'example.ts' });
		const laterSafety = await manager.createCheckpoint({ sessionPath, promptText: 'Before reset to prompt 2', promptIndex: 3 });
		await manager.recordFileMutationStart(laterSafety.id, { toolCallId: 'reset-2:example.ts', toolName: 'edit', filePath: 'example.ts' });
		await writeFile(file, 'other\n');
		await manager.recordFileMutationEnd(laterSafety.id, { toolCallId: 'reset-2:example.ts', toolName: 'edit', filePath: 'example.ts' });
		await writeFile(file, 'base\n');

		const plan = await manager.buildResetPlan(safety.id);
		assert.strictEqual(plan.conflicts.length, 0);
		assert.strictEqual(plan.stats.affectedFileCount, 1);
		assert.strictEqual(plan.affectedFiles[0]?.target.content, 'latest\n');
		assert.strictEqual(plan.affectedFiles[0]?.expectedCurrent?.content, 'base\n');
	});

	test('builds no-op reset plans when files already match the target checkpoint', async () => {
		const file = join(directory, 'example.ts');
		await writeFile(file, 'before\n');
		const checkpoint = await manager.createCheckpoint({ sessionPath: '/tmp/session.jsonl', promptMessageId: 'user-1', promptText: 'Change file', promptIndex: 0 });
		await manager.recordFileMutationStart(checkpoint.id, { toolCallId: 'call-1', toolName: 'edit', filePath: 'example.ts' });
		await writeFile(file, 'after\n');
		await manager.recordFileMutationEnd(checkpoint.id, { toolCallId: 'call-1', toolName: 'edit', filePath: 'example.ts' });
		await writeFile(file, 'before\n');

		const plan = await manager.buildResetPlan(checkpoint.id);
		assert.strictEqual(plan.stats.affectedFileCount, 0);
		assert.strictEqual(plan.stats.addedLineCount, 0);
		assert.strictEqual(plan.stats.removedLineCount, 0);
		assert.strictEqual(plan.conflicts.length, 0);
	});

	test('reports reset conflicts when current files changed outside tracked mutations', async () => {
		const file = join(directory, 'example.ts');
		await writeFile(file, 'before\n');
		const checkpoint = await manager.createCheckpoint({ sessionPath: '/tmp/session.jsonl', promptMessageId: 'user-1', promptText: 'Change file', promptIndex: 0 });
		await manager.recordFileMutationStart(checkpoint.id, { toolCallId: 'call-1', toolName: 'edit', filePath: 'example.ts' });
		await writeFile(file, 'after\n');
		await manager.recordFileMutationEnd(checkpoint.id, { toolCallId: 'call-1', toolName: 'edit', filePath: 'example.ts' });
		await writeFile(file, 'manual edit\n');

		const plan = await manager.buildResetPlan(checkpoint.id);
		assert.strictEqual(plan.stats.affectedFileCount, 0);
		assert.strictEqual(plan.conflicts.length, 1);
		assert.strictEqual(plan.conflicts[0]?.reason, 'current-hash-mismatch');
	});

	test('ignores checkpoints from unrelated sessions when building reset plans', async () => {
		const file = join(directory, 'example.ts');
		await writeFile(file, 'before\n');
		const target = await manager.createCheckpoint({ sessionPath: '/tmp/session-a.jsonl', promptMessageId: 'user-1', promptText: 'Change file', promptIndex: 0 });
		await manager.recordFileMutationStart(target.id, { toolCallId: 'call-a', toolName: 'edit', filePath: 'example.ts' });
		await writeFile(file, 'after session a\n');
		await manager.recordFileMutationEnd(target.id, { toolCallId: 'call-a', toolName: 'edit', filePath: 'example.ts' });

		const unrelated = await manager.createCheckpoint({ sessionPath: '/tmp/session-b.jsonl', promptMessageId: 'user-2', promptText: 'Unrelated change', promptIndex: 1 });
		await manager.recordFileMutationStart(unrelated.id, { toolCallId: 'call-b', toolName: 'edit', filePath: 'example.ts' });
		await writeFile(file, 'after unrelated session\n');
		await manager.recordFileMutationEnd(unrelated.id, { toolCallId: 'call-b', toolName: 'edit', filePath: 'example.ts' });
		await writeFile(file, 'after session a\n');

		const plan = await manager.buildResetPlan(target.id);
		assert.strictEqual(plan.conflicts.length, 0);
		assert.strictEqual(plan.stats.affectedFileCount, 1);
		assert.strictEqual(plan.affectedFiles[0]?.expectedCurrent?.content, 'after session a\n');
	});

	test('moves unsaved checkpoints to a session path once the path is known', async () => {
		const checkpoint = await manager.createCheckpoint({ promptMessageId: 'user-1', promptText: 'Change file', promptIndex: 0 });

		await manager.updateCheckpointSessionPath(checkpoint.id, '/tmp/session.jsonl');

		assert.strictEqual((await manager.getCheckpoint(checkpoint.id))?.sessionPath, '/tmp/session.jsonl');
		assert.deepStrictEqual((await manager.listCheckpoints('/tmp/session.jsonl')).map((summary) => summary.id), [checkpoint.id]);
	});

	test('applies reset plans and records a safety checkpoint', async () => {
		const file = join(directory, 'example.ts');
		await writeFile(file, 'before\n');
		const checkpoint = await manager.createCheckpoint({ sessionPath: '/tmp/session.jsonl', promptMessageId: 'user-1', promptText: 'Change file', promptIndex: 0 });
		await manager.recordFileMutationStart(checkpoint.id, { toolCallId: 'call-1', toolName: 'edit', filePath: 'example.ts' });
		await writeFile(file, 'after\nextra\n');
		await manager.recordFileMutationEnd(checkpoint.id, { toolCallId: 'call-1', toolName: 'edit', filePath: 'example.ts' });

		const applied = await manager.applyResetPlan(await manager.buildResetPlan(checkpoint.id));
		assert.strictEqual(applied.stats.affectedFileCount, 1);
		assert.ok(applied.safetyCheckpointId);
		assert.strictEqual(await readFile(file, 'utf8'), 'before\n');

		const checkpoints = await manager.listCheckpoints('/tmp/session.jsonl');
		assert.strictEqual(checkpoints.length, 2);
		assert.strictEqual(checkpoints[1]?.promptText, 'Before reset to prompt 1');
		const safetyCheckpoint = await manager.getCheckpoint(checkpoints[1]!.id);
		assert.strictEqual(safetyCheckpoint?.id, applied.safetyCheckpointId);
		assert.strictEqual(safetyCheckpoint?.mutations[0]?.before.content, 'after\nextra\n');
		assert.strictEqual(safetyCheckpoint?.mutations[0]?.after?.content, 'before\n');
	});

	test('revalidates reset plans before applying them', async () => {
		const file = join(directory, 'example.ts');
		await writeFile(file, 'before\n');
		const checkpoint = await manager.createCheckpoint({ sessionPath: '/tmp/session.jsonl', promptMessageId: 'user-1', promptText: 'Change file', promptIndex: 0 });
		await manager.recordFileMutationStart(checkpoint.id, { toolCallId: 'call-1', toolName: 'edit', filePath: 'example.ts' });
		await writeFile(file, 'after\n');
		await manager.recordFileMutationEnd(checkpoint.id, { toolCallId: 'call-1', toolName: 'edit', filePath: 'example.ts' });
		const plan = await manager.buildResetPlan(checkpoint.id);
		await writeFile(file, 'manual edit\n');

		await assert.rejects(() => manager.applyResetPlan(plan), /unresolved conflict/);
		assert.strictEqual(await readFile(file, 'utf8'), 'manual edit\n');
	});

	test('prunes old checkpoint metadata and detail files', async () => {
		let firstCheckpointId = '';
		for (let index = 0; index <= 100; index++) {
			const checkpoint = await manager.createCheckpoint({ sessionPath: '/tmp/session.jsonl', promptMessageId: `user-${index + 1}`, promptText: `Prompt ${index + 1}`, promptIndex: index });
			firstCheckpointId ||= checkpoint.id;
		}

		const checkpoints = await manager.listCheckpoints('/tmp/session.jsonl');
		assert.strictEqual(checkpoints.length, 100);
		assert.strictEqual(checkpoints[0]?.promptIndex, 1);
		assert.strictEqual(await manager.getCheckpoint(firstCheckpointId), undefined);
	});
});

suite('Usage status formatting', () => {
	test('sums nested usage fields and formats context/cost', () => {
		const status = formatUsageStatus([
			{ usage: { input: 1000, output: 250, cacheRead: 50, cacheWrite: 25, totalTokens: 1325, cost: { total: 0.01 } } },
			{ message: { usage: { input: 200, output: 300, totalTokens: 500, cost: { total: 0.02 } } } },
			{ usage: { input: Number.NaN, output: 'bad', cost: { total: Number.NaN } } },
		], 2000);

		assert.strictEqual(status, '1.8k · 1.2k in · 550 out · 25%/2k · $0.03');
	});

	test('falls back to component token totals when totalTokens is absent', () => {
		assert.strictEqual(formatUsageStatus([{ usage: { input: 10, output: 5, cacheRead: 3, cacheWrite: 2 } }], undefined), '20 · 10 in · 5 out · $0.00');
	});

	test('omits cost when showCost is disabled', () => {
		assert.strictEqual(formatUsageStatus([{ usage: { input: 10, output: 5, totalTokens: 15, cost: { total: 0.5 } } }], 100, { showCost: false }), '15 · 10 in · 5 out · 15%/100');
	});
});

suite('Path autocomplete', () => {
	let directory: string;

	setup(async () => {
		directory = await mkdtemp(join(tmpdir(), 'crust-paths-'));
		await mkdir(join(directory, 'src', 'nested'), { recursive: true });
		await mkdir(join(directory, 'docs'), { recursive: true });
		await writeFile(join(directory, 'src', 'chatPanel.ts'), '');
		await writeFile(join(directory, 'src', 'nested', 'usageStatus.ts'), '');
		await writeFile(join(directory, 'docs', 'README.md'), '');
	});

	teardown(async () => {
		await rm(directory, { recursive: true, force: true });
	});

	test('returns ranked filesystem suggestions without a cwd or git repository', async () => {
		assert.deepStrictEqual(await getPathSuggestions(undefined, 'src'), []);

		const suggestions = await getPathSuggestions(directory, 'src');
		assert.ok(suggestions.some((suggestion) => suggestion.path === 'src/' && suggestion.isDirectory));
		assert.ok(suggestions.some((suggestion) => suggestion.path === 'src/chatPanel.ts' && !suggestion.isDirectory));
	});

	test('normalizes slash-prefixed and backslash queries and supports fuzzy matches', async () => {
		const normalized = await getPathSuggestions(directory, '/src\\chat');
		assert.strictEqual(normalized[0]?.path, 'src/chatPanel.ts');

		const fuzzy = await getPathSuggestions(directory, 'usts');
		assert.ok(fuzzy.some((suggestion) => suggestion.path === 'src/nested/usageStatus.ts'));
	});
});

suite('Session history', () => {
	let cwd: string;
	let sessionRoot: string;
	let previousSessionDir: string | undefined;

	setup(async () => {
		cwd = await mkdtemp(join(tmpdir(), 'crust-workspace-'));
		sessionRoot = await mkdtemp(join(tmpdir(), 'crust-sessions-'));
		previousSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR;
		process.env.PI_CODING_AGENT_SESSION_DIR = sessionRoot;
	});

	teardown(async () => {
		if (previousSessionDir === undefined) {
			delete process.env.PI_CODING_AGENT_SESSION_DIR;
		} else {
			process.env.PI_CODING_AGENT_SESSION_DIR = previousSessionDir;
		}
		await rm(cwd, { recursive: true, force: true });
		await rm(sessionRoot, { recursive: true, force: true });
	});

	test('lists Pi JSONL sessions sorted by message timestamp', async () => {
		const directory = join(sessionRoot, `--${cwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`);
		await mkdir(directory, { recursive: true });
		await writeFile(join(directory, 'not-a-session.jsonl'), '{"type":"message"}\n');
		await writeFile(join(directory, 'ignored.txt'), '');
		await writeFile(join(directory, 'older.jsonl'), [
			JSON.stringify({ type: 'session' }),
			JSON.stringify({ type: 'message', timestamp: '2024-01-01T00:00:00.000Z', message: { role: 'user', content: 'Older question' } }),
		].join('\n'));
		await writeFile(join(directory, 'newer.jsonl'), [
			JSON.stringify({ type: 'session' }),
			JSON.stringify({ type: 'session_info', name: 'Named session' }),
			JSON.stringify({ type: 'message', message: { role: 'user', content: buildPromptWithIdeContext('Newer question', { label: 'a.ts', filePath: 'src/a.ts', languageId: 'typescript' }), timestamp: Date.UTC(2024, 0, 3) } }),
			JSON.stringify({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'Answer' }], timestamp: Date.UTC(2024, 0, 4) } }),
		].join('\n'));

		const sessions = await listSessions({ getState: async () => ({}) } as never, cwd);
		assert.strictEqual(sessions.length, 2);
		assert.strictEqual(sessions[0].name, 'Named session');
		assert.strictEqual(sessions[0].firstMessage, 'Newer question');
		assert.strictEqual(sessions[0].messageCount, 2);
		assert.ok(sessions[0].path.endsWith('newer.jsonl'));
		assert.strictEqual(sessions[1].firstMessage, 'Older question');
	});

	test('lists sessions directly for a workspace cwd', async () => {
		const directory = getSessionDirectoryForCwd(cwd);
		assert.ok(directory);
		await mkdir(directory, { recursive: true });
		await writeFile(join(directory, 'direct.jsonl'), [
			JSON.stringify({ type: 'session' }),
			JSON.stringify({ type: 'message', message: { role: 'user', content: 'Direct session' } }),
		].join('\n'));

		const sessions = await listSessionsForCwd(cwd);
		assert.strictEqual(sessions.length, 1);
		assert.strictEqual(sessions[0].firstMessage, 'Direct session');
		assert.strictEqual(sessions[0].messageCount, 1);
	});

	test('uses sessionFile from Pi state when available', async () => {
		const directory = await mkdtemp(join(tmpdir(), 'crust-state-sessions-'));
		try {
			await writeFile(join(directory, 'state.jsonl'), [
				JSON.stringify({ type: 'session' }),
				JSON.stringify({ type: 'message', message: { role: 'user', content: 'From state' } }),
			].join('\n'));

			const sessions = await listSessions({ getState: async () => ({ sessionFile: join(directory, 'current.jsonl') }) } as never, undefined);
			assert.strictEqual(sessions.length, 1);
			assert.strictEqual(sessions[0].firstMessage, 'From state');
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});
});

suite('Webview Markdown math and images', () => {
	const MarkdownIt = require('markdown-it') as typeof import('markdown-it');
	const imageSettings = { allowRemoteImages: false, localResourceBaseUri: 'https://file%2B.vscode-resource.vscode-cdn.net', cwd: '/repo/project' };
	const md = new MarkdownIt({ linkify: true }).use(markdownItMath).use(markdownItImages, () => imageSettings);

	test('renders TeX delimiters as math placeholders without treating currency as math', () => {
		assert.match(md.render('Inline $E = mc^2$ here'), /<span class="crust-math" data-math="E = mc\^2" data-math-display="false">\$E = mc\^2\$<\/span>/);
		assert.match(md.render('Paren \\(a^2\\) form'), /<span class="crust-math" data-math="a\^2" data-math-display="false">/);
		assert.match(md.render('$$\\frac{1}{3}$$'), /<div class="crust-math crust-math-display" data-math="\\frac\{1\}\{3\}" data-math-display="true">/);
		assert.match(md.render('Text\n\\[\na+b\n\\]\nafter'), /<div class="crust-math crust-math-display" data-math="a\+b" data-math-display="true">/);
		assert.strictEqual(md.render('Costs $5 and $10 dollars').trim(), '<p>Costs $5 and $10 dollars</p>');
		assert.strictEqual(md.render('`$x$` code').trim(), '<p><code>$x$</code> code</p>');
		assert.match(md.render('$<script>$'), /data-math="&lt;script&gt;"/);
	});

	test('maps local images to webview URIs and blocks remote images unless allowed', () => {
		assert.match(md.render('![icon](branding/icon.png)'), /<img src="https:\/\/file%2B\.vscode-resource\.vscode-cdn\.net\/repo\/project\/branding\/icon\.png" alt="icon"/);
		assert.match(md.render('![up](../other/x.png?raw=1)'), /src="https:\/\/file%2B\.vscode-resource\.vscode-cdn\.net\/repo\/other\/x\.png"/);
		assert.match(md.render('![web](https://example.com/a.png)'), /<a class="markdown-image-blocked" href="https:\/\/example\.com\/a\.png"[^>]*>🖼 web<\/a>/);
		assert.deepStrictEqual(resolveImageSource('C:\\repo\\a.png', imageSettings), { kind: 'local', src: 'https://file%2B.vscode-resource.vscode-cdn.net/C%3A/repo/a.png', original: 'C:\\repo\\a.png' });
		assert.strictEqual(resolveImageSource('http://example.com/a.png', { ...imageSettings, allowRemoteImages: true }).kind, 'blocked');
		assert.strictEqual(resolveImageSource('javascript:alert(1)', imageSettings).kind, 'blocked');
		assert.strictEqual(resolveImageSource('data:image/png;base64,AAAA', imageSettings).kind, 'data');
		assert.strictEqual(resolveImageSource('https://example.com/a.png', { ...imageSettings, allowRemoteImages: true }).kind, 'remote');
	});
});

suite('Webview HTML and nonce generation', () => {
	test('ranks slash command autocomplete fuzzily and formats sourceInfo metadata', async () => {
		const source = await readFile(resolve(__dirname, '..', '..', 'media', 'chatWebview', 'chatWebview.autocomplete.js'), 'utf8');
		const statusMessages: Array<{ message: string; error: boolean }> = [];
		const api = runInNewContext(`${source}\n({ getSlashCommandSuggestions, formatSlashCommandSource, runSlashCommand });`, {
			prompt: { value: '' },
			slashCommands: [
				{ name: 'compact', command: '/compact' },
				{ name: 'project:fix', command: '/project:fix' },
				{ name: 'resume', command: '/resume' },
				{ name: 'help', command: '/help', description: 'not supported yet', disabled: true },
			],
			setStatus: (message: string, error: boolean) => statusMessages.push({ message, error }),
		}) as {
			getSlashCommandSuggestions: (value: string) => Array<{ command: string; description?: string; disabled?: boolean }>;
			formatSlashCommandSource: (command: unknown) => string;
			runSlashCommand: (text: string) => boolean;
		};

		assert.deepStrictEqual(api.getSlashCommandSuggestions('/fx').map((suggestion) => suggestion.command), ['/project:fix']);
		assert.deepStrictEqual(api.getSlashCommandSuggestions('/co').map((suggestion) => suggestion.command).slice(0, 1), ['/compact']);
		assert.strictEqual(api.formatSlashCommandSource({ source: 'custom', sourceInfo: { scope: 'project', path: '/repo/.pi/commands/fix.md' } }), 'custom · project · /repo/.pi/commands/fix.md');
		assert.deepStrictEqual(api.getSlashCommandSuggestions('/').map((suggestion) => suggestion.command).slice(-1), ['/help']);
		assert.deepStrictEqual(api.getSlashCommandSuggestions('/he').map(({ command, description, disabled }) => ({ command, description, disabled })), [
			{ command: '/help', description: 'not supported yet', disabled: true },
		]);
		assert.match(source, /event\.key === "Enter"[\s\S]*autocompleteMode === "path"/);
		assert.strictEqual(api.runSlashCommand('/help'), true);
		assert.deepStrictEqual(statusMessages.at(-1), { message: '/help is not supported yet', error: true });
	});

	test('renders user messages with context labels and markdown bodies', async () => {
		const source = await readFile(resolve(__dirname, '..', '..', 'media', 'chatWebview', 'chatWebview.rendering.js'), 'utf8');

		assert.match(source, /function renderUserMessage\(element, text, ideContextLabel, slashCommandLabel, checkpointId, images\)[\s\S]*appendMessageContext\(element, ideContextLabel, ideContextLabel, createEyeIcon\(\)\);/);
		assert.match(source, /slashCommandLabel\.startsWith\("\/skill:"\) \? "Skill: " \+ slashCommandLabel\.slice\(7\) : "Slash command: " \+ slashCommandLabel/);
		assert.match(source, /if \(text\) \{[\s\S]*setMarkdownContent\(body, text\);[\s\S]*\}/);
		assert.match(source, /element\.classList\.contains\("user"\)[\s\S]*setMarkdownContent\(body, \(body\.dataset\.markdown \?\? ""\) \+ text\);[\s\S]*initUserMessageToggle\(element\);/);
	});

	test('renders fork buttons on user messages and forwards their checkpoint for code revert offers', async () => {
		const source = await readFile(resolve(__dirname, '..', '..', 'media', 'chatWebview', 'chatWebview.rendering.js'), 'utf8');
		const mainSource = await readFile(resolve(__dirname, '..', '..', 'media', 'chatWebview', 'chatWebview.main.js'), 'utf8');
		const css = await readFile(resolve(__dirname, '..', '..', 'media', 'chatWebview', 'chatWebview.messages.css'), 'utf8');
		const html = await readFile(resolve(__dirname, '..', '..', 'media', 'chatWebview.html'), 'utf8');

		assert.match(source, /if \(checkpointId\) \{\s*element\.dataset\.checkpointId = checkpointId;\s*\}/);
		assert.doesNotMatch(source, /reset-checkpoint-button/);
		assert.match(source, /button\.className = "fork-prompt-button";/);
		assert.match(source, /button\.blur\(\);[\s\S]*type: "forkFromPrompt"[\s\S]*checkpointId: element\.dataset\.checkpointId \|\| undefined/);
		assert.match(mainSource, /addMessage\(message\.id[\s\S]*message\.compaction === true, message\.checkpointId \?\? "", Array\.isArray\(message\.images\) \? message\.images : \[\]\);/);
		assert.match(mainSource, /!previousModalFocus\.classList\.contains\("fork-prompt-button"\)[\s\S]*previousModalFocus\.focus\(\)/);
		assert.match(mainSource, /modalAlternate\.hidden = !message\.alternateLabel;/);
		assert.match(mainSource, /modalAlternate\.addEventListener\("click", \(\) => respondToModal\("alternate"\)\);/);
		assert.match(html, /<button id="modal-alternate" class="modal-button secondary" type="button" hidden><\/button>/);
		assert.match(css, /\.fork-prompt-button \{[\s\S]*position: absolute;[\s\S]*right: -9px;[\s\S]*bottom: -9px;/);
		assert.match(css, /\.user:hover \.fork-prompt-button,\s*\.fork-prompt-button:focus-visible \{[\s\S]*opacity: 1;/);
	});

	test('offers to revert tracked code changes only when forking past file changes', async () => {
		const panelSource = await readFile(resolve(__dirname, '..', '..', 'src', 'ui', 'chatPanel.ts'), 'utf8');
		assert.match(panelSource, /if \(checkpointId && !await this\.offerCodeRevertBeforeFork\(checkpointId\)\) \{\s*return;/);
		assert.match(panelSource, /if \(!plan\.affectedFiles\.length && !plan\.conflicts\.length\) \{\s*return true;/);
		assert.match(panelSource, /confirmLabel: 'Fork and Revert Code',\s*alternateLabel: 'Fork Only',\s*cancelLabel: 'Cancel'/);
		assert.match(panelSource, /applyResetPlan\(plan\)[\s\S]*postResetRestoreState\(appliedPlan\.safetyCheckpointId\)/);
	});

	test('renders restore-before-reset banner for safety checkpoints', async () => {
		const html = await readFile(resolve(__dirname, '..', '..', 'media', 'chatWebview.html'), 'utf8');
		const mainSource = await readFile(resolve(__dirname, '..', '..', 'media', 'chatWebview', 'chatWebview.main.js'), 'utf8');
		const stateSource = await readFile(resolve(__dirname, '..', '..', 'media', 'chatWebview', 'chatWebview.state.js'), 'utf8');
		const controlsCss = await readFile(resolve(__dirname, '..', '..', 'media', 'chatWebview', 'chatWebview.controls.css'), 'utf8');
		const messagesCss = await readFile(resolve(__dirname, '..', '..', 'media', 'chatWebview', 'chatWebview.messages.css'), 'utf8');
		const panelSource = await readFile(resolve(__dirname, '..', '..', 'src', 'ui', 'chatPanel.ts'), 'utf8');

		assert.match(html, /id="reset-restore-banner"[\s\S]*id="reset-restore-button"[\s\S]*>Undo<[\s\S]*id="reset-restore-dismiss"/);
		assert.match(stateSource, /const resetRestoreBanner = document\.getElementById\("reset-restore-banner"\);[\s\S]*const resetRestoreDismiss = document\.getElementById\("reset-restore-dismiss"\);[\s\S]*let resetRestoreCheckpointId = "";/);
		assert.match(mainSource, /function setResetRestoreState\(checkpointId, message\)[\s\S]*messages\.classList\.toggle\("has-reset-restore-banner", visible\);/);
		assert.match(mainSource, /resetRestoreButton\.addEventListener\("click"[\s\S]*setResetRestoreState\("", ""\);[\s\S]*vscode\.postMessage\(\{ type: "requestResetToCheckpoint", checkpointId, skipConfirmation: true \}\);/);
		assert.match(mainSource, /resetRestoreDismiss\.addEventListener\("click"[\s\S]*setResetRestoreState\("", ""\);/);
		assert.match(messagesCss, /\.messages\.has-reset-restore-banner \{\s*padding-bottom: calc\(var\(--controls-overlay-space\) \+ 48px\);\s*\}/);
		assert.match(mainSource, /case "resetRestoreState":[\s\S]*setResetRestoreState\(message\.checkpointId, message\.message\);/);
		const bannerCss = controlsCss.match(/\.reset-restore-banner \{[\s\S]*?\n\}/)?.[0] ?? '';
		assert.match(bannerCss, /background: var\(--vscode-editorWidget-background/);
		assert.match(bannerCss, /pointer-events: auto;/);
		assert.doesNotMatch(bannerCss, /position: absolute;/);
		assert.match(panelSource, /this\.post\(\{ type: 'resetRestoreState', checkpointId, message: checkpointId \? 'Changes reverted\.' : undefined \}\);/);
		assert.match(panelSource, /this\.postResetRestoreState\(options\.skipConfirmation \? undefined : appliedPlan\.safetyCheckpointId\);/);
		assert.match(panelSource, /if \(!options\.skipConfirmation\) \{[\s\S]*showResetDialog\(\{ title: 'Reset code to this point\?'/);
	});

	test('renders reset confirmations as webview modals', async () => {
		const html = await readFile(resolve(__dirname, '..', '..', 'media', 'chatWebview.html'), 'utf8');
		const mainSource = await readFile(resolve(__dirname, '..', '..', 'media', 'chatWebview', 'chatWebview.main.js'), 'utf8');
		const baseCss = await readFile(resolve(__dirname, '..', '..', 'media', 'chatWebview', 'chatWebview.base.css'), 'utf8');
		const panelSource = await readFile(resolve(__dirname, '..', '..', 'src', 'ui', 'chatPanel.ts'), 'utf8');

		assert.match(html, /id="modal-backdrop"[\s\S]*role="dialog"[\s\S]*aria-modal="true"/);
		assert.match(mainSource, /case "resetDialog":[\s\S]*showModal\(message\);/);
		assert.match(mainSource, /function respondToModal\(action\) \{[\s\S]*vscode\.postMessage\(\{ type: "resetDialogResponse", requestId, action \}\);/);
		assert.match(baseCss, /\.modal-backdrop\.hidden \{\s*display: none;\s*\}/);
		assert.match(baseCss, /\.modal-backdrop \{[\s\S]*position: fixed;[\s\S]*background: rgba\(0, 0, 0, 0\.35\);/);
		assert.match(panelSource, /this\.post\(\{ type: 'resetDialog', requestId, \.\.\.options \}\);/);
		assert.doesNotMatch(panelSource, /showWarningMessage\('Reset code to this point\?', \{ modal: true/);
	});

	test('renders compaction messages as expandable shaded bubbles with first-line previews', async () => {
		const source = await readFile(resolve(__dirname, '..', '..', 'media', 'chatWebview', 'chatWebview.rendering.js'), 'utf8');
		const css = await readFile(resolve(__dirname, '..', '..', 'media', 'chatWebview', 'chatWebview.messages.css'), 'utf8');
		const mainSource = await readFile(resolve(__dirname, '..', '..', 'media', 'chatWebview', 'chatWebview.main.js'), 'utf8');

		assert.match(mainSource, /addMessage\(message\.id[\s\S]*message\.compaction === true, message\.checkpointId \?\? "", Array\.isArray\(message\.images\) \? message\.images : \[\]\);/);
		assert.match(source, /function renderCompactionMessage\(element, text\)[\s\S]*setMarkdownContent\(body, previewText \|\| fullText\);[\s\S]*Show full compaction/);
		assert.match(source, /function getCompactionPreviewText\(markdown\) \{\s*return markdown\.replace\(\/\\r\\n\/g, "\\n"\)\.split\("\\n", 1\)\[0\]\.trim\(\);\s*\}/);
		assert.match(css, /\.message\.compaction-message \{[\s\S]*border-radius: 10px;[\s\S]*background: var\(--vscode-editor-inactiveSelectionBackground\);/);
		assert.match(css, /\.compaction-toggle \{/);
	});

	test('renders tool headers with a dedicated tool name element and title text', async () => {
		const source = await readFile(resolve(__dirname, '..', '..', 'media', 'chatWebview', 'chatWebview.rendering.js'), 'utf8');

		assert.match(source, /function upsertTool[\s\S]*toolName\.className = "tool-name";/);
		assert.match(source, /header\.append\(toolName\);/);
		assert.match(source, /appendProjectFileLinkedText\(header, path \+ formatToolStatus\(message\.status\)\);/);
		assert.match(source, /header\.title = headerText;/);
	});

	test('validates extension messages and forwards webview log levels', async () => {
		const mainSource = await readFile(resolve(__dirname, '..', '..', 'media', 'chatWebview', 'chatWebview.main.js'), 'utf8');
		const loggingSource = await readFile(resolve(__dirname, '..', '..', 'media', 'chatWebview', 'chatWebview.logging.js'), 'utf8');

		assert.match(mainSource, /function parseExtensionMessage\(value\) \{[\s\S]*typeof value\.type !== "string"[\s\S]*return null;/);
		assert.match(mainSource, /case "markdownSettings":[\s\S]*allowRawHtml: value\.allowRawHtml === true, allowRemoteImages: value\.allowRemoteImages === true/);
		assert.match(mainSource, /case "chatSettings":[\s\S]*includeIdeContextByDefault: value\.includeIdeContextByDefault === true/);
		assert.match(mainSource, /const message = parseExtensionMessage\(event\.data\);[\s\S]*Ignored invalid extension message[\s\S]*"warn"/);
		assert.match(loggingSource, /function logWebview\(message, details, level = "info"\)/);
		assert.match(loggingSource, /const consoleMethod = level === "error" \? console\.error : console\.warn;/);
		assert.match(loggingSource, /vscode\.postMessage\(\{ type: "webviewLog", message, details, level \}\);/);
	});

	test('wires processing state to steering and cancellation controls', async () => {
		const html = await readFile(resolve(__dirname, '..', '..', 'media', 'chatWebview.html'), 'utf8');
		const source = await readFile(resolve(__dirname, '..', '..', 'media', 'chatWebview', 'chatWebview.main.js'), 'utf8');
		const renderingSource = await readFile(resolve(__dirname, '..', '..', 'media', 'chatWebview', 'chatWebview.rendering.js'), 'utf8');
		const navigationSource = await readFile(resolve(__dirname, '..', '..', 'media', 'chatWebview', 'chatWebview.navigation.js'), 'utf8');

		assert.match(html, /<button id="submit" type="submit"/);
		assert.match(html, /<svg class="stop-icon"/);
		assert.match(source, /vscode\.postMessage\(\{ type: "steer", text, images \}\);/);
		assert.match(source, /vscode\.postMessage\(\{ type: "cancel" \}\);/);
		assert.match(source, /document\.addEventListener\("keydown", \(event\) => \{[\s\S]*event\.key\.toLowerCase\(\) !== "c"[\s\S]*!event\.ctrlKey[\s\S]*!piProcessing[\s\S]*hasCopyableSelection\(\)[\s\S]*requestCancelCurrentTask\("keyboard"\);/);
		assert.match(source, /function hasCopyableSelection\(\) \{[\s\S]*prompt\.selectionStart !== prompt\.selectionEnd[\s\S]*window\.getSelection\(\);[\s\S]*!selection\.isCollapsed/);
		assert.match(source, /case "processing":\s*setProcessing\(message\.processing\);\s*break;/);
		assert.match(renderingSource, /secondary \? " secondary" : ""/);
		assert.match(navigationSource, /const targetParent = currentTurn \?\? loading\.parentElement;[\s\S]*loading\.parentElement !== targetParent/);
		assert.match(renderingSource, /appendConversationElement\(element, role === "user"\);[\s\S]*keepLoadingAtBottom\(\);/);
	});

	test('supports terminal-style prompt history recall at textarea edges', async () => {
		const mainSource = await readFile(resolve(__dirname, '..', '..', 'media', 'chatWebview', 'chatWebview.main.js'), 'utf8');
		const stateSource = await readFile(resolve(__dirname, '..', '..', 'media', 'chatWebview', 'chatWebview.state.js'), 'utf8');

		assert.match(stateSource, /let promptHistory = Array\.isArray\(persistedWebviewState\.promptHistory\)/);
		assert.match(mainSource, /recordPromptHistory\(text\);[\s\S]*if \(!piProcessing && images\.length === 0 && runSlashCommand\(text\)\)/);
		assert.match(mainSource, /if \(handleSlashAutocompleteKeydown\(event\)\) \{[\s\S]*return;[\s\S]*\}[\s\S]*if \(handlePromptHistoryKeydown\(event\)\)/);
		assert.match(mainSource, /if \(event\.key === "ArrowUp"\) \{[\s\S]*!isCursorBeforePromptText\(\)[\s\S]*setPromptFromHistory\(promptHistoryCursor - 1\);/);
		assert.match(mainSource, /if \(!isCursorAfterPromptText\(\) \|\| promptHistoryCursor >= promptHistory\.length\) \{[\s\S]*setPromptFromHistory\(promptHistoryCursor \+ 1\);/);
		assert.match(mainSource, /function isCursorBeforePromptText\(\) \{\s*return prompt\.selectionStart === 0 && prompt\.selectionEnd === 0;\s*\}/);
		assert.match(mainSource, /function isCursorAfterPromptText\(\) \{\s*return prompt\.selectionStart === prompt\.value\.length && prompt\.selectionEnd === prompt\.value\.length;\s*\}/);
		assert.match(mainSource, /updatePersistedWebviewState\(\{ promptHistory \}\);/);
	});

	test('contributes security-sensitive and startup settings with expected defaults', async () => {
		const packageJson = JSON.parse(await readFile(resolve(__dirname, '..', '..', 'package.json'), 'utf8')) as { contributes?: { configuration?: { properties?: Record<string, { default?: unknown }> } } };
		const properties = packageJson.contributes?.configuration?.properties;

		assert.strictEqual(properties?.['crust.markdown.allowRawHtml']?.default, false);
		assert.strictEqual(properties?.['crust.markdown.allowRemoteImages']?.default, false);
		assert.strictEqual(properties?.['crust.pi.commandPath']?.default, 'pi');
		assert.strictEqual(properties?.['crust.chat.includeIdeContextByDefault']?.default, false);
		assert.strictEqual(properties?.['crust.chat.useTerminalViewByDefault']?.default, false);
		assert.strictEqual(properties?.['crust.chat.lockEditorGroupOnOpen']?.default, true);
		assert.strictEqual(properties?.['crust.chat.showCost']?.default, true);
		assert.strictEqual(properties?.['crust.pi.defaultModel']?.default, '');
		assert.strictEqual(properties?.['crust.session.restoreOnReload']?.default, true);
	});

	test('supports restoring persisted webview sessions after VS Code reloads', async () => {
		const packageJson = JSON.parse(await readFile(resolve(__dirname, '..', '..', 'package.json'), 'utf8')) as { activationEvents?: string[]; contributes?: { commands?: Array<{ command?: string }>; views?: Record<string, Array<{ id?: string }>> } };
		const extensionSource = await readFile(resolve(__dirname, '..', '..', 'src', 'extension.ts'), 'utf8');
		const panelSource = await readFile(resolve(__dirname, '..', '..', 'src', 'ui', 'chatPanel.ts'), 'utf8');
		const mainSource = await readFile(resolve(__dirname, '..', '..', 'media', 'chatWebview', 'chatWebview.main.js'), 'utf8');
		const stateSource = await readFile(resolve(__dirname, '..', '..', 'media', 'chatWebview', 'chatWebview.state.js'), 'utf8');
		const renderingSource = await readFile(resolve(__dirname, '..', '..', 'media', 'chatWebview', 'chatWebview.rendering.js'), 'utf8');

		assert.ok(packageJson.activationEvents?.includes('onStartupFinished'));
		assert.ok(packageJson.activationEvents?.includes('onCommand:crust.openChatTerminal'));
		assert.ok(packageJson.activationEvents?.includes('onView:crust.sessions'));
		assert.ok(packageJson.activationEvents?.includes('onWebviewPanel:crustChat'));
		assert.ok(packageJson.contributes?.commands?.some((command) => command.command === 'crust.restoreSession'));
		assert.ok(packageJson.contributes?.views?.crust?.some((view) => view.id === 'crust.sessions'));
		assert.match(extensionSource, /CrustTerminalView\.register\(context\)/);
		assert.match(extensionSource, /CrustSessionExplorer\.register\(context\)/);
		assert.match(extensionSource, /crust\.openChatDefault[\s\S]*getUseTerminalViewByDefaultSetting\(\) \? CrustTerminalView\.show\(context\) : CrustChatPanel\.show\(context\)/);
		assert.match(extensionSource, /CrustChatPanel\.registerSerializer\(context\)/);
		assert.match(panelSource, /registerWebviewPanelSerializer\(CrustChatPanel\.viewType/);
		assert.match(panelSource, /deserializeWebviewPanel: async \(panel, state(?:: unknown)?\) => \{[\s\S]*panel\.webview\.options = \{ enableScripts: true \};[\s\S]*const shouldRestoreSession = getRestoreOnReloadSetting\(\);[\s\S]*new CrustChatPanel\(context, panel, sessionPath\);/);
		assert.match(panelSource, /switchSession\(this\.restoredSessionPath\)/);
		assert.match(panelSource, /const sessionPath = getSessionPath\(state\);[\s\S]*this\.post\(\{ type: 'sessionPath', sessionPath \}\);/);
		assert.match(mainSource, /case "sessionPath":\s*updatePersistedWebviewState\(\{ sessionPath: message\.sessionPath \|\| undefined \}\);\s*break;/);
		assert.match(stateSource, /let persistedWebviewState = vscode\.getState\(\) \|\| \{\};/);
		assert.match(stateSource, /vscode\.setState\(persistedWebviewState\);/);
		assert.match(renderingSource, /updatePersistedWebviewState\(\{ sessionTitle: title \}\);/);
	});

	test('wires terminal view and session explorer integration points', async () => {
		const terminalSource = await readFile(resolve(__dirname, '..', '..', 'src', 'ui', 'terminalView.ts'), 'utf8');
		const explorerSource = await readFile(resolve(__dirname, '..', '..', 'src', 'ui', 'sessionExplorer.ts'), 'utf8');
		const contextExtensionSource = await readFile(resolve(__dirname, '..', '..', 'resources', 'pi', 'crust-vscode-context.js'), 'utf8');

		assert.match(terminalSource, /CRUST_IDE_CONTEXT_FILE/);
		assert.match(terminalSource, /CRUST_TERMINAL_ID/);
		assert.match(terminalSource, /CRUST_BRIDGE_URL/);
		assert.match(terminalSource, /'--extension',[\s\S]*crust-vscode-context\.js/);
		assert.match(terminalSource, /static async restore\(context: vscode\.ExtensionContext\)/);
		assert.match(terminalSource, /promptForTerminalIntegrationRestartIfNeeded\(context\)/);
		assert.match(terminalSource, /terminalIntegrationFingerprintKey = 'crust\.terminalIntegrationFingerprint'/);
		assert.match(terminalSource, /createHash\('sha256'\)/);
		assert.match(terminalSource, /crust-vscode-context\.js'\)\.fsPath/);
		assert.match(terminalSource, /const restart = 'Restart Terminals'/);
		assert.match(terminalSource, /showInformationMessage\([\s\S]*terminal integration was updated[\s\S]*restart/);
		assert.match(terminalSource, /private static async restartOpenTerminals\(context: vscode\.ExtensionContext\)/);
		assert.match(terminalSource, /terminal\.dispose\(\)/);
		assert.match(terminalSource, /await this\.show\(context, sessionFile\)/);
		assert.match(terminalSource, /workspaceState\.get<TerminalSessionMap>\(terminalSessionsKey/);
		assert.match(contextExtensionSource, /CRUST_IDE_CONTEXT_ENABLED/);
		assert.match(contextExtensionSource, /CRUST_BRIDGE_URL/);
		assert.match(explorerSource, /registerWebviewViewProvider\('crust\.sessions'/);
		assert.match(explorerSource, /listSessionsForCwd\(getInitialCwd\(\)\)/);
		assert.match(explorerSource, /if \(this\.view && !this\.view\.visible\) \{\s*return;\s*\}/);
		assert.match(explorerSource, /if \(!this\.sessions\.length\) \{\s*this\.loading = true;\s*this\.render\(\);\s*\}/);
		assert.match(explorerSource, /watcher\.onDidChange\(\(\) => this\.scheduleRefresh\(1500\)\)/);
		assert.match(explorerSource, /this\.view\.webview\.html = this\.getHtml\(this\.view\.webview, content\);/);
		assert.match(explorerSource, /this\.view\.webview\.postMessage\(\{ type: 'sessionsHtml', html: content \}\)/);
		assert.match(explorerSource, /window\.addEventListener\('message', \(event\) => \{[\s\S]*sessions\.innerHTML = message\.html;[\s\S]*attachSessionListeners\(\);/);
		assert.match(explorerSource, /CrustTerminalView\.focusSession\(session\.path\)/);
		assert.match(explorerSource, /getUseTerminalViewByDefaultSetting\(\)/);
		assert.match(explorerSource, /const deleteButton = isOpen \? '' : `<button type="button" class="delete-session"/);
		assert.match(explorerSource, /type: 'deleteSession', path: button\.dataset\.path/);
		assert.match(explorerSource, /if \(await confirmAndDeleteSession\(session, CrustChatPanel\.getAllOpenSessionPaths\(\)\)\)/);
	});

	test('opens new chats in new tabs and deletes sessions through a guarded trash flow', async () => {
		const panelSource = await readFile(resolve(__dirname, '..', '..', 'src', 'ui', 'chatPanel.ts'), 'utf8');
		const deletionSource = await readFile(resolve(__dirname, '..', '..', 'src', 'ui', 'sessionDeletion.ts'), 'utf8');
		assert.match(panelSource, /case 'newChat':\s*await CrustChatPanel\.open\(this\.context, undefined, true, undefined, this\.panel\.viewColumn/);
		assert.match(panelSource, /static async newSession\(context: vscode\.ExtensionContext\): Promise<void> \{[\s\S]*?await CrustChatPanel\.open\(context, undefined, true,/);
		assert.match(panelSource, /case 'new':\s*await this\.newChat\(\);/);
		assert.match(deletionSource, /if \(openSessionPaths\.has\(session\.path\)\) \{[\s\S]*?return false;/);
		assert.match(deletionSource, /\{ modal: true,[\s\S]*?deleteLabel/);
		assert.match(deletionSource, /vscode\.workspace\.fs\.delete\(vscode\.Uri\.file\(session\.path\), \{ useTrash: true \}\)/);
		assert.match(deletionSource, /buttons: isOpen \? \[\] : \[deleteButton\]/);
		assert.match(deletionSource, /quickPick\.onDidTriggerItemButton/);
	});

	test('wires follow chat controls to guarded autoscroll state', async () => {
		const html = await readFile(resolve(__dirname, '..', '..', 'media', 'chatWebview.html'), 'utf8');
		const stateSource = await readFile(resolve(__dirname, '..', '..', 'media', 'chatWebview', 'chatWebview.state.js'), 'utf8');
		const navigationSource = await readFile(resolve(__dirname, '..', '..', 'media', 'chatWebview', 'chatWebview.navigation.js'), 'utf8');
		const mainSource = await readFile(resolve(__dirname, '..', '..', 'media', 'chatWebview', 'chatWebview.main.js'), 'utf8');
		const css = await readFile(resolve(__dirname, '..', '..', 'media', 'chatWebview', 'chatWebview.navigation.css'), 'utf8');

		assert.doesNotMatch(html, /id="jump-bottom"/);
		assert.doesNotMatch(html, /class="conversation-nav-divider"/);
		assert.match(html, /<span class="conversation-nav-item" data-tooltip="Follow chat">[\s\S]*<button id="follow-chat"[\s\S]*aria-label="Follow chat"[\s\S]*aria-pressed="true"/);
		assert.match(stateSource, /const followChat = document\.getElementById\("follow-chat"\);/);
		assert.match(stateSource, /let followChatEnabled = true;/);
		assert.match(navigationSource, /function finishContentUpdate\(\) \{\s*if \(followChatEnabled\) \{\s*scrollToBottom\(\);\s*\}\s*\}/);
		assert.match(navigationSource, /function handleMessagesScroll\(\)[\s\S]*if \(programmaticScrollToBottom\) \{[\s\S]*return;[\s\S]*if \(isAtBottom\(\)\) \{[\s\S]*setFollowChatEnabled\(true\);[\s\S]*setFollowChatEnabled\(false\);/);
		assert.match(navigationSource, /function handleManualScrollUp\(\)[\s\S]*programmaticScrollToken \+= 1;[\s\S]*programmaticScrollToBottom = false;[\s\S]*setFollowChatEnabled\(false\);/);
		assert.match(navigationSource, /function scrollToBottom\(smooth = false\)[\s\S]*programmaticScrollToBottom = true;[\s\S]*waitForProgrammaticScrollToBottom\(token\);/);
		assert.match(mainSource, /prompt\.value = "";[\s\S]*setFollowChatEnabled\(true\);[\s\S]*scrollToBottom\(true\);[\s\S]*if \(piProcessing\)/);
		assert.match(mainSource, /followChat\.addEventListener\("click"[\s\S]*setFollowChatEnabled\(nextEnabled\);[\s\S]*scrollToBottom\(true\);/);
		assert.match(mainSource, /messages\.addEventListener\("scroll", handleMessagesScroll\);/);
		assert.match(mainSource, /messages\.addEventListener\("wheel"[\s\S]*event\.deltaY < 0[\s\S]*handleManualScrollUp\(\);/);
		assert.match(css, /\.conversation-nav-button\.active,/);
		assert.doesNotMatch(css, /\.conversation-nav-divider \{/);
	});

	test('focuses the prompt when the chat opens', async () => {
		const mainSource = await readFile(resolve(__dirname, '..', '..', 'media', 'chatWebview', 'chatWebview.main.js'), 'utf8');
		const panelSource = await readFile(resolve(__dirname, '..', '..', 'src', 'ui', 'chatPanel.ts'), 'utf8');

		assert.match(mainSource, /function focusPrompt\(\) \{\s*prompt\.focus\(\);\s*\}/);
		assert.match(mainSource, /window\.setTimeout\(focusPrompt, 0\);[\s\S]*window\.setTimeout\(focusPrompt, 50\);/);
		assert.match(mainSource, /focusPromptSoon\(\);[\s\S]*case "focusPrompt":\s*focusPromptSoon\(\);/);
		assert.match(panelSource, /const chatPanel = new CrustChatPanel\(context, panel, sessionPath, startNewSession, forkRequest\);[\s\S]*chatPanel\.focusPrompt\(\);/);
		assert.doesNotMatch(panelSource, /currentPanel/);
		assert.match(panelSource, /private focusPrompt\(\): void \{\s*this\.post\(\{ type: 'focusPrompt' \}\);\s*\}/);
	});

	test('renders copyable fenced code blocks with clipboard fallback', async () => {
		const source = await readFile(resolve(__dirname, '..', '..', 'media', 'chatWebview', 'chatWebview.rendering.js'), 'utf8');
		const css = await readFile(resolve(__dirname, '..', '..', 'media', 'chatWebview', 'chatWebview.markdown.css'), 'utf8');

		assert.match(source, /element\.innerHTML = window\.crustMarkdown\.render\(markdown\);/);
		assert.match(source, /function enhanceRenderedMarkdown\(element\)[\s\S]*renderMath\(element\);[\s\S]*enhanceTaskListItems\(element\);[\s\S]*wrapCodeBlocks\(element\);[\s\S]*wrapTables\(element\);[\s\S]*hardenLinks\(element\);[\s\S]*convertRenderedFileReferenceLinks\(element\);[\s\S]*linkifyProjectFileReferences\(element\);/);
		assert.match(source, /function convertRenderedFileReferenceLinks\(element\)[\s\S]*querySelectorAll\("a\[href\]"\)[\s\S]*isExistingFileReference\(reference\)[\s\S]*queueFileReferenceValidation\(reference\)[\s\S]*link\.replaceWith\(createProjectFileLink\(reference\)\);/);
		assert.match(source, /function setMarkdownSettings\(settings\)[\s\S]*setAllowRawHtml\(settings\.allowRawHtml === true\)[\s\S]*querySelectorAll\("\[data-markdown\]"\)/);
		assert.match(source, /function setChatSettings\(settings\)[\s\S]*includeIdeContextByDefault = settings\.includeIdeContextByDefault === true/);
		assert.match(source, /checkbox\.className = "markdown-task-checkbox";/);
		assert.match(source, /button\.className = "markdown-code-copy";/);
		assert.match(source, /button\.setAttribute\("aria-label", "Copy code block"\);/);
		assert.match(source, /await copyTextToClipboard\(code\.textContent \?\? ""\);/);
		assert.match(source, /navigator\.clipboard[\s\S]*writeText\(text\)/);
		assert.match(source, /document\.execCommand\("copy"\)/);
		assert.match(source, /function createCopyIcon\(\)/);
		assert.match(source, /function isSafeMarkdownUrl\(href\)[\s\S]*url\.protocol === "http:"[\s\S]*url\.protocol === "https:"[\s\S]*url\.protocol === "mailto:"/);
		assert.match(css, /\.markdown-code-block \{[\s\S]*position: relative;/);
		assert.match(css, /\.markdown-code-copy\.copied \{[\s\S]*var\(--vscode-testing-iconPassed/);
		assert.match(css, /\.message\.user a \{[\s\S]*color: var\(--vscode-button-foreground\);[\s\S]*text-decoration: underline;/);
	});

	test('injects nonce, CSP source, styles, scripts, and icon into the chat webview template', () => {
		const extensionUri = vscode.Uri.file(resolve(__dirname, '..', '..'));
		const webview = {
			cspSource: 'vscode-resource:',
			asWebviewUri: (uri: vscode.Uri) => vscode.Uri.parse(`vscode-webview://${uri.fsPath}`),
		} as Pick<vscode.Webview, 'cspSource' | 'asWebviewUri'> as vscode.Webview;

		const html = getChatWebviewHtml(extensionUri, webview);
		assert.ok(html.includes('vscode-resource:'));
		assert.match(html, /chatWebview\.base\.css\?v=[^\"]+/);
		assert.ok(html.includes('window.crustInitialSettings = {"allowRawHtml":false,"includeIdeContextByDefault":false,"initialSessionLoading":false,"allowRemoteImages":false,"localResourceBaseUri":"vscode-webview:'));
		assert.match(html, /img-src vscode-resource: data:; style-src vscode-resource:; font-src vscode-resource:;/);
		assert.match(html, /generated\/katex\/katex\.min\.css\?v=[^\"]+/);
		assert.match(html, /generated\/markdown-it\.bundle\.js\?v=[^\"]+/);
		assert.ok(html.indexOf('generated/markdown-it.bundle.js') < html.indexOf('chatWebview.rendering.js'));
		assert.ok(html.indexOf('chatWebview.images.js') < html.indexOf('chatWebview.main.js'));
		assert.match(html, /chatWebview\.main\.js\?v=[^\"]+/);
		assert.ok(html.includes('branding/icon.svg'));
		assert.ok(html.includes('Ask Pi to inspect your workspace'));
		assert.ok(!html.includes('loading-session'));
		assert.ok(!html.includes('{{nonce}}'));
		assert.ok(!html.includes('{{styleTags}}'));
		assert.ok(!html.includes('{{scriptTags}}'));
		assert.ok(!html.includes('{{initialLoadingClass}}'));
		assert.ok(!html.includes('{{emptyStateText}}'));

		const loadingHtml = getChatWebviewHtml(extensionUri, webview, { allowRawHtml: false, includeIdeContextByDefault: false, initialSessionLoading: true });
		assert.ok(loadingHtml.includes('window.crustInitialSettings = {"allowRawHtml":false,"includeIdeContextByDefault":false,"initialSessionLoading":true,'));

		const remoteHtml = getChatWebviewHtml(extensionUri, webview, { allowRawHtml: false, includeIdeContextByDefault: false, allowRemoteImages: true, cwd: '/repo</script>' });
		assert.match(remoteHtml, /img-src vscode-resource: data: https:;/);
		assert.ok(remoteHtml.includes('"cwd":"/repo\\u003c/script>"'));
		assert.ok(loadingHtml.includes('empty-state loading-session'));
		assert.ok(loadingHtml.includes('Loading previous session…'));
	});

	test('generates 32-character alphanumeric nonces and stringifies unknown errors', () => {
		const nonce = getNonce();
		assert.match(nonce, /^[A-Za-z0-9]{32}$/);
		assert.notStrictEqual(getNonce(), nonce);
		assert.strictEqual(errorMessage(new Error('boom')), 'boom');
		assert.strictEqual(errorMessage('plain'), 'plain');
	});
});
