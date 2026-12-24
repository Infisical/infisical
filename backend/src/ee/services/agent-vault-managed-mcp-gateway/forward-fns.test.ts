import { describe, expect, test } from "vitest";

import { TResolvedService } from "../agent-vault-proxy/agent-vault-proxy-types";
import { AgentVaultCredentialType } from "../agent-vault/agent-vault-enums";
import {
  applyBrokering,
  bearerChallengeParams,
  challengedScopes,
  checkServicePolicy,
  injectCredential,
  insufficientScopeChallenge,
  isRefreshableCredential,
  pathAllowed,
  replaceWithinLimit,
  TOutboundRequest
} from "./forward-fns";

// The CLI's policy and brokering cases (policy_test.go, rewrite_transformations_test.go, proxy_policy_test.go and
// upstream_auth_test.go on origin/main), for the one request the managed MCP gateway sends: a POST to a service's
// MCP server. A case that only a proxied agent request can reach (a method other than POST, a body stream) is left
// out.

type TSubstitution = TResolvedService["substitutions"][number];

const service = (overrides: Partial<TResolvedService> = {}): TResolvedService =>
  ({
    id: "service-1",
    name: "github",
    allowedMethods: null,
    allowedPathPrefixes: null,
    credential: { type: AgentVaultCredentialType.Passthrough },
    customHeaders: [],
    substitutions: [],
    personalValuesMissing: false,
    memberProvided: false,
    ...overrides
  }) as TResolvedService;

const subOn = (placeholder: string, value: string, ...surfaces: string[]): TSubstitution => ({
  placeholder,
  value,
  surfaces
});

const requestTo = (target: string, headers: Record<string, string> = {}, body = ""): TOutboundRequest => ({
  url: new URL(target.startsWith("https://") ? target : `https://api.github.com${target}`),
  headers,
  body
});

const wirePath = (request: TOutboundRequest) => `${request.url.pathname}${request.url.search}`;

const policy = (svc: TResolvedService, path: string) => checkServicePolicy(svc, path, { maskingUnavailable: false });

describe("method policy", () => {
  test("no list allows the gateway's POST", () => {
    expect(policy(service(), "/x")).toBeNull();
  });

  test("a list without POST refuses it, naming the service and the method", () => {
    expect(policy(service({ allowedMethods: ["GET", "HEAD"] }), "/x")).toBe(
      `service "github" does not allow POST: blocked by service policy`
    );
  });

  test("a lower-case method in the list is folded rather than blocked", () => {
    expect(policy(service({ allowedMethods: ["post"] }), "/x")).toBeNull();
  });

  test("an empty list allows nothing", () => {
    expect(policy(service({ allowedMethods: [] }), "/x")).not.toBeNull();
  });
});

