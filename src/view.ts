import { ButtonComponent, debounce, ItemView, Keymap, Menu, setIcon, Setting, setTooltip, TFile, ViewStateResult, WorkspaceLeaf } from "obsidian";
import { noteBasename } from "./deletions";
import { FM_PAGE, FM_REFERENCE, FM_SPACE, FM_SYNTAX, FM_TITLE, FM_URL, folderForNote, pageDisplayName } from "./location";
import type XWikiPublisherPlugin from "./main";
import type { IncomingChange, NoteChange } from "./main";
import type { CheckScope } from "./settings";

export const VIEW_TYPE_XWIKI = "xwiki-publisher-panel";

type PanelTab = "actions" | "changes";

/** A row of a list of the source control tab: a note, or a deleted one. */
interface Item {
	path: string;
	file: TFile | null;
}

/** A vault folder in the folder view of the source control tab, with the listed notes below it. */
interface ChangeFolder<T extends Item> {
	name: string;
	path: string;
	folders: Map<string, ChangeFolder<T>>;
	changes: T[];
	/** The folder's own folder note, when it is listed: shown on the folder's row, not as a note below it. */
	note?: T;
}

/**
 * One list of the source control tab, shown as a tree: the notes to publish (outgoing) or the notes to pull
 * (incoming). Each has its own selection and its own collapsed rows.
 */
interface Section<T extends Item> {
	/** Prefix of the keys of its collapsed rows. */
	key: string;
	selected: Set<string>;
	/** Whether the item can be selected: a page that is gone has nothing to pull. */
	selectable(item: T): boolean;
	/** The status letter of the item, and its buttons, at the end of its row. */
	mark(row: HTMLElement, item: T): void;
	tooltip(item: T): string;
	/** The name of the item is struck through. */
	struck(item: T): boolean;
	/** Compares the item with its page, older version on the left. */
	compare(item: T): void;
	/** Undoes the change of the item, if the list allows it. */
	revert?: (item: T) => void;
}

const STATUS_LETTER: Record<NoteChange["status"], string> = { added: "A", modified: "M", deleted: "D" };
const STATUS_TOOLTIP: Record<NoteChange["status"], string> = {
	added: "Added: not published to XWiki yet",
	modified: "Modified since the last publish or pull",
	deleted: "Deleted: publishing deletes its XWiki page",
};

const INCOMING_LETTER: Record<IncomingChange["state"]["status"], string> = { updated: "U", conflict: "C", missing: "R", new: "A" };

const CHECK_SCOPES: { value: CheckScope; label: string }[] = [
	{ value: "notes", label: "Synced notes" },
	{ value: "space", label: "Whole space" },
];

function incomingTooltip(change: IncomingChange): string {
	const state = change.state;
	const versions = `version ${change.version} → ${change.remoteVersion ?? "?"}`;
	if (state.status === "missing") {
		return "Removed: the page is no longer on XWiki. Pulling looks it up again and, when it is still gone, moves the note to the trash, unless the note was edited in the vault.";
	}
	if (state.status === "new") {
		return change.file
			? `On XWiki (version ${change.remoteVersion ?? "?"}), and the note at this path was never synced with it: pulling compares them, and keeps both when they differ`
			: `Added on XWiki (version ${change.remoteVersion ?? "?"}): not in the vault yet; pulling imports it here`;
	}
	if (state.status === "conflict") return `Changed on XWiki (${versions}) and edited in the vault: pulling asks whether to keep both or overwrite the note`;
	switch (state.reason) {
		case "content":
			return `Updated on XWiki: ${versions}`;
		case "comments":
			return `New comments or attachments on XWiki (${versions}); the text of the page is the same`;
		case "format":
			return "Pulling shows its mentions and work packages as links; the page did not change";
		case "attachments":
			return "Attachments that could not be downloaded at the last pull";
	}
}

function parentPath(path: string): string {
	return path.slice(0, Math.max(path.lastIndexOf("/"), 0));
}

function changeTooltip(change: NoteChange): string {
	return change.status === "deleted" ? `${change.path}\nXWiki page: ${change.note.reference}` : change.path;
}

