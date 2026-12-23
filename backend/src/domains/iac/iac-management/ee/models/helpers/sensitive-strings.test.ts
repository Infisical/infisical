import { describe, expect, test } from "vitest";

import { IacPlanDocument } from "../iac-plan-document";
import { sensitiveStringsOf } from "./sensitive-strings";

describe("sensitiveStringsOf", () => {
  test("keeps a plain value and drops one too short to mask", () => {
    expect(sensitiveStringsOf("hunter22", false)).toEqual(["hunter22"]);
    expect(sensitiveStringsOf("abc", false)).toEqual([]);
  });

  test("keeps a multi-line value whole, never one line of it", () => {
    const pem = "-----BEGIN KEY-----\nMIIEsecretbody\n-----END KEY-----";
    expect(sensitiveStringsOf(pem, false)).toEqual([pem]);
  });

  test("decodes a heredoc", () => {
    expect(sensitiveStringsOf("<<EOT\nsecret-canary\nEOT", true)).toContain("secret-canary\n");
    expect(sensitiveStringsOf("<<EOT\nsecret-canary\nEOT", true)).toContain("secret-canary");
  });

  test("strips the common indent of an indented heredoc", () => {
    const strings = sensitiveStringsOf("<<-EOT\n    first-line\n      second-line\n    EOT\n", true);
    expect(strings).toContain("first-line\n  second-line\n");
    expect(strings).toContain("first-line\n  second-line");
  });

  test("strips Unicode spaces from an indented heredoc, one per character, as HCL does", () => {
    const strings = sensitiveStringsOf("<<-EOT\n\u00a0secret-canary\n  second-line\nEOT", true);
    expect(strings).toContain("secret-canary\n second-line\n");
  });

  test("keeps a quoted member after a heredoc whose quote never closes", () => {
    const value = '{\n  a = <<EOT\n"\\\nEOT\n  b = "secret-canary"\n}';
    expect(sensitiveStringsOf(value, true)).toContain("secret-canary");
    expect(sensitiveStringsOf('{\n  a = <<EOT\nsay "hi\nEOT\n  b = "secret-canary"\n}', true)).toContain(
      "secret-canary"
    );
  });

  test("decodes every heredoc of a collection, CRLF included", () => {
    const strings = sensitiveStringsOf("{\r\n  a = <<A\r\nalpha-one\r\nA\r\n  b = <<B\r\nbravo-two\r\nB\r\n}", true);
    expect(strings).toContain("alpha-one\n");
    expect(strings).toContain("bravo-two\n");
  });

  test("unescapes literal template markers in a heredoc", () => {
    expect(sensitiveStringsOf(`<<EOT\npa$\${ss}%%{w}\nEOT`, true)).toContain(`pa\${ss}%{w}\n`);
  });

  test("decodes HCL escapes in quoted members, including ones JSON does not have", () => {
    const strings = sensitiveStringsOf(`["caf\\u00e9-key", "emoji\\U0001F600x", "a$\${b}c", "tab\\there"]`, true);
    expect(strings).toEqual(expect.arrayContaining(["café-key", "emoji😀x", `a\${b}c`, "tab\there"]));
  });

  test("keeps the raw form of a quoted member it cannot decode", () => {
    expect(sensitiveStringsOf('["bad\\qescape"]', true)).toContain("bad\\qescape");
  });

  test("leaves a non-HCL value undecoded", () => {
    expect(sensitiveStringsOf("<<EOT\nsecret-canary\nEOT", false)).not.toContain("secret-canary\n");
  });
});

describe("sensitiveStringsOf on values built to backtrack", () => {
  const size = 256 * 1024;
  test.each([
    ["heredocs that never close", "<<E\n".repeat(size / 4)],
    ["a quote that never closes", '"\\'.repeat(size / 2)],
    ["one long heredoc", `<<-E\n${"  x\n".repeat(size / 4)}E\n`],
    ["many short heredocs", "<<E\nsecret\nE\n".repeat(size / 13)]
  ])("stays linear for %s", (_, value) => {
    const started = performance.now();
    sensitiveStringsOf(value, true);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe("a heredoc variable in a plan review", () => {
  test("is masked where the engine did not mark it sensitive", () => {
    const secrets = sensitiveStringsOf("<<EOT\nsecret-canary\nEOT", true).sort((a, b) => b.length - a.length);
    const review = IacPlanDocument.parse(
      Buffer.from(
        JSON.stringify({
          format_version: "1.2",
          resource_changes: [
            {
              address: "terraform_data.input",
              type: "terraform_data",
              change: { actions: ["create"], before: null, after: { input: "secret-canary\n" } }
            }
          ]
        })
      )
    ).review(secrets);

    expect(JSON.stringify(review.resourceChanges)).not.toContain("secret-canary");
  });
});
