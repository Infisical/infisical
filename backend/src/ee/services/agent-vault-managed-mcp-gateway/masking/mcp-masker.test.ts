import RE2 from "re2";
import { describe, expect, it } from "vitest";

import {
  AGENT_VAULT_RESPONSE_MASKING_PRESET_PATTERNS,
  AgentVaultResponseMaskingPreset,
  toResolvedResponseMasking
} from "@app/ee/services/agent-vault/agent-vault-response-masking-schemas";

import {
  compileMcpMasker,
  MCP_MASKING_WITHHELD_REASONS,
  McpMaskingUnavailableError,
  scanJsonElements,
  TMcpMasker,
  TMcpMaskOutcome
} from "./index";

// Cases ported from the CLI's mask_test.go (origin/main, packages/agentvault). The managed MCP gateway always masks as
// the CLI does for an MCP service (jsonRPC on), so a CLI case run with jsonRPC off is kept only when no protocol field
// appears in it. Each expected output is the CLI's. Managed writes JSON back serialized, so where only spacing differs
// the parsed results are compared instead.

const IPV4 = String.raw`\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b`;
const EMAIL = String.raw`[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}`;

const masker = (patterns: string[], jsonKeys: string[] = [], cardNumbers = false) =>
  compileMcpMasker({ patterns, jsonKeys, cardNumbers });

const bodyOf = (outcome: TMcpMaskOutcome) => {
  if ("withheld" in outcome) throw new Error(`withheld: ${outcome.reason}`);
  return outcome.body;
};

const masked = (m: TMcpMasker, body: string) => bodyOf(m.maskJsonBody(body));

const expectSameMasking = (got: string, want: string) => {
  if (got === want) return;
  expect(JSON.parse(got)).toEqual(JSON.parse(want));
};

const withheldReason = (outcome: TMcpMaskOutcome) => ("withheld" in outcome ? outcome.reason : null);

const nestInStrings = (doc: string, times: number) => {
  let nested = doc;
  for (let i = 0; i < times; i += 1) nested = `{"text":${JSON.stringify(nested)}}`;
  return nested;
};

const DEEP = `${"[".repeat(513)}{"password":"hunter2"}${"]".repeat(513)}`;

type TCliCase = {
  name: string;
  patterns?: string[];
  jsonKeys?: string[];
  cardNumbers?: boolean;
  cases: [string, string][];
};