/** Right sidebar panel with every XWiki Publisher action and the fields they need. */
export class XWikiPanelView extends ItemView {
	/** Last Markdown note the user worked on; kept while the panel itself has focus. */
	private file: TFile | null = null;
	private importInput = "";
	private spaceInput: string;
	private folderInput = "";
	private connectionText = "";
	private openProjectText = "";
	private remoteText: { path: string; text: string } | null = null;
	private renderPending = false;
	/** Property write started from a field of the panel; actions wait for it so they use the new value. */
	private pendingWrite: Promise<void> = Promise.resolve();
	private readonly requestRender = debounce(() => this.render(), 150, true);
	private tab: PanelTab = "actions";
	/** Source control tab: changed notes below their folders, or one flat list. */
	private folderView = true;
	/** Notes with local changes, from the last scan of the vault; `null` until the first scan ends. */
	private changes: NoteChange[] | null = null;
	/** Whether the vault changed since the last scan; scans run only while the source control tab is shown. */
	private changesStale = true;
	private scanId = 0;
	/** Paths of the notes selected for publishing. */
	private readonly selected = new Set<string>();
	/** Paths of the notes selected for pulling. */
	private readonly selectedIncoming = new Set<string>();
	/** Collapsed rows of the source control trees: the key of a list followed by a folder path, or alone for its root. */
	private readonly collapsed = new Set<string>();
	private readonly outgoing: Section<NoteChange> = {
		key: "out:",
		selected: this.selected,
		selectable: () => true,
		mark: (row, change) => this.changeMark(row, change),
		tooltip: changeTooltip,
		struck: (change) => change.status === "deleted",
		// What publishing would change on XWiki: the page is the old version.
		compare: (change) =>
			void this.plugin.showDifferences("outgoing", change.file, change.file ? this.plugin.locate(change.file) : change.note.location, noteBasename(change.path), () =>
				this.plugin.revertChange(change),
			),
		revert: (change) => void this.plugin.revertChange(change),
	};
	private readonly incomingSection: Section<IncomingChange> = {
		key: "in:",
		selected: this.selectedIncoming,
		selectable: (change) => change.state.status !== "missing" || change.file !== null,
		mark: (row, change) => {
			const badge = row.createSpan({ cls: `xwiki-change-status mod-incoming-${change.state.status}`, text: INCOMING_LETTER[change.state.status] });
			setTooltip(badge, incomingTooltip(change));
		},
		tooltip: (change) => `${change.path}\n${incomingTooltip(change)}`,
		struck: (change) => change.state.status === "missing",
		// What pulling would change in the vault: the note is the old version.
		compare: (change) =>
			void this.plugin.showDifferences(
				"incoming",
				change.file,
				change.state.status !== "new" && change.file ? this.plugin.locate(change.file) : change.location,
				noteBasename(change.path),
			),
	};
	private readonly requestScan = debounce(
		() => {
			this.changesStale = true;
			if (this.tab === "changes") void this.scan();
		},
		300,
		true,
	);

	constructor(
		leaf: WorkspaceLeaf,
		private readonly plugin: XWikiPublisherPlugin,
	) {
		super(leaf);
		this.spaceInput = plugin.settings.defaultSpace;
	}

	getViewType(): string {
		return VIEW_TYPE_XWIKI;
	}

	getDisplayText(): string {
		return "XWiki";
	}

	getIcon(): string {
		return "book-open";
	}

	getState(): Record<string, unknown> {
		return { ...super.getState(), tab: this.tab, folderView: this.folderView };
	}

	async setState(state: unknown, result: ViewStateResult): Promise<void> {
		const { tab, folderView } = (state ?? {}) as { tab?: unknown; folderView?: unknown };
		if (tab === "actions" || tab === "changes") this.tab = tab;
		if (typeof folderView === "boolean") this.folderView = folderView;
		await super.setState(state, result);
		this.showTab(this.tab);
	}

	async onOpen(): Promise<void> {
		this.trackActiveFile();
		this.registerEvent(
			this.app.workspace.on("file-open", () => {
				this.trackActiveFile();
				this.requestRender();
			}),
		);
		this.registerEvent(
			this.app.metadataCache.on("changed", (file) => {
				if (file.path === this.file?.path) this.requestRender();
			}),
		);
		this.registerEvent(
			this.app.vault.on("rename", (file, oldPath) => {
				if (this.selected.delete(oldPath)) this.selected.add(file.path);
				if (this.selectedIncoming.delete(oldPath)) this.selectedIncoming.add(file.path);
				if (file === this.file) this.requestRender();
				this.requestScan();
			}),
		);
		this.registerEvent(
			this.app.vault.on("delete", (file) => {
				if (file === this.file) {
					this.file = null;
					this.requestRender();
				}
				this.requestScan();
			}),
		);
		this.registerEvent(this.app.vault.on("create", () => this.requestScan()));
		this.registerEvent(this.app.vault.on("modify", () => this.requestScan()));
		this.register(
			this.plugin.onChange(() => {
				this.requestRender();
				// Publishing and pulling change the sync state, which decides what counts as a change.
				this.requestScan();
			}),
		);
		// Re-rendering while the user types would steal focus: wait until the field is left.
		this.registerDomEvent(this.contentEl, "focusout", () => {
			if (this.renderPending) window.setTimeout(() => this.render(), 0);
		});
		this.render();
	}

