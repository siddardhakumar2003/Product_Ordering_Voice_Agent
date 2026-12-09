/**
 * Pure business-rule functions — no DB, no LLM. These are the literal
 * implementation of the README's Order/Unit/Inventory/Pricing rules and are
 * unit-tested directly (tests/validators.test.js).
 */
import { createHash } from "node:crypto";

const UNIT_SYNONYMS = {
  piece: "piece",
  pieces: "piece",
  pc: "piece",
  pcs: "piece",
  bottle: "piece",
  bottles: "piece",
  box: "box",
  boxes: "box",
  carton: "box",
  cartons: "box",
  litre: "litre",
  litres: "litre",
  liter: "litre",
  liters: "litre",
  l: "litre",
  pack: "pack",
  packs: "pack",
  kg: "kg",
  kgs: "kg",
  kilo: "kg",
  kilos: "kg",
  g: "gram",
  gram: "gram",
  grams: "gram",
  sachet: "sachet",
  sachets: "sachet",
  dozen: "dozen",
  dozens: "dozen",
};

export function canonicalizeUnit(raw) {
  const key = raw.trim().toLowerCase();
  return UNIT_SYNONYMS[key] ?? key;
}

/** e.g. "1-litre pack" -> {unit:"pack", packVolumeLitres:1}; "piece" -> {unit:"piece", packVolumeLitres:null} */
export function productUnitInfo(product) {
  const raw = product.sellingUnit.trim().toLowerCase();
  const literMatch = raw.match(/^(\d+(?:\.\d+)?)-?\s*(?:litre|liter)\s*pack$/);
  if (literMatch) {
    return { unit: "pack", packVolumeLitres: Number(literMatch[1]) };
  }
  return { unit: canonicalizeUnit(raw), packVolumeLitres: null };
}

/**
 * Per the README's unit rule: for a 1-litre-pack SKU, "10 litres" legitimately
 * means 10 units. For any other pack size, a litre-denominated request is
 * ambiguous (does "5 litres" mean one 5-litre pack, or five packs?) and is
 * deliberately treated as a mismatch so the caller asks rather than guesses.
 */
export function unitMatches(requestedUnitRaw, product) {
  // upsertOrderLine always writes a line's sellingUnit back as the product's own descriptive
  // string verbatim (e.g. "1-litre pack"), so createOrder's final re-validation calls this with
  // exactly that string — which canonicalizeUnit's flat synonym lookup never reduces to "pack" (only
  // productUnitInfo's regex does, and only for product.sellingUnit, not an arbitrary requested
  // string). Without this exact-match short-circuit, every already-in-cart litre-pack SKU (P006/P007)
  // would fail its OWN final unit check and could never actually be ordered.
  if (requestedUnitRaw.trim().toLowerCase() === product.sellingUnit.trim().toLowerCase()) return true;
  const requested = canonicalizeUnit(requestedUnitRaw);
  const info = productUnitInfo(product);
  if (requested === info.unit) return true;
  if (info.unit === "pack" && info.packVolumeLitres === 1 && requested === "litre") return true;
  return false;
}

export function isPositiveInt(n) {
  return Number.isInteger(n) && n > 0;
}

export function withinStock(quantityUnits, availableStockUnits) {
  return quantityUnits <= availableStockUnits;
}

export function meetsMoq(quantityUnits, moqUnits) {
  return quantityUnits >= moqUnits;
}

export function round2(n) {
  return Math.round(n * 100) / 100;
}

export function computeLineValue(quantityUnits, unitPriceInr) {
  return round2(quantityUnits * unitPriceInr);
}

export function recomputeOrderValue(lines) {
  return round2(lines.reduce((sum, l) => sum + l.lineValueInr, 0));
}

/**
 * The single validator both `validateQuantity` (gateway tool) and `createOrder`'s
 * final re-check call — one definition, checked twice (at proposal time and at
 * write time), so nothing can slip through between a readback and a confirmation.
 *
 * @returns {{valid: boolean, reason?: "invalid_quantity"|"unit_mismatch"|"below_moq"|"exceeds_stock"}}
 */
export function validateQuantityAgainstProduct(product, quantityUnits, sellingUnitRaw, availableStockUnits) {
  if (!isPositiveInt(quantityUnits)) return { valid: false, reason: "invalid_quantity" };
  if (!unitMatches(sellingUnitRaw, product)) return { valid: false, reason: "unit_mismatch" };
  if (!meetsMoq(quantityUnits, product.moqUnits)) return { valid: false, reason: "below_moq" };
  if (!withinStock(quantityUnits, availableStockUnits)) return { valid: false, reason: "exceeds_stock" };
  return { valid: true };
}

/** Stable fingerprint of order contents, used to detect post-readback edits (CS17). */
export function hashLines(lines) {
  const payload = lines
    .map((l) => `${l.skuId}:${l.quantityUnits}:${l.sellingUnit}`)
    .sort()
    .join("|");
  return createHash("sha256").update(payload).digest("hex");
}

/**
 * The confirmation gate: an order can only be written if it was read back,
 * verbatim-confirmed, and untouched since.
 * @returns {{ok: boolean, reason?: "no_readback_issued"|"not_confirmed"|"empty_order"|"lines_changed_since_readback"}}
 */
export function canCreateOrder(orderState) {
  if (orderState.orderPlaced) return { ok: false, reason: "order_already_placed" };
  if (orderState.lines.length === 0) return { ok: false, reason: "empty_order" };
  if (!orderState.confirmationRequested) return { ok: false, reason: "no_readback_issued" };
  if (!orderState.confirmed) return { ok: false, reason: "not_confirmed" };
  if (hashLines(orderState.lines) !== orderState.readbackHash) {
    return { ok: false, reason: "lines_changed_since_readback" };
  }
  return { ok: true };
}