describe("path policy", () => {
  const svc = service({ allowedPathPrefixes: ["/repos"] });

  test.each(["/repos/my%20repo", "/repos/...name", "/repos", "/repos/", "/repos/octo/hello", "/repos/a%20b"])(
    "allows %s",
    (path) => {
      expect(policy(svc, path)).toBeNull();
    }
  );

  const blocked = [
    "/repositories",
    "/repo",
    "/admin",
    "/repos/../admin",
    "/repos/./x",
    "//repos/x",
    "/repos/%2e%2e/admin",
    "/repos/%2E%2E/admin",
    "/admin/%2e%2e/repos/x",
    "/repos/%252e%252e/admin",
    "/repos/%c0%ae%c0%ae/admin",
    "/repos/..;/admin",
    "/repos;x/y",
    "/repos/%2fadmin",
    "/repos%5cx",
    // Windows and IIS drop a trailing space or dot, so each of these lands as ".." upstream.
    "/repos/..%20/admin",
    "/repos/.. /admin",
    "/repos/..../admin",
    "/repos/.%20./admin",
    "/repos/\\..\\admin"
  ];
  test.each(blocked)("blocks %s", (path) => {
    expect(policy(svc, path)).toContain("blocked by service policy");
  });

  test("an unrestricted service is untouched by any of it", () => {
    blocked.forEach((path) => expect(policy(service(), path)).toBeNull());
  });

  test("a deeper prefix still matches whole segments only", () => {
    const deep = service({ allowedPathPrefixes: ["/repos/octo"] });
    expect(policy(deep, "/repos/octo/hello")).toBeNull();
    expect(policy(deep, "/repos/octopus")).not.toBeNull();
  });

  test("prefix / matches everything an unrestricted service would", () => {
    const root = service({ allowedPathPrefixes: ["/"] });
    ["/anything/at/all", "/anything", "/repos/caf%C3%A9.md", "/a%20b"].forEach((path) => {
      expect(policy(root, path)).toBeNull();
      expect(policy(service(), path)).toBeNull();
    });
  });

  test.each(["/repos/..%00/admin", "/repos/%00../admin", "/repos/x%09y", "/repos/x%7f"])(
    "a control byte escape is refused: %s",
    (path) => {
      expect(policy(svc, path)).not.toBeNull();
    }
  );

  test.each([
    "/repos/owner/repo/contents/caf%C3%A9.md",
    "/repos/%E6%97%A5%E6%9C%AC%E8%AA%9E",
    "/repos/a%20b",
    "/repos/%F0%9F%94%91"
  ])("valid UTF-8 escapes are allowed: %s", (path) => {
    expect(policy(svc, path)).toBeNull();
  });

  // %c0%ae is an overlong '.', which some servers normalise as a traversal segment.
  test.each(["/repos/%c0%ae%c0%ae/admin", "/repos/%c0%af", "/repos/%e0%80%ae", "/repos/%ff", "/repos/%c3"])(
    "escapes that aren't valid UTF-8 are refused: %s",
    (path) => {
      expect(policy(svc, path)).not.toBeNull();
    }
  );

  test("an escaped slash is refused whatever else the path carries", () => {
    expect(pathAllowed("/repos/a%2Fb", ["/repos"])).toBe(false);
    expect(pathAllowed("/repos/a%2Fb/%7Bx%7D", ["/repos"])).toBe(false);
  });

  test("a refused path is cut before it reaches the refusal", () => {
    const refusal = policy(svc, `/admin/${"a".repeat(1_048_576)}`);
    expect(refusal!.length).toBeLessThan(2300);
    expect(refusal).toContain("...[truncated]");
  });
});

describe("what an owner can fix comes before the method and path rules", () => {
  test("missing personal values say what to set up, where, and that it takes a while to apply", () => {
    const refusal = policy(service({ personalValuesMissing: true }), "/x");
    expect(refusal).toContain(`service "github" needs your own credential or sign-in`);
    expect(refusal).toContain("under Services in Infisical Agent Vault");
    expect(refusal).toContain("It can take a few minutes to apply");
    expect(refusal).not.toContain("blocked by service policy");
  });

  test("the setup message wins over the method and path rules", () => {
    const restricted = service({
      allowedMethods: ["GET"],
      allowedPathPrefixes: ["/repos"],
      personalValuesMissing: true
    });
    expect(policy(restricted, "/admin")).toContain("needs your own credential or sign-in");
  });

  test("a removed sign-in is refused before missing personal values", () => {
    expect(
      policy(service({ allowedMethods: ["GET"], credentialRemoved: true, personalValuesMissing: true }), "/x")
    ).toBe(
      `service "github" can't be used: the OAuth variable it signs in with was deleted in Infisical Agent Vault, so the request was not sent. This session can't use it again; start a new session.`
    );
  });

  test("an unconnected sign-in is refused before missing personal values", () => {
    expect(
      policy(service({ allowedMethods: ["GET"], credentialNotConnected: true, personalValuesMissing: true }), "/x")
    ).toBe(
      `service "github" can't be used: its sign-in isn't connected in Infisical Agent Vault, so the request was not sent. An admin has to authorize the service, or the OAuth variable it uses.`
    );
  });

  test("masking rules that can't be applied refuse the service before anything else", () => {
    const svc = service({ credentialRemoved: true });
    expect(checkServicePolicy(svc, "/x", { maskingUnavailable: true })).toContain("can't be used right now");
    expect(policy(service({ responseMaskingUnavailable: true }), "/x")).toContain("can't be used right now");
  });
});