	async onClose(): Promise<void> {
		this.contentEl.empty();
	}

	private trackActiveFile(): void {
		const active = this.app.workspace.getActiveFile();
		if (active && active.extension === "md") this.file = active;
	}

	private isEditing(): boolean {
		const focused = document.activeElement;
		return focused instanceof HTMLInputElement && focused.type !== "checkbox" && this.contentEl.contains(focused);
	}

	private showTab(tab: PanelTab): void {
		const switched = tab !== this.tab;
		this.tab = tab;
		this.render();
		if (switched) {
			this.contentEl.scrollTop = 0;
			this.app.workspace.requestSaveLayout();
		}
		if (tab === "changes" && this.changesStale) void this.scan();
	}

	/** Looks for notes with local changes and shows them; a newer scan replaces the result of an older one. */
	private async scan(): Promise<void> {
		const id = ++this.scanId;
		this.changesStale = false;
		const changes = await this.plugin.localChanges();
		if (id !== this.scanId) return;
		this.changes = changes;
		const paths = new Set(changes.map((change) => change.path));
		for (const path of [...this.selected]) if (!paths.has(path)) this.selected.delete(path);
		this.requestRender();
	}

	private render(): void {
		if (this.isEditing()) {
			this.renderPending = true;
			return;
		}
		this.renderPending = false;

		const el = this.contentEl;
		// Selecting a note rebuilds the panel; keep the list where the user scrolled it.
		const scroll = el.scrollTop;
		el.empty();
		el.addClass("xwiki-panel");

		this.renderTabs(el);
		// The progress of a check or pull of incoming notes is shown above their list, next to the buttons that started
		// it: at the top of the tab it would be out of sight below a long list of local changes.
		if (!(this.tab === "changes" && this.plugin.busySection === "incoming")) this.renderBusy(el);

		if (this.tab === "changes") {
			this.renderChanges(el);
			this.renderActivity(el);
		} else {
			this.renderConnection(el);
			this.renderNote(el);
			this.renderPublishFolder(el);
			this.renderImport(el);
			this.renderSync(el);
			this.renderActivity(el);
		}
		el.scrollTop = scroll;
	}

	/** The operation in progress, with its Cancel button. */
	private renderBusy(el: HTMLElement): void {
		if (!this.plugin.busy) return;
		const busy = el.createDiv({ cls: "xwiki-panel-busy" });
		busy.createSpan({ text: this.plugin.busy });
		if (this.plugin.cancellable) {
			const cancel = busy.createEl("button", { text: "Cancel", cls: "xwiki-panel-cancel" });
			cancel.addEventListener("click", () => this.plugin.cancel());
		}
	}

	private renderTabs(el: HTMLElement): void {
		const tabs = el.createDiv({ cls: "xwiki-panel-tabs" });
		const tab = (id: PanelTab, label: string, icon: string) => {
			const button = tabs.createEl("button", { cls: "xwiki-panel-tab" });
			setIcon(button.createSpan({ cls: "xwiki-panel-tab-icon" }), icon);
			button.createSpan({ text: label });
			button.toggleClass("is-active", this.tab === id);
			button.setAttr("aria-pressed", String(this.tab === id));
			button.addEventListener("click", () => this.showTab(id));
		};
		tab("actions", "XWiki", "book-open");
		tab("changes", "Source control", "git-compare");
	}

	/** Selects or deselects the notes at `paths` in a list, and shows the new selection. */
	private select<T extends Item>(section: Section<T>, paths: string[], selected: boolean): void {
		for (const path of paths) {
			if (selected) section.selected.add(path);
			else section.selected.delete(path);
		}
		this.render();
	}

	/** Shows whether all, some (indeterminate) or none of the notes at `paths` are selected. */
	private selectionBox<T extends Item>(section: Section<T>, parent: HTMLElement, paths: string[], label: string): HTMLInputElement {
		const box = parent.createEl("input", { type: "checkbox", cls: "xwiki-change-check" });
		const count = paths.filter((path) => section.selected.has(path)).length;
		box.checked = count > 0 && count === paths.length;
		box.indeterminate = count > 0 && count < paths.length;
		box.disabled = paths.length === 0;
		box.setAttr("aria-label", label);
		box.addEventListener("click", (event) => event.stopPropagation());
		box.addEventListener("change", () => this.select(section, paths, box.checked));
		return box;
	}

