// Citation link syntax shared by the chat citation rewrite (legal-citation-link-rewrite.ts) and the
// case brief's markdown parser (markdown-blocks.ts). Dependency-free on purpose: the document
// renderers import it without pulling in the Law repository and its database client.

// A surviving citation's URL is always an exact match from that turn's retrieved tool results
// (legal_citations.py's gate_unverified_legal_urls), but the surrounding syntax differs: plain
// markdown `[label](url)` is what survives when the reply isn't in "legal mode," but the normal
// legal-mode path additionally runs the gated markdown through format_legal_citation_links,
// which rewrites every `[<label> Law](url)` / `[<label> Jurisprudence](url)` into an HTML anchor
// — `<a href="url" class="legal-ref law|jurisprudence" target="_blank"><label> Law</a>` — before
// it ever reaches ilovelawyer-api. That HTML form is what a real citation (like the ones in the
// user's own report) actually looks like in `Message.content`, so both must be matched or this
// rewrite silently finds nothing to do. Mirrors assistant-message.tsx's own convertHtmlAnchors
// regex for the HTML form, so both sides agree on what counts as a citation anchor.
// The label may itself hold one level of brackets — a UK neutral citation such as
// `[*Nobahar-Cookson v The Hut Group Ltd* [2016] EWCA Civ 128 Jurisprudence](url)` — which a plain
// `[^\]]+` stops at, so the whole citation went unmatched, unrewritten and pill-less.
export const MD_LINK_RE = /\[((?:[^\[\]]|\[[^\[\]]*\])+)\]\((https?:\/\/[^)\s]+)\)/g;
export const HTML_LINK_RE = /<a\s+[^>]*href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;

// The model is instructed to suffix a citation label with a literal " Law"/" Jurisprudence"
// (see legal_prompt*.txt), but the gate step only requires a matching URL, not the suffix — so
// it's optional here too. Neither citations_resolve nor LawSvc.search expects the literal word.
export function stripCitationSuffix(label: string): string {
  return label.replace(/\s+(Law|Jurisprudence)$/i, "").trim();
}
