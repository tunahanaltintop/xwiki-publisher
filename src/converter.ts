/**
 * Converts Obsidian-flavoured Markdown into Markdown that the XWiki Markdown syntax (markdown/1.2) understands.
 * This module is free of Obsidian imports so it can be unit tested with plain Node.
 */

import {
	anchorFor,
	blockIdsToMacros,
	calloutsToMacros,
	COMMENT_REFERENCE,
	convertComments,
	escapeMarkdown12,
	escapeUnclosedMacros,
	extractFootnotes,
	extractHeadings,
	footnotesToMacros,
	hardenLineBreaks,
	highlightsToHtml,
	stripCommentMarks,
	tasksToSymbols,
} from "./obsidian-syntax.ts";
import { linksToIssues } from "./issues.ts";
import { linksToMentions } from "./mentions.ts";

export type ResolvedLink =
	| { kind: "attachment"; vaultPath: string; name: string; url: string }
	| {
			kind: "page";
			url: string;
			/** XWiki document reference of the page (`Space.Note.WebHome`), for links XWiki can follow on renames. */
			reference?: string;
			/** Headings of the linked note, in order, to turn `#Heading` subpaths into XWiki anchors. */
			headings?: string[];
	  };

/** Resolves a link path (without `#heading` and `|alias`) relative to the note being converted. */
export type LinkResolver = (linkpath: string) => ResolvedLink | null;

export interface ConvertOptions {
	/** Single line breaks are line breaks, as in Obsidian with "Strict line breaks" off. */
	hardLineBreaks?: boolean;
	/** `%%comments%%` are removed, or kept as hidden `{{comment}}` macros. */
	comments?: "remove" | "macro";
	/**
	 * Write page links and attachments as XWiki references (`[[label|doc:Space.Page.WebHome]]`, `![[alt|file.png]]`)
	 * instead of URLs, so XWiki tracks them as links, updates them on renames and does not depend on its URL scheme.
	 */
	xwikiReferences?: boolean;
	/**
	 * Address of the XWiki: links to the profiles of its users whose text starts with `@` are written as mention
	 * macros (see `mentions.ts`).
	 */
	mentions?: { baseUrl: string };
	/**
	 * Address of the OpenProject: links to its work packages written as `[PROJ-42](…/wp/PROJ-42)` are written as
	 * issue macros (see `issues.ts`).
	 */
	openProjectUrl?: string;
}

export interface ConvertResult {
	markdown: string;
	/** Attachments referenced by the note: attachment name -> vault path. */
	attachments: Map<string, string>;
	/** Files embedded in the note (`![[x.png]]`) that are not in the vault: XWiki gets their name as text. */
	missing: string[];
}

const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "bmp", "svg", "webp", "avif"]);

function isImage(name: string): boolean {
	const dot = name.lastIndexOf(".");
	return dot >= 0 && IMAGE_EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
}

function isExternal(url: string): boolean {
	return /^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith("#") || url.startsWith("//");
}

export function stripFrontmatter(content: string): string {
	const match = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(\r?\n|$)/.exec(content);
	return match ? content.slice(match[0].length) : content;
}

function splitTarget(raw: string): { target: string; heading?: string; alias?: string } {
	// Inside tables Obsidian writes the alias separator as `\|`.
	const inner = raw.replace(/\\\|/g, "|");
	const pipe = inner.indexOf("|");
	const ref = pipe >= 0 ? inner.slice(0, pipe) : inner;
	const alias = pipe >= 0 ? inner.slice(pipe + 1).trim() : undefined;
	const hash = ref.indexOf("#");
	const target = (hash >= 0 ? ref.slice(0, hash) : ref).trim();
	const heading = hash >= 0 ? ref.slice(hash + 1).trim() : undefined;
	return { target, heading: heading || undefined, alias: alias || undefined };
}

/** `![[img.png|300]]` / `|300x200` are size hints, not alt texts. */
function isSizeHint(alias: string): boolean {
	return /^\d+(x\d+)?$/.test(alias);
}

function lastSegment(path: string): string {
	const name = path.split("/").pop() ?? path;
	return name.replace(/\.md$/i, "");
}

function escapeLabel(label: string): string {
	return label.replace(/([[\]])/g, "\\$1");
}

function wrapUrl(url: string): string {
	return /[\s()]/.test(url) ? `<${url}>` : url;
}

/**
 * Splits a Markdown table row into trimmed cells; escaped pipes (`\|`) and pipes inside wiki links (`[[a|b]]`) or
 * macros (`{{m p="a|b"/}}`) stay inside their cell, as the Markdown 1.2 parser reads them.
 */