	/** A toolbar button showing only an icon. */
	private iconButton(parent: HTMLElement, icon: string, tooltip: string, onClick: () => void, active?: boolean): void {
		const button = parent.createDiv({ cls: "clickable-icon" });
		setIcon(button, icon);
		setTooltip(button, tooltip);
		button.setAttr("aria-label", tooltip);
		if (active !== undefined) {
			button.toggleClass("is-active", active);
			button.setAttr("aria-pressed", String(active));
		}
		button.addEventListener("click", onClick);
	}

	private renderChanges(el: HTMLElement): void {
		this.renderOutgoing(el);
		this.renderIncoming(el);
	}

	/** The notes to publish: added, modified and deleted in the vault since their last sync. */
	private renderOutgoing(el: HTMLElement): void {
		const changes = this.changes ?? [];
		const selected = changes.filter((change) => this.selected.has(change.path));

		const toolbar = el.createDiv({ cls: "xwiki-changes-toolbar" });
		const all = toolbar.createEl("label", { cls: "xwiki-changes-select-all" });
		this.selectionBox(this.outgoing, all, changes.map((change) => change.path), "Select all changes");
		all.createSpan({ text: "Select all" });

		const actions = toolbar.createDiv({ cls: "xwiki-changes-actions" });
		this.iconButton(actions, "folder-tree", "Folder view", () => {
			this.folderView = !this.folderView;
			this.app.workspace.requestSaveLayout();
			this.render();
		}, this.folderView);
		this.iconButton(actions, "refresh-cw", "Refresh", () => void this.scan());
		const publish = actions.createEl("button", { cls: "mod-cta", text: selected.length > 0 ? `Publish (${selected.length})` : "Publish" });
		publish.disabled = selected.length === 0 || this.plugin.busy !== null;
		publish.addEventListener("click", () => void this.plugin.publishNotes(selected));

		if (this.changes === null) {
			el.createDiv({ cls: "xwiki-panel-hint", text: "Looking for changes…" });
			return;
		}
		const tree = el.createDiv({ cls: "xwiki-changes" });
		this.renderTree(tree, this.outgoing, "Changes", changes, "No local changes: every note is in sync with XWiki.");
	}

	/** The notes to pull: behind their page on XWiki, from the last check. */
	private renderIncoming(el: HTMLElement): void {
		const check = this.plugin.incoming;
		const changes = check?.changes ?? [];
		const section = this.incomingSection;
		const pullable = changes.filter((change) => section.selectable(change));
		const listed = new Set(pullable.map((change) => change.path));
		for (const path of [...this.selectedIncoming]) if (!listed.has(path)) this.selectedIncoming.delete(path);
		const selected = pullable.filter((change) => this.selectedIncoming.has(change.path));

		const head = el.createDiv({ cls: "xwiki-incoming-head" });
		if (this.plugin.busySection === "incoming") this.renderBusy(head);
		const toolbar = head.createDiv({ cls: "xwiki-changes-toolbar" });
		const all = toolbar.createEl("label", { cls: "xwiki-changes-select-all" });
		this.selectionBox(section, all, pullable.map((change) => change.path), "Select all notes to pull");
		all.createSpan({ text: "Select all" });

		const actions = toolbar.createDiv({ cls: "xwiki-changes-actions" });
		const settings = this.plugin.settings;
		const space = settings.defaultSpace ? `"${settings.defaultSpace}"` : "the wiki";
		const scopeTooltip: Record<CheckScope, string> = {
			notes: "Compare every note published or pulled with its page on XWiki",
			space: `Compare every page at or below ${space} on XWiki with the vault, also the pages that have no note yet (default space in the settings)`,
		};
		const scope = actions.createEl("select", { cls: "dropdown xwiki-check-scope" });
		for (const option of CHECK_SCOPES) {
			scope.createEl("option", { value: option.value, text: option.value === "space" && !settings.defaultSpace ? "Whole wiki" : option.label });
		}
		scope.value = settings.checkScope;
		scope.disabled = this.plugin.busy !== null;
		scope.setAttr("aria-label", "What Check XWiki compares");
		setTooltip(scope, `What Check XWiki compares. ${scopeTooltip[settings.checkScope]}.`);
		scope.addEventListener("change", () => {
			settings.checkScope = scope.value === "space" ? "space" : "notes";
			void this.plugin.saveSettings();
		});
		const checkButton = actions.createEl("button", { text: "Check XWiki" });
		setTooltip(checkButton, scopeTooltip[settings.checkScope]);
		checkButton.disabled = this.plugin.busy !== null;
		checkButton.addEventListener("click", () => void this.plugin.checkIncoming());
		const pull = actions.createEl("button", { cls: "mod-cta", text: selected.length > 0 ? `Pull (${selected.length})` : "Pull" });
		pull.disabled = selected.length === 0 || this.plugin.busy !== null;
		pull.addEventListener("click", () => void this.plugin.pullIncoming(selected));

		const tree = el.createDiv({ cls: "xwiki-changes" });
		if (!check) {
			const root = this.changeRow(tree, 0, section.key, "Incoming from XWiki");
			root.addClass("xwiki-change-root");
			if (!this.collapsed.has(section.key)) {
				const text =
					settings.checkScope === "space"
						? `Select Check XWiki to compare the pages at or below ${space} on XWiki with the vault.`
						: "Select Check XWiki to find the notes whose page changed on XWiki.";
				tree.createDiv({ cls: "xwiki-panel-hint xwiki-changes-empty", text });
			}
			return;
		}
		const time = new Date(check.time).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
		const notes = [
			check.space === null
				? `Checked ${check.checked} of ${check.total} notes at ${time}.`
				: `Checked ${check.checked} of ${check.total} notes and pages at or below ${check.space ? `"${check.space}"` : "the wiki"} at ${time}.`,
			check.cancelled ? "The check was cancelled." : "",
			check.failures.length > 0 ? `Not checked: ${check.failures.join("; ")}` : "",
		].filter(Boolean);
		const empty = check.space === null ? "Every checked note is up to date with its page." : "The vault is up to date with every checked page.";
		this.renderTree(tree, section, "Incoming from XWiki", changes, empty, notes.join(" "));
	}

