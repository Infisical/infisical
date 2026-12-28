import RE2 from "re2";

import { McpMaskPattern, TMaskSpan } from "./mcp-mask-pattern";

// The CLI's cardNumberPatterns (mask.go): card brands' prefixes, 13 to 19 digits in groups of four, and American
// Express's 4-6-5. Only a number that passes the Luhn checksum is masked, so most other long digit runs, such as Discord
// or Twitter ids, stay visible.
export const MCP_CARD_NUMBER_PATTERNS = [
  String.raw`\b(?:4\d{3}|5[1-5]\d{2}|2[2-7]\d{2}|3(?:0[0-5]\d|[4-9]\d{2})|6(?:011|2\d{2}|4[4-9]\d|5\d{2}))(?:[ -]?\d{4}){2}[ -]?\d{1,4}(?:[ -]?\d{1,3})?\b`,
  String.raw`\b3[47]\d{2}[ -]?\d{6}[ -]?\d{5}\b`
];

const CARD_NUMBER_MATCHERS = MCP_CARD_NUMBER_PATTERNS.map((pattern) => ({
  find: new McpMaskPattern(pattern),
  whole: new RE2(`^(?:${pattern})$`, "u")
}));

const isSeparator = (code: number) => code === 0x20 || code === 0x2d;

const luhnValid = (text: string, start: number, end: number) => {
  let sum = 0;
  let digits = 0;
  for (let i = end - 1; i >= start; i -= 1) {
    const code = text.charCodeAt(i);
    if (code >= 0x30 && code <= 0x39) {
      let digit = code - 0x30;
      if (digits % 2 === 1) {
        digit *= 2;
        if (digit > 9) digit -= 9;
      }
      sum += digit;
      digits += 1;
    }
  }
  return sum % 10 === 0;
};

// The pattern is greedy, so a card followed or preceded by another group of digits, as in "4111 1111 1111 1111 123",
// matches as one longer number that fails the checksum. The spans between separators inside it are tried too, longest
// first, each of which must still look like a card on its own. A run of digits with no separator is never cut, so a
// long id doesn't turn into a card by dropping digits until the checksum passes.
const cardNumberIn = (text: string, start: number, end: number, whole: RE2): TMaskSpan | null => {
  if (luhnValid(text, start, end)) return [start, end];
  const starts = [start];
  const ends: number[] = [];
  for (let i = start; i < end; i += 1) {
    if (isSeparator(text.charCodeAt(i))) {
      ends.push(i);
      starts.push(i + 1);
    }
  }
  ends.push(end);
  let best: TMaskSpan | null = null;
  for (const from of starts) {
    for (const to of ends) {
      const skip = to <= from || (from === start && to === end) || (best !== null && to - from <= best[1] - best[0]);
      if (!skip && whole.test(text.slice(from, to)) && luhnValid(text, from, to)) best = [from, to];
    }
  }
  return best;
};

// The CLI's cardNumbers.FindAllIndex. onMatch runs for each candidate the patterns find.
export const findCardNumbers = (text: string, onMatch: () => void): TMaskSpan[] => {
  const valid: TMaskSpan[] = [];
  for (const { find, whole } of CARD_NUMBER_MATCHERS) {
    let pos = 0;
    while (pos < text.length) {
      const match = find.find(text, pos);
      if (!match) break;
      onMatch();
      const [start, end] = match;
      const span = cardNumberIn(text, start, end, whole);
      if (span) {
        valid.push(span);
        [, pos] = span;
      } else {
        // A group of digits before a card, as in "5555 4111 1111 1111 1111", makes the match stop short of the card's
        // end, so the search starts again at the next group rather than after the match.
        let next = start;
        while (next < end && !isSeparator(text.charCodeAt(next))) next += 1;
        pos = next < end ? next + 1 : end;
      }
    }
  }
  return valid;
};
