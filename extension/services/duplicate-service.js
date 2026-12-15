/**
 * Bulk AWB parser preserving strings & leading zeros while rejecting scientific notation
 * and malformed tokens.
 */

// Matches spreadsheet scientific notation like 1.23E+11, 9.87e12, 1E+10
const SCIENTIFIC_NOTATION_RE = /^[+-]?\d+(?:\.\d+)?e[+-]?\d+$/i;
const CONTROL_CHARS_RE = /[\x00-\x1F\x7F]/;

/**
 * Parse raw pasted bulk AWB text (newlines, tabs, spaces, commas, semicolons, Excel columns).
 * Never coerces AWB values to JS Number.
 */
export function parseBulkAwbs(rawText) {
  if (typeof rawText !== "string" || !rawText.trim()) {
    return {
      totalImported: 0,
      uniqueAwbs: [],
      uniqueCount: 0,
      inInputDuplicateCount: 0,
      invalidCount: 0,
      invalidEntries: [],
      duplicateEntries: [],
    };
  }

  // Split by newlines, commas, tabs, spaces, semicolons
  const rawTokens = rawText.split(/[\r\n,\t; ]+/);
  const nonEmptyTokens = rawTokens.map((t) => t.trim()).filter((t) => t.length > 0);

  const seen = new Set();
  const uniqueAwbs = [];
  const invalidEntries = [];
  const duplicateEntries = [];

  for (const token of nonEmptyTokens) {
    if (CONTROL_CHARS_RE.test(token)) {
      invalidEntries.push({ value: token, reason: "Contains control characters" });
      continue;
    }
    if (SCIENTIFIC_NOTATION_RE.test(token)) {
      invalidEntries.push({
        value: token,
        reason: "Spreadsheet scientific notation detected; fix source formatting",
      });
      continue;
    }
    if (token.startsWith("=") || token.startsWith("@")) {
      invalidEntries.push({
        value: token,
        reason: "Formula prefix character is not a valid AWB",
      });
      continue;
    }
    if (token.length > 128) {
      invalidEntries.push({
        value: token.slice(0, 32) + "...",
        reason: "Exceeds maximum 128 character length",
      });
      continue;
    }

    if (seen.has(token)) {
      duplicateEntries.push(token);
      continue;
    }
    seen.add(token);
    uniqueAwbs.push(token);
  }

  return {
    totalImported: nonEmptyTokens.length,
    uniqueAwbs,
    uniqueCount: uniqueAwbs.length,
    inInputDuplicateCount: duplicateEntries.length,
    invalidCount: invalidEntries.length,
    invalidEntries: invalidEntries.slice(0, 100),
    duplicateEntries: duplicateEntries.slice(0, 100),
  };
}

/**
 * Generate `count` unique 12-digit sample AWB strings using a monotonic sequence
 * offset plus random/timestamp entropy so repeated clicks never collide.
 */
export function generateUniqueSampleAwbs(startSeq = 1, count = 10, nowMs = Date.now()) {
  const results = [];
  const timeSlice = String(nowMs).slice(-4);
  const randBytes = new Uint32Array(count);
  if (typeof crypto !== "undefined" && crypto.getRandomValues) {
    crypto.getRandomValues(randBytes);
  } else {
    for (let i = 0; i < count; i++) {
      randBytes[i] = Math.floor(Math.random() * 1000000);
    }
  }
  for (let i = 0; i < count; i++) {
    const seq = Number(startSeq) + i;
    const prefix = String(10 + (randBytes[i] % 89)); // 2 digits (10..98)
    const seqPart = String(seq % 1000000).padStart(6, "0"); // 6 monotonic digits
    results.push(`${prefix}${timeSlice}${seqPart}`);
  }
  return {
    awbs: results,
    nextSeq: Number(startSeq) + count,
  };
}