	/** A list as a tree below its root row: below the folders of the notes, or flat. */
	private renderTree<T extends Item>(tree: HTMLElement, section: Section<T>, title: string, items: T[], empty: string, hint?: string): void {
		const root = this.changeRow(tree, 0, section.key, title);
		root.addClass("xwiki-change-root");
		root.createSpan({ cls: "xwiki-change-count", text: String(items.length) });
		if (this.collapsed.has(section.key)) return;
		if (hint) tree.createDiv({ cls: "xwiki-panel-hint xwiki-changes-note", text: hint });
		if (items.length === 0) {
			tree.createDiv({ cls: "xwiki-panel-hint xwiki-changes-empty", text: empty });
			return;
		}
		if (this.folderView) this.renderFolder(tree, section, this.folderTree(items), 1);
		else for (const item of items) this.renderItem(tree, section, item, 1, true);
	}

	/** Groups the notes of a list by vault folder, for the folder view. */
	private folderTree<T extends Item>(items: T[]): ChangeFolder<T> {
		const root: ChangeFolder<T> = { name: "", path: "", folders: new Map(), changes: [] };
		const folderAt = (path: string): ChangeFolder<T> => {
			let folder = root;
			const parts = path ? path.split("/") : [];
			for (const [i, name] of parts.entries()) {
				let child = folder.folders.get(name);
				if (!child) {
					child = { name, path: parts.slice(0, i + 1).join("/"), folders: new Map(), changes: [] };
					folder.folders.set(name, child);
				}
				folder = child;
			}
			return folder;
		};
		for (const item of items) {
			// A folder note stands for its folder, as in the file explorer, wherever the layout stores it.
			const ownFolder = folderForNote(item.path, this.plugin.settings);
			if (ownFolder !== null && this.app.vault.getFolderByPath(ownFolder)) folderAt(ownFolder).note = item;
			else folderAt(parentPath(item.path)).changes.push(item);
		}
		return root;
	}

	/** The notes of a folder and of its subfolders that can be selected. */
	private notesIn<T extends Item>(section: Section<T>, folder: ChangeFolder<T>): string[] {
		return [
			...(folder.note && section.selectable(folder.note) ? [folder.note.path] : []),
			...[...folder.folders.values()].flatMap((child) => this.notesIn(section, child)),
			...folder.changes.filter((item) => section.selectable(item)).map((item) => item.path),
		];
	}

	/** Folders first, then notes, each sorted by name. */
	private renderFolder<T extends Item>(tree: HTMLElement, section: Section<T>, folder: ChangeFolder<T>, depth: number): void {
		const folders = [...folder.folders.values()].sort((a, b) => a.name.localeCompare(b.name));
		for (const child of folders) {
			const key = section.key + child.path;
			const row = this.changeRow(tree, depth, key, child.name, section, this.notesIn(section, child));
			setTooltip(row, child.note ? section.tooltip(child.note) : child.path);
			const note = this.plugin.folderNotes.noteOf(child.path);
			if (note) this.openOnClick(row, note);
			if (child.note) {
				section.mark(row, child.note);
				this.itemMenu(row, section, child.note);
			}
			if (!this.collapsed.has(key)) this.renderFolder(tree, section, child, depth + 1);
		}
		const notes = [...folder.changes].sort((a, b) => noteBasename(a.path).localeCompare(noteBasename(b.path)));
		for (const item of notes) this.renderItem(tree, section, item, depth, false);
	}

