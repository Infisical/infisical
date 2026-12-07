import {
  canonicalizeSecretPath,
  canonicalizeSecretPathPattern,
  escapeMarkdown,
  hasDotPathSegment,
  sanitizeSqlLikeString
} from "./string";

describe("canonicalizeSecretPathPattern", () => {
  test.each([
    ["/", "/"],
    ["/**", "/**"],
    ["prod", "/prod"],
    ["prod/**", "/prod/**"],
    ["prod-*", "/prod-*"],
    ["//prod", "/prod"],
    ["/app//**", "/app/**"],
    ["/app/*/", "/app/*"],
    ["*", "*"],
    ["**", "**"],
    ["{/a,/b}", "{/a,/b}"],
    ["/app/{api,web}/**", "/app/{api,web}/**"],
    ["{/staging,/prod}/api", "{/staging,/prod}/api"],
    ["//{/staging,/prod}//api/", "/{/staging,/prod}/api"],
    ["**/prod", "**/prod"],
    ["**//prod/", "**/prod"],
    ["/app/*.env", "/app/*.env"],
    ["/app/[ab]*", "/app/[ab]*"],
    ["/app/!(tmp)/**", "/app/!(tmp)/**"]
  ])("canonicalizes %p to %p", (input, expected) => {
    expect(canonicalizeSecretPathPattern(input)).toBe(expected);
  });
});

describe("hasDotPathSegment", () => {
  test.each([
    ["/prod", false],
    ["/prod/**", false],
    ["/app/*.env", false],
    ["/prod.v2", false],
    ["/.", true],
    ["/prod/.", true],
    ["/prod/..", true],
    ["/a/../b", true],
    ["./prod", true],
    ["..", true]
  ])("reports %p as %p", (input, expected) => {
    expect(hasDotPathSegment(input)).toBe(expected);
  });
});

describe("canonicalizeSecretPath", () => {
  test.each([
    ["/", "/"],
    ["", "/"],
    ["//", "/"],
    ["/prod", "/prod"],
    ["prod", "/prod"],
    ["//prod", "/prod"],
    ["/prod/", "/prod"],
    ["/prod//", "/prod"],
    ["/app//api///svc", "/app/api/svc"],
    ["/app/**", "/app/**"]
  ])("canonicalizes %p to %p", (input, expected) => {
    expect(canonicalizeSecretPath(input)).toBe(expected);
  });
});

describe("sanitizeSqlLikeString", () => {
  test.each([
    ["plain", "plain"],
    ["https://service.ariba", "https://service.ariba"],
    ["100%", "100\\%"],
    ["%prod%", "\\%prod\\%"],
    ["foo_bar", "foo\\_bar"],
    ["a\\b", "a\\\\b"],
    ["mix_%\\", "mix\\_\\%\\\\"]
  ])("escapes LIKE wildcards in %p", (input, expected) => {
    expect(sanitizeSqlLikeString(input)).toBe(expected);
  });
});

describe("escapeMarkdown", () => {
  test("escapes an autolink so it shows as text", () => {
    expect(escapeMarkdown("<https://evil.example|click>")).toBe("\\<https://evil.example\\|click\\>");
  });

  test("escapes emphasis and links", () => {
    expect(escapeMarkdown("*bold* [link](https://evil.example)")).toBe(
      "\\*bold\\* \\[link\\]\\(https://evil.example\\)"
    );
  });

  test("keeps a multi-line comment on one line, so it can't start a heading or a list", () => {
    expect(escapeMarkdown("Title\n===\n1. step &amp;")).toBe("Title === 1. step \\&amp;");
  });
});
