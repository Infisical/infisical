export type TJsonElementScan = { ok: true; elements: number } | { ok: false; reason: "too-many-elements" | "too-deep" };

// Counts the `{`, `[` and `,` outside strings, without parsing. JSON.parse holds up to about 13 times a reply's size
// (a 2 MiB `[[],[],…]` takes 26.7 MiB), so a reply is refused on this count before anything parses it.
export const scanJsonElements = (text: string, budget: { maxElements: number; maxDepth: number }): TJsonElementScan => {
  let elements = 0;
  let depth = 0;
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (inString) {
      if (code === 0x5c) i += 1;
      else if (code === 0x22) inString = false;
    } else if (code === 0x22) {
      inString = true;
    } else if (code === 0x7b || code === 0x5b) {
      elements += 1;
      depth += 1;
      if (depth > budget.maxDepth) return { ok: false, reason: "too-deep" };
      if (elements > budget.maxElements) return { ok: false, reason: "too-many-elements" };
    } else if (code === 0x2c) {
      elements += 1;
      if (elements > budget.maxElements) return { ok: false, reason: "too-many-elements" };
    } else if ((code === 0x7d || code === 0x5d) && depth > 0) {
      depth -= 1;
    }
  }
  return { ok: true, elements };
};