	/**
	 * A collapsible row of a tree: the root of a list or a folder; `key` remembers whether it is collapsed.
	 * With `notes`, the row has a selection box for the notes below it. Selecting the row expands or collapses it,
	 * unless it opens a folder note (`openOnClick`); the arrow always does.
	 */
	private changeRow<T extends Item>(tree: HTMLElement, depth: number, key: string, name: string, section?: Section<T>, notes?: string[]): HTMLElement {
		const collapsed = this.collapsed.has(key);
		const row = tree.createDiv({ cls: "xwiki-change-row xwiki-change-folder" });
		row.setCssProps({ "--xwiki-depth": String(depth) });
		row.toggleClass("is-collapsed", collapsed);
		row.setAttr("aria-expanded", String(!collapsed));
		const toggle = () => {
			if (collapsed) this.collapsed.delete(key);
			else this.collapsed.add(key);
			this.render();
		};
		const chevron = row.createSpan({ cls: "xwiki-change-chevron" });
		setIcon(chevron, "chevron-down");
		chevron.addEventListener("click", (event) => {
			event.stopPropagation();
			toggle();
		});
		if (section && notes) this.selectionBox(section, row, notes, `Select the notes in ${name}`);
		row.createSpan({ cls: "xwiki-change-name", text: name });
		row.addEventListener("click", () => {
			if (!row.hasClass("xwiki-has-note")) toggle();
		});
		return row;
	}

	/** Opens `file` when the row is selected; with Ctrl/Cmd in a new tab. */
	private openOnClick(row: HTMLElement, file: TFile): void {
		row.addClass("xwiki-has-note");
		row.toggleClass("is-active", file === this.file);
		row.addEventListener("click", (event) => void this.app.workspace.getLeaf(Keymap.isModEvent(event)).openFile(file));
	}

	/** The status letter of a change; a deleted note also gets a button to keep its page. */
	private changeMark(row: HTMLElement, change: NoteChange): void {
		if (change.status === "deleted") {
			const keep = row.createDiv({ cls: "clickable-icon xwiki-change-keep" });
			setIcon(keep, "x");
			const tooltip = "Keep the XWiki page and remove this from the list";
			setTooltip(keep, tooltip);
			keep.setAttr("aria-label", tooltip);
			keep.addEventListener("click", (event) => {
				event.stopPropagation();
				void this.plugin.keepDeletedPage(change.note);
			});
		}
		const badge = row.createSpan({ cls: `xwiki-change-status mod-${change.status}`, text: STATUS_LETTER[change.status] });
		setTooltip(badge, STATUS_TOOLTIP[change.status]);
	}

	/** A note of a list: selection box, name, its folder in the flat list, and its status letter. Selecting it opens the note, if it still exists. */
	private renderItem<T extends Item>(tree: HTMLElement, section: Section<T>, item: T, depth: number, showFolder: boolean): void {
		const row = tree.createDiv({ cls: "xwiki-change-row xwiki-change-note" });
		row.toggleClass("mod-deleted", section.struck(item));
		row.setCssProps({ "--xwiki-depth": String(depth) });
		row.createSpan({ cls: "xwiki-change-chevron" });
		const selectable = section.selectable(item);
		const box = this.selectionBox(section, row, selectable ? [item.path] : [], `Select ${item.path}`);
		// Keeps the names in line with the other rows.
		box.toggleClass("is-invisible", !selectable);
		row.createSpan({ cls: "xwiki-change-name", text: noteBasename(item.path) });
		const folder = parentPath(item.path);
		if (showFolder && folder) row.createSpan({ cls: "xwiki-change-folder-path", text: folder });
		section.mark(row, item);
		setTooltip(row, section.tooltip(item));
		if (item.file) this.openOnClick(row, item.file);
		this.itemMenu(row, section, item);
	}

	/** The menu of a listed note, on a right click or the context menu key. */
	private itemMenu<T extends Item>(row: HTMLElement, section: Section<T>, item: T): void {
		row.addEventListener("contextmenu", (event) => {
			event.preventDefault();
			const menu = new Menu();
			menu.addItem((entry) =>
				entry
					.setTitle("Show differences")
					.setIcon("diff")
					.onClick(() => section.compare(item)),
			);
			const revert = section.revert;
			if (revert) {
				menu.addItem((entry) =>
					entry
						.setTitle("Revert changes")
						.setIcon("undo-2")
						.setWarning(true)
						.onClick(() => revert(item)),
				);
			}
			const file = item.file;
			if (file) {
				menu.addItem((entry) =>
					entry
						.setTitle("Open note")
						.setIcon("file-text")
						.onClick(() => void this.app.workspace.getLeaf(false).openFile(file)),
				);
			}
			menu.showAtMouseEvent(event);
		});
	}

