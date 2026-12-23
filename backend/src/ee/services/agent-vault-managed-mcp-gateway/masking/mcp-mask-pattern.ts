import RE2 from "re2";

export type TMaskSpan = [start: number, end: number];

const afterEmptyMatch = (text: string, index: number) => {
  const code = text.charCodeAt(index);
  const next = text.charCodeAt(index + 1);
  const isPair = code >= 0xd800 && code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
  return index + (isPair ? 2 : 1);
};

// One compiled pattern, searched as Go's regexp searches: leftmost-first, against the whole text.
export class McpMaskPattern {
  private readonly regex: RE2;

  constructor(source: string) {
    this.regex = new RE2(source, "gu");
  }

  find(text: string, from: number): TMaskSpan | null {
    if (from > text.length) return null;
    this.regex.lastIndex = from;
    const match = this.regex.exec(text);
    return match ? [match.index, match.index + match[0].length] : null;
  }

  // Every match, empty ones included, as Go's FindAllIndex finds them. onMatch runs for each, so a caller can stop at a
  // cap before the list grows.
  findAll(text: string, onMatch: () => void): TMaskSpan[] {
    const found: TMaskSpan[] = [];
    let from = 0;
    for (;;) {
      const span = this.find(text, from);
      if (!span) return found;
      onMatch();
      found.push(span);
      from = span[1] > span[0] ? span[1] : afterEmptyMatch(text, span[1]);
    }
  }
}