describe("custom headers", () => {
  test("writes name, prefix and value", () => {
    const request = requestTo("/x");
    applyBrokering(
      service({
        customHeaders: [
          { name: "X-Org-Id", prefix: "", value: "acme" },
          { name: "X-Api-Ver", prefix: "v", value: "2" }
        ]
      }),
      request
    );
    expect(request.headers["x-org-id"]).toBe("acme");
    expect(request.headers["x-api-ver"]).toBe("v 2");
  });

  test("overwrites whatever was there", () => {
    const request = requestTo("/x", { "x-org-id": "spoofed" });
    applyBrokering(service({ customHeaders: [{ name: "X-Org-Id", prefix: "", value: "acme" }] }), request);
    expect(request.headers["x-org-id"]).toBe("acme");
  });

  test("a placeholder in the value is resolved from a substitution on the header surface", () => {
    const request = requestTo("/x");
    const { brokered } = applyBrokering(
      service({
        customHeaders: [{ name: "X-Sig", prefix: "Bearer", value: "__KEY__" }],
        substitutions: [subOn("__KEY__", "real", "header")]
      }),
      request
    );
    expect(request.headers["x-sig"]).toBe("Bearer real");
    expect(brokered).toBe(true);
  });

  test("a substitution not on the header surface leaves the value alone", () => {
    const request = requestTo("/x");
    applyBrokering(
      service({
        customHeaders: [{ name: "X-Sig", prefix: "", value: "__KEY__" }],
        substitutions: [subOn("__KEY__", "real", "body")]
      }),
      request
    );
    expect(request.headers["x-sig"]).toBe("__KEY__");
  });

  test("the gateway's own protocol and framing headers can't be replaced", () => {
    const request = requestTo("/x", {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-protocol-version": "2026-07-28"
    });
    applyBrokering(
      service({
        customHeaders: [
          { name: "Accept", prefix: "", value: "text/html" },
          { name: "Content-Type", prefix: "", value: "text/plain" },
          { name: "Mcp-Protocol-Version", prefix: "", value: "1999-01-01" },
          { name: "Host", prefix: "", value: "evil.example" },
          { name: "Transfer-Encoding", prefix: "", value: "chunked" }
        ]
      }),
      request
    );
    expect(request.headers).toEqual({
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-protocol-version": "2026-07-28"
    });
  });
});

describe("a custom header can't replace the credential", () => {
  test("the default Authorization, collided case-insensitively", () => {
    const request = requestTo("/x");
    applyBrokering(
      service({
        credential: {
          type: AgentVaultCredentialType.Bearer,
          headerName: "",
          headerPrefix: "Bearer",
          value: "real-token"
        },
        customHeaders: [{ name: "authorization", prefix: "", value: "spoofed" }]
      }),
      request
    );
    expect(request.headers.authorization).toBe("Bearer real-token");
    expect(JSON.stringify(request.headers)).not.toContain("spoofed");
  });

  test("a credential on its own header name", () => {
    const request = requestTo("/x");
    applyBrokering(
      service({
        credential: { type: AgentVaultCredentialType.Bearer, headerName: "X-Org-Id", headerPrefix: "", value: "real" },
        customHeaders: [{ name: "X-Org-Id", prefix: "", value: "spoofed" }]
      }),
      request
    );
    expect(request.headers["x-org-id"]).toBe("real");
  });

  test("pass-through leaves the custom header alone and counts as brokered by it", () => {
    const request = requestTo("/x");
    const { brokered } = applyBrokering(
      service({ customHeaders: [{ name: "Authorization", prefix: "Bearer", value: "custom" }] }),
      request
    );
    expect(request.headers.authorization).toBe("Bearer custom");
    expect(brokered).toBe(true);
  });

  test("pass-through with nothing to add isn't brokered", () => {
    expect(applyBrokering(service(), requestTo("/x")).brokered).toBe(false);
  });
});

