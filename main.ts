import {
	App,
	MarkdownPostProcessorContext,
	MarkdownRenderChild,
	MarkdownView,
	Plugin,
	PluginSettingTab,
	Setting,
	TFile,
} from "obsidian";
import { EditorView, ViewPlugin, ViewUpdate } from "@codemirror/view";
import { Extension } from "@codemirror/state";

interface CheckboxSortSettings {
	enableGlobalCheckboxSort: boolean;
	debugMode: boolean;
}

const DEFAULT_SETTINGS: CheckboxSortSettings = {
	enableGlobalCheckboxSort: true, // Default to enabled
	debugMode: false, // Default disabled
};

const LIST_ITEM = /^\s*[-*+]\s+/;
const CHECKBOX = /^(\s*[-*+]\s+\[)([ x])\]/;
const READING_CHECKBOX = "input.task-list-item-checkbox[data-line]";

interface ReadingSort {
	view: MarkdownView;
	text: string;
	lines: Set<number>;
}

function checkboxChangeHandlerExtension(
	onToggle: (editorView: EditorView, lineNumber: number) => void
): Extension {
	return ViewPlugin.define((view) => {
		return {
			update(update: ViewUpdate) {
				if (!update.docChanged) return;

				let toggledLine: number | null = null;

				update.changes.iterChanges((fromA, toA, fromB, _toB, _inserted) => {
					const fromLine = update.startState.doc.lineAt(fromA);

					// Skip changes that span multiple lines — the sort bulk-replaces
					// the whole block; a checkbox toggle always stays within one line.
					// +1 allows for the trailing newline character.
					if (toA > fromLine.to + 1) return;

					const oldLineText = fromLine.text;
					const newLine = update.state.doc.lineAt(fromB);
					const newLineText = newLine.text;

					const wasUnchecked = /^\s*[-*+]\s+\[ \]/.test(oldLineText);
					const wasChecked = /^\s*[-*+]\s+\[x\]/.test(oldLineText);
					const isNowChecked = /^\s*[-*+]\s+\[x\]/.test(newLineText);
					const isNowUnchecked = /^\s*[-*+]\s+\[ \]/.test(newLineText);

					if ((wasUnchecked && isNowChecked) || (wasChecked && isNowUnchecked)) {
						toggledLine = newLine.number - 1; // 0-based
					}
				});

				if (toggledLine !== null) {
					const lineNum = toggledLine;
					// Defer so we're outside CodeMirror's update cycle before dispatching
					// a transaction — calling view.dispatch from within update() is not allowed.
					setTimeout(() => {
						try {
							onToggle(view, lineNum);
						} catch (e) {
							console.error("Error executing onToggle callback:", e);
						}
					}, 0);
				}
			},
		};
	});
}

export default class ObsidianCheckboxSort extends Plugin {
	settings!: CheckboxSortSettings;
	private readingSorts?: WeakMap<TFile, ReadingSort>;

	debugLog(message: any, ...optionalParams: any[]) {
		if (this.settings.debugMode) {
			console.debug(message, ...optionalParams);
		}
	}

	async onload() {
		// Load settings
		await this.loadSettings();

		// Add the settings tab
		this.addSettingTab(new CheckboxSortSettingTab(this.app, this));

		// Register the editor extension (remains the same)
		const extension = checkboxChangeHandlerExtension(
			(editorView, lineNumber) => {
				// Editor extensions are registered per editor, so the EditorView
				// we receive is the exact editor whose document changed. Resolve
				// its owning MarkdownView for file context instead of guessing via
				// the workspace's active view, which can be a different pane by the
				// time the deferred sort runs.
				const view = this.getOwningMarkdownView(editorView);
				if (view && view.file) {
					this.sortCheckboxesAroundClick(view, lineNumber);
				} else {
					console.error(
						"CALLBACK: Could not get MarkdownView to process checkbox toggle."
					);
				}
			}
		);
		try {
			this.registerEditorExtension(extension);
			this.debugLog(
				"Checkbox Sort editor extension registered successfully."
			);
		} catch (e) {
			console.error(
				"Failed to register Checkbox Sort editor extension:",
				e
			);
		}
		this.registerReadingViewSorting();
	}

