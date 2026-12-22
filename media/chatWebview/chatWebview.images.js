// Prompt image attachments: paste, drag-and-drop, file picker, pending thumbnails, and image rendering in user messages.

function createImageDataUrl(image) {
	if (!image || typeof image !== "object" || typeof image.data !== "string" || !PROMPT_IMAGE_MIME_TYPES.includes(image.mimeType)) {
		return "";
	}
	return /^[A-Za-z0-9+/]+={0,2}$/.test(image.data) ? "data:" + image.mimeType + ";base64," + image.data : "";
}

function getPendingPromptImages() {
	return pendingPromptImages.map((image) => ({ data: image.data, mimeType: image.mimeType, name: image.name }));
}

function hasPendingPromptImages() {
	return pendingPromptImages.length > 0;
}

function clearPendingPromptImages() {
	pendingPromptImages = [];
	renderPendingPromptImages();
}

function addPendingPromptImages(images) {
	let added = 0;
	for (const image of Array.isArray(images) ? images : []) {
		if (pendingPromptImages.length >= MAX_PROMPT_IMAGES) {
			setStatus("Only " + MAX_PROMPT_IMAGES + " images can be attached to a prompt.", true);
			break;
		}
		if (!createImageDataUrl(image)) {
			continue;
		}
		pendingPromptImages.push({ data: image.data, mimeType: image.mimeType, name: typeof image.name === "string" ? image.name : "" });
		added += 1;
	}
	if (added) {
		logWebview("Attached prompt images", { added, total: pendingPromptImages.length });
		renderPendingPromptImages();
		focusPrompt();
	}
}

function renderPendingPromptImages() {
	promptImages.textContent = "";
	promptImages.classList.toggle("hidden", pendingPromptImages.length === 0);
	pendingPromptImages.forEach((image, index) => {
		const item = document.createElement("div");
		item.className = "prompt-image";
		const img = document.createElement("img");
		img.src = createImageDataUrl(image);
		img.alt = image.name || "Attached image " + (index + 1);
		img.title = image.name || "Attached image";
		const remove = document.createElement("button");
		remove.type = "button";
		remove.className = "prompt-image-remove";
		remove.textContent = "×";
		remove.title = "Remove image";
		remove.setAttribute("aria-label", "Remove " + img.alt);
		remove.addEventListener("click", () => {
			pendingPromptImages.splice(index, 1);
			renderPendingPromptImages();
			updateSubmitButton();
			focusPrompt();
		});
		item.append(img, remove);
		promptImages.append(item);
	});
	updateSubmitButton();
}

async function readImageFiles(files) {
	const images = [];
	for (const file of files) {
		if (!PROMPT_IMAGE_MIME_TYPES.includes(file.type)) {
			setStatus("Unsupported image type: " + (file.type || file.name || "unknown") + ". Use PNG, JPEG, GIF, or WebP.", true);
			continue;
		}
		if (file.size > MAX_PROMPT_IMAGE_BYTES) {
			setStatus((file.name || "Image") + " is larger than " + MAX_PROMPT_IMAGE_BYTES / 1024 / 1024 + " MB.", true);
			continue;
		}
		try {
			const dataUrl = await readFileAsDataUrl(file);
			const separator = dataUrl.indexOf(",");
			images.push({ data: dataUrl.slice(separator + 1), mimeType: file.type, name: file.name || "" });
		} catch (error) {
			logWebview("Failed to read image", { error: String(error) }, "warn");
		}
	}
	return images;
}

function readFileAsDataUrl(file) {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(String(reader.result ?? ""));
		reader.onerror = () => reject(reader.error);
		reader.readAsDataURL(file);
	});
}

function getImageFiles(dataTransfer) {
	if (!dataTransfer) {
		return [];
	}
	const files = [];
	for (const item of Array.from(dataTransfer.items ?? [])) {
		if (item.kind === "file" && item.type.startsWith("image/")) {
			const file = item.getAsFile();
			if (file) {
				files.push(file);
			}
		}
	}
	if (!files.length) {
		for (const file of Array.from(dataTransfer.files ?? [])) {
			if (file.type.startsWith("image/")) {
				files.push(file);
			}
		}
	}
	return files;
}

function getDroppedUris(dataTransfer) {
	const uriList = dataTransfer?.getData("text/uri-list") || dataTransfer?.getData("application/vnd.code.uri-list") || "";
	return uriList
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line && !line.startsWith("#") && /^file:/i.test(line));
}

