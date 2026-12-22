import katex from 'katex';
import type MarkdownIt from 'markdown-it';

type StateBlock = MarkdownIt.StateBlock;
type StateInline = MarkdownIt.StateInline;
type Token = MarkdownIt.Token;

const CLOSING_DELIMITERS: Record<string, string> = {
	'$': '$',
	'$$': '$$',
	'\\(': '\\)',
	'\\[': '\\]',
};

/**
 * Adds TeX math support to markdown-it using `$…$`, `$$…$$`, `\(…\)`, and `\[…\]` delimiters.
 * Math is rendered as placeholders carrying the TeX source; `renderMathElements` later typesets them
 * with KaTeX's DOM API, which applies styles through the CSSOM and therefore works under the webview's
 * strict Content-Security-Policy (no `'unsafe-inline'` styles).
 */
export function markdownItMath(md: MarkdownIt): void {
	md.inline.ruler.before('escape', 'crust_math_inline', mathInline);
	md.block.ruler.after('fence', 'crust_math_block', mathBlock, { alt: ['paragraph', 'reference', 'blockquote', 'list'] });
	md.renderer.rules.crust_math_inline = (tokens, idx) => renderMathPlaceholder(tokens[idx], 'span', false);
	md.renderer.rules.crust_math_inline_display = (tokens, idx) => renderMathPlaceholder(tokens[idx], 'span', true);
	md.renderer.rules.crust_math_block = (tokens, idx) => renderMathPlaceholder(tokens[idx], 'div', true) + '\n';
}

function renderMathPlaceholder(token: Token, tagName: 'span' | 'div', displayMode: boolean): string {
	const fallback = token.markup + token.content + (CLOSING_DELIMITERS[token.markup] ?? token.markup);
	const className = displayMode ? 'crust-math crust-math-display' : 'crust-math';
	return `<${tagName} class="${className}" data-math="${escapeHtml(token.content)}" data-math-display="${displayMode}">${escapeHtml(fallback)}</${tagName}>`;
}

function mathInline(state: StateInline, silent: boolean): boolean {
	const src = state.src;
	const start = state.pos;
	const first = src.charCodeAt(start);

	if (first === 0x5c /* \ */) {
		const opener = src.slice(start, start + 2);
		if (opener !== '\\(' && opener !== '\\[') {
			return false;
		}
		const closer = CLOSING_DELIMITERS[opener];
		const end = src.indexOf(closer, start + 2);
		if (end < 0) {
			return false;
		}
		return pushInlineMath(state, silent, opener, src.slice(start + 2, end), end + 2, opener === '\\[');
	}

	if (first !== 0x24 /* $ */) {
		return false;
	}

	if (src.charCodeAt(start + 1) === 0x24) {
		const end = src.indexOf('$$', start + 2);
		if (end < 0) {
			return false;
		}
		return pushInlineMath(state, silent, '$$', src.slice(start + 2, end), end + 2, true);
	}

	// Pandoc-style rules avoid treating currency ("$5 and $10") as math: the opening `$` must be
	// followed by a non-space and the closing `$` preceded by a non-space and not followed by a digit.
	if (start + 1 >= state.posMax || /\s/.test(src[start + 1])) {
		return false;
	}
	let end = start + 1;
	while ((end = src.indexOf('$', end)) !== -1 && end < state.posMax) {
		const before = src[end - 1];
		const after = src[end + 1] ?? '';
		if (before !== '\\' && !/\s/.test(before) && !/\d/.test(after)) {
			return pushInlineMath(state, silent, '$', src.slice(start + 1, end), end + 1, false);
		}
		end += 1;
	}
	return false;
}

function pushInlineMath(state: StateInline, silent: boolean, markup: string, content: string, nextPos: number, displayMode: boolean): boolean {
	if (!content.trim() || nextPos > state.posMax) {
		return false;
	}
	if (!silent) {
		const token = state.push(displayMode ? 'crust_math_inline_display' : 'crust_math_inline', 'math', 0);
		token.markup = markup;
		token.content = content;
	}
	state.pos = nextPos;
	return true;
}

function mathBlock(state: StateBlock, startLine: number, endLine: number, silent: boolean): boolean {
	if (state.sCount[startLine] - state.blkIndent >= 4) {
		return false;
	}
	const firstLine = state.src.slice(state.bMarks[startLine] + state.tShift[startLine], state.eMarks[startLine]);
	const opener = firstLine.startsWith('$$') ? '$$' : firstLine.startsWith('\\[') ? '\\[' : undefined;
	if (!opener) {
		return false;
	}
	const closer = CLOSING_DELIMITERS[opener];
	const rest = firstLine.slice(opener.length).trimEnd();

	let content: string;
	let lastLine = startLine;
	if (rest.endsWith(closer)) {
		content = rest.slice(0, -closer.length);
	} else if (rest.includes(closer)) {
		// Something like `$$a$$ and text`: leave it to the inline rule.
		return false;
	} else {
		const lines = [rest];
		let found = false;
		for (lastLine = startLine + 1; lastLine < endLine; lastLine++) {
			const lineStart = state.bMarks[lastLine] + state.tShift[lastLine];
			const lineEnd = state.eMarks[lastLine];
			if (lineStart < lineEnd && state.sCount[lastLine] < state.blkIndent) {
				break;
			}
			const line = state.src.slice(lineStart, lineEnd).trimEnd();
			if (line.endsWith(closer)) {
				lines.push(line.slice(0, -closer.length));
				found = true;
				break;
			}
			lines.push(line);
		}
		if (!found) {
			return false;
		}
		content = lines.join('\n');
	}

	if (!content.trim()) {
		return false;
	}
	if (silent) {
		return true;
	}
	state.line = lastLine + 1;
	const token = state.push('crust_math_block', 'math', 0);
	token.block = true;
	token.markup = opener;
	token.content = content.trim();
	token.map = [startLine, state.line];
	return true;
}

export function renderMathElements(root: ParentNode): void {
	for (const element of Array.from(root.querySelectorAll<HTMLElement>('.crust-math[data-math]'))) {
		if (element.dataset.mathRendered === 'true') {
			continue;
		}
		try {
			katex.render(element.dataset.math ?? '', element, {
				displayMode: element.dataset.mathDisplay === 'true',
				throwOnError: false,
				trust: false,
				strict: 'ignore',
			});
			element.dataset.mathRendered = 'true';
		} catch {
			// Keep the TeX source fallback text when KaTeX cannot render the expression.
		}
	}
}

function escapeHtml(value: string): string {
	return value
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;');
}
