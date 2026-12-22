# Crust: Pi Coding Agent Extension for VS Code

Crust is an extension for Visual Studio Code that acts as a true UI for the [Pi Coding Agent](https://pi.dev/).

The goal of Crust is to offer feature parity with existing similar extensions (like the [Claude Code extension](https://marketplace.visualstudio.com/items?itemName=anthropic.claude-code)).

![Screenshot](branding/screenshot.png)

## Features

- **Session browser** — view, resume, and delete (moved to the trash) your past Pi agent sessions from the Crust sidebar or the history picker; sessions open in a tab are protected from deletion
- **Parallel chats** — the `+` button opens a new chat tab with a fresh session, so a running session keeps working alongside it (`/new` still restarts the current tab)
- **IDE file/selection context** — optionally attach the current file or highlighted code as context to your prompt
- **Command autocomplete with `/`** — discover and insert slash commands
- **File autocomplete with `@`** — reference workspace files in your prompt without leaving the chat
- **Image attachments** — paste screenshots, drop image files (hold Shift when dropping onto the chat), or use the image button to attach PNG/JPEG/GIF/WebP images to a prompt; attached images are shown in the prompt bubble and restored with the session
- **Rich markdown rendering** — responses render with full markdown: headings, tables, code blocks, workspace images (capped in height, click to enlarge, hover button to open in an editor tab), KaTeX math (`$…$`, `$$…$$`, `\(…\)`, `\[…\]`), and more
- **Rich diff snippets** — code changes are shown as inline diffs so you can review edits at a glance
- **Fork from any prompt** — hover a prompt bubble and click the fork button to open a new chat tab that branches the session just before that prompt, with the prompt (and its images) pre-filled for editing
- **Change reversion when forking** — when forking from a prompt after which Crust tracked file changes, Crust offers to also revert those changes ("Fork and Revert Code" / "Fork Only"); an Undo banner restores the reverted code
- **Terminal view** — opt in to opening Pi's native TUI in a VS Code terminal editor tab with Crust-provided IDE context injection

### Planned Features

- **Session forking** — branch off from any point in a session to explore alternative directions
- **Session tree browsing** — visualize and navigate the full tree of forked sessions
- **Login/logout** — manage model provider credentials directly from the extension
- **Settings UI** — configure Pi through a dedicated settings panel
- **Chat import/JSONL export** — load sessions back into the extension or save them as JSONL
- **Session sharing** — generate a shareable link to a session for collaboration or review

## Requirements

Crust requires that Pi be installed and available in your `PATH`.

Follow Pi's documentation to get started: https://pi.dev/docs/latest/quickstart

## Settings

Crust contributes VS Code settings under **Extensions › Crust**:

- `crust.pi.commandPath` — command or absolute path used to start Pi. Defaults to `pi`.
- `crust.pi.defaultModel` — preferred model key selected on startup. Leave empty to use Pi's current model.
- `crust.chat.lockEditorGroupOnOpen` — lock the chat editor group after opening Crust. Defaults to `true`.
- `crust.chat.includeIdeContextByDefault` — enable current editor file/selection context for new prompts by default. Defaults to `false` for security/privacy so Crust does not send IDE context unless you explicitly enable it in the chat UI or settings.
- `crust.chat.useTerminalViewByDefault` — Use Terminal View by Default. When enabled, the Crust editor toolbar button opens a VS Code terminal editor running Pi's native TUI instead of the Crust webview. Defaults to `false`. `Crust: Open Chat` always opens the webview; use `Crust: Open Chat (Terminal)` for the terminal view from the command palette. In terminal mode, `crust.chat.includeIdeContextByDefault` controls whether Crust IDE context starts enabled; toggle it in the TUI with `/ide-context`. Terminal sessions are restored after VS Code reloads when `crust.session.restoreOnReload` is enabled.
- `crust.chat.showCost` — show the cumulative session cost (USD) in the usage status below the chat input. Defaults to `true`.
- `crust.session.restoreOnReload` — restore serialized Crust chat tabs to their previous Pi session after a VS Code window reload. Defaults to `true`.
- `crust.markdown.allowRawHtml` — allow sanitized raw HTML in rendered chat Markdown. Defaults to `false`.
- `crust.markdown.allowRemoteImages` — display remote `https:` images in chat Markdown (workspace images are always shown). Defaults to `false` because agent-chosen image URLs can leak data; reopen chat tabs after enabling.

## Limitations

- **`/export` supports HTML only** — Pi RPC exposes HTML session export, so Crust supports `/export` and `/export path.html`. Pi's TUI also supports JSONL export with `/export path.jsonl`, but JSONL export is not exposed by Pi RPC yet.
- **Change reversion is checkpoint-based** — Crust can reset tracked file changes for prompts submitted after checkpoint tracking was available. Older prompts without persisted checkpoints can still be forked, but no code revert is offered. The reset feature tracks Pi `write` and `edit` file-tool changes and warns when shell commands ran after the selected checkpoint because arbitrary shell-side mutations may not be fully reversible. Crust refuses to overwrite files whose current contents no longer match the last tracked post-change snapshot.
- **`/reload` is emulated** — Pi's TUI has a built-in `/reload` command for reloading keybindings, extensions, skills, prompts, and themes. Pi RPC mode does not currently expose that command directly, so Crust emulates it by restarting its `pi --mode rpc` child process, restoring the active session, and refreshing models and slash commands. This reloads Pi-side resources without reloading the VS Code extension host; changes to Crust's own extension code or VS Code contributions still require the normal VS Code extension reload workflow.

## Contributing

Feel free to submit issues or open pull requests with features and bug fixes on GitHub!

---

> *S. D. G.*