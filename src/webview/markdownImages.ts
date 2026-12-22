import type MarkdownIt from 'markdown-it';

export interface ImageSettings {
	/** Allow `https:` images. Remote images can leak data (e.g. prompt-injected exfiltration URLs). */
	allowRemoteImages: boolean;
	/** `webview.asWebviewUri(Uri.file('/'))`, used to map local file paths to loadable webview URIs. */
	localResourceBaseUri?: string;
	/** Working directory used to resolve relative image paths. */
	cwd?: string;
}

export type ResolvedImage =
	| { kind: 'local' | 'data' | 'remote'; src: string; original: string }
	| { kind: 'blocked'; original: string; linkHref?: string };

const DATA_IMAGE_PATTERN = /^data:image\/(?:png|gif|jpe?g|webp|svg\+xml|bmp|avif);/i;
const URL_SCHEME_PATTERN = /^([a-z][a-z0-9+.-]+):/i;
const WINDOWS_ABSOLUTE_PATH_PATTERN = /^[a-z]:[\\/]/i;

export function resolveImageSource(rawSource: string, settings: ImageSettings): ResolvedImage {
	const original = rawSource.trim();
	if (!original) {
		return { kind: 'blocked', original };
	}
	if (DATA_IMAGE_PATTERN.test(original)) {
		return { kind: 'data', src: original, original };
	}

	const scheme = WINDOWS_ABSOLUTE_PATH_PATTERN.test(original) ? undefined : URL_SCHEME_PATTERN.exec(original)?.[1]?.toLowerCase();
	if (scheme === 'https') {
		return settings.allowRemoteImages ? { kind: 'remote', src: original, original } : { kind: 'blocked', original, linkHref: original };
	}
	if (scheme === 'http') {
		// The webview CSP never allows plain-HTTP images.
		return { kind: 'blocked', original, linkHref: original };
	}

	let filePath: string;
	if (scheme === 'file') {
		try {
			filePath = decodeURIComponent(new URL(original).pathname);
		} catch {
			return { kind: 'blocked', original };
		}
	} else if (scheme) {
		return { kind: 'blocked', original };
	} else {
		filePath = safeDecodeUri(original.replace(/[?#].*$/, ''));
	}

	const localUri = toLocalWebviewUri(filePath, settings);
	return localUri ? { kind: 'local', src: localUri, original } : { kind: 'blocked', original };
}

function toLocalWebviewUri(filePath: string, settings: ImageSettings): string | undefined {
	if (!settings.localResourceBaseUri) {
		return undefined;
	}
	let normalized = filePath.replace(/\\/g, '/');
	if (WINDOWS_ABSOLUTE_PATH_PATTERN.test(normalized)) {
		normalized = '/' + normalized;
	} else if (!normalized.startsWith('/')) {
		if (!settings.cwd) {
			return undefined;
		}
		let cwd = settings.cwd.replace(/\\/g, '/');
		if (WINDOWS_ABSOLUTE_PATH_PATTERN.test(cwd)) {
			cwd = '/' + cwd;
		}
		normalized = cwd.replace(/\/+$/, '') + '/' + normalized;
	}

	const segments: string[] = [];
	for (const segment of normalized.split('/')) {
		if (!segment || segment === '.') {
			continue;
		}
		if (segment === '..') {
			segments.pop();
			continue;
		}
		segments.push(segment);
	}
	if (segments.length === 0) {
		return undefined;
	}
	return settings.localResourceBaseUri.replace(/\/+$/, '') + '/' + segments.map((segment) => encodeURIComponent(segment)).join('/');
}

function safeDecodeUri(value: string): string {
	try {
		return decodeURI(value);
	} catch {
		return value;
	}
}

/** Rewrites Markdown image sources to webview-loadable URIs, or renders blocked images as links/text. */
export function markdownItImages(md: MarkdownIt, getSettings: () => ImageSettings): void {
	const defaultImageRule = md.renderer.rules.image ?? ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
	md.renderer.rules.image = (tokens, idx, options, env, self) => {
		const token = tokens[idx];
		const resolved = resolveImageSource(token.attrGet('src') ?? '', getSettings());
		if (resolved.kind !== 'blocked') {
			token.attrSet('src', resolved.src);
			token.attrSet('loading', 'lazy');
			token.attrSet('data-original-src', resolved.original);
			return defaultImageRule(tokens, idx, options, env, self);
		}

		const alt = self.renderInlineAsText(token.children ?? [], options, env) || resolved.original;
		const label = md.utils.escapeHtml('🖼 ' + alt);
		const title = md.utils.escapeHtml((resolved.linkHref ? 'Remote image not displayed (see crust.markdown.allowRemoteImages): ' : 'Image unavailable: ') + resolved.original);
		if (resolved.linkHref && md.validateLink(resolved.linkHref)) {
			return `<a class="markdown-image-blocked" href="${md.utils.escapeHtml(resolved.linkHref)}" title="${title}">${label}</a>`;
		}
		return `<span class="markdown-image-blocked" title="${title}">${label}</span>`;
	};
}

/** Applies the same image policy to sanitized raw HTML (DOMPurify `afterSanitizeAttributes` hook). */
export function applyImagePolicyToElement(element: Element, settings: ImageSettings): void {
	const tagName = element.nodeName.toLowerCase();
	element.removeAttribute('srcset');
	if (tagName === 'image' || tagName === 'use' || tagName === 'feimage') {
		element.removeAttribute('href');
		element.removeAttribute('xlink:href');
	}
	if (!element.hasAttribute('src')) {
		return;
	}
	if (tagName !== 'img') {
		element.removeAttribute('src');
		return;
	}
	const resolved = resolveImageSource(element.getAttribute('src') ?? '', settings);
	if (resolved.kind === 'blocked') {
		element.removeAttribute('src');
		element.setAttribute('title', 'Image unavailable: ' + resolved.original);
		return;
	}
	element.setAttribute('src', resolved.src);
	element.setAttribute('data-original-src', resolved.original);
}
