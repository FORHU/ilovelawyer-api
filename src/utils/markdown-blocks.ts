import { HTML_LINK_RE, MD_LINK_RE, stripCitationSuffix } from "./legal-citation-link-syntax";

// A small, hand-written markdown reader for the AI text the document renderers print (the case
// brief's Facts / Red Team / findings, and chat-drafted documents). It turns text into blocks of
// inline runs so a PDF or Word renderer can draw real headings, lists, bold, italics and links
// instead of printing `#`, `**`, `- ` and raw `<a …>` anchors. It covers what the models actually
// write, not all of CommonMark: anything it doesn't understand stays readable as plain text, and
// an unmatched `*` or `_` stays as a literal character.

export interface InlineRun {
  text: string;
  bold?: boolean;
  italic?: boolean;
  /** Absolute http(s) URL only — a relative href (a Library route) has nowhere to go from a file. */
  link?: string;
}

export interface MarkdownListItem {
  /** 0 for a top-level item, 1+ for nested items. */
  level: number;
  ordered: boolean;
  /** Line breaks inside the item are kept as "\n" in run text; a renderer may fold them to spaces. */
  runs: InlineRun[];
}

export type MarkdownBlock =
  /** `depth` is the markdown depth (1 for `#`, 2 for `##`, …); callers map it to their own levels. */
  | { type: "heading"; depth: number; text: string }
  /** Line breaks inside the paragraph are kept as "\n" in run text. */
  | { type: "paragraph"; runs: InlineRun[] }
  /** `start` is the first number of a numbered list ("3." → 3); bulleted lists ignore it. */
  | { type: "list"; ordered: boolean; start: number; items: MarkdownListItem[] }
  /** A GFM pipe table, cells already reduced to plain text. */
  | { type: "table"; headers: string[]; rows: string[][] };

// ---------------------------------------------------------------------------------------------
// Block level
// ---------------------------------------------------------------------------------------------

const FENCE_RE = /^\s*(```|~~~)/;
const RULE_RE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const BLOCKQUOTE_RE = /^(\s*>\s?)+/;
const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.*?)(\s+#+)?\s*$/;
const LIST_ITEM_RE = /^(\s*)([-*+]|(\d{1,9})[.)])\s+(.*)$/;
const TABLE_SEPARATOR_RE = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/;

/** Removes the wrapping the models put around text that never belongs in a Word/PDF file: code
 * fences (```markdown around a whole draft — the content inside is kept), `---` horizontal rules
 * and `>` blockquote markers. */
export function stripMarkdownNoise(content: string): string {
  return content
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .filter((line) => !FENCE_RE.test(line) && !RULE_RE.test(line))
    .map((line) => line.replace(BLOCKQUOTE_RE, ""))
    .join("\n");
}

function indentWidth(whitespace: string): number {
  return whitespace.replace(/\t/g, "    ").length;
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "");
  return trimmed.split(/(?<!\\)\|/).map((cell) => inlineToPlainText(cell.replace(/\\\|/g, "|")));
}

function isTableStart(lines: string[], i: number): boolean {
  return lines[i]!.includes("|") && i + 1 < lines.length && lines[i + 1]!.includes("-") && TABLE_SEPARATOR_RE.test(lines[i + 1]!);
}

interface OpenItem {
  level: number;
  ordered: boolean;
  /** Column where the item's text starts — continuation lines indented this far belong to it. */
  contentIndent: number;
  lines: string[];
}

export interface MarkdownBlockOptions {
  /** Keep each line's leading whitespace (a drafted document's indented signature or notary block).
   * Off for the brief, where every paragraph is flowing text. */
  keepIndent?: boolean;
}

/** Reads markdown into blocks. Headings, paragraphs, bulleted/numbered (and nested) lists and pipe
 * tables are recognized; fences, rules and blockquote markers are dropped (see stripMarkdownNoise). */