function isPromptImageDrag(event) {
	const types = Array.from(event.dataTransfer?.types ?? []);
	return types.includes("Files") || types.includes("text/uri-list") || types.includes("application/vnd.code.uri-list");
}

prompt.addEventListener("paste", (event) => {
	const files = getImageFiles(event.clipboardData);
	if (!files.length) {
		return;
	}
	if (!event.clipboardData?.getData("text/plain")) {
		event.preventDefault();
	}
	void readImageFiles(files).then(addPendingPromptImages);
});

form.addEventListener("dragover", (event) => {
	if (!isPromptImageDrag(event)) {
		return;
	}
	event.preventDefault();
	if (event.dataTransfer) {
		event.dataTransfer.dropEffect = "copy";
	}
	form.classList.add("image-drag-over");
});

form.addEventListener("dragleave", (event) => {
	if (!event.relatedTarget || !form.contains(event.relatedTarget)) {
		form.classList.remove("image-drag-over");
	}
});

form.addEventListener("drop", (event) => {
	form.classList.remove("image-drag-over");
	const files = getImageFiles(event.dataTransfer);
	const uris = files.length ? [] : getDroppedUris(event.dataTransfer);
	if (!files.length && !uris.length) {
		return;
	}
	event.preventDefault();
	if (files.length) {
		void readImageFiles(files).then(addPendingPromptImages);
	} else {
		// Files dragged from the VS Code explorer arrive as URIs; the extension reads them.
		vscode.postMessage({ type: "attachImageUris", uris });
	}
});

attachImage.addEventListener("click", () => {
	vscode.postMessage({ type: "pickImages" });
});

function renderMessageImages(element, images) {
	const validImages = (Array.isArray(images) ? images : []).map(createImageDataUrl).filter(Boolean);
	if (!validImages.length) {
		return;
	}
	const container = document.createElement("div");
	container.className = "message-images";
	validImages.forEach((src, index) => {
		const img = document.createElement("img");
		img.src = src;
		img.alt = "Attached image " + (index + 1);
		container.append(createImageFrame(img, src));
	});
	element.append(container);
}

function enhanceMarkdownImages(element) {
	for (const img of Array.from(element.querySelectorAll("img"))) {
		if (img.closest(".image-frame") || !img.getAttribute("src")) {
			continue;
		}
		const frame = createImageFrame(null, img.dataset.originalSrc || img.getAttribute("src"));
		img.replaceWith(frame);
		frame.prepend(img);
		setupExpandableImage(img);
	}
}

/** Wraps an image with click-to-enlarge behavior and a hover button that opens it in an editor tab. */
function createImageFrame(img, openSource) {
	const frame = document.createElement("span");
	frame.className = "image-frame";
	if (img) {
		frame.append(img);
		setupExpandableImage(img);
	}
	if (openSource) {
		const button = document.createElement("button");
		button.type = "button";
		button.className = "image-open-button";
		button.title = "Open image in a new tab";
		button.setAttribute("aria-label", "Open image in a new tab");
		button.append(createOpenInTabIcon());
		button.addEventListener("click", (event) => {
			event.preventDefault();
			event.stopPropagation();
			vscode.postMessage({ type: "openImage", source: openSource });
		});
		frame.append(button);
	}
	return frame;
}

function setupExpandableImage(img) {
	img.classList.add("expandable-image");
	img.title = img.title || "Click to enlarge";
	img.addEventListener("click", () => {
		const expanded = img.classList.toggle("expanded");
		img.title = expanded ? "Click to shrink" : "Click to enlarge";
		finishContentUpdate();
	});
}

function createOpenInTabIcon() {
	const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
	svg.setAttribute("aria-hidden", "true");
	svg.setAttribute("width", "14");
	svg.setAttribute("height", "14");
	svg.setAttribute("viewBox", "0 0 16 16");
	svg.setAttribute("fill", "none");
	const box = document.createElementNS("http://www.w3.org/2000/svg", "path");
	box.setAttribute("d", "M7 3.5H4A1.5 1.5 0 0 0 2.5 5v7A1.5 1.5 0 0 0 4 13.5h7a1.5 1.5 0 0 0 1.5-1.5V9");
	const arrow = document.createElementNS("http://www.w3.org/2000/svg", "path");
	arrow.setAttribute("d", "M9.5 2.5h4v4M13.5 2.5L7.5 8.5");
	for (const path of [box, arrow]) {
		path.setAttribute("stroke", "currentColor");
		path.setAttribute("stroke-width", "1.4");
		path.setAttribute("stroke-linecap", "round");
		path.setAttribute("stroke-linejoin", "round");
		svg.append(path);
	}
	return svg;
}