function splitTableRow(line: string): string[] {
	let row = line.trim();
	if (row.startsWith("|")) row = row.slice(1);
	if (row.endsWith("|") && !row.endsWith("\\|")) row = row.slice(0, -1);
	const cells: string[] = [];
	let cell = "";
	let depth = 0;
	for (let i = 0; i < row.length; i++) {
		const pair = row.slice(i, i + 2);
		if (pair === "[[" || pair === "{{") {
			depth++;
			cell += pair;
			i++;
		} else if ((pair === "]]" || pair === "}}") && depth > 0) {
			depth--;
			cell += pair;
			i++;
		} else if (row[i] === "\\" && row[i + 1] === "|") {
			cell += "\\|";
			i++;
		} else if (row[i] === "|" && depth > 0) {
			cell += "|";
		} else if (row[i] === "|") {
			cells.push(cell);
			cell = "";
		} else {
			cell += row[i];
		}
	}
	cells.push(cell);
	return cells.map((c) => c.trim());
}

/** Text written in empty table cells: XWiki drops empty Markdown cells, which shifts or merges the columns. */
export const EMPTY_CELL = "&nbsp;";

/**
 * Pipes left inside a cell (in macro parameters, `{{m p="a|b"/}}`) would be read by the table parser as cell
 * separators, so they are escaped (`\|`). Links in tables are written without pipes (see `convertLinks`): the parser
 * does not unescape them inside wiki links.
 */
function escapeCellPipes(cell: string): string {
	return cell.replace(/\\\||\|/g, (pipe) => (pipe === "|" ? "\\|" : pipe));
}

/**
 * Gives every row of every table as many cells as its header and fills empty cells with a non-breaking space,
 * so XWiki keeps the column structure.
 */
function fillTableCells(text: string): string {
	const lines = text.split("\n");
	for (const { header, rows } of findTables(lines)) {
		const width = splitTableRow(lines[header]).length;
		for (const row of rows) {
			const cells = splitTableRow(lines[row]);
			while (cells.length < width) cells.push("");
			lines[row] = `| ${cells.map((cell) => escapeCellPipes(cell) || EMPTY_CELL).join(" | ")} |`;
		}
	}
	return lines.join("\n");
}

/** The tables of the lines: the index of each header row, and of every row but the delimiter, the header included. */
function findTables(lines: string[]): { header: number; rows: number[] }[] {
	const tables: { header: number; rows: number[] }[] = [];
	for (let i = 1; i < lines.length; i++) {
		const header = splitTableRow(lines[i - 1]);
		const delimiter = splitTableRow(lines[i]);
		const isTable =
			lines[i - 1].includes("|") && delimiter.length === header.length && delimiter.every((cell) => /^:?-+:?$/.test(cell));
		if (!isTable) continue;
		const rows = [i - 1];
		let j = i + 1;
		for (; j < lines.length && lines[j].includes("|") && lines[j].trim(); j++) rows.push(j);
		tables.push({ header: i - 1, rows });
		i = j;
	}
	return tables;
}

/** Indexes of the lines that are rows of a table (header and delimiter included). */
function tableLines(text: string): Set<number> {
	const lines = new Set<number>();
	for (const { header, rows } of findTables(text.split("\n"))) {
		for (const row of rows) lines.add(row);
		lines.add(header + 1);
	}
	return lines;
}

/** Class of the XWiki link written for an embedded file that is not an image (`![[plan.pdf]]`). */
export const EMBED_CLASS = "obsidian-embed";

