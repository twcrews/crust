const esbuild = require("esbuild");
const fs = require("node:fs");
const path = require("node:path");

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

/**
 * @type {import('esbuild').Plugin}
 */
const esbuildProblemMatcherPlugin = {
	name: 'esbuild-problem-matcher',

	setup(build) {
		build.onStart(() => {
			console.log('[watch] build started');
		});
		build.onEnd((result) => {
			result.errors.forEach(({ text, location }) => {
				console.error(`✘ [ERROR] ${text}`);
				console.error(`    ${location.file}:${location.line}:${location.column}:`);
			});
			console.log('[watch] build finished');
		});
	},
};

async function createExtensionContext() {
	return esbuild.context({
		entryPoints: [
			'src/extension.ts'
		],
		bundle: true,
		format: 'cjs',
		minify: production,
		sourcemap: !production,
		sourcesContent: false,
		platform: 'node',
		outfile: 'dist/extension.js',
		external: ['vscode'],
		logLevel: 'silent',
		plugins: [
			/* add to the end of plugins array */
			esbuildProblemMatcherPlugin,
		],
	});
}

async function createWebviewMarkdownContext() {
	return esbuild.context({
		entryPoints: ['src/webview/markdownRenderer.ts'],
		bundle: true,
		format: 'iife',
		minify: true,
		sourcemap: false,
		sourcesContent: false,
		platform: 'browser',
		outfile: 'media/chatWebview/generated/markdown-it.bundle.js',
		logLevel: 'silent',
		plugins: [esbuildProblemMatcherPlugin],
	});
}

/**
 * Copies the KaTeX stylesheet and its WOFF2 fonts next to the webview markdown bundle.
 * Only WOFF2 is shipped (supported by every VS Code webview), so the fallback font formats are dropped from the CSS.
 */
function copyKatexAssets() {
	const katexDist = path.join(path.dirname(require.resolve('katex/package.json')), 'dist');
	const outDir = path.join('media', 'chatWebview', 'generated', 'katex');
	fs.rmSync(outDir, { recursive: true, force: true });
	fs.mkdirSync(path.join(outDir, 'fonts'), { recursive: true });
	const css = fs.readFileSync(path.join(katexDist, 'katex.min.css'), 'utf8')
		.replace(/,url\(fonts\/[^)]+\.(?:woff|ttf)\) format\("(?:woff|truetype)"\)/g, '');
	fs.writeFileSync(path.join(outDir, 'katex.min.css'), css);
	for (const file of fs.readdirSync(path.join(katexDist, 'fonts'))) {
		if (file.endsWith('.woff2')) {
			fs.copyFileSync(path.join(katexDist, 'fonts', file), path.join(outDir, 'fonts', file));
		}
	}
}

async function main() {
	copyKatexAssets();
	const contexts = await Promise.all([
		createExtensionContext(),
		createWebviewMarkdownContext(),
	]);
	if (watch) {
		await Promise.all(contexts.map((ctx) => ctx.watch()));
	} else {
		await Promise.all(contexts.map((ctx) => ctx.rebuild()));
		await Promise.all(contexts.map((ctx) => ctx.dispose()));
	}
}

main().catch(e => {
	console.error(e);
	process.exit(1);
});
