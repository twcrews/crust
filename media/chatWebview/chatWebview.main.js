window.addEventListener("error", (event) => {
	postWebviewLog("Webview error", {
		message: event.message,
		filename: event.filename,
		lineno: event.lineno,
		colno: event.colno,
	}, "error");
});

window.addEventListener("unhandledrejection", (event) => {
	postWebviewLog("Webview unhandled rejection", { reason: String(event.reason) }, "error");
});

logWebview("Chat webview loaded");
setRandomEmptyStateFlavorText();

function focusPrompt() {
	prompt.focus();
}

function focusPromptSoon() {
	window.setTimeout(focusPrompt, 0);
	window.setTimeout(focusPrompt, 50);
}

form.addEventListener("submit", (event) => {
	event.preventDefault();
	const text = prompt.value;
	const images = getPendingPromptImages();
	if (!text.trim() && images.length === 0) {
		return;
	}
	if (text.trim()) {
		recordPromptHistory(text);
	}
	if (!piProcessing && images.length === 0 && runSlashCommand(text)) {
		return;
	}
	prompt.value = "";
	clearPendingPromptImages();
	autoResizePrompt();
	updateSlashAutocomplete();
	updateSubmitButton();
	setFollowChatEnabled(true);
	scrollToBottom(true);
	if (piProcessing) {
		logWebview("Steering prompt", { length: text.trim().length, images: images.length });
		vscode.postMessage({ type: "steer", text, images });
		return;
	}
	setProcessing(true);
	logWebview("Submitting prompt", { length: text.trim().length, images: images.length, includeIdeContext: ideContextEnabled && !ideContext.classList.contains("hidden") });
	vscode.postMessage({ type: "submit", text, images, includeIdeContext: ideContextEnabled && !ideContext.classList.contains("hidden") });
});

submit.addEventListener("click", (event) => {
	if (!piProcessing || prompt.value.trim() || hasPendingPromptImages()) {
		return;
	}
	event.preventDefault();
	requestCancelCurrentTask("button");
});

document.addEventListener("keydown", (event) => {
	if (event.key.toLowerCase() !== "c" || !event.ctrlKey || event.shiftKey || event.altKey || event.metaKey || !piProcessing || hasCopyableSelection()) {
		return;
	}
	event.preventDefault();
	requestCancelCurrentTask("keyboard");
});

function requestCancelCurrentTask(source) {
	logWebview("Cancelling prompt", { source });
	vscode.postMessage({ type: "cancel" });
}

function setResetRestoreState(checkpointId, message) {
	resetRestoreCheckpointId = checkpointId || "";
	resetRestoreMessage.textContent = message || "Changes reverted.";
	const visible = Boolean(resetRestoreCheckpointId);
	resetRestoreBanner.classList.toggle("hidden", !visible);
	messages.classList.toggle("has-reset-restore-banner", visible);
}

resetRestoreButton.addEventListener("click", () => {
	if (!resetRestoreCheckpointId) {
		return;
	}
	const checkpointId = resetRestoreCheckpointId;
	setResetRestoreState("", "");
	vscode.postMessage({ type: "requestResetToCheckpoint", checkpointId, skipConfirmation: true });
});

resetRestoreDismiss.addEventListener("click", () => {
	setResetRestoreState("", "");
});

function updateModalConfirmState() {
	modalConfirm.disabled = !modalSelect.hidden && !modalSelect.value;
}

function showModal(message) {
	activeModalRequestId = message.requestId;
	previousModalFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
	modalTitle.textContent = message.title;
	modalDetail.textContent = message.detail || "";
	modalSelect.textContent = "";
	const options = Array.isArray(message.options) ? message.options : [];
	modalSelect.hidden = options.length === 0;
	if (options.length) {
		const placeholder = document.createElement("option");
		placeholder.value = "";
		placeholder.textContent = "Select a prompt...";
		placeholder.disabled = true;
		placeholder.selected = true;
		modalSelect.append(placeholder);
	}
	for (const option of options) {
		const element = document.createElement("option");
		element.value = typeof option.value === "string" ? option.value : "";
		element.textContent = typeof option.label === "string" ? option.label : element.value;
		if (typeof option.description === "string" && option.description) {
			element.title = option.description;
		}
		modalSelect.append(element);
	}
	if (typeof message.selectedValue === "string") {
		modalSelect.value = message.selectedValue;
	}
	modalConfirm.textContent = message.confirmLabel || "OK";
	modalCancel.textContent = message.cancelLabel || "Cancel";
	modalCancel.hidden = !message.cancelLabel;
	modalAlternate.textContent = message.alternateLabel || "";
	modalAlternate.hidden = !message.alternateLabel;
	modalIcon.className = `modal-icon ${message.severity === "warning" || message.severity === "error" ? message.severity : ""}`.trim();
	updateModalConfirmState();
	modalBackdrop.classList.remove("hidden");
	(options.length ? modalSelect : (modalCancel.hidden ? modalConfirm : modalCancel)).focus();
}