describe("credential injection", () => {
  test("a basic credential is sent as RFC 7617 Basic", () => {
    const headers: Record<string, string> = {};
    expect(injectCredential(headers, { type: AgentVaultCredentialType.Basic, username: "ana", password: "p:ss" })).toBe(
      true
    );
    expect(headers.authorization).toBe(`Basic ${Buffer.from("ana:p:ss").toString("base64")}`);
  });

  test("pass-through injects nothing", () => {
    const headers: Record<string, string> = {};
    expect(injectCredential(headers, { type: AgentVaultCredentialType.Passthrough })).toBe(false);
    expect(headers).toEqual({});
  });

  test("only an OAuth token can be refreshed", () => {
    const bearer = {
      type: AgentVaultCredentialType.Bearer,
      headerName: "",
      headerPrefix: "Bearer",
      value: "t"
    } as const;
    expect(isRefreshableCredential({ ...bearer, source: AgentVaultCredentialType.OAuth })).toBe(true);
    expect(isRefreshableCredential(bearer)).toBe(false);
    expect(isRefreshableCredential({ type: AgentVaultCredentialType.Basic, username: "u", password: "p" })).toBe(false);
  });
});

describe("substitutions", () => {
  const apply = (request: TOutboundRequest, ...substitutions: TSubstitution[]) =>
    applyBrokering(service({ substitutions }), request);

  test("path", () => {
    const request = requestTo("/repos/__TOKEN__/x");
    expect(apply(request, subOn("__TOKEN__", "real", "path")).brokered).toBe(true);
    expect(request.url.pathname).toBe("/repos/real/x");
  });

  test("path, a placeholder the URL parser re-encodes", () => {
    const request = requestTo("https://gitlab.com/api/v4/projects/{{PROJECT}}/pipelines");
    apply(request, subOn("{{PROJECT}}", "group/project", "path"));
    expect(wirePath(request)).toBe("/api/v4/projects/group%2Fproject/pipelines");
  });

  test("query", () => {
    const request = requestTo("/x?key=__TOKEN__");
    apply(request, subOn("__TOKEN__", "real", "query"));
    expect(request.url.search).toBe("?key=real");
  });

  test("header", () => {
    const request = requestTo("/x", { "x-key": "Bearer __TOKEN__" });
    apply(request, subOn("__TOKEN__", "real", "header"));
    expect(request.headers["x-key"]).toBe("Bearer real");
  });

  test("body", () => {
    const request = requestTo("/x", {}, `{"token":"__TOKEN__"}`);
    apply(request, subOn("__TOKEN__", "realvalue", "body"));
    expect(request.body).toBe(`{"token":"realvalue"}`);
  });

  test("a surface the substitution does not name is left alone", () => {
    const request = requestTo("/repos/__TOKEN__", { "x-key": "__TOKEN__" }, "__TOKEN__");
    apply(request, subOn("__TOKEN__", "real", "header"));
    expect(request.url.pathname).toBe("/repos/__TOKEN__");
    expect(request.body).toBe("__TOKEN__");
    expect(request.headers["x-key"]).toBe("real");
  });

  test("a request with no placeholder in it is untouched and not brokered", () => {
    const request = requestTo("/repos/x?a=1", { "x-key": "k" }, "{}");
    expect(apply(request, subOn("__TOKEN__", "real", "path", "query", "header", "body")).brokered).toBe(false);
    expect(wirePath(request)).toBe("/repos/x?a=1");
    expect(request.body).toBe("{}");
  });

  test("several substitutions apply to one request", () => {
    const request = requestTo("/repos/__A__", { "x-key": "__B__" });
    apply(request, subOn("__A__", "one", "path"), subOn("__B__", "two", "header"));
    expect(request.url.pathname).toBe("/repos/one");
    expect(request.headers["x-key"]).toBe("two");
  });

  test.each([
    ["__PAT__", "__PAT__"],
    ["{{PAT}}", "{{PAT}}"],
    ["{{PAT}}", "%7B%7BPAT%7D%7D"]
  ])("a query substitution matches placeholder %s sent as %s", (placeholder, wire) => {
    const request = requestTo(`/v1?key=${wire}`);
    apply(request, subOn(placeholder, "SECRET", "query"));
    expect(request.url.search).toBe("?key=SECRET");
  });

  test.each([
    [
      "an encoded slash survives",
      "https://gitlab.com/api/v4/projects/group%2Fproject/repository/__PAT__",
      "/api/v4/projects/group%2Fproject/repository/real"
    ],
    ["an encoded plus survives", "https://api.github.com/repos/a%2Bb/__PAT__", "/repos/a%2Bb/real"],
    ["an encoded space survives", "https://api.github.com/repos/a%20b/__PAT__", "/repos/a%20b/real"],
    ["non-ASCII survives", "https://api.github.com/repos/caf%C3%A9/__PAT__", "/repos/caf%C3%A9/real"]
  ])("a path substitution leaves the rest of the path alone: %s", (_name, target, want) => {
    const request = requestTo(target);
    apply(request, subOn("__PAT__", "real", "path"));
    expect(wirePath(request)).toBe(want);
  });

  test("a secret containing a slash cannot add a segment", () => {
    const request = requestTo("/repos/__PAT__");
    apply(request, subOn("__PAT__", "a/b", "path"));
    expect(wirePath(request)).toBe("/repos/a%2Fb");
  });

  test.each([
    ["a base64 key with a plus", "aB+cD/eF==", "key=aB%2BcD%2FeF%3D%3D&page=2"],
    ["a value with a space", "has space", "key=has%20space&page=2"],
    ["a value with an ampersand", "a&page=99", "key=a%26page%3D99&page=2"]
  ])("a query substitution escapes the value: %s", (_name, secret, wantRaw) => {
    const request = requestTo("https://api.example.com/x?key=__PAT__&page=2");
    apply(request, subOn("__PAT__", secret, "query"));
    expect(request.url.search).toBe(`?${wantRaw}`);
    expect(request.url.searchParams.get("key")).toBe(secret);
    expect(request.url.searchParams.get("page")).toBe("2");
  });

  test.each([
    ["typed", "https://api.example.com/x/{{PAT}}", "path", "/x/SECRET"],
    ["upper escapes", "https://api.example.com/x/%7B%7BPAT%7D%7D", "path", "/x/SECRET"],
    ["lower escapes", "https://api.example.com/x/%7b%7bPAT%7d%7d", "path", "/x/SECRET"],
    ["query typed", "https://api.example.com/x?k={{PAT}}", "query", "/x?k=SECRET"],
    ["query upper", "https://api.example.com/x?k=%7B%7BPAT%7D%7D", "query", "/x?k=SECRET"],
    ["query lower", "https://api.example.com/x?k=%7b%7bPAT%7d%7d", "query", "/x?k=SECRET"]
  ])("an encoded placeholder matches whatever case its escapes use: %s", (_name, target, surface, want) => {
    const request = requestTo(target);
    apply(request, subOn("{{PAT}}", "SECRET", surface));
    expect(wirePath(request)).toBe(want);
  });

  test("the expansion limit holds", () => {
    expect(replaceWithinLimit("aaaa", "a", "x".repeat(10), 12).ok).toBe(false);
    expect(replaceWithinLimit("ab", "a", "xy", 12)).toEqual({ value: "xyb", ok: true });
    // Shrinking never needs the limit.
    expect(replaceWithinLimit("aaaa", "aa", "b", 12)).toEqual({ value: "bb", ok: true });
  });

  test("a body that only crosses the limit once substituted is sent untouched", () => {
    const body = "__K__".repeat(3);
    const request = requestTo("/x", {}, body);
    apply(request, subOn("__K__", "x".repeat(4 * 1024 * 1024), "body"));
    expect(request.body).toBe(body);
  });
});

