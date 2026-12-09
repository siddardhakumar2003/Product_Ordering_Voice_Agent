/**
 * Strips markdown the model sometimes emits (bold, italics, headers, code
 * fences, link syntax) out of whatever actually reaches the retailer — this is
 * a spoken/plain-text conversation, not a chat UI that renders markdown, so a
 * literal "**Saffola Gold**" would otherwise be read aloud (or shown) with the
 * asterisks still in it. Applied once, here, so every caller (voice, text
 * fallback, chat.js) gets the same clean text without re-implementing this.
 *
 * Also strips ordinary sentence punctuation (periods, commas, quotes, dashes,
 * etc.) — this text goes straight into TTS, which doesn't need written
 * punctuation to pace speech and can otherwise read a stray symbol aloud
 * literally. Digits keep a "." or "," directly between them (850.50, 1,000)
 * since that's a real decimal/thousands separator, not sentence punctuation.
 */
export function sanitizeReply(text) {
  if (!text) return text;
  return text
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/```/g, "").trim()) // code fences: keep content, drop fence
    .replace(/`([^`]+)`/g, "$1") // inline code
    .replace(/^\s{0,3}#{1,6}\s+/gm, "") // markdown headers
    .replace(/\*\*(.+?)\*\*/g, "$1") // **bold**
    .replace(/__(.+?)__/g, "$1") // __bold__
    .replace(/(?<!\*)\*(?!\*)([^*\n]+?)\*(?!\*)/g, "$1") // *italic*
    .replace(/(?<!_)_(?!_)([^_\n]+?)_(?!_)/g, "$1") // _italic_
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1") // [text](url) -> text
    .replace(/^\s*[-*]\s+/gm, "") // leading "- " / "* " list markers
    .replace(/[*_`#]/g, "") // anything left over (unpaired markers) — never show a stray symbol
    .replace(/(?<!\d)[.,]|[.,](?!\d)/g, "") // sentence periods/commas, but not a "." or "," with digits on BOTH sides (decimal point / thousands separator)
    .replace(/[!?;:'"()[\]{}~^_<>|।@$%&\\/]|[-–—](?!\d)/g, "") // everything else TTS doesn't need; keeps a "-" directly before a digit (e.g. negative/range use)
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}