	async loadSettings() {
		this.settings = Object.assign(
			{},
			DEFAULT_SETTINGS,
			await this.loadData()
		);
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	getOwningMarkdownView(editorView: EditorView): MarkdownView | null {
		let found: MarkdownView | null = null;
		for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
			const view = leaf.view;
			if (
				found === null &&
				view instanceof MarkdownView &&
				// The Editor implementation wraps its CodeMirror EditorView as `cm`
				// (not part of the public typings).
				(view.editor as any).cm === editorView
			) {
				found = view;
			}
		}
		// Defensive fallback: keep the old behavior if the owning view cannot
		// be resolved (e.g. a future Obsidian version changes `editor.cm`).
		return found ?? this.app.workspace.getActiveViewOfType(MarkdownView);
	}

	private registerReadingViewSorting() {
		// Keep editor sorting available on older versions without atomic file edits.
		if (typeof this.app.vault.process !== "function") return;

		const pendingSorts = new WeakMap<TFile, ReadingSort>();
		this.readingSorts = pendingSorts;
		this.register(() => { this.readingSorts = undefined; });

		this.registerMarkdownPostProcessor((element, context) => {
			if (!element.querySelector(READING_CHECKBOX)) return;

			const child = new MarkdownRenderChild(element);
			child.registerDomEvent(element, "click", (event) => {
				this.queueReadingSort(event, context);
			}, true);
			context.addChild(child);
		});

		this.registerEvent(this.app.metadataCache.on("changed", (file, data) => {
			const pending = pendingSorts.get(file);
			if (!pending || pending.text !== data.replace(/\r\n/g, "\n")) return;

			const lines = data.split(/\r?\n/);
			// Sort child lists first if several clicks were saved together.
			const clickedLines = [...pending.lines].sort(
				(a, b) => this.getIndentationLevel(lines[b]) - this.getIndentationLevel(lines[a])
			);
			let changed = false;
			for (const line of clickedLines) {
				const block = this.getSortedBlock(file, (index) => lines[index], lines.length, line);
				if (!block) continue;

				for (let i = 0; i < block.lines.length; i++) {
					lines[block.start + i] = block.lines[i];
				}
				changed = true;
			}

			if (!changed) {
				pendingSorts.delete(file);
				return;
			}
			const lineEndings = data.match(/\r?\n/g) ?? [];
			const sorted = lines.map((line, i) => line + (lineEndings[i] ?? "")).join("");
			void this.app.vault.process(file, (current) => {
				if (this.readingSorts !== pendingSorts || pendingSorts.get(file) !== pending) return current;
				pendingSorts.delete(file);

				// Only reorder the version Obsidian just saved. A newer edit wins.
				if (current !== data) return current;
				const { view } = pending;
				if (view.file === file && view.getViewData().replace(/\r\n/g, "\n") !== pending.text) {
					return current;
				}
				return sorted;
			}).catch((error) => {
				if (pendingSorts.get(file) === pending) pendingSorts.delete(file);
				console.error("Checkbox Sort could not update the note in Reading view:", error);
			});
		}));
	}

	private queueReadingSort(event: MouseEvent, context: MarkdownPostProcessorContext) {
		const pendingSorts = this.readingSorts;
		const checkbox = event.target as HTMLElement | null;
		if (!pendingSorts || event.defaultPrevented || event.button !== 0 ||
			!checkbox?.matches?.(READING_CHECKBOX)) return;

		const readingContainer = checkbox.closest(".markdown-reading-view");
		if (!readingContainer) return;

		// Match the clicked pane, including when the note is open in another pane.
		// Using the note's own preview excludes embedded and generated checkboxes.
		const view = this.app.workspace.getLeavesOfType("markdown").find(({ view }) =>
			view instanceof MarkdownView && view.previewMode.containerEl === readingContainer
		)?.view;
		if (!(view instanceof MarkdownView) || view.getMode() !== "preview") return;
		const file = view.file;
		if (!file || file.path !== context.sourcePath) return;

		const section = context.getSectionInfo(checkbox);
		const lineAttribute = checkbox.getAttribute("data-line");
		if (!section || !lineAttribute || !/^\d+$/.test(lineAttribute)) return;

		const line = section.lineStart + Number(lineAttribute);
		if (line > section.lineEnd) return;
		const before = view.getViewData().replace(/\r\n/g, "\n");
		const lines = before.split("\n");
		const sourceLine = lines[line];
		const renderedLine = section.text.split(/\r?\n/)[line];
		const task = sourceLine?.match(CHECKBOX);
		// A stale rendered section must not target a different task after an edit.
		if (!task || !renderedLine ||
			sourceLine.replace(CHECKBOX, "$1 ]") !== renderedLine.replace(CHECKBOX, "$1 ]")) return;

		// Observe the native click. Obsidian still toggles the box and saves the note.
		const mark = task[1].length;
		lines[line] = sourceLine.slice(0, mark) + (task[2] === " " ? "x" : " ") + sourceLine.slice(mark + 1);
		const previous = pendingSorts.get(file);
		const pending = {
			view,
			text: lines.join("\n"),
			lines: new Set(previous?.text === before ? previous.lines : []),
		};
		pending.lines.add(line);
		pendingSorts.set(file, pending);
		setTimeout(() => {
			if (pendingSorts.get(file) === pending && view.file === file &&
				view.getViewData().replace(/\r\n/g, "\n") !== pending.text) {
				pendingSorts.delete(file);
			}
		}, 0);
	}