const CLI_CASES: TCliCase[] = [
  {
    name: "TestMaskingText",
    patterns: [IPV4, String.raw`SN-\d+`],
    cases: [["host 10.0.0.12 serial SN-4471 ok", "host [MASKED] serial [MASKED] ok"]]
  },
  { name: "TestMaskingSkipsEmptyMatches", patterns: [String.raw`\d*`], cases: [["ab 12 cd", "ab [MASKED] cd"]] },
  {
    name: "TestMaskingJSONKeepsKeyOrderAndMasksKeysAnyCase",
    patterns: [IPV4],
    jsonKeys: ["serialNumber"],
    cases: [
      [
        `{"name":"laptop","SerialNumber":{"vendor":"x","value":"C02X"},"ip":"192.168.1.4","port":22,"tags":["a","10.1.1.1"]}`,
        `{"name":"laptop","SerialNumber":"[MASKED]","ip":"[MASKED]","port":22,"tags":["a","[MASKED]"]}`
      ]
    ]
  },
  {
    name: "TestMaskingLeavesUnchangedJSONByteForByte",
    patterns: [IPV4],
    jsonKeys: ["serial"],
    cases: [['{\n  "name": "laptop",\n  "count": 3\n}\n', '{\n  "name": "laptop",\n  "count": 3\n}\n']]
  },
  {
    name: "TestMaskingOpensJSONInsideAStringValue",
    jsonKeys: ["serialNumber"],
    cases: [
      [
        `{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"{\\"device\\":\\"mac\\",\\"serialNumber\\":\\"C02X\\"}"}]}}`,
        `{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"{\\"device\\":\\"mac\\",\\"serialNumber\\":\\"[MASKED]\\"}"}]}}`
      ]
    ]
  },
  {
    name: "TestMaskingANumberThatMatches",
    patterns: [String.raw`^4\d{15}$`],
    cases: [[`{"card":4111111111111111,"n":7}`, `{"card":"[MASKED]","n":7}`]]
  },
  {
    name: "TestMaskingNewlineDelimitedJSON",
    jsonKeys: ["ip"],
    cases: [['{"ip":"1.2.3.4"}\n{"ip":"5.6.7.8"}\n', '{"ip":"[MASKED]"}\n{"ip":"[MASKED]"}\n']]
  },
  {
    name: "TestMaskingJSONThatDoesNotParseAsText",
    patterns: [IPV4],
    cases: [[`{"ip": "10.0.0.1",`, `{"ip": "[MASKED]",`]]
  },
  {
    name: "TestMaskingTheValueAfterARuledKeyInText",
    jsonKeys: ["serial"],
    cases: [
      [`{"ip": "10.0.0.1", "Serial" : "C02X",`, `{"ip": "10.0.0.1", "Serial" : "[MASKED]",`],
      [`{"serial":"C02X","score":NaN}`, `{"serial":"[MASKED]","score":NaN}`],
      [`{"serial":NaN,"score":1}`, `{"serial":"[MASKED]","score":1}`],
      [`{"serial":"C02X",}`, `{"serial":"[MASKED]",}`],
      [`{"serial":"C0\\"2X","n":NaN}`, `{"serial":"[MASKED]","n":NaN}`],
      [
        `{"text":"{\\"serial\\":\\"C02X\\",\\"score\\":NaN}"}`,
        `{"text":"{\\"serial\\":\\"[MASKED]\\",\\"score\\":NaN}"}`
      ],
      [
        `{"text":"I set \\"serial\\": \\"C02X\\" in my config"}`,
        `{"text":"I set \\"serial\\": \\"[MASKED]\\" in my config"}`
      ],
      [`{"serial":"C02X, and more`, `{"serial":"[MASKED]"`],
      ["the serial is on the box", "the serial is on the box"]
    ]
  },
  {
    name: "TestMaskingPassesBinaryThrough (text and JSON bodies)",
    patterns: [String.raw`\d+`],
    cases: [
      [`{"n":123}`, `{"n":"[MASKED]"}`],
      ["<svg>123</svg>", "<svg>[MASKED]</svg>"]
    ]
  },
  {
    name: "TestMaskingATopLevelJSONString",
    patterns: [String.raw`^4\d{15}$`],
    cases: [[`"4111111111111111"`, `"[MASKED]"`]]
  },
  {
    name: "TestMaskingOverlappingPatternsHidesTheWholeMatch",
    patterns: [String.raw`SN-\d+`, String.raw`SN-\d+-[A-Z]+`],
    cases: [["serial SN-4471-PRIVATE ok", "serial [MASKED] ok"]]
  },
  {
    name: "TestMaskingNewlineDelimitedJSONThatOpensWithAPrimitive",
    jsonKeys: ["serialNumber"],
    cases: ["null", "42", "true", `"x"`].map((first): [string, string] => [
      `${first}\n{"serialNumber":"C02X"}\n`,
      `${first}\n{"serialNumber":"[MASKED]"}\n`
    ])
  },
  {
    name: "TestMaskingNewlineDelimitedJSONOfStringsDecodesEscapes",
    patterns: [String.raw`SN-\d+`],
    cases: [['"SN-\\u0034"\n"ok"', '"[MASKED]"\n"ok"']]
  },
  {
    name: "TestMaskingJSONInAStringInEveryShape",
    patterns: [String.raw`^4\d{15}$`],
    cases: (
      [
        ["4111111111111111", "[MASKED]"],
        ["[4111111111111111]", `["[MASKED]"]`],
        [`"4111111111111111"`, `"[MASKED]"`],
        ['"4\\u0031"\n"ok"', '"4\\u0031"\n"ok"']
      ] as [string, string][]
    ).map(([inner, wantInner]): [string, string] => [
      `{"text":${JSON.stringify(inner)}}`,
      `{"text":${JSON.stringify(wantInner)}}`
    ])
  },
  {
    name: "TestMaskingTrueFalseAndNull",
    patterns: [String.raw`^(?:true|false|null)$`],
    cases: ["true", "false", "null"].flatMap((literal): [string, string][] => [
      [literal, `"[MASKED]"`],
      [`{"a":${literal}}`, `{"a":"[MASKED]"}`]
    ])
  },
  {
    name: "TestMaskingTextOfNumbersAsText",
    patterns: [String.raw`\b\d{3} \d{3} \d{4}\b`],
    jsonKeys: ["serial"],
    cases: [
      ["202 555 0123", "[MASKED]"],
      ["202 555 0123 {}", "[MASKED] {}"],
      ["{} 202 555 0123", "{} [MASKED]"],
      ['202 555 0123\n{"ok":1}\n', '[MASKED]\n{"ok":1}\n'],
      ['202 555 0123 {"serial":"C02X"}', '[MASKED] {"serial":"[MASKED]"}']
    ]
  },
  {
    name: "TestMaskingPrettyPrintedJSON",
    patterns: [IPV4],
    jsonKeys: ["email"],
    cases: [
      [
        '{\n  "userId": 1042,\n  "profile": {\n    "email": "alex@example.com",\n    "ip": "10.0.0.1"\n  },\n  "lastLogin": null\n}\n',
        `{"userId":1042,"profile":{"email":"[MASKED]","ip":"[MASKED]"},"lastLogin":null}\n`
      ]
    ]
  },
  {
    name: "TestMaskingLeavesTheJSONRPCEnvelopeAlone",
    patterns: [String.raw`\d+`, String.raw`\d\.\d`],
    jsonKeys: ["id"],
    cases: [
      [
        `{"jsonrpc":"2.0","id":7,"result":{"id":42,"count":3}}`,
        `{"jsonrpc":"2.0","id":7,"result":{"id":"[MASKED]","count":"[MASKED]"}}`
      ],
      [
        `[{"jsonrpc":"2.0","id":"a1","method":"notify","params":{"n":5}}]`,
        `[{"jsonrpc":"2.0","id":"a1","method":"notify","params":{"n":"[MASKED]"}}]`
      ]
    ]
  },
  {
    name: "TestMaskingAnEventStreamEventByEvent (event data, lines joined)",
    patterns: [IPV4],
    jsonKeys: ["serial"],
    cases: [
      ['{"serial":"C02X",\n"ip":"10.0.0.2"}', '{"serial":"[MASKED]","ip":"[MASKED]"}'],
      ["plain 10.0.0.3", "plain [MASKED]"]
    ]
  },
  {
    name: "TestMaskingCardNumbersNeedAValidChecksum",
    cardNumbers: true,
    cases: [
      ["card 4111 1111 1111 1111 ok", "card [MASKED] ok"],
      ["amex 3782 822463 10005", "amex [MASKED]"],
      ["visa 4222222222222", "visa [MASKED]"],
      [`{"user_id":"4111111111111112"}`, `{"user_id":"4111111111111112"}`],
      [`{"snowflake":"452378920031027210"}`, `{"snowflake":"452378920031027210"}`],
      [`{"card":"5555-5555-5555-4444","n":1}`, `{"card":"[MASKED]","n":1}`],
      ["card 4111 1111 1111 1111 123 ok", "card [MASKED] 123 ok"],
      ["ref 4111-1111-1111-1111-99", "ref [MASKED]-99"],
      ["order 5555 4111 1111 1111 1111", "order 5555 [MASKED]"],
      ["ids 5555 5555 5555 4444 and 4111", "ids [MASKED] and 4111"],
      ["id 4111111111111111123", "id 4111111111111111123"]
    ]
  },
  {
    name: "TestMaskingLeavesWhatAnMCPClientSendsBackAsSent",
    patterns: [IPV4, String.raw`\d{6}`],
    jsonKeys: ["email", "name"],
    cases: [
      [
        `{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"find_user","description":"Looks up 10.0.0.1","inputSchema":{"type":"object","properties":{"email":{"type":"string"}}}}],"nextCursor":"c-123456"}}`,
        `{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"find_user","description":"Looks up [MASKED]","inputSchema":{"type":"object","properties":{"email":{"type":"string"}}}}],"nextCursor":"c-123456"}}`
      ],
      [
        `{"jsonrpc":"2.0","id":2,"result":{"resources":[{"uri":"postgres://10.0.0.1/db","name":"db on 10.0.0.1"}]}}`,
        `{"jsonrpc":"2.0","id":2,"result":{"resources":[{"uri":"postgres://10.0.0.1/db","name":"[MASKED]"}]}}`
      ],
      [
        `{"jsonrpc":"2.0","id":3,"result":{"content":[{"type":"text","text":"{\\"email\\":\\"a@b.co\\",\\"ip\\":\\"10.0.0.1\\"}"}],"isError":false}}`,
        `{"jsonrpc":"2.0","id":3,"result":{"content":[{"type":"text","text":"{\\"email\\":\\"[MASKED]\\",\\"ip\\":\\"[MASKED]\\"}"}],"isError":false}}`
      ],
      [
        `{"jsonrpc":"2.0","method":"notifications/progress","params":{"progressToken":"t-123456","progress":123456,"message":"at 10.0.0.1"}}`,
        `{"jsonrpc":"2.0","method":"notifications/progress","params":{"progressToken":"t-123456","progress":123456,"message":"at [MASKED]"}}`
      ],
      [
        `{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":"2025-06-18","capabilities":{"tools":{}},"serverInfo":{"name":"srv","version":"1.123456"},"instructions":"Pass limit=123456 at most."}}`,
        `{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":"2025-06-18","capabilities":{"tools":{}},"serverInfo":{"name":"srv","version":"1.123456"},"instructions":"Pass limit=123456 at most."}}`
      ],
      [
        `[{"jsonrpc":"2.0","id":4,"result":{"prompts":[{"name":"greet","arguments":[{"name":"email","description":"for 10.0.0.1"}]}]}}]`,
        `[{"jsonrpc":"2.0","id":4,"result":{"prompts":[{"name":"greet","arguments":[{"name":"email","description":"for [MASKED]"}]}]}}]`
      ],
      [
        `{"jsonrpc":"2.0","id":5,"error":{"code":-123456,"message":"no route to 10.0.0.1"}}`,
        `{"jsonrpc":"2.0","id":5,"error":{"code":-123456,"message":"no route to [MASKED]"}}`
      ]
    ]
  },
  {
    name: "TestMaskingLeavesAnMCPStreamsResumeFieldsAsSent (event data)",
    patterns: [IPV4, String.raw`\d{6}`],
    cases: [
      [
        `{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"10.0.0.2"}]}}`,
        `{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"[MASKED]"}]}}`
      ]
    ]
  },
  {
    name: "TestMaskingRefusesATextWithTooManyMatches (within the cap)",
    patterns: ["[0-9]"],
    cases: [["1 2 3", "[MASKED] [MASKED] [MASKED]"]]
  }
];