export function markdownToBlocks(content: string, options: MarkdownBlockOptions = {}): MarkdownBlock[] {
  const lines = stripMarkdownNoise(content).split("\n");
  const clean = (line: string) => (options.keepIndent ? line.trimEnd() : line.trim());
  const blocks: MarkdownBlock[] = [];

  let paragraph: string[] = [];
  let list: { ordered: boolean; start: number; items: OpenItem[]; indents: number[] } | null = null;
  let blankBefore = false;

  const flushParagraph = () => {
    if (paragraph.length) blocks.push({ type: "paragraph", runs: parseInline(paragraph.join("\n")) });
    paragraph = [];
  };
  const flushList = () => {
    if (list) {
      blocks.push({
        type: "list",
        ordered: list.ordered,
        start: list.start,
        items: list.items.map((item) => ({
          level: item.level,
          ordered: item.ordered,
          runs: parseInline(item.lines.join("\n")),
        })),
      });
    }
    list = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;

    if (!line.trim()) {
      flushParagraph();
      blankBefore = true;
      continue;
    }

    const heading = HEADING_RE.exec(line);
    if (heading) {
      flushParagraph();
      flushList();
      blocks.push({ type: "heading", depth: heading[1]!.length, text: inlineToPlainText(heading[2]!) });
      blankBefore = false;
      continue;
    }

    if (isTableStart(lines, i)) {
      flushParagraph();
      flushList();
      const headers = splitTableRow(line);
      const rows: string[][] = [];
      i += 2;
      for (; i < lines.length && lines[i]!.trim() && lines[i]!.includes("|"); i++) rows.push(splitTableRow(lines[i]!));
      i -= 1;
      blocks.push({ type: "table", headers, rows });
      blankBefore = false;
      continue;
    }

    // As in CommonMark, a numbered item can only interrupt a paragraph when it starts at 1, so a
    // hard-wrapped line that begins "2024. The contract…" stays part of its paragraph.
    const listMatch = LIST_ITEM_RE.exec(line);
    const item = listMatch && !(paragraph.length > 0 && listMatch[3] !== undefined && Number(listMatch[3]) !== 1) ? listMatch : null;
    if (item) {
      flushParagraph();
      const indent = indentWidth(item[1]!);
      const ordered = item[3] !== undefined;
      // A top-level item of the other kind (bullets → numbers) starts a new list, as in CommonMark.
      if (list && indent <= list.indents[0]! && ordered !== list.ordered) flushList();
      if (!list) {
        list = { ordered, start: ordered ? Number(item[3]) : 1, items: [], indents: [indent] };
      }
      // Nesting: deeper than the current item's marker opens a level, shallower closes levels.
      const { indents } = list;
      if (indent > indents[indents.length - 1]!) {
        indents.push(indent);
      } else {
        while (indents.length > 1 && indent < indents[indents.length - 1]!) indents.pop();
      }
      list.items.push({
        level: indents.length - 1,
        ordered,
        contentIndent: indent + item[2]!.length + 1,
        lines: [item[4]!.trim()],
      });
      blankBefore = false;
      continue;
    }

    if (list) {
      const current = list.items[list.items.length - 1]!;
      const indent = indentWidth(/^\s*/.exec(line)![0]);
      // A line right under an item (lazy continuation) or indented to its text belongs to it;
      // anything else after a blank line ends the list.
      if (!blankBefore || indent >= current.contentIndent) {
        current.lines.push(clean(line));
        blankBefore = false;
        continue;
      }
      flushList();
    }

    paragraph.push(clean(line));
    blankBefore = false;
  }

  flushParagraph();
  flushList();
  return blocks;
}

// ---------------------------------------------------------------------------------------------
// Inline level
// ---------------------------------------------------------------------------------------------

// Placeholders stand in for links and literal spans while emphasis is matched, so a `*` inside a
// link label or a code span never pairs with one outside it.
const PH_OPEN = "\u0001";
const PH_CLOSE = "\u0002";
const PLACEHOLDER_RE = /\u0001(\d+)\u0002/;

type Atom = { kind: "literal"; text: string } | { kind: "link"; runs: InlineRun[]; href?: string; citation: boolean };