	private sortCheckboxesAroundClick(view: MarkdownView, line: number) {
		const editor = view.editor;
		const getLine = (index: number) => editor.getLine(index);
		const block = this.getSortedBlock(view.file, getLine, editor.lineCount(), line);
		if (!block) return;

		const { left, top } = editor.getScrollInfo();
		editor.transaction({
			changes: [{
				from: { line: block.start, ch: 0 },
				to: { line: block.end, ch: getLine(block.end).length },
				text: block.lines.join("\n"),
			}],
		});
		editor.scrollTo(left, top);
		// The editor can reset its scroll again during the next layout pass.
		requestAnimationFrame(() => editor.scrollTo(left, top));
	}

	private getSortedBlock(
		file: TFile | null,
		getLine: (index: number) => string,
		lineCount: number,
		clickedLine: number
	) {
		if (clickedLine < 0 || clickedLine >= lineCount || !CHECKBOX.test(getLine(clickedLine))) return;

		const frontmatter = file && this.app.metadataCache.getFileCache(file)?.frontmatter;
		const fileSetting = frontmatter?.["checkbox-sort"];
		let enabled = typeof fileSetting === "boolean" ? fileSetting : this.settings.enableGlobalCheckboxSort;

		// The nearest list marker overrides both the note and global setting.
		for (let i = clickedLine - 1; i >= 0; i--) {
			const line = getLine(i);
			if (line.includes("%%checkbox-sort: true%%")) {
				enabled = true;
				break;
			}
			if (line.includes("%%checkbox-sort: false%%")) {
				enabled = false;
				break;
			}
			if (!LIST_ITEM.test(line)) break;
		}
		if (!enabled) return;

		const indent = this.getIndentationLevel(getLine(clickedLine));
		let start = clickedLine;
		for (let i = clickedLine - 1; i >= 0; i--) {
			const line = getLine(i);
			const lineIndent = this.getIndentationLevel(line);
			if (!LIST_ITEM.test(line) || lineIndent < indent) break;
			if (lineIndent === indent) start = i;
		}

		let end = clickedLine;
		while (end + 1 < lineCount) {
			const next = getLine(end + 1);
			if (!LIST_ITEM.test(next) || this.getIndentationLevel(next) < indent) break;
			end++;
		}

		// Append each peer's descendants to the same group as their parent.
		const unchecked: string[] = [];
		const checked: string[] = [];
		let group = unchecked;
		for (let i = start; i <= end; i++) {
			const line = getLine(i);
			if (this.getIndentationLevel(line) === indent) {
				group = CHECKBOX.exec(line)?.[2] === "x" ? checked : unchecked;
			}
			group.push(line);
		}
		const lines = unchecked.concat(checked);
		if (lines.every((line, i) => line === getLine(start + i))) return;
		this.debugLog("Reordering checklist from line", start, "to", end);
		return { start, end, lines };
	}

	private getIndentationLevel(line: string): number {
		return line.match(/^\s*/)?.[0].length ?? 0;
	}
}

class CheckboxSortSettingTab extends PluginSettingTab {
	plugin: ObsidianCheckboxSort;

	constructor(app: App, plugin: ObsidianCheckboxSort) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;

		containerEl.empty();

		new Setting(containerEl)
			.setName("Enable checkbox sorting globally")
			.setDesc(
				"If enabled, clicking checkboxes will sort them within their peer group (unticked first, then ticked). This can be overridden by file frontmatter or list markers later."
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.enableGlobalCheckboxSort)
					.onChange(async (value) => {
						this.plugin.debugLog(
							"Global sort setting changed:",
							value
						);
						this.plugin.settings.enableGlobalCheckboxSort = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Enable debug mode")
			.setDesc("Show detailed debugging information in console")
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.debugMode)
					.onChange(async (value) => {
						this.plugin.settings.debugMode = value;
						await this.plugin.saveSettings();
					})
			);
	}
}
