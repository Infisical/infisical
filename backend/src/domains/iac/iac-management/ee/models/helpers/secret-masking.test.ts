import { createEscapedTextMasker, maskSecretsInText, maskSecretsInValue } from "./secret-masking";

const R = "(sensitive)";

describe("maskSecretsInText", () => {
  test("should replace every occurrence of every secret", () => {
    expect(maskSecretsInText("a=hunter22 b=hunter22 c=s3cret", ["hunter22", "s3cret"], R)).toBe(`a=${R} b=${R} c=${R}`);
  });

  test("should leave text without a secret unchanged", () => {
    expect(maskSecretsInText("nothing here", ["hunter22"], R)).toBe("nothing here");
    expect(maskSecretsInText("nothing here", [], R)).toBe("nothing here");
    expect(maskSecretsInText("", ["hunter22"], R)).toBe("");
  });

  test("should hide a secret that contains another whole, whatever order they come in", () => {
    expect(maskSecretsInText("key=abcdefgh", ["abcd", "abcdefgh"], R)).toBe(`key=${R}`);
    expect(maskSecretsInText("key=abcdefgh", ["abcdefgh", "abcd"], R)).toBe(`key=${R}`);
  });

  test("should hide both of two overlapping secrets instead of leaving part of one showing", () => {
    expect(maskSecretsInText("token=abcdef", ["abcd", "cdef"], R)).toBe(`token=${R}`);
    expect(maskSecretsInText("token=abcdef", ["cdef", "abcd"], R)).toBe(`token=${R}`);
  });

  test("should hide a secret that overlaps itself", () => {
    expect(maskSecretsInText("xaaaaay", ["aaaa"], R)).toBe(`x${R}y`);
  });

  test("should mask secrets that sit side by side separately", () => {
    expect(maskSecretsInText("hunter22hunter22", ["hunter22"], R)).toBe(`${R}${R}`);
  });

  test("should not match a secret against the replacement it put in", () => {
    expect(maskSecretsInText("value=sensitive", ["sensitive", "(sens"], R)).toBe(`value=${R}`);
  });

  test("should skip an empty secret instead of masking between every character", () => {
    expect(maskSecretsInText("abc", [""], R)).toBe("abc");
    expect(maskSecretsInText("abc hunter22", ["", "hunter22"], R)).toBe(`abc ${R}`);
  });

  test("should match case exactly", () => {
    expect(maskSecretsInText("HUNTER22", ["hunter22"], R)).toBe("HUNTER22");
  });

  test("should mask secrets with special characters literally", () => {
    expect(maskSecretsInText("p=a.*b$1 q=aXXb", ["a.*b$1"], R)).toBe(`p=${R} q=aXXb`);
  });

  test("should mask exactly what a check at every position would", () => {
    let seed = 7;
    const random = (limit: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % limit;
    };
    const word = (length: number) => Array.from({ length }, () => "ab"[random(2)]).join("");
    // Overlapping matches are hidden as one; matches that only touch are hidden separately.
    const bruteForce = (text: string, secrets: string[]) => {
      const ranges: [number, number][] = [];
      for (const secret of secrets) {
        for (let at = 0; at + secret.length <= text.length; at += 1) {
          if (text.startsWith(secret, at)) ranges.push([at, at + secret.length]);
        }
      }
      ranges.sort((a, b) => a[0] - b[0]);
      let masked = "";
      let cursor = 0;
      let open: [number, number] | undefined;
      for (const range of [...ranges, [Infinity, Infinity] as [number, number]]) {
        if (open && range[0] < open[1]) open[1] = Math.max(open[1], range[1]);
        else {
          if (open) {
            masked += text.slice(cursor, open[0]) + R;
            [, cursor] = open;
          }
          open = [...range];
        }
      }
      return masked + text.slice(cursor);
    };

    for (let round = 0; round < 2000; round += 1) {
      const text = word(1 + random(24));
      const secrets = [word(1 + random(5)), word(1 + random(5))];

      expect(maskSecretsInText(text, secrets, R)).toBe(bruteForce(text, secrets));
    }
  });

  test.each([
    ["a run of one character", "a".repeat(256 * 1024), "a".repeat(512 * 1024)],
    ["a repeated pair", "ab".repeat(128 * 1024), "ab".repeat(256 * 1024)],
    ["a near match at every position", `${"a".repeat(256 * 1024 - 1)}b`, `${"a".repeat(512 * 1024)}b`]
  ])("should stay linear on %s", (_name, secret, text) => {
    const started = performance.now();
    const masked = maskSecretsInText(text, [secret], R);

    expect(performance.now() - started).toBeLessThan(1000);
    expect(masked.startsWith(R) || masked.endsWith(R)).toBe(true);
  });
});

describe("createEscapedTextMasker", () => {
  test("should mask nothing when there are no secrets", () => {
    expect(createEscapedTextMasker([], R)("hunter22")).toBe("hunter22");
  });

  test("should mask a secret in its plain form", () => {
    expect(createEscapedTextMasker(["hunter22"], R)('aws_x.y["hunter22"]')).toBe(`aws_x.y["${R}"]`);
  });

  test("should mask a secret with a quote, backslash or newline in its escaped form", () => {
    const mask = createEscapedTextMasker(['pa"ss\\wo\nrd'], R);

    expect(mask(JSON.stringify({ password: 'pa"ss\\wo\nrd' }))).toBe(`{"password":"${R}"}`);
    expect(mask('pa"ss\\wo\nrd')).toBe(R);
  });

  test("should mask a secret with characters JSON escapes as \\u", () => {
    const secret = "tab\there\u0001";
    const mask = createEscapedTextMasker([secret], R);

    expect(mask(JSON.stringify(secret))).toBe(`"${R}"`);
  });

  test("should hide the longer of two secrets whole, whatever order they come in", () => {
    expect(createEscapedTextMasker(["abcd", "abcdefgh"], R)("x=abcdefgh")).toBe(`x=${R}`);
  });
});

