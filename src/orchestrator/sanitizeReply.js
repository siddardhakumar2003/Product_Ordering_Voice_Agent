/**
 * Strips markdown the model sometimes emits (bold, italics, headers, code
 * fences, link syntax) out of whatever actually reaches the retailer — this is
 * a spoken/plain-text conversation, not a chat UI that renders markdown, so a
 * literal "**Saffola Gold**" would otherwise be read aloud (or shown) with the
 * asterisks still in it. Applied once, here, so every caller (voice, text
 * fallback, chat.js) gets the same clean text without re-implementing this.
 *
 * Also strips symbols that are genuinely unnecessary for a spoken reply (stray
 * markdown leftovers, quotes, brackets, currency/typographic symbols, a dash
 * not attached to a digit) — but keeps ordinary sentence punctuation (. , ? !
 * : and the Hindi danda ।), since that's what actually paces TTS speech and
 * makes the plain-text transcript readable; stripping it was removing
 * something required, not something unnecessary.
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
    .replace(/[;'"()[\]{}~^<>|@$%&\\/]|[-–—](?!\d)/g, "") // genuinely unnecessary: quotes/brackets/currency-ish symbols, keeps "-" directly before a digit (negative/range use)
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}