/** Characters that cannot appear in a wiki link label, reference or attachment name without breaking the syntax. */
const UNSAFE_IN_WIKI_LINK = /[[\]\n]/;
/** Attachment names that an untyped image reference reads as something else (`Page@file`, `wiki:…`, escapes). */
const UNSAFE_ATTACHMENT = /[[\]|@\\:{}"~\n]/;

interface ConvertContext {
	resolve: LinkResolver;
	attachments: Map<string, string>;
	missing: Set<string>;
	/** Headings of the note being converted, for links to its own headings (`[[#Heading]]`). */
	headings: string[];
	references: boolean;
}

/** Wiki link labels are plain text in which HTML entities are read: a pipe is written `&#124;`. */
function wikiLabel(label: string): string {
	return label.replace(/\|/g, "&#124;");
}

function pageLink(label: string, resolved: Extract<ResolvedLink, { kind: "page" }>, subpath: string | undefined, ctx: ConvertContext): string {
	const anchor = subpath ? anchorFor(resolved.headings ?? [], subpath) : undefined;
	if (ctx.references && resolved.reference && !UNSAFE_IN_WIKI_LINK.test(label) && !/[[\]|\n]/.test(resolved.reference)) {
		return `[[${wikiLabel(label)}|doc:${resolved.reference}${anchor ? `|anchor=${quoteParameterValue(anchor)}` : ""}]]`;
	}
	return `[${escapeLabel(label)}](${wrapUrl(anchor ? `${resolved.url}#${anchor}` : resolved.url)})`;
}

/** A link to an anchor of the page itself: a wiki link with an empty reference, which XWiki shows as a page link. */
function samePageLink(label: string, anchor: string, ctx: ConvertContext): string {
	if (ctx.references && !UNSAFE_IN_WIKI_LINK.test(label)) return `[[${wikiLabel(label)}||anchor=${quoteParameterValue(anchor)}]]`;
	return `[${escapeLabel(label)}](#${anchor})`;
}

function quoteParameterValue(value: string): string {
	return `"${value.replace(/["\\]/g, "\\$&")}"`;
}

function attachmentLink(embed: boolean, label: string, resolved: Extract<ResolvedLink, { kind: "attachment" }>, ctx: ConvertContext): string {
	ctx.attachments.set(resolved.name, resolved.vaultPath);
	const image = embed && isImage(resolved.name);
	if (ctx.references && !UNSAFE_ATTACHMENT.test(resolved.name) && !UNSAFE_IN_WIKI_LINK.test(label)) {
		// Untyped image references are attachments of the page; links need the `attach:` type.
		const reference = image ? resolved.name : `attach:${resolved.name}`;
		// XWiki shows an embedded file that is not an image (`![[plan.pdf]]`) as a link: a class marks it as an embed,
		// so it comes back as one. Parameters follow a label, so the label is always written.
		if (embed && !image) return `[[${wikiLabel(label)}|${reference}|class="${EMBED_CLASS}"]]`;
		return `${image ? "!" : ""}[[${label === resolved.name ? "" : `${wikiLabel(label)}|`}${reference}]]`;
	}
	// A bare file name in a Markdown image is a relative URL for XWiki, not an attachment: use the download URL.
	return `${image ? "!" : ""}[${escapeLabel(label)}](${wrapUrl(resolved.url)})`;
}

/** An image with a size (`![[a.png|300]]`): Markdown 1.2 has no image parameters, XWiki 2.1 has. */
function sizedImage(resolved: Extract<ResolvedLink, { kind: "attachment" }>, size: string, ctx: ConvertContext): string | null {
	if (!ctx.references || UNSAFE_ATTACHMENT.test(resolved.name)) return null;
	ctx.attachments.set(resolved.name, resolved.vaultPath);
	const [width, height] = size.split("x");
	return `{{content syntax="xwiki/2.1"}}[[image:${resolved.name}||width="${width}"${height ? ` height="${height}"` : ""}]]{{/content}}`;
}

function convertText(text: string, ctx: ConvertContext): string {
	const resolve = ctx.resolve;
	// Written syntax is kept aside until the end, so the following passes do not read `![[alt|a.png]]` as a link.
	const kept: string[] = [];
	const keep = (written: string) => {
		kept.push(written);
		return `\uE040${kept.length - 1}\uE041`;
	};
	const restore = (value: string) => value.replace(/\uE040(\d+)\uE041/g, (_m, i: string) => kept[Number(i)]);
	return restore(convertLinks(text, ctx, resolve, keep));
}

function convertLinks(text: string, ctx: ConvertContext, resolve: LinkResolver, keep: (written: string) => string): string {
	let out = text;
	// XWiki's Markdown 1.2 parser does not read escaped pipes (`\|`) inside the wiki links of a table cell: the label
	// keeps the backslash and the following links of the cell are shown as text; wiki images (`![[x.png]]`) are not
	// shown there either. Links and images in tables are written without pipes, as Markdown links and images with the
	// address of the page or file, which a pull turns back into wiki links and embeds. Converting a link does not
	// add or remove lines, so the line of a link is the same in every pass.
	const tables = ctx.references ? tableLines(text) : new Set<number>();
	const at = (offset: number, all: string): ConvertContext => {
		if (tables.size === 0) return ctx;
		let line = 0;
		for (let i = all.indexOf("\n"); i >= 0 && i < offset; i = all.indexOf("\n", i + 1)) line++;
		return tables.has(line) ? { ...ctx, references: false } : ctx;
	};

	// Wiki embeds: ![[file]], ![[Note]], ![[Note#Heading]]
	out = out.replace(/!\[\[([^\]\n]+)\]\]/g, (whole: string, inner: string, offset: number, all: string) => {
		const { target, heading, alias } = splitTarget(inner);
		const local = at(offset, all);
		const resolved = resolve(target);
		const label = alias && !isSizeHint(alias) ? alias : lastSegment(target);
		if (resolved?.kind === "page") {
			// The display macro shows the page, or one of its sections, where the note is embedded. A backslash (an escaped
			// "." or ":" in a page name) is an escape character in macro parameters: such pages are linked instead.
			if (ctx.references && resolved.reference && !/["\\]/.test(resolved.reference) && !heading?.startsWith("^")) {
				const section = heading ? ` section="${anchorFor(resolved.headings ?? [], heading)}"` : "";
				return keep(`{{display reference="${resolved.reference}"${section}/}}`);
			}
			return keep(pageLink(heading ? `${label} > ${heading}` : label, resolved, heading, local));
		}
		if (resolved?.kind === "attachment") {
			if (alias && isSizeHint(alias) && isImage(resolved.name)) {
				// In a table the image is a Markdown image, without its size: XWiki shows neither wiki images nor the
				// escaped pipes of the content macro there.
				const sized = sizedImage(resolved, alias, local);
				if (sized) return keep(sized);
			}
			return keep(attachmentLink(true, label, resolved, local));
		}
		if (!resolved) ctx.missing.add(target);
		return whole;
	});

	// Wiki links: [[Note#Heading|Alias]], [[#Heading]], [[Note#^block]]
	out = out.replace(/\[\[([^\]\n]+)\]\]/g, (_whole: string, inner: string, offset: number, all: string) => {
		const { target, heading, alias } = splitTarget(inner);
		const local = at(offset, all);
		const label = alias ?? (heading ? (target ? `${lastSegment(target)} > ${heading}` : heading) : lastSegment(target));
		if (!target) return heading ? keep(samePageLink(label, anchorFor(ctx.headings, heading), local)) : label;
		const resolved = resolve(target);
		if (!resolved) return label;
		return keep(resolved.kind === "page" ? pageLink(label, resolved, heading, local) : attachmentLink(false, label, resolved, local));
	});

	// Standard Markdown links/images pointing to local vault files.
	out = out.replace(
		/(!?)\[([^\]\n]*)\]\((?:<([^>\n]+)>|([^)\s]+))(\s+"[^"\n]*")?\)/g,
		(whole: string, bang: string, label: string, angled: string | undefined, plain: string | undefined, _title: string | undefined, offset: number, all: string) => {
			const local = at(offset, all);
			const raw = angled ?? plain ?? "";
			if (isExternal(raw)) return whole;
			let decoded = raw;
			try {
				decoded = decodeURI(raw);
			} catch {
				// keep raw value
			}
			const hash = decoded.indexOf("#");
			const target = hash >= 0 ? decoded.slice(0, hash) : decoded;
			if (!target) return whole;
			const resolved = resolve(target);
			if (!resolved) {
				if (bang === "!") ctx.missing.add(target);
				return whole;
			}
			const text = label || lastSegment(target);
			if (resolved.kind === "attachment") return keep(attachmentLink(bang === "!", text, resolved, local));
			return keep(pageLink(text, resolved, hash >= 0 ? decoded.slice(hash + 1) || undefined : undefined, local));
		},
	);

	return out;
}