describe("maskSecretsInValue", () => {
  test("should return the value as it is when there are no secrets", () => {
    const value = { a: "hunter22" };

    expect(maskSecretsInValue(value, [], R)).toBe(value);
  });

  test("should mask a string", () => {
    expect(maskSecretsInValue("pw=hunter22", ["hunter22"], R)).toBe(`pw=${R}`);
  });

  test("should match a value that was escaped in the document, since it runs on the parsed value", () => {
    const parsed = JSON.parse('{"key":"-----BEGIN-----\\nabcd\\n-----END-----"}') as unknown;

    expect(maskSecretsInValue(parsed, ["-----BEGIN-----\nabcd\n-----END-----"], R)).toEqual({ key: R });
  });

  test("should replace a number whole when its digits hold a secret, and keep other numbers", () => {
    expect(maskSecretsInValue(991234, ["1234"], R)).toBe(R);
    expect(maskSecretsInValue(5678, ["1234"], R)).toBe(5678);
    expect(maskSecretsInValue(12.345, ["2.34"], R)).toBe(R);
  });

  test("should leave booleans, null and undefined as they are", () => {
    expect(maskSecretsInValue(true, ["true"], R)).toBe(true);
    expect(maskSecretsInValue(null, ["null"], R)).toBeNull();
    expect(maskSecretsInValue(undefined, ["hunter22"], R)).toBeUndefined();
  });

  test("should mask through nested arrays and objects", () => {
    expect(maskSecretsInValue({ a: [{ b: ["x hunter22", 1] }], c: { d: "hunter22" } }, ["hunter22"], R)).toEqual({
      a: [{ b: [`x ${R}`, 1] }],
      c: { d: R }
    });
  });

  test("should mask keys, since a secret used in for_each or as a map key becomes one", () => {
    expect(maskSecretsInValue({ hunter22: "value", other: "x" }, ["hunter22"], R)).toEqual({
      [R]: "value",
      other: "x"
    });
  });

  test("should keep every entry when two keys mask to the same text", () => {
    expect(maskSecretsInValue({ "a-hunter22": 1, "a-s3cret1": 2 }, ["hunter22", "s3cret1"], R)).toEqual({
      [`a-${R}`]: 1,
      [`a-${R} (2)`]: 2
    });
  });

  test("should keep a masked entry when a later key already reads as the replacement", () => {
    expect(maskSecretsInValue({ hunter22: "a", [R]: "b" }, ["hunter22"], R)).toEqual({ [R]: "a", [`${R} (2)`]: "b" });
  });

  test("should keep an entry whose key already reads as the replacement when a later key masks to it", () => {
    expect(maskSecretsInValue({ [R]: "b", hunter22: "a" }, ["hunter22"], R)).toEqual({ [R]: "b", [`${R} (2)`]: "a" });
  });

  test("should not let a renamed key overwrite a key that already has that name", () => {
    const masked = maskSecretsInValue({ hunter22: 1, s3cret11: 2, [`${R} (2)`]: 3 }, ["hunter22", "s3cret11"], R);

    expect(Object.values(masked as object).sort()).toEqual([1, 2, 3]);
  });

  test("should stay linear when thousands of keys mask to the same text", () => {
    const value: Record<string, number> = {};
    for (let index = 0; index < 8192; index += 1) {
      const key = index.toString(2).padStart(13, "0").replace(/0/g, "aaaa-").replace(/1/g, "bbbb-");
      value[key] = index;
    }

    const started = performance.now();
    const masked = maskSecretsInValue(value, ["aaaa", "bbbb"], R) as Record<string, number>;

    expect(performance.now() - started).toBeLessThan(1000);
    expect(Object.values(masked).sort((a, b) => a - b)).toEqual(Object.values(value));
  });

  test("should keep a __proto__ key as an entry instead of setting the result's prototype", () => {
    const parsed = JSON.parse('{"__proto__":{"polluted":"hunter22"},"a":1}') as unknown;

    const masked = maskSecretsInValue(parsed, ["hunter22"], R) as Record<string, unknown>;

    expect(Object.getPrototypeOf(masked)).toBeNull();
    expect(Object.hasOwn(masked, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(masked, "__proto__")?.value).toEqual({ polluted: R });
    expect((masked as { polluted?: unknown }).polluted).toBeUndefined();
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
  });

  test("should keep constructor and prototype keys as plain entries", () => {
    const parsed = JSON.parse('{"constructor":{"prototype":{"polluted":true}}}') as unknown;

    const masked = maskSecretsInValue(parsed, ["hunter22"], R) as Record<string, unknown>;

    expect(masked.constructor).toEqual({ prototype: { polluted: true } });
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
  });

  test("should mask a key that is __proto__ once masked without polluting anything", () => {
    const masked = maskSecretsInValue({ hunter22: { polluted: true } }, ["hunter22"], "__proto__") as Record<
      string,
      unknown
    >;

    expect(Object.hasOwn(masked, "__proto__")).toBe(true);
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
  });

  test("should not change the value it was given", () => {
    const value = { hunter22: ["hunter22"], nested: { key: "hunter22" } };
    const copy = structuredClone(value);

    maskSecretsInValue(value, ["hunter22"], R);

    expect(value).toEqual(copy);
  });
});