	private button(setting: Setting, label: string, onClick: () => unknown, options: { cta?: boolean; icon?: string } = {}): void {
		setting.addButton((button: ButtonComponent) => {
			button.setButtonText(label).setDisabled(this.plugin.busy !== null).onClick(() => void onClick());
			if (options.icon) button.setIcon(options.icon).setTooltip(label);
			if (options.cta) button.setCta();
		});
	}

	private renderConnection(el: HTMLElement): void {
		new Setting(el).setName("Connection").setHeading();
		const { baseUrl, wiki } = this.plugin.settings;
		const setting = new Setting(el)
			.setName(baseUrl ? baseUrl.replace(/^https?:\/\//, "") : "Not configured")
			.setDesc(this.connectionText || (baseUrl ? `Wiki: ${wiki}` : "Set the XWiki URL and token in the settings."));
		this.button(setting, "Test", async () => {
			this.connectionText = "Testing…";
			this.render();
			try {
				const { user } = await this.plugin.createClient().testConnection();
				this.connectionText = user ? `Connected as ${user}` : "Reachable; user could not be verified";
				if (/^http:\/\//i.test(this.plugin.settings.baseUrl)) this.connectionText += ". Warning: plain HTTP sends the token unencrypted";
			} catch (error) {
				this.connectionText = error instanceof Error ? error.message : String(error);
			}
			this.render();
		});
		this.button(setting, "Settings", () => this.openSettings(), { icon: "settings" });

		const { openProjectUrl } = this.plugin.settings;
		const openProject = new Setting(el)
			.setName(openProjectUrl ? openProjectUrl.replace(/^https?:\/\//, "") : "OpenProject not configured")
			.setDesc(this.openProjectText || (openProjectUrl ? "OpenProject: published pages are linked to their work packages." : "Set the OpenProject URL and token in the settings to link published pages to work packages."));
		this.button(openProject, "Test", async () => {
			this.openProjectText = "Testing…";
			this.render();
			try {
				this.openProjectText = await this.plugin.testOpenProject();
			} catch (error) {
				this.openProjectText = error instanceof Error ? error.message : String(error);
			}
			this.render();
		});
		this.button(openProject, "Settings", () => this.openSettings(), { icon: "settings" });
	}

	private openSettings(): void {
		// The settings modal is not part of the public API; fall back to the command palette when unavailable.
		const setting = (this.app as unknown as { setting?: { open(): void; openTabById(id: string): void } }).setting;
		if (setting) {
			setting.open();
			setting.openTabById(this.plugin.manifest.id);
		}
	}

	private renderNote(el: HTMLElement): void {
		new Setting(el).setName("Current note").setHeading();
		const file = this.file;
		if (!file) {
			el.createDiv({ cls: "xwiki-panel-hint", text: "Open a Markdown note to publish or pull it." });
			return;
		}

		const location = this.plugin.locate(file);
		new Setting(el).setName(file.basename).setDesc(`Target: ${this.plugin.targetReference(file)}`);

		const status = el.createDiv({ cls: "xwiki-panel-status", text: "Checking sync state…" });
		void this.plugin.localStatus(file).then(({ synced, version, localChanges }) => {
			status.setText(
				!synced
					? "Not synced with XWiki yet."
					: localChanges
						? `Local changes not published (last sync: version ${version}).`
						: `In sync with XWiki version ${version}.`,
			);
			status.toggleClass("mod-warning", synced && localChanges);
		});
		const originalSyntax: unknown = this.app.metadataCache.getFileCache(file)?.frontmatter?.[FM_SYNTAX];
		if (typeof originalSyntax === "string" && originalSyntax) {
			el.createDiv({
				cls: "xwiki-panel-status mod-warning",
				text: this.plugin.settings.preserveMacros
					? `Converted from ${originalSyntax}. Publishing turns the XWiki page into Markdown; macros in the note are kept, other XWiki-only formatting is lost.`
					: `Converted from ${originalSyntax}. Publishing turns the XWiki page into Markdown; macros on it will be lost.`,
			});
		}
		if (this.remoteText?.path === file.path) {
			el.createDiv({ cls: "xwiki-panel-status", text: this.remoteText.text });
		}

		const actions = new Setting(el).setClass("xwiki-panel-actions");
		this.button(actions, "Publish", async () => {
			await this.pendingWrite;
			await this.plugin.publish(file);
		}, { cta: true });
		this.button(actions, "Pull", async () => {
			await this.pendingWrite;
			await this.plugin.pullNote(file);
		});
		this.button(actions, "Check XWiki", async () => {
			this.remoteText = { path: file.path, text: "Checking XWiki…" };
			this.render();
			try {
				this.remoteText = { path: file.path, text: await this.plugin.checkRemote(file) };
			} catch (error) {
				this.remoteText = { path: file.path, text: error instanceof Error ? error.message : String(error) };
			}
			this.render();
		});
		const url: unknown = this.app.metadataCache.getFileCache(file)?.frontmatter?.[FM_URL];
		if (typeof url === "string" && url) {
			this.button(actions, "Open in browser", () => window.open(url), { icon: "external-link" });
		}

		const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
		const field = (name: string, key: string, placeholder: string, desc: string) => {
			const value: unknown = fm?.[key];
			const current = typeof value === "string" ? value : "";
			new Setting(el)
				.setName(name)
				.setDesc(desc)
				.addText((text) => {
					text.setPlaceholder(placeholder).setValue(current);
					// Save when the field is left or Enter is pressed, not on every keystroke.
					text.inputEl.addEventListener("change", () => {
						if (text.getValue().trim() !== current) this.pendingWrite = this.plugin.setNoteProperty(file, key, text.getValue());
					});
				});
		};
		if (typeof fm?.[FM_REFERENCE] === "string") {
			// Pulled notes are pinned to their page; the reference wins over space and page name.
			field("Page reference", FM_REFERENCE, this.plugin.targetReference(file), "XWiki page this note is linked to. Clear it to use the space and folder rules.");
			field("Page title", FM_TITLE, file.basename, "Title shown on XWiki.");
			return;
		}
		field("XWiki space", FM_SPACE, location.spaces.slice(0, location.page === "WebHome" ? -1 : undefined).join(".") || "Main", "Overrides the default space and folders for this note.");
		field("Page name", FM_PAGE, pageDisplayName(location), "Defaults to the note name.");
		field("Page title", FM_TITLE, file.basename, "Title shown on XWiki.");
	}

	private renderPublishFolder(el: HTMLElement): void {
		new Setting(el).setName("Publish folder").setHeading();
		const setting = new Setting(el).setClass("xwiki-panel-field").addText((text) =>
			text
				.setPlaceholder("Vault folder path")
				.setValue(this.folderInput)
				.onChange((value) => (this.folderInput = value)),
		);
		this.button(setting, "Publish", () => this.plugin.publishFolder(this.folderInput.trim() || undefined));
		el.createDiv({
			cls: "xwiki-panel-hint",
			text: "Publishes every note in the folder and its subfolders. Leave the field empty to choose the folder.",
		});
	}

	private renderImport(el: HTMLElement): void {
		new Setting(el).setName("Import page").setHeading();
		const setting = new Setting(el).setClass("xwiki-panel-field").addText((text) =>
			text
				.setPlaceholder("Page URL or Space.Page")
				.setValue(this.importInput)
				.onChange((value) => (this.importInput = value)),
		);
		this.button(setting, "Import", async () => {
			await this.plugin.importPage(this.importInput.trim() || undefined);
		});
	}

	private renderSync(el: HTMLElement): void {
		new Setting(el).setName("Sync space").setHeading();
		const setting = new Setting(el).setClass("xwiki-panel-field").addText((text) =>
			text
				.setPlaceholder("Folder page URL or Docs.Team")
				.setValue(this.spaceInput)
				.onChange((value) => (this.spaceInput = value)),
		);
		this.button(setting, "Sync", () => this.plugin.syncSpace(this.spaceInput.trim() || undefined));
		el.createDiv({
			cls: "xwiki-panel-hint",
			text: this.plugin.settings.syncFolder
				? `The XWiki page tree is recreated in "${this.plugin.settings.syncFolder}".`
				: "The XWiki page tree is recreated at the vault root.",
		});
	}

	private renderActivity(el: HTMLElement): void {
		new Setting(el).setName("Recent activity").setHeading();
		if (this.plugin.activity.length === 0) {
			el.createDiv({ cls: "xwiki-panel-hint", text: "Nothing yet." });
			return;
		}
		const list = el.createEl("ul", { cls: "xwiki-panel-activity" });
		for (const entry of this.plugin.activity) {
			const item = list.createEl("li", { cls: entry.error ? "mod-error" : "" });
			item.createSpan({ cls: "xwiki-panel-time", text: new Date(entry.time).toLocaleTimeString() });
			item.createSpan({ text: entry.message });
		}
	}
}
