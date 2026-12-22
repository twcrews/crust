import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, extname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RpcImageContent } from '../pi/rpcTypes';

/** Image attached to a prompt, in Pi's RPC `ImageContent` shape (minus the `type` discriminator). */
export type PromptImage = { data: string; mimeType: string; name?: string };

export const MAX_PROMPT_IMAGES = 10;
/** Upper bound for a single image file; providers usually cap images at a few MB, Pi reports those errors. */
export const MAX_PROMPT_IMAGE_BYTES = 20 * 1024 * 1024;

const MIME_TYPES_BY_EXTENSION: Record<string, string> = {
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.gif': 'image/gif',
	'.webp': 'image/webp',
};
const SUPPORTED_MIME_TYPES = new Set(Object.values(MIME_TYPES_BY_EXTENSION));
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const MAX_BASE64_LENGTH = Math.ceil(MAX_PROMPT_IMAGE_BYTES / 3) * 4;

export function isSupportedImageMimeType(mimeType: string): boolean {
	return SUPPORTED_MIME_TYPES.has(mimeType);
}

export function getImageMimeTypeForPath(path: string): string | undefined {
	return MIME_TYPES_BY_EXTENSION[extname(path).toLowerCase()];
}

export function isValidPromptImage(value: unknown): value is PromptImage {
	if (typeof value !== 'object' || value === null) {
		return false;
	}
	const image = value as Record<string, unknown>;
	return typeof image.mimeType === 'string'
		&& isSupportedImageMimeType(image.mimeType)
		&& typeof image.data === 'string'
		&& image.data.length > 0
		&& image.data.length <= MAX_BASE64_LENGTH
		&& BASE64_PATTERN.test(image.data)
		&& (image.name === undefined || typeof image.name === 'string');
}

/** Keeps only well-formed, supported images (at most `MAX_PROMPT_IMAGES`) from untrusted webview input. */
export function parsePromptImages(value: unknown): PromptImage[] {
	if (!Array.isArray(value)) {
		return [];
	}
	return value
		.filter(isValidPromptImage)
		.slice(0, MAX_PROMPT_IMAGES)
		.map((image) => ({ data: image.data, mimeType: image.mimeType, ...(image.name ? { name: image.name } : {}) }));
}

/** Converts prompt images to Pi RPC `ImageContent` blocks. */
export function toRpcImages(images: readonly PromptImage[]): RpcImageContent[] {
	return images.map((image) => ({ type: 'image', data: image.data, mimeType: image.mimeType }));
}

/** Extracts `{ type: 'image' }` content blocks from a Pi session message. */
export function getMessageImages(message: unknown): PromptImage[] {
	const content = typeof message === 'object' && message !== null ? (message as { content?: unknown }).content : undefined;
	if (!Array.isArray(content)) {
		return [];
	}
	return content
		.filter((block) => typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'image')
		.map((block) => {
			const record = block as Record<string, unknown>;
			// Older content shapes nest the payload under `source` (Anthropic style).
			const source = typeof record.source === 'object' && record.source !== null ? record.source as Record<string, unknown> : undefined;
			return { data: record.data ?? source?.data, mimeType: record.mimeType ?? source?.media_type };
		})
		.filter(isValidPromptImage);
}

export async function loadPromptImageFiles(paths: readonly string[]): Promise<{ images: PromptImage[]; errors: string[] }> {
	const images: PromptImage[] = [];
	const errors: string[] = [];
	for (const path of paths.slice(0, MAX_PROMPT_IMAGES)) {
		const name = basename(path);
		const mimeType = getImageMimeTypeForPath(path);
		if (!mimeType) {
			errors.push(`${name}: unsupported image type (use PNG, JPEG, GIF, or WebP).`);
			continue;
		}
		try {
			const info = await stat(path);
			if (!info.isFile()) {
				errors.push(`${name}: not a file.`);
				continue;
			}
			if (info.size > MAX_PROMPT_IMAGE_BYTES) {
				errors.push(`${name}: image is larger than ${MAX_PROMPT_IMAGE_BYTES / 1024 / 1024} MB.`);
				continue;
			}
			images.push({ data: (await readFile(path)).toString('base64'), mimeType, name });
		} catch (error) {
			errors.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	if (paths.length > MAX_PROMPT_IMAGES) {
		errors.push(`Only ${MAX_PROMPT_IMAGES} images can be attached to a prompt.`);
	}
	return { images, errors };
}

export type ImageOpenTarget =
	| { kind: 'external'; url: string }
	| { kind: 'file'; path: string }
	| { kind: 'data'; image: PromptImage };

/**
 * Resolves an image source shown in the chat (Markdown `src`, or a `data:` URL for attached images)
 * to something the extension can open in an editor tab or the browser.
 */
export function resolveImageOpenTarget(source: string, cwd: string | undefined): ImageOpenTarget | undefined {
	const trimmed = source.trim();
	const dataMatch = /^data:([^;,]+);base64,([\s\S]*)$/i.exec(trimmed);
	if (dataMatch) {
		const image = { mimeType: dataMatch[1].toLowerCase(), data: dataMatch[2] };
		return isValidPromptImage(image) ? { kind: 'data', image } : undefined;
	}
	if (/^https?:\/\//i.test(trimmed)) {
		return { kind: 'external', url: trimmed };
	}
	if (/^file:/i.test(trimmed)) {
		try {
			return { kind: 'file', path: fileURLToPath(trimmed) };
		} catch {
			return undefined;
		}
	}
	if (/^[a-z][a-z0-9+.-]+:/i.test(trimmed) && !/^[a-z]:[\\/]/i.test(trimmed)) {
		return undefined;
	}
	let path = trimmed.replace(/[?#].*$/, '');
	try {
		path = decodeURI(path);
	} catch {
		// Keep the raw path when it is not valid percent-encoding.
	}
	if (!path) {
		return undefined;
	}
	if (isAbsolute(path) || /^[a-z]:[\\/]/i.test(path)) {
		return { kind: 'file', path };
	}
	return cwd ? { kind: 'file', path: resolve(cwd, path) } : undefined;
}

/** Writes an attached image to a stable temp file so VS Code can open it in an image preview tab. */
export async function writeTempPromptImage(image: PromptImage): Promise<string> {
	const extension = Object.entries(MIME_TYPES_BY_EXTENSION).find(([, mimeType]) => mimeType === image.mimeType)?.[0] ?? '.png';
	const directory = join(tmpdir(), 'crust-images');
	await mkdir(directory, { recursive: true });
	const path = join(directory, createHash('sha256').update(image.data).digest('hex').slice(0, 16) + extension);
	await writeFile(path, Buffer.from(image.data, 'base64'));
	return path;
}
