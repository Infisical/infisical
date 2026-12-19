export type TAnsiColor = "red" | "green" | "yellow" | "blue" | "magenta" | "cyan" | "muted";

export type TAnsiSegment = {
  text: string;
  color?: TAnsiColor;
  isBold?: boolean;
  isUnderlined?: boolean;
};

const ESCAPE = String.fromCharCode(27);
const BELL = String.fromCharCode(7);
// Color and style codes are kept as styling. Every other escape sequence (cursor movement, titles) is dropped, since a
// run executes repository code and its log must not be able to move or hide text on the page.
const SEQUENCE = new RegExp(
  `${ESCAPE}(?:\\[([0-9;]*)m|\\[[0-9;?]*[ -/]*[@-~]|\\][^${BELL}${ESCAPE}]*(?:${BELL}|${ESCAPE}\\\\)?|[@-Z\\\\-_])`,
  "g"
);

const COLORS: Record<number, TAnsiColor> = {
  30: "muted",
  31: "red",
  32: "green",
  33: "yellow",
  34: "blue",
  35: "magenta",
  36: "cyan",
  90: "muted",
  91: "red",
  92: "green",
  93: "yellow",
  94: "blue",
  95: "magenta",
  96: "cyan"
};

export const stripAnsi = (text: string) => text.replace(SEQUENCE, "");

type TStyle = Omit<TAnsiSegment, "text">;

const applyCodes = (style: TStyle, codes: string): TStyle => {
  const next = { ...style };
  const numbers = codes === "" ? [0] : codes.split(";").map(Number);
  for (let index = 0; index < numbers.length; index += 1) {
    const code = numbers[index];
    if (code === 0) {
      delete next.color;
      delete next.isBold;
      delete next.isUnderlined;
    } else if (code === 1) next.isBold = true;
    else if (code === 22) delete next.isBold;
    else if (code === 4) next.isUnderlined = true;
    else if (code === 24) delete next.isUnderlined;
    else if (code === 39) delete next.color;
    else if (COLORS[code]) next.color = COLORS[code];
    // 256-color and RGB codes carry arguments that would otherwise be read as codes of their own.
    else if (code === 38 || code === 48) index += numbers[index + 1] === 5 ? 2 : 4;
  }
  return next;
};

export const parseAnsi = (text: string): TAnsiSegment[] => {
  const segments: TAnsiSegment[] = [];
  let style: TStyle = {};
  let position = 0;
  const push = (end: number) => {
    if (end > position) segments.push({ text: text.slice(position, end), ...style });
  };
  for (const match of text.matchAll(SEQUENCE)) {
    push(match.index);
    position = match.index + match[0].length;
    if (match[1] !== undefined) style = applyCodes(style, match[1]);
  }
  push(text.length);
  return segments;
};