function respondToModal(action) {
	if (!activeModalRequestId) {
		return;
	}
	const requestId = activeModalRequestId;
	activeModalRequestId = 0;
	modalBackdrop.classList.add("hidden");
	if (modalSelect.hidden) {
		vscode.postMessage({ type: "resetDialogResponse", requestId, action });
	} else {
		vscode.postMessage({ type: "resetDialogResponse", requestId, action, selectedValue: modalSelect.value });
	}
	if (previousModalFocus && document.contains(previousModalFocus) && !previousModalFocus.classList.contains("fork-prompt-button")) {
		previousModalFocus.focus();
	} else if (previousModalFocus) {
		previousModalFocus.blur();
	}
	previousModalFocus = null;
}

function hasCopyableSelection() {
	if (document.activeElement === prompt && prompt.selectionStart !== prompt.selectionEnd) {
		return true;
	}
	const selection = window.getSelection();
	return Boolean(selection && !selection.isCollapsed && selection.toString());
}

function setProcessing(isProcessing) {
	piProcessing = Boolean(isProcessing);
	prompt.placeholder = piProcessing ? "Steer Pi's current task..." : "Ask Pi...";
	updateSubmitButton();
}

function setPromptDraft(text, images) {
	prompt.value = text;
	clearPendingPromptImages();
	addPendingPromptImages(images);
	autoResizePrompt();
	updateSlashAutocomplete();
	updateSubmitButton();
	focusPromptSoon();
	window.setTimeout(() => prompt.setSelectionRange(prompt.value.length, prompt.value.length), 0);
}

function updateSubmitButton() {
	const isStop = piProcessing && !prompt.value.trim() && !hasPendingPromptImages();
	submit.classList.toggle("stop", isStop);
	submit.setAttribute("aria-label", isStop ? "Stop Pi" : "Submit prompt");
	submit.title = isStop ? "Stop Pi" : "Submit prompt";
}

prompt.addEventListener("input", () => {
	if (!restoringPromptHistory) {
		promptHistoryCursor = promptHistory.length;
		promptHistoryDraft = "";
	}
	autoResizePrompt();
	updateSlashAutocomplete();
	updateSubmitButton();
});
prompt.addEventListener("focus", updateSlashAutocomplete);
prompt.addEventListener("blur", () => {
	window.setTimeout(hideSlashAutocomplete, 100);
});

function recordPromptHistory(text) {
	const entry = text.trim();
	if (!entry || promptHistory[promptHistory.length - 1] === entry) {
		promptHistoryCursor = promptHistory.length;
		return;
	}
	promptHistory.push(entry);
	if (promptHistory.length > 100) {
		promptHistory = promptHistory.slice(-100);
	}
	promptHistoryCursor = promptHistory.length;
	promptHistoryDraft = "";
	updatePersistedWebviewState({ promptHistory });
}

function handlePromptHistoryKeydown(event) {
	if ((event.key !== "ArrowUp" && event.key !== "ArrowDown") || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) {
		return false;
	}
	if (event.key === "ArrowUp") {
		if (!isCursorBeforePromptText() || promptHistory.length === 0) {
			return false;
		}
		if (promptHistoryCursor === promptHistory.length) {
			promptHistoryDraft = prompt.value;
		}
		if (promptHistoryCursor <= 0) {
			return false;
		}
		setPromptFromHistory(promptHistoryCursor - 1);
		event.preventDefault();
		return true;
	}
	if (!isCursorAfterPromptText() || promptHistoryCursor >= promptHistory.length) {
		return false;
	}
	event.preventDefault();
	if (promptHistoryCursor === promptHistory.length - 1) {
		setPromptValueFromHistory(promptHistoryDraft);
		promptHistoryCursor = promptHistory.length;
		promptHistoryDraft = "";
		return true;
	}
	setPromptFromHistory(promptHistoryCursor + 1);
	return true;
}

function isCursorBeforePromptText() {
	return prompt.selectionStart === 0 && prompt.selectionEnd === 0;
}

function isCursorAfterPromptText() {
	return prompt.selectionStart === prompt.value.length && prompt.selectionEnd === prompt.value.length;
}

function setPromptFromHistory(index) {
	promptHistoryCursor = index;
	setPromptValueFromHistory(promptHistory[index] ?? "");
}