describe("managed MCP masking matches the CLI", () => {
  describe.each(CLI_CASES)("$name", ({ patterns = [], jsonKeys = [], cardNumbers = false, cases }) => {
    const m = masker(patterns, jsonKeys, cardNumbers);
    it.each(cases)("%j", (input, want) => {
      expectSameMasking(masked(m, input), want);
      expectSameMasking(bodyOf(m.maskSseEventData(input)), want);
    });
  });

  it("keeps a byte order mark that opens the JSON", () => {
    expect(masked(masker([], ["serialNumber"]), '\uFEFF{"serialNumber":"C02X"}')).toBe(
      '\uFEFF{"serialNumber":"[MASKED]"}'
    );
  });

  it("says whether it changed anything", () => {
    const m = masker([IPV4]);
    expect(m.maskJsonBody(`{"ip":"10.0.0.1"}`)).toEqual({ masked: true, body: `{"ip":"[MASKED]"}` });
    expect(m.maskJsonBody(`{"ip":"none"}`)).toEqual({ masked: false, body: `{"ip":"none"}` });
    expect(m.maskJsonBody('{\n  "ip": "none"\n}\n')).toEqual({ masked: false, body: '{"ip":"none"}\n' });
    expect(m.maskJsonBody("no address")).toEqual({ masked: false, body: "no address" });
  });

  it("masks every email and address in several pretty-printed values, as text", () => {
    const body =
      '{\n  "userId": 1042,\n  "profile": {\n    "email": "alex@example.com",\n    "ip": "10.0.0.1"\n  },\n  "lastLogin": null\n}\n';
    const got = masked(masker([IPV4], ["email"]), body + body);
    expect(got).not.toContain("alex@example.com");
    expect(got).not.toContain("10.0.0.1");
  });

  it("masks a newline-delimited value that opens with a primitive inside a string", () => {
    const body = `{"text":${JSON.stringify('null\n{"serialNumber":"C02X"}')}}`;
    expect(masked(masker([], ["serialNumber"]), body)).not.toContain("C02X");
  });

  it.each([
    ["an object", `{"serial":{"vendor":"x"},"n":NaN}`],
    ["an array", `{"serial": ["C02X"],"n":NaN}`]
  ])("withholds text with %s after a ruled key (TestMaskingRefusesTextWithAnObjectAfterARuledKey)", (_, body) => {
    expect(withheldReason(masker([], ["serial"]).maskJsonBody(body))).toBe(
      MCP_MASKING_WITHHELD_REASONS.ruledKeyContainer
    );
  });

  it("withholds JSON too deep to walk (TestMaskingRefusesJSONTooDeepToWalk)", () => {
    const m = masker([], ["password"]);
    expect(withheldReason(m.maskJsonBody(DEEP))).toBe(MCP_MASKING_WITHHELD_REASONS.tooDeep);
    expect(withheldReason(m.maskSseEventData(DEEP))).toBe(MCP_MASKING_WITHHELD_REASONS.tooDeep);
  });

  it.each<[string, string[], string[], string]>([
    ["JSON", [], ["password"], `{"password":"hunter2"}`],
    ["newline-delimited JSON", [], ["serialNumber"], '{"serialNumber":"C02X"}\n{"ok":true}'],
    ["an email", [EMAIL], [], `{"email":"bob@acme.com"}`]
  ])("withholds %s nested in too many strings", (_, patterns, jsonKeys, doc) => {
    expect(withheldReason(masker(patterns, jsonKeys).maskJsonBody(nestInStrings(doc, 5)))).toBe(
      MCP_MASKING_WITHHELD_REASONS.nestedStrings
    );
  });

  // Text that opens as JSON and doesn't parse, such as two values on one line, used to be masked as text there, where
  // the JSON still escaped inside it hides a ruled key from every pattern.
  it.each<[string, string]>([
    ["objects", String.raw`{"note":"{\"password\":\"hunter2\"}"} {"ok":true}`],
    ["arrays", String.raw`[1] ["{\"password\":\"hunter2\"}"]`],
    ["cut-off objects", String.raw`{"note":"{\"password\":\"hunter2\"}"`]
  ])("withholds %s that don't parse, nested in too many strings", (_, doc) => {
    const outcome = masker([], ["password"]).maskJsonBody(nestInStrings(doc, 5));
    expect(withheldReason(outcome)).toBe(MCP_MASKING_WITHHELD_REASONS.nestedStrings);
  });

  it("still masks plain text nested in that many strings", () => {
    const got = masked(masker([EMAIL]), nestInStrings("write to bob@acme.com", 5));
    expect(got).not.toContain("bob@acme.com");
    expect(got).toContain("[MASKED]");
  });

  it("opens JSON nested in strings up to four times", () => {
    const got = masked(masker([], ["password"]), nestInStrings(`{"password":"hunter2"}`, 4));
    expect(got).not.toContain("hunter2");
  });

  it("withholds a text with more matches than the cap, where the CLI's larger budget masks it", () => {
    const m = masker(["[0-9]"]);
    expect(masked(m, "1 ".repeat(100_000))).toBe("[MASKED] ".repeat(100_000));
    expect(withheldReason(m.maskJsonBody("1 ".repeat(100_001)))).toBe(MCP_MASKING_WITHHELD_REASONS.tooManyMatches);
    expect(withheldReason(masker([], ["email"]).maskJsonBody('"email":1 '.repeat(100_001)))).toBe(
      MCP_MASKING_WITHHELD_REASONS.tooManyMatches
    );
  });
});