describe("a substituted path is rechecked against the service's prefixes", () => {
  const apply = (target: string, value: string, prefixes = ["/repos"]) => {
    const request = requestTo(target);
    const result = applyBrokering(
      service({ allowedPathPrefixes: prefixes, substitutions: [subOn("__PAT__", value, "path")] }),
      request
    );
    return { ...result, request };
  };

  test.each([
    ["ghp_plain", true, "an ordinary secret"],
    ["org/repo", true, "a slash is escaped by us, not a separator"],
    ["v1.2", true, "a dot inside a segment is not a dot segment"],
    ["a%b", true, "a percent is escaped by us"],
    ["", false, "an empty value leaves '//' behind"],
    ["a\tb", false, "a control byte"]
  ])("value %j: allowed = %s (%s)", (value, allowed) => {
    const { refusal } = apply("/repos/__PAT__/admin", value);
    expect(refusal === null).toBe(allowed);
  });

  test.each(["\\admin", ";x"])("a value can't walk out of its prefix: %s", (value) => {
    expect(apply("/repos/..__PAT__/admin", value).refusal).not.toBeNull();
  });

  test("a value may carry a slash under a prefix", () => {
    const { refusal, request } = apply("/api/v4/projects/__PAT__/pipelines", "mygroup/myproject", ["/api/v4/projects"]);
    expect(refusal).toBeNull();
    expect(request.url.pathname).toBe("/api/v4/projects/mygroup%2Fmyproject/pipelines");
  });

  test("the refusal never echoes the secret", () => {
    const { refusal } = apply("/repos/..__PAT__/admin", ";s3cret-value");
    expect(refusal).toBe(
      `service "github" does not allow the path this request substitutes to: blocked by service policy`
    );
  });

  test("a service with no prefixes isn't rechecked", () => {
    const request = requestTo("/repos/__PAT__/admin");
    const { refusal } = applyBrokering(service({ substitutions: [subOn("__PAT__", "", "path")] }), request);
    expect(refusal).toBeNull();
  });
});

