import DOMPurify from 'dompurify';
import MarkdownIt from 'markdown-it';
import { applyImagePolicyToElement, ImageSettings, markdownItImages } from './markdownImages';
import { markdownItMath, renderMathElements } from './markdownMath';

declare global {
	interface Window {
		crustInitialSettings?: {
			allowRawHtml?: boolean;
			allowRemoteImages?: boolean;
			localResourceBaseUri?: string;
			cwd?: string;
		};
		crustMarkdown?: {
			render(markdownSource: string): string;
			renderMath(element: ParentNode): void;
			setAllowRawHtml(value: boolean): void;
			setAllowRemoteImages(value: boolean): void;
		};
	}
}

let allowRawHtml = window.crustInitialSettings?.allowRawHtml === true;
// The CSP only includes `https:` images when remote images were enabled at load time, so enabling the
// setting later cannot take effect until the chat is reopened; keep rendering them as links meanwhile.
const remoteImagesAllowedByCsp = window.crustInitialSettings?.allowRemoteImages === true;
const imageSettings: ImageSettings = {
	allowRemoteImages: window.crustInitialSettings?.allowRemoteImages === true,
	localResourceBaseUri: window.crustInitialSettings?.localResourceBaseUri,
	cwd: window.crustInitialSettings?.cwd,
};

function createMarkdown(html: boolean): MarkdownIt {
	const markdown = new MarkdownIt({
		html,
		linkify: true,
		breaks: false,
		typographer: false,
	});
	markdown.use(markdownItMath);
	markdown.use(markdownItImages, () => imageSettings);
	return markdown;
}

const markdown = createMarkdown(false);
const markdownWithHtml = createMarkdown(true);

DOMPurify.addHook('afterSanitizeAttributes', (node) => {
	if (node.nodeType === 1) {
		applyImagePolicyToElement(node as Element, imageSettings);
	}
});

window.crustMarkdown = {
	render(markdownSource: string): string {
		if (!allowRawHtml) {
			return markdown.render(markdownSource);
		}
		return DOMPurify.sanitize(markdownWithHtml.render(markdownSource), {
			FORBID_ATTR: ['style'],
			FORBID_TAGS: ['script', 'style'],
		});
	},
	renderMath(element: ParentNode): void {
		renderMathElements(element);
	},
	setAllowRawHtml(value: boolean): void {
		allowRawHtml = value;
	},
	setAllowRemoteImages(value: boolean): void {
		imageSettings.allowRemoteImages = value && remoteImagesAllowedByCsp;
	},
};