describe("managed MCP masking safeguards", () => {
  it("masks every string a ^ pattern starts, each string by itself", () => {
    const body = `{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"sk-aaa"},{"type":"text","text":"hello"},{"type":"text","text":"sk-bbb"},{"type":"text","text":"x sk-ccc"}]}}`;
    expect(masked(masker([String.raw`^sk-\w+`]), body)).toBe(
      `{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"[MASKED]"},{"type":"text","text":"hello"},{"type":"text","text":"[MASKED]"},{"type":"text","text":"x sk-ccc"}]}}`
    );
  });

  it("doesn't match across strings", () => {
    const body = `["id 7","8 left"]`;
    expect(masker([String.raw`\d\s\d`]).maskJsonBody(body)).toEqual({ masked: false, body });
  });

  it("writes numbers back as sent", () => {
    const body = `{"id":12345678901234567890,"v":1.10,"big":1e400,"neg":-0.0,"ip":"10.0.0.1"}`;
    expect(masked(masker([IPV4]), body)).toBe(
      `{"id":12345678901234567890,"v":1.10,"big":1e400,"neg":-0.0,"ip":"[MASKED]"}`
    );
  });

  it("masks keys that look like array indexes", () => {
    expect(JSON.parse(masked(masker([IPV4]), `{"b":"10.0.0.1","2":"x","a":1}`))).toEqual({
      b: "[MASKED]",
      2: "x",
      a: 1
    });
  });

  it.each([
    [`{"text":"sk-live-123","text":"hello"}`, "sk-live-123"],
    [`{"text":"hello","text":"sk-live-123"}`, "sk-live-123"],
    [`{"ip":"10.0.0.1","ip":"x"}`, "10.0.0.1"],
    [
      `{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"{\\"k\\":\\"sk-live-123\\",\\"k\\":1}"}]}}`,
      "sk-live-123"
    ]
  ])("never sends a value hidden behind a repeated key: %s", (body, secret) => {
    const m = masker([IPV4, String.raw`sk-live-\d+`]);
    expect(masked(m, body)).not.toContain(secret);
  });

  it("sends the serialized JSON, so a value dropped for a repeated key never leaves even unmasked", () => {
    expect(masker([IPV4]).maskJsonBody(`{"text":"sk-live-123","text":"hello"}`)).toEqual({
      masked: false,
      body: `{"text":"hello"}`
    });
  });

  it("doesn't let __proto__ or other prototype names reach a prototype", () => {
    const m = masker([IPV4], ["__proto__"]);
    expect(masked(m, `{"__proto__":{"polluted":"10.0.0.1"},"a":"10.0.0.1"}`)).toBe(
      `{"__proto__":"[MASKED]","a":"[MASKED]"}`
    );
    expect(
      masked(
        masker([IPV4]),
        `{"jsonrpc":"2.0","id":1,"result":{"constructor":{"prototype":{"polluted":"10.0.0.1"}},"toString":"10.0.0.1","hasOwnProperty":["10.0.0.1"]}}`
      )
    ).toBe(
      `{"jsonrpc":"2.0","id":1,"result":{"constructor":{"prototype":{"polluted":"[MASKED]"}},"toString":"[MASKED]","hasOwnProperty":["[MASKED]"]}}`
    );
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect((Object.prototype as unknown as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("withholds a reply with more than 100,000 matches", () => {
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: { items: Array.from({ length: 100_001 }, () => "7") }
    });
    expect(withheldReason(masker(["7"]).maskJsonBody(body))).toBe(MCP_MASKING_WITHHELD_REASONS.tooManyMatches);
  });

  it("withholds a text holding [[],[],…] as JSON, counted against the reply's elements", () => {
    const inner = `[${"[],".repeat(260_000)}[]]`;
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: inner }] } });
    expect(scanJsonElements(body, { maxElements: 250_000, maxDepth: 512 })).toEqual({ ok: true, elements: 7 });
    expect(withheldReason(masker([IPV4]).maskJsonBody(body))).toBe(MCP_MASKING_WITHHELD_REASONS.tooManyElements);
  });

  it("withholds a reply nested past 512 levels", () => {
    expect(withheldReason(masker([IPV4]).maskJsonBody(`${"[".repeat(513)}1${"]".repeat(513)}`))).toBe(
      MCP_MASKING_WITHHELD_REASONS.tooDeep
    );
    expect(masked(masker(["^1$"]), `${"[".repeat(512)}1${"]".repeat(512)}`)).toBe(
      `${"[".repeat(512)}"[MASKED]"${"]".repeat(512)}`
    );
  });

  it("withholds masked output over 2 MiB", () => {
    const body = JSON.stringify("x-".repeat(90_000) + "a".repeat(1_700_000));
    expect(withheldReason(masker(["x"]).maskJsonBody(body))).toBe(MCP_MASKING_WITHHELD_REASONS.tooLarge);
  });

  it("masks text that isn't a JSON body as a JSON string value is", () => {
    const m = masker([IPV4], ["serial"]);
    expect(m.maskText("Looks up 10.0.0.1")).toEqual({ masked: true, body: "Looks up [MASKED]" });
    expect(m.maskText(`{"serial":"C02X","n":1}`)).toEqual({ masked: true, body: `{"serial":"[MASKED]","n":1}` });
    expect(m.maskText(`I set "serial": "C02X"`)).toEqual({ masked: true, body: `I set "serial": "[MASKED]"` });
    expect(m.maskText("nothing here")).toEqual({ masked: false, body: "nothing here" });
  });

  it("masks what every pattern run alone masks, so the prefilter skips none", () => {
    const patterns = [...Object.values(AGENT_VAULT_RESPONSE_MASKING_PRESET_PATTERNS).flat(), String.raw`^sk-\w+$`];
    const alone = (text: string) => {
      const spans: [number, number][] = [];
      patterns.forEach((pattern) => {
        const regex = new RE2(pattern, "gu");
        for (;;) {
          const match = regex.exec(text);
          if (!match) break;
          if (match[0].length > 0) spans.push([match.index, match.index + match[0].length]);
          else regex.lastIndex = match.index + 1;
        }
      });
      spans.sort((a, b) => a[0] - b[0]);
      let out = "";
      let last = 0;
      for (let i = 0; i < spans.length;) {
        const start = spans[i][0];
        let end = spans[i][1];
        for (i += 1; i < spans.length && spans[i][0] <= end; i += 1) end = Math.max(end, spans[i][1]);
        out += `${text.slice(last, start)}[MASKED]`;
        last = end;
      }
      return out + text.slice(last);
    };
    const m = masker(patterns);
    [
      "mail alex@example.com from 10.0.0.1 or ::1 or 2001:db8::1 or FE80::1",
      "call +1 202-555-0123 or (020) 7946 0958 or +442079460958",
      "token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc and db::query",
      "sk-abcdef",
      "nothing to see"
    ].forEach((sample) => {
      expect(bodyOf(m.maskText(sample))).toBe(alone(sample));
    });
  });
});

