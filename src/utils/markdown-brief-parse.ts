import { stripCitationSuffix } from "./legal-citation-link-rewrite";
import type { BriefBlock } from "./case-brief-document";

export interface InlineRun {
  text: string;
  bold?: boolean;
  italic?: boolean;
  link?: string;
}

// Mirrors legal-citation-link-rewrite.ts's HTML_LINK_RE / the app's convertHtmlAnchors — the AI's
// legal-mode citation anchors are the one piece of raw HTML that reaches brief text; everything
// else synthesized here is plain markdown.
const HTML_ANCHOR_RE = /<a\s+[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;

function htmlAnchorsToMarkdownLinks(text: string): string {
  return text.replace(HTML_ANCHOR_RE, (_full, href: string, label: string) => `[${label}](${href})`);
}

function stripStrayHtmlTags(text: string): string {
  return text.replace(/<\/?[a-z][^>]*>/gi, "");
}

// Checked in this order so a link's label (which may itself contain `**`/`*`) is consumed whole
// before bold/italic get a chance to match inside it.
const INLINE_TOKEN_RE = /\[([^\[\]]+)\]\((https?:\/\/[^)\s]+)\)|\*\*([^*]+)\*\*|\*([^*]+)\*|_([^_]+)_/g;

/** Splits one line of (already block-level-stripped) text into runs carrying bold/italic/link,
 * for renderers that need per-run fonts/hyperlinks instead of a single opaque string. */
export function parseInlineRuns(rawText: string): InlineRun[] {
  const text = stripStrayHtmlTags(htmlAnchorsToMarkdownLinks(rawText));
  const runs: InlineRun[] = [];
  let lastIndex = 0;

  for (const match of text.matchAll(INLINE_TOKEN_RE)) {
    const index = match.index!;
    if (index > lastIndex) runs.push({ text: text.slice(lastIndex, index) });

    const [, linkLabel, linkHref, bold, italicStar, italicUnderscore] = match;
    if (linkHref) {
      runs.push({ text: stripCitationSuffix(linkLabel!), link: linkHref });
    } else if (bold !== undefined) {
      runs.push({ text: bold, bold: true });
    } else {
      runs.push({ text: (italicStar ?? italicUnderscore)!, italic: true });
    }
    lastIndex = index + match[0].length;
  }
  if (lastIndex < text.length) runs.push({ text: text.slice(lastIndex) });

  // An empty/whitespace-only line still needs one run so callers (e.g. a list item) have
  // something to render — never return an empty array.
  return runs.length > 0 ? runs : [{ text }];
}

const HEADING_RE = /^(#{1,6})\s+(.*)$/;
const BULLET_RE = /^[-*]\s+(.*)$/;
const ORDERED_RE = /^\d+[.)]\s+(.*)$/;

function headingText(markdownHeading: string): string {
  // Headings render as plain text (no per-run bold/italic/links), so inline runs are flattened
  // back to their text — this still strips the `**`/`*`/HTML-anchor syntax the heading can carry.
  return parseInlineRuns(markdownHeading)
    .map((r) => r.text)
    .join("");
}

/** Turns one AI-authored field (Facts, Red Team memo, etc.) into brief blocks: headings become
 * `heading3` (the AI's own `#`-`######` levels all flatten to this one sub-heading level, since
 * the brief's sections already own `heading1`/`heading2`), consecutive bullet/numbered lines
 * become one `list` block, and everything else is a `paragraph` of inline runs. Blank lines are
 * block separators, matching the old paragraphsFrom()'s blank-line-delimited paragraphs. */
export function parseMarkdownBlocks(text: string): BriefBlock[] {
  const blocks: BriefBlock[] = [];
  let paragraphLines: string[] = [];
  let listItems: InlineRun[][] = [];
  let listOrdered = false;

  const flushParagraph = () => {
    if (paragraphLines.length === 0) return;
    blocks.push({ type: "paragraph", runs: parseInlineRuns(paragraphLines.join(" ")) });
    paragraphLines = [];
  };
  const flushList = () => {
    if (listItems.length === 0) return;
    blocks.push({ type: "list", ordered: listOrdered, items: listItems });
    listItems = [];
  };

  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line) {
      flushParagraph();
      flushList();
      continue;
    }

    const heading = line.match(HEADING_RE);
    if (heading) {
      flushParagraph();
      flushList();
      blocks.push({ type: "heading3", text: headingText(heading[2]!) });
      continue;
    }

    const bullet = line.match(BULLET_RE);
    const ordered = bullet ? null : line.match(ORDERED_RE);
    if (bullet || ordered) {
      flushParagraph();
      const isOrdered = !!ordered;
      if (listItems.length > 0 && listOrdered !== isOrdered) flushList();
      listOrdered = isOrdered;
      listItems.push(parseInlineRuns((bullet ?? ordered)![1]!));
      continue;
    }

    flushList();
    paragraphLines.push(line);
  }
  flushParagraph();
  flushList();

  return blocks;
}