function setPromptValueFromHistory(value) {
	restoringPromptHistory = true;
	prompt.value = value;
	prompt.setSelectionRange(prompt.value.length, prompt.value.length);
	autoResizePrompt();
	updateSlashAutocomplete();
	updateSubmitButton();
	restoringPromptHistory = false;
}

ideContext.addEventListener("click", toggleIdeContext);

prompt.addEventListener("keydown", (event) => {
	if (handleSlashAutocompleteKeydown(event)) {
		return;
	}
	if (handlePromptHistoryKeydown(event)) {
		return;
	}
	if (event.key === "Enter" && !event.shiftKey) {
		event.preventDefault();
		form.requestSubmit();
	}
});

model.addEventListener("change", () => {
	vscode.postMessage({ type: "selectModel", modelKey: model.value });
});

history.addEventListener("click", () => {
	vscode.postMessage({ type: "showHistory" });
});

newChat.addEventListener("click", () => {
	vscode.postMessage({ type: "newChat" });
});

modalSelect.addEventListener("change", updateModalConfirmState);
modalConfirm.addEventListener("click", () => respondToModal("confirm"));
modalCancel.addEventListener("click", () => respondToModal("cancel"));
modalAlternate.addEventListener("click", () => respondToModal("alternate"));
modalBackdrop.addEventListener("click", (event) => {
	if (event.target === modalBackdrop && !modalCancel.hidden) {
		respondToModal("cancel");
	}
});
document.addEventListener("keydown", (event) => {
	if (modalBackdrop.classList.contains("hidden") || event.key !== "Escape") {
		return;
	}
	event.preventDefault();
	respondToModal(modalCancel.hidden ? "confirm" : "cancel");
});

jumpTop.addEventListener("click", () => {
	scrollMessagesTo(0, true);
});

jumpPreviousUser.addEventListener("click", () => {
	jumpToUserPrompt("previous");
});

jumpNextUser.addEventListener("click", () => {
	jumpToUserPrompt("next");
});

followChat.addEventListener("click", () => {
	const nextEnabled = !followChatEnabled;
	setFollowChatEnabled(nextEnabled);
	if (nextEnabled) {
		scrollToBottom(true);
	}
});

messages.addEventListener("scroll", handleMessagesScroll);
messages.addEventListener("wheel", (event) => {
	if (event.deltaY < 0) {
		handleManualScrollUp();
	}
});
messages.addEventListener("touchstart", (event) => {
	lastTouchClientY = event.touches[0]?.clientY ?? null;
});
messages.addEventListener("touchmove", (event) => {
	const currentTouchClientY = event.touches[0]?.clientY ?? null;
	if (currentTouchClientY !== null && lastTouchClientY !== null && currentTouchClientY > lastTouchClientY) {
		handleManualScrollUp();
	}
	lastTouchClientY = currentTouchClientY;
});
messages.addEventListener("touchend", () => {
	lastTouchClientY = null;
});
setFollowChatEnabled(true);
updateEmptyState();
updateConversationNavButtons();
focusPromptSoon();