/**
 * Applies `transform` to every part of `markdown` that is not code: fenced code blocks and inline code spans
 * are passed through untouched.
 */
export function transformOutsideCode(markdown: string, transform: (text: string) => string): string {
	const lines = markdown.split("\n");
	const output: string[] = [];
	let buffer: string[] = [];
	let fence: string | null = null;

	const flush = () => {
		if (buffer.length === 0) return;
		const codeSpans: string[] = [];
		// Code spans are swapped for placeholders built from private-use characters, which never occur in notes.
		const masked = buffer.join("\n").replace(/(`+)[\s\S]*?\1|<!--[\s\S]*?-->/g, (span) => {
			codeSpans.push(span);
			return `\uE000${codeSpans.length - 1}\uE001`;
		});
		output.push(transform(masked).replace(/\uE000(\d+)\uE001/g, (_m, i: string) => codeSpans[Number(i)]));
		buffer = [];
	};

	let previousBlank = true;
	let indentedCode = false;
	let inList = false;
	for (const line of lines) {
		const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
		const listItem = /^\s*([-*+]|\d+[.)])\s/.test(line);
		// An indented code block starts after a blank line with 4 spaces or a tab, but not inside a list, where
		// indented lines continue the list item.
		const indented = /^( {4}|\t)/.test(line) && !listItem;
		if (listItem) inList = true;
		else if (line.trim() && !/^\s/.test(line)) inList = false;
		if (fence === null && !inList && (indentedCode || (previousBlank && indented))) {
			if (indented || !line.trim()) {
				if (!indentedCode) flush();
				indentedCode = true;
				output.push(line);
				previousBlank = !line.trim();
				continue;
			}
			indentedCode = false;
		}
		previousBlank = !line.trim();
		if (fence === null && fenceMatch) {
			flush();
			fence = fenceMatch[1];
			output.push(line);
		} else if (fence !== null) {
			output.push(line);
			if (fenceMatch && fenceMatch[1][0] === fence[0] && fenceMatch[1].length >= fence.length && line.trim() === fenceMatch[1]) {
				fence = null;
			}
		} else {
			buffer.push(line);
		}
	}
	flush();
	return output.join("\n");
}

/**
 * Applies `transform` to all the text outside code at once, for transforms that pair things across code blocks
 * (a macro opened before a fenced code block and closed after it). `transform` must keep the separator lines.
 */
function acrossCode(markdown: string, transform: (text: string) => string): string {
	const SEPARATOR = "\n\n";
	const chunks: string[] = [];
	transformOutsideCode(markdown, (text) => {
		chunks.push(text);
		return text;
	});
	const transformed = transform(chunks.join(SEPARATOR)).split(SEPARATOR);
	let next = 0;
	return transformOutsideCode(markdown, (text) => transformed[next++] ?? text);
}

/**
 * Removes the inline comments of the XWiki page that a pull wrote into a note (see `inline-comments.ts`), so that
 * they are neither published nor counted as an edit of the note. Code is left untouched.
 */
export function stripInlineComments(markdown: string): string {
	return markdown.includes(COMMENT_REFERENCE) ? transformOutsideCode(markdown, stripCommentMarks) : markdown;
}

/**
 * Converts a whole note (frontmatter included) into XWiki Markdown. Code is left untouched. Obsidian-only syntax is
 * written as XWiki constructs that `convertFromXWiki` turns back into the same syntax (see `obsidian-syntax.ts`).
 */
export function convertNote(content: string, resolve: LinkResolver, options: ConvertOptions = {}): ConvertResult {
	const ctx: ConvertContext = { resolve, attachments: new Map(), missing: new Set(), headings: [], references: options.xwikiReferences ?? false };
	// The comments of the page live on XWiki, next to its content: what a pull shows of them is not published.
	const body = stripInlineComments(stripFrontmatter(content));
	ctx.headings = extractHeadings(body);
	const footnotes = new Map<string, string>();
	// Callouts first, on the whole note: fenced code inside a callout becomes fenced code inside its box.
	const uncommented = transformOutsideCode(body, (text) => convertComments(text, options.comments ?? "remove"));
	// Mentions on the whole note at once: each one written in Obsidian gets an anchor that no other mention has.
	const baseUrl = options.mentions?.baseUrl;
	const withMentions = baseUrl ? acrossCode(uncommented, (text) => linksToMentions(text, baseUrl)) : uncommented;
	const openProjectUrl = options.openProjectUrl;
	const mentioned = openProjectUrl ? transformOutsideCode(withMentions, (text) => linksToIssues(text, openProjectUrl)) : withMentions;
	const boxed = calloutsToMacros(mentioned);
	const safe = acrossCode(boxed, escapeUnclosedMacros);
	const withoutDefinitions = transformOutsideCode(safe, (text) => extractFootnotes(text, footnotes));
	const markdown = transformOutsideCode(withoutDefinitions, (text) => {
		let out = footnotesToMacros(text, footnotes);
		out = blockIdsToMacros(out);
		out = tasksToSymbols(out);
		out = escapeMarkdown12(out);
		out = highlightsToHtml(out);
		out = convertText(out, ctx);
		if (options.hardLineBreaks) out = hardenLineBreaks(out);
		return fillTableCells(out);
	});
	return { markdown: markdown.trim() + "\n", attachments: ctx.attachments, missing: [...ctx.missing] };
}