describe("compiling the rules", () => {
  it("compiles every preset with card numbers and many keys", () => {
    const resolved = toResolvedResponseMasking({
      presets: Object.values(AgentVaultResponseMaskingPreset),
      patterns: Array.from({ length: 20 }, (_, i) => String.raw`custom-${i}-[A-Za-z0-9]{8,}`),
      jsonKeys: Array.from({ length: 50 }, (_, i) => `key.${i}(${"x".repeat(100)})`)
    });
    const m = compileMcpMasker(resolved);
    expect(masked(m, `{"KEY.3(${"x".repeat(100)})":"v"}`)).toBe(`{"KEY.3(${"x".repeat(100)})":"[MASKED]"}`);
  });

  it.each([
    ["a pattern that doesn't compile", "(?<=x)"],
    ["a pattern over the complexity cap", String.raw`\pL{2,40}\s\pL{2,40}`],
    ["a slow pattern saved before the cap", String.raw`(?:\pL{1,32}){1,8}\d`]
  ])("refuses %s", (_, pattern) => {
    expect(() => masker([IPV4, pattern])).toThrow(McpMaskingUnavailableError);
  });
});

// RE2 reads text as UTF-8, and after half of a surrogate pair, which a server can send as the escape \udc00, its
// matches came back at the wrong place or not at all, so part of a value left unmasked.
describe("half of a surrogate pair", () => {
  const LONE = String.raw`\udc00`;
  const text = (value: string) => `{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"${value}"}]}}`;

  it("before an email doesn't hide it", () => {
    expect(masked(masker([EMAIL]), text(`${LONE} ada@acme.com`))).toBe(text(`${LONE} [MASKED]`));
  });

  it("before a card number doesn't hide it", () => {
    expect(masked(masker([], [], true), text(`${LONE} 4111 1111 1111 1111 x`))).toBe(text(`${LONE} [MASKED] x`));
  });

  it("before a ruled key written in text doesn't hide its value", () => {
    const got = masked(masker([], ["password"]), text(String.raw`${LONE} \"password\": \"hunter2\" end`));
    expect(got).toBe(text(String.raw`${LONE} \"password\": \"[MASKED]\" end`));
  });

  it("in a JSON key doesn't hide the key or the value", () => {
    const m = masker([EMAIL]);
    expect(masked(m, `{"${LONE}ada@acme.com":"${LONE} bob@acme.com"}`)).toBe(`{"${LONE}[MASKED]":"${LONE} [MASKED]"}`);
  });

  it("in an error message or an event doesn't hide what follows", () => {
    const m = masker([EMAIL]);
    const error = `{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"${LONE} no user ada@acme.com"}}`;
    expect(masked(m, error)).not.toContain("ada@acme.com");
    expect(bodyOf(m.maskSseEventData(error))).not.toContain("ada@acme.com");
    expect(bodyOf(m.maskText(`\udc00 ada@acme.com`))).toBe(`\udc00 [MASKED]`);
  });

  it("the high half, and a half after the value, change nothing either", () => {
    const m = masker([EMAIL]);
    expect(masked(m, text(String.raw`\ud83d ada@acme.com \udc00`))).toBe(text(String.raw`\ud83d [MASKED] \udc00`));
    expect(masked(m, text(String.raw`😀 ada@acme.com`))).toBe(text(`😀 [MASKED]`));
  });
});

describe("scanJsonElements", () => {
  it("counts {, [ and , outside strings", () => {
    expect(scanJsonElements(`{"a":[1,2,{"b":"x,[{\\"y"}],"c":3}`, { maxElements: 100, maxDepth: 10 })).toEqual({
      ok: true,
      elements: 6
    });
  });

  it("refuses too many elements or too much depth", () => {
    expect(scanJsonElements("[1,2,3]", { maxElements: 2, maxDepth: 10 })).toEqual({
      ok: false,
      reason: "too-many-elements"
    });
    expect(scanJsonElements("[[[1]]]", { maxElements: 100, maxDepth: 2 })).toEqual({ ok: false, reason: "too-deep" });
    expect(scanJsonElements("[[1]][[1]]", { maxElements: 100, maxDepth: 2 })).toEqual({ ok: true, elements: 4 });
  });
});