function parseExtensionMessage(value) {
	if (!value || typeof value !== "object" || typeof value.type !== "string") {
		return null;
	}
	const arrayValue = (candidate) => Array.isArray(candidate) ? candidate : [];
	const stringValue = (candidate, fallback = "") => typeof candidate === "string" ? candidate : fallback;
	const idMessage = () => typeof value.id === "string" ? value : null;

	switch (value.type) {
		case "models":
			return { type: "models", models: arrayValue(value.models), selected: stringValue(value.selected, undefined) };
		case "slashCommands":
			return { type: "slashCommands", commands: arrayValue(value.commands) };
		case "focusModel":
		case "focusPrompt":
		case "clearMessages":
			return { type: value.type };
		case "markdownSettings":
			return { type: "markdownSettings", allowRawHtml: value.allowRawHtml === true, allowRemoteImages: value.allowRemoteImages === true };
		case "chatSettings":
			return { type: "chatSettings", includeIdeContextByDefault: value.includeIdeContextByDefault === true };
		case "resetDialog":
			return typeof value.requestId === "number" && typeof value.title === "string"
				? { type: "resetDialog", requestId: value.requestId, title: value.title, detail: stringValue(value.detail), confirmLabel: stringValue(value.confirmLabel, "OK"), cancelLabel: stringValue(value.cancelLabel, undefined), severity: stringValue(value.severity, "info"), alternateLabel: stringValue(value.alternateLabel, undefined), options: arrayValue(value.options), selectedValue: stringValue(value.selectedValue, undefined) }
				: null;
		case "resetRestoreState":
			return { type: "resetRestoreState", checkpointId: stringValue(value.checkpointId), message: stringValue(value.message) };
		case "pathAutocomplete":
			return typeof value.requestId === "number" ? { type: "pathAutocomplete", requestId: value.requestId, suggestions: arrayValue(value.suggestions) } : null;
		case "projectFiles":
			return { type: "projectFiles", files: arrayValue(value.files), roots: arrayValue(value.roots) };
		case "fileReferencesValidated":
			return typeof value.requestId === "number" ? { type: "fileReferencesValidated", requestId: value.requestId, references: arrayValue(value.references), missing: arrayValue(value.missing) } : null;
		case "status":
		case "error":
			return { type: value.type, message: stringValue(value.message) };
		case "processing":
			return { type: "processing", processing: value.processing === true };
		case "sessionLoading":
			return { type: "sessionLoading", loading: value.loading === true };
		case "sessionTitle":
			return { type: "sessionTitle", title: stringValue(value.title, "New Chat") };
		case "sessionPath":
			return { type: "sessionPath", sessionPath: stringValue(value.sessionPath, undefined) };
		case "ideContext":
			return { type: "ideContext", label: stringValue(value.label) };
		case "addMessage":
			return typeof value.id === "string" && (value.role === "user" || value.role === "assistant") ? value : null;
		case "addPromptImages":
			return { type: "addPromptImages", images: arrayValue(value.images) };
		case "setPrompt":
			return { type: "setPrompt", text: stringValue(value.text), images: arrayValue(value.images) };
		case "appendMessage":
		case "appendThinking":
			return typeof value.id === "string" ? { type: value.type, id: value.id, text: stringValue(value.text), error: value.error === true } : null;
		case "removeMessage":
		case "addThinking":
			return idMessage();
		case "upsertTool":
			return typeof value.id === "string" && typeof value.toolName === "string" ? value : null;
		default:
			return null;
	}
}

window.addEventListener("message", (event) => {
	const message = parseExtensionMessage(event.data);
	if (!message) {
		logWebview("Ignored invalid extension message", getMessageLogDetails(event.data), "warn");
		return;
	}
	logWebview("Received extension message", getMessageLogDetails(message));
	switch (message.type) {
		case "models":
			setModels(message.models, message.selected);
			break;
		case "slashCommands":
			setSlashCommands(message.commands);
			break;
		case "markdownSettings":
			setMarkdownSettings({ allowRawHtml: message.allowRawHtml === true, allowRemoteImages: message.allowRemoteImages === true });
			break;
		case "chatSettings":
			setChatSettings({ includeIdeContextByDefault: message.includeIdeContextByDefault === true });
			break;
		case "resetDialog":
			showModal(message);
			break;
		case "resetRestoreState":
			setResetRestoreState(message.checkpointId, message.message);
			break;
		case "focusModel":
			model.focus();
			break;
		case "focusPrompt":
			focusPromptSoon();
			break;
		case "pathAutocomplete":
			setPathSuggestions(message.requestId, message.suggestions);
			break;
		case "projectFiles":
			setProjectFiles(message.files, message.roots);
			break;
		case "fileReferencesValidated":
			setValidatedFileReferences(message.references, message.missing);
			break;
		case "status":
			setStatus(message.message, false);
			break;
		case "processing":
			setProcessing(message.processing);
			break;
		case "sessionLoading":
			setSessionLoading(message.loading);
			break;
		case "sessionTitle":
			setSessionTitle(message.title);
			break;
		case "sessionPath":
			updatePersistedWebviewState({ sessionPath: message.sessionPath || undefined });
			break;
		case "error":
			setStatus(message.message, true);
			break;
		case "ideContext":
			setIdeContext(message.label);
			break;
		case "clearMessages":
			messagesContent.textContent = "";
			currentTurn = null;
			setResetRestoreState("", "");
			setRandomEmptyStateFlavorText();
			updateEmptyState();
			break;
		case "addMessage":
			if (message.role === "user") {
				recordPromptHistory(message.text ?? "");
			}
			addMessage(message.id, message.role, message.text ?? "", message.loading ?? false, message.ideContextLabel ?? "", message.slashCommandLabel ?? "", message.secondary === true, message.error === true, message.compaction === true, message.checkpointId ?? "", Array.isArray(message.images) ? message.images : []);
			break;
		case "addPromptImages":
			addPendingPromptImages(message.images);
			break;
		case "setPrompt":
			setPromptDraft(message.text, message.images);
			break;
		case "appendMessage":
			appendMessage(message.id, message.text, message.error === true);
			break;
		case "removeMessage":
			removeMessage(message.id);
			break;
		case "upsertTool":
			upsertTool(message);
			break;
		case "addThinking":
			addThinking(message.id);
			break;
		case "appendThinking":
			appendThinking(message.id, message.text);
			break;
	}
});