describe("Bearer challenges", () => {
  test.each([
    [
      "insufficient scope",
      [`Bearer error="insufficient_scope", scope="a b"`],
      { error: "insufficient_scope", scope: "a b" }
    ],
    [
      "token form and case",
      [`bearer Error=insufficient_scope,Scope=read`],
      { error: "insufficient_scope", scope: "read" }
    ],
    [
      "escaped quote",
      [`Bearer error_description="say \\"hi\\", ok", error="invalid_token"`],
      { error_description: `say "hi", ok`, error: "invalid_token" }
    ],
    ["other scheme first", [`Basic realm="x", Bearer error="insufficient_scope"`], { error: "insufficient_scope" }],
    ["other scheme only", [`Basic realm="x" error="insufficient_scope"`], {}],
    ["second header", [`Basic realm="x"`, `Bearer scope="s"`], { scope: "s" }],
    ["unterminated", [`Bearer error="insuff`], { error: "insuff" }]
  ])("%s", (_name, values, want) => {
    expect(bearerChallengeParams(values)).toEqual(want);
  });

  test("only a 403 that says insufficient_scope is a scope challenge", () => {
    const header = [`Bearer error="insufficient_scope", scope="read write"`];
    expect(insufficientScopeChallenge(403, header)).toMatchObject({ scope: "read write" });
    expect(insufficientScopeChallenge(401, header)).toBeNull();
    expect(insufficientScopeChallenge(403, [`Bearer error="invalid_token"`])).toBeNull();
    expect(insufficientScopeChallenge(403, [])).toBeNull();
  });

  test("challenged scopes stay within the backend's limits", () => {
    expect(challengedScopes(`${"s ".repeat(55)}${"x".repeat(257)}`)).toHaveLength(50);
    expect(challengedScopes(`ok ${"x".repeat(257)}`)).toEqual(["ok"]);
    expect(challengedScopes(undefined)).toEqual([]);
  });
});