const ANY_ANCHOR_RE = /<a\b[^>]*>([\s\S]*?)<\/a>/gi;
const ANY_MD_LINK_RE = /!?\[((?:[^\[\]]|\[[^\[\]]*\])+)\]\(([^)\s]*)(?:\s+"[^"]*")?\)/g;
const CODE_SPAN_RE = /(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g;
const ESCAPE_RE = /\\([\\`*_{}[\]()#+\-.!|>~])/g;
const BREAK_TAG_RE = /<br\s*\/?>/gi;
// Known HTML element names only, so a drafter's `<Full Name>` placeholder or a "<5 years" stays.
const HTML_TAG_RE =
  /<\/?(?:a|abbr|b|blockquote|br|caption|center|cite|code|col|colgroup|dd|del|details|div|dl|dt|em|figcaption|figure|font|h[1-6]|hr|i|img|ins|kbd|li|mark|ol|p|pre|q|s|section|small|span|strike|strong|sub|summary|sup|table|tbody|td|tfoot|th|thead|tr|u|ul)(?=[\s/>])(?:\s[^<>]*)?\/?>/gi;
const STRIKE_RE = /~~(?=\S)([\s\S]*?\S)~~/g;
const JURISPRUDENCE_SUFFIX_RE = /\sJurisprudence[*_]*\s*$/i;
const LAW_SUFFIX_RE = /\sLaw[*_]*\s*$/i;
const LIBRARY_HREF_RE = /^\/homepage\/library\//;

/** Whether a link is one of the chat's citations (shown as the authority's name only, in italics).
 * A `legal-ref` anchor always is. Otherwise the model's label suffix decides: " Jurisprudence" is
 * never part of a real link text, but " Law" can be ("Family Law"), so it only counts when the
 * label names a numbered instrument ("Labor Code Art. 294 Law") or the href is a Library route. */
function isCitationLink(label: string, href: string | undefined, legalRefClass: boolean): boolean {
  if (legalRefClass || JURISPRUDENCE_SUFFIX_RE.test(label)) return true;
  if (!LAW_SUFFIX_RE.test(label)) return false;
  return /\d/.test(label) || (href !== undefined && LIBRARY_HREF_RE.test(href));
}
const LEGAL_REF_CLASS_RE = /\bclass\s*=\s*["'][^"']*\blegal-ref\b/i;

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

function decodeEntities(text: string): string {
  return text.replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (full, code: string) => {
    if (code[0] === "#") {
      const n = code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : full;
    }
    return ENTITIES[code.toLowerCase()] ?? full;
  });
}

/** The label a citation link shows: the authority's name without the " Law"/" Jurisprudence"
 * suffix the model adds — also when the suffix sits inside trailing emphasis (`*X Jurisprudence*`). */
function citationLabel(label: string): string {
  const [, body, tail] = /^([\s\S]*?)([*_]*)$/.exec(label)!;
  return stripCitationSuffix(body!) + tail;
}

function isWhitespace(ch: string | undefined): boolean {
  return ch === undefined || /\s/.test(ch);
}

function isPunctuation(ch: string | undefined): boolean {
  return ch !== undefined && /[!-/:-@[-`{-~\p{P}\p{S}]/u.test(ch);
}

type Mark = "b" | "i";
type Node =
  | { kind: "text"; text: string }
  | { kind: "atom"; atom: Atom }
  | {
      kind: "delim";
      ch: "*" | "_";
      count: number;
      original: number;
      canOpen: boolean;
      canClose: boolean;
      active: boolean;
      opens: Mark[];
      closes: Mark[];
    };

function tokenize(source: string, atoms: Atom[]): Node[] {
  const nodes: Node[] = [];
  let text = "";
  const flush = () => {
    if (text) nodes.push({ kind: "text", text });
    text = "";
  };
  for (let i = 0; i < source.length; ) {
    const ch = source[i]!;
    if (ch === PH_OPEN) {
      const m = PLACEHOLDER_RE.exec(source.slice(i));
      if (m && m.index === 0) {
        flush();
        nodes.push({ kind: "atom", atom: atoms[Number(m[1])]! });
        i += m[0].length;
        continue;
      }
    }
    if (ch === "*" || ch === "_") {
      let j = i;
      while (source[j] === ch) j++;
      const prev = source[i - 1];
      const next = source[j];
      const leftFlanking = !isWhitespace(next) && (!isPunctuation(next) || isWhitespace(prev) || isPunctuation(prev));
      const rightFlanking = !isWhitespace(prev) && (!isPunctuation(prev) || isWhitespace(next) || isPunctuation(next));
      // `_` may not open or close inside a word, so snake_case and ____ blanks stay literal.
      const canOpen = ch === "*" ? leftFlanking : leftFlanking && (!rightFlanking || isPunctuation(prev));
      const canClose = ch === "*" ? rightFlanking : rightFlanking && (!leftFlanking || isPunctuation(next));
      flush();
      const count = j - i;
      nodes.push({ kind: "delim", ch, count, original: count, canOpen, canClose, active: true, opens: [], closes: [] });
      i = j;
      continue;
    }
    text += ch;
    i++;
  }
  flush();
  return nodes;
}

/** Pairs `*`/`_` delimiter runs into bold (2) and italic (1) spans, CommonMark-style: a closer
 * looks back for the nearest usable opener of the same character; whatever isn't paired is kept
 * as literal text. */
function matchEmphasis(nodes: Node[]) {
  for (let c = 0; c < nodes.length; c++) {
    const closer = nodes[c]!;
    if (closer.kind !== "delim" || !closer.canClose) continue;
    while (closer.count > 0) {
      let o = c - 1;
      for (; o >= 0; o--) {
        const opener = nodes[o]!;
        if (opener.kind !== "delim" || !opener.active || !opener.canOpen || opener.count === 0) continue;
        if (opener.ch !== closer.ch) continue;
        const ruleOfThree =
          (opener.canClose || closer.canOpen) &&
          (opener.original + closer.original) % 3 === 0 &&
          !(opener.original % 3 === 0 && closer.original % 3 === 0);
        if (!ruleOfThree) break;
      }
      if (o < 0) break;
      const opener = nodes[o] as Extract<Node, { kind: "delim" }>;
      const use = opener.count >= 2 && closer.count >= 2 ? 2 : 1;
      opener.count -= use;
      closer.count -= use;
      const mark: Mark = use === 2 ? "b" : "i";
      opener.opens.push(mark);
      closer.closes.push(mark);
      for (let k = o + 1; k < c; k++) {
        const between = nodes[k]!;
        if (between.kind === "delim") between.active = false;
      }
    }
  }
}

/** Appends a run, joining it to the previous one when the formatting is the same; empty runs and
 * false/undefined flags are dropped so runs compare cleanly. */
function appendRun(runs: InlineRun[], run: InlineRun) {
  if (!run.text) return;
  const last = runs[runs.length - 1];
  if (last && !!last.bold === !!run.bold && !!last.italic === !!run.italic && last.link === run.link) {
    last.text += run.text;
  } else {
    runs.push({
      text: run.text,
      ...(run.bold ? { bold: true } : {}),
      ...(run.italic ? { italic: true } : {}),
      ...(run.link ? { link: run.link } : {}),
    });
  }
}

/** Joins adjacent runs that share formatting (e.g. after concatenating two parsed pieces). */
export function mergeRuns(runs: InlineRun[]): InlineRun[] {
  const merged: InlineRun[] = [];
  for (const run of runs) appendRun(merged, run);
  return merged;
}

function emit(nodes: Node[]): InlineRun[] {
  const runs: InlineRun[] = [];
  let bold = 0;
  let italic = 0;
  const push = (run: InlineRun) => appendRun(runs, run);
  for (const node of nodes) {
    if (node.kind === "text") {
      push({ text: decodeEntities(node.text), bold: bold > 0, italic: italic > 0 });
    } else if (node.kind === "atom") {
      const { atom } = node;
      if (atom.kind === "literal") {
        push({ text: atom.text, bold: bold > 0, italic: italic > 0 });
        continue;
      }
      for (const run of atom.runs) {
        push({
          text: run.text,
          bold: run.bold || bold > 0,
          italic: run.italic || italic > 0 || atom.citation,
          link: atom.href,
        });
      }
    } else {
      // Closing marks use the run's first characters, opening marks its last ones.
      for (const mark of node.closes) {
        if (mark === "b") bold--;
        else italic--;
      }
      if (node.count > 0) push({ text: node.ch.repeat(node.count), bold: bold > 0, italic: italic > 0 });
      for (const mark of node.opens) {
        if (mark === "b") bold++;
        else italic++;
      }
    }
  }
  return runs;
}

/** Inline markdown → runs: bold, italic, bold+italic, links (markdown and the chat's HTML citation
 * anchors). A citation link (class `legal-ref`, or a label ending in Law/Jurisprudence) shows the
 * authority's name only, in italics. Only absolute http(s) hrefs become links; a relative href
 * keeps just its label. Code-span backticks, strikethrough markers and any other HTML tag are
 * dropped; their text is kept. */
export function parseInline(source: string): InlineRun[] {
  const atoms: Atom[] = [];
  const hold = (atom: Atom) => {
    atoms.push(atom);
    return `${PH_OPEN}${atoms.length - 1}${PH_CLOSE}`;
  };
  // A label is parsed right away against the same atoms, so a code span or escape inside it (held
  // as a placeholder by then) keeps its text.
  const link = (rawLabel: string, rawHref: string | undefined, legalRefClass: boolean): string => {
    const label = rawLabel.replace(BREAK_TAG_RE, " ").replace(HTML_TAG_RE, "").replace(STRIKE_RE, "$1");
    const citation = isCitationLink(label, rawHref, legalRefClass);
    const href = rawHref && /^https?:\/\//i.test(rawHref) ? rawHref : undefined;
    return hold({ kind: "link", runs: parseNodes(citation ? citationLabel(label) : label, atoms), href, citation });
  };

  const prepared = source
    .replace(/[\u0001\u0002]/g, "")
    .replace(CODE_SPAN_RE, (_full, _ticks: string, code: string) => hold({ kind: "literal", text: code.trim() }))
    .replace(ESCAPE_RE, (_full, ch: string) => hold({ kind: "literal", text: ch }))
    .replace(HTML_LINK_RE, (full: string, href: string, label: string) => link(label, href, LEGAL_REF_CLASS_RE.test(full)))
    .replace(ANY_ANCHOR_RE, (full: string, label: string) =>
      link(label, /\bhref\s*=\s*["']([^"']*)["']/i.exec(full)?.[1], LEGAL_REF_CLASS_RE.test(full)),
    )
    .replace(MD_LINK_RE, (_full, label: string, href: string) => link(label, href, false))
    .replace(ANY_MD_LINK_RE, (_full, label: string, href: string) => link(label, href, false))
    .replace(BREAK_TAG_RE, " ")
    .replace(HTML_TAG_RE, "")
    .replace(STRIKE_RE, "$1");

  return parseNodes(prepared, atoms);
}

function parseNodes(source: string, atoms: Atom[]): InlineRun[] {
  const nodes = tokenize(source, atoms);
  matchEmphasis(nodes);
  return emit(nodes);
}

/** Text of runs with line breaks folded to spaces — what a single-line cell or heading shows. */
export function runsToPlainText(runs: InlineRun[]): string {
  return runs
    .map((r) => r.text)
    .join("")
    .replace(/\s*\n\s*/g, " ")
    .trim();
}

/** The marker each list item shows: "" for a bullet, "1. " / "2. " … for a numbered item, counted
 * per nesting level and restarted whenever a shallower item comes between. */
export function listItemLabels(list: Extract<MarkdownBlock, { type: "list" }>): string[] {
  const counters: number[] = [];
  return list.items.map((item) => {
    counters.length = item.level + 1;
    if (!item.ordered) {
      counters[item.level] = 0;
      return "";
    }
    const first = item.level === 0 ? list.start : 1;
    counters[item.level] = counters[item.level] ? counters[item.level]! + 1 : first;
    return `${counters[item.level]}. `;
  });
}

/** One value's inline markdown/HTML reduced to plain text: emphasis markers dropped, anchors
 * reduced to their label. Inline only — a value such as "> 30 days", "- PHP 5,000" or "---" is
 * data, not a blockquote, list item or rule, so it is kept as written. For table cells. */
export function inlineToPlainText(content: string): string {
  return content ? runsToPlainText(parseInline(content)) : "";
}
