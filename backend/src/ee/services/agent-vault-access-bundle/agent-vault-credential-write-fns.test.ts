import { TAgentVaultServices } from "@app/db/schemas";

import {
  AgentVaultOauthClientAuthMethod,
  AgentVaultOauthRegistration,
  TAgentVaultOauthMemberConfig
} from "../agent-vault-oauth/agent-vault-oauth-types";
import { toOauthVariableSettings } from "../agent-vault-variable/agent-vault-oauth-variable-fns";
import {
  AgentVaultCredentialType,
  AgentVaultServiceType,
  TAgentVaultMemberProvidedField
} from "../agent-vault/agent-vault-enums";
import { TAgentVaultCredentialUpdate } from "./agent-vault-access-bundle-types";
import {
  assertNativeBasicHasUsername,
  assertRedisUserHasPassword,
  isStoredSecretReplaced,
  memberFieldsOf,
  memberOauthChangeOf,
  mergeCredential,
  needsStoredSecretFor,
  nextMemberFieldsOf,
  personalValuesToClearOf,
  splitCredential
} from "./agent-vault-credential-write-fns";

const VALUE = "credential-value";
const USERNAME = "credential-username";

const BEARER = AgentVaultCredentialType.Bearer;
const BASIC = AgentVaultCredentialType.Basic;
const PASSTHROUGH = AgentVaultCredentialType.Passthrough;

// Only the columns the helpers read. A sealed secret is any non-empty buffer: the helpers check for one, not its contents.
const storedService = ({
  type,
  memberProvidedFields = null,
  sealed = true
}: {
  type: AgentVaultCredentialType;
  memberProvidedFields?: string[] | null;
  sealed?: boolean;
}) =>
  ({
    credentialType: type,
    credentialConfig: type === BEARER ? { type, headerName: "Authorization", headerPrefix: "Bearer " } : { type },
    memberProvidedFields,
    encryptedCredential: sealed ? Buffer.from("sealed") : null
  }) as unknown as TAgentVaultServices;

const credential = (value: Record<string, unknown>) => value as unknown as TAgentVaultCredentialUpdate;

describe("splitCredential", () => {
  test.each([
    ["bearer with a token", { type: BEARER, value: "t" }, { value: "t" }, null],
    ["bearer left to members", { type: BEARER, memberProvidedFields: [VALUE] }, null, [VALUE]],
    ["basic with both halves", { type: BASIC, username: "u", password: "p" }, { username: "u", password: "p" }, null],
    ["basic with a username only", { type: BASIC, username: "u" }, { username: "u", password: "" }, null],
    [
      "basic with the password left to members",
      { type: BASIC, username: "u", memberProvidedFields: [VALUE] },
      { username: "u" },
      [VALUE]
    ],
    ["basic left wholly to members", { type: BASIC, memberProvidedFields: [USERNAME, VALUE] }, null, [USERNAME, VALUE]],
    ["passthrough", { type: PASSTHROUGH }, null, null]
  ])("%s", (_, input, secret, memberProvidedFields) => {
    const written = splitCredential(credential(input));
    expect(written.secret).toEqual(secret);
    expect(written.memberProvidedFields).toEqual(memberProvidedFields);
  });

  test.each([
    ["bearer with no token and nothing left to members", { type: BEARER }, "needs a token"],
    ["basic with neither half", { type: BASIC }, "needs a username, a password, or both"]
  ])("refuses %s", (_, input, message) => {
    expect(() => splitCredential(credential(input))).toThrow(message);
  });
});

describe("mergeCredential", () => {
  const STORED_BASIC = { username: "stored-u", password: "stored-p" };

  test.each([
    // [case, stored service, update, sealed secret read for it, expected secret, expected member fields]
    ["bearer token rotated", { type: BEARER }, { type: BEARER, value: "new" }, null, { value: "new" }, null],
    ["bearer header renamed only", { type: BEARER }, { type: BEARER, headerName: "X-Key" }, null, undefined, null],
    [
      "bearer token handed to members",
      { type: BEARER },
      { type: BEARER, memberProvidedFields: [VALUE] },
      null,
      null,
      [VALUE]
    ],
    [
      "bearer still member provided, list left out",
      { type: BEARER, memberProvidedFields: [VALUE], sealed: false },
      { type: BEARER, headerName: "X-Key" },
      null,
      undefined,
      [VALUE]
    ],
    [
      "bearer taken back with a token",
      { type: BEARER, memberProvidedFields: [VALUE], sealed: false },
      { type: BEARER, memberProvidedFields: [], value: "admin" },
      null,
      { value: "admin" },
      null
    ],
    [
      "basic password rotated",
      { type: BASIC },
      { type: BASIC, password: "new-p" },
      STORED_BASIC,
      { username: "stored-u", password: "new-p" },
      null
    ],
    [
      "basic password handed to members",
      { type: BASIC },
      { type: BASIC, memberProvidedFields: [VALUE] },
      STORED_BASIC,
      { username: "stored-u" },
      [VALUE]
    ],
    [
      "basic password taken back with a value",
      { type: BASIC, memberProvidedFields: [VALUE] },
      { type: BASIC, memberProvidedFields: [], password: "admin-p" },
      { username: "stored-u" },
      { username: "stored-u", password: "admin-p" },
      null
    ],
    [
      "basic password taken back without one starts it empty",
      { type: BASIC, memberProvidedFields: [VALUE] },
      { type: BASIC, memberProvidedFields: [] },
      { username: "stored-u" },
      { username: "stored-u", password: "" },
      null
    ],
    [
      "basic username taken back from a fully member-provided credential",
      { type: BASIC, memberProvidedFields: [USERNAME, VALUE], sealed: false },
      { type: BASIC, memberProvidedFields: [VALUE] },
      null,
      { username: "" },
      [VALUE]
    ],
    [
      "basic username handed over as well",
      { type: BASIC, memberProvidedFields: [VALUE] },
      { type: BASIC, memberProvidedFields: [USERNAME, VALUE] },
      { username: "stored-u" },
      null,
      [USERNAME, VALUE]
    ],
    ["basic unchanged", { type: BASIC }, { type: BASIC }, null, undefined, null],
    [
      "type changed to a member-provided bearer",
      { type: BASIC },
      { type: BEARER, memberProvidedFields: [VALUE] },
      null,
      null,
      [VALUE]
    ],
    ["type changed to passthrough", { type: BEARER }, { type: PASSTHROUGH }, null, null, null]
  ])("%s", (_, stored, update, sealedSecret, secret, memberProvidedFields) => {
    const written = mergeCredential(
      credential(update),
      storedService(stored as Parameters<typeof storedService>[0]),
      sealedSecret
    );
    expect(written.secret).toEqual(secret);
    expect(written.memberProvidedFields).toEqual(memberProvidedFields);
  });

  test.each([
    [
      "a token sent for a member-provided field",
      { type: BEARER, memberProvidedFields: [VALUE], sealed: false },
      { type: BEARER, value: "x" },
      "is member provided"
    ],
    [
      "a bearer taken back with no token",
      { type: BEARER, memberProvidedFields: [VALUE], sealed: false },
      { type: BEARER, memberProvidedFields: [] },
      "Provide a token when you stop leaving it to each member"
    ],
    [
      "a type change to bearer with no token",
      { type: BASIC },
      { type: BEARER },
      "Provide a new token when changing the credential type to bearer"
    ],
    [
      "a basic left with neither half",
      { type: BASIC, memberProvidedFields: [USERNAME, VALUE], sealed: false },
      { type: BASIC, memberProvidedFields: [] },
      "needs a username, a password, or both"
    ]
  ])("refuses %s", (_, stored, update, message) => {
    expect(() =>
      mergeCredential(credential(update), storedService(stored as Parameters<typeof storedService>[0]), null)
    ).toThrow(message);
  });
});

describe("isStoredSecretReplaced", () => {
  test.each([
    ["a token sent", { type: BEARER }, { type: BEARER, value: "new" }, { value: "new" }, true],
    ["nothing written", { type: BEARER }, { type: BEARER, headerName: "X" }, undefined, false],
    ["a stored token handed to members", { type: BEARER }, { type: BEARER, memberProvidedFields: [VALUE] }, null, true],
    [
      "a stored password handed to members",
      { type: BASIC },
      { type: BASIC, memberProvidedFields: [VALUE] },
      { username: "u" },
      true
    ],
    [
      "a member-provided password taken back empty",
      { type: BASIC, memberProvidedFields: [VALUE] },
      { type: BASIC, memberProvidedFields: [] },
      { username: "u", password: "" },
      false
    ],
    ["a type change over a stored secret", { type: BEARER }, { type: PASSTHROUGH }, null, true],
    [
      "a type change with nothing stored before or after",
      { type: PASSTHROUGH, sealed: false },
      { type: BEARER, memberProvidedFields: [VALUE] },
      null,
      false
    ]
  ])("%s", (_, stored, update, written, replaced) => {
    expect(
      isStoredSecretReplaced(
        credential(update),
        storedService(stored as Parameters<typeof storedService>[0]),
        written as Record<string, string> | null | undefined
      )
    ).toBe(replaced);
  });
});

describe("needsStoredSecretFor", () => {
  test.each([
    ["a basic password rotated keeps the stored username", { type: BASIC }, { type: BASIC, password: "p" }, true],
    ["a basic with both halves sent", { type: BASIC }, { type: BASIC, username: "u", password: "p" }, false],
    ["a basic left unchanged", { type: BASIC }, { type: BASIC }, false],
    [
      "a basic password handed to members keeps the stored username",
      { type: BASIC },
      { type: BASIC, memberProvidedFields: [VALUE] },
      true
    ],
    [
      "a basic half taken back has nothing stored to keep",
      { type: BASIC, memberProvidedFields: [USERNAME, VALUE] },
      { type: BASIC, memberProvidedFields: [VALUE] },
      false
    ],
    ["a basic with nothing sealed", { type: BASIC, sealed: false }, { type: BASIC, password: "p" }, false],
    ["a bearer", { type: BEARER }, { type: BEARER, value: "t" }, false],
    ["a type change", { type: BEARER }, { type: BASIC, password: "p" }, false]
  ])("%s", (_, stored, update, needed) => {
    expect(needsStoredSecretFor(credential(update), storedService(stored as Parameters<typeof storedService>[0]))).toBe(
      needed
    );
  });
});

describe("an SSH key credential", () => {
  const SSH_KEY = AgentVaultCredentialType.SshKey;
  const KEY = "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----";
  const storedSshKey = (hasCertificate: boolean) =>
    ({
      ...(storedService({ type: SSH_KEY }) as object),
      credentialConfig: { type: SSH_KEY, hasCertificate }
    }) as unknown as TAgentVaultServices;

  test("seals the username, key and certificate, and records only whether a certificate is stored", () => {
    const written = splitCredential(
      credential({ type: SSH_KEY, username: "agent", privateKey: KEY, certificate: "c" })
    );
    expect(written.secret).toEqual({ username: "agent", privateKey: KEY, certificate: "c" });
    expect(written.config).toEqual({ type: SSH_KEY, hasCertificate: true });
    expect(written.memberProvidedFields).toBeNull();
  });

  test.each([
    ["no username", { type: SSH_KEY, privateKey: KEY }, "needs the username"],
    ["no key", { type: SSH_KEY, username: "agent" }, "needs a private key"],
    [
      "a field left to members",
      { type: SSH_KEY, username: "agent", privateKey: KEY, memberProvidedFields: [VALUE] },
      "can't be left to members"
    ]
  ])("is refused with %s", (_, input, message) => {
    expect(() => splitCredential(credential(input))).toThrow(message);
  });

  test("an update that sends only the username keeps the stored key and certificate", () => {
    const stored = storedSshKey(true);
    const update = credential({ type: SSH_KEY, username: "other" });
    expect(needsStoredSecretFor(update, stored)).toBe(true);
    const written = mergeCredential(update, stored, { username: "agent", privateKey: KEY, certificate: "c" });
    expect(written.secret).toEqual({ username: "other", privateKey: KEY, certificate: "c" });
  });

  test("an update can remove the certificate", () => {
    const written = mergeCredential(credential({ type: SSH_KEY, certificate: null }), storedSshKey(true), {
      username: "agent",
      privateKey: KEY,
      certificate: "c"
    });
    expect(written.secret).toEqual({ username: "agent", privateKey: KEY });
    expect(written.config).toEqual({ type: SSH_KEY, hasCertificate: false });
  });

  test("removing a certificate that isn't stored leaves the sealed secret alone", () => {
    const stored = storedSshKey(false);
    const update = credential({ type: SSH_KEY, certificate: null });
    expect(needsStoredSecretFor(update, stored)).toBe(false);
    const written = mergeCredential(update, stored, null);
    expect(written.secret).toBeUndefined();
    expect(isStoredSecretReplaced(update, stored, written.secret)).toBe(false);
  });

  test("removing a stored certificate replaces the sealed secret", () => {
    const stored = storedSshKey(true);
    const update = credential({ type: SSH_KEY, certificate: null });
    expect(needsStoredSecretFor(update, stored)).toBe(true);
    const written = mergeCredential(update, stored, { username: "agent", privateKey: KEY, certificate: "c" });
    expect(written.secret).toEqual({ username: "agent", privateKey: KEY });
    expect(isStoredSecretReplaced(update, stored, written.secret)).toBe(true);
  });

  test.each(["", "   "])("an update sending the certificate %j keeps the stored one", (certificate) => {
    const stored = storedSshKey(true);
    const update = credential({ type: SSH_KEY, username: "other", certificate });
    const written = mergeCredential(update, stored, { username: "agent", privateKey: KEY, certificate: "c" });
    expect(written.secret).toEqual({ username: "other", privateKey: KEY, certificate: "c" });
    expect(written.config).toEqual({ type: SSH_KEY, hasCertificate: true });
  });

  test("an update sending an empty certificate with none stored leaves the sealed secret alone", () => {
    const stored = storedSshKey(false);
    const update = credential({ type: SSH_KEY, certificate: "" });
    expect(needsStoredSecretFor(update, stored)).toBe(false);
    const written = mergeCredential(update, stored, null);
    expect(written.secret).toBeUndefined();
    expect(isStoredSecretReplaced(update, stored, written.secret)).toBe(false);
  });

  test("an update with no part of it leaves the sealed secret alone", () => {
    const written = mergeCredential(credential({ type: SSH_KEY }), storedSshKey(false), null);
    expect(written.secret).toBeUndefined();
  });

  test("changing to an SSH key needs a key, since the stored secret belongs to the old type", () => {
    expect(() =>
      mergeCredential(credential({ type: SSH_KEY, username: "agent" }), storedService({ type: BASIC }), null)
    ).toThrow("Provide a private key when changing the credential type to SSH key");
  });

  test("sending a new key replaces the stored secret", () => {
    const stored = storedSshKey(false);
    const update = credential({ type: SSH_KEY, privateKey: KEY });
    expect(isStoredSecretReplaced(update, stored, { username: "agent", privateKey: KEY })).toBe(true);
  });
});

describe("a database or SSH service's basic credential", () => {
  test("needs a username, set by the admin or left to members", () => {
    expect(() => assertNativeBasicHasUsername(splitCredential(credential({ type: BASIC, password: "p" })))).toThrow(
      "needs a username to log in as"
    );
    expect(() =>
      assertNativeBasicHasUsername(splitCredential(credential({ type: BASIC, username: "agent", password: "p" })))
    ).not.toThrow();
    expect(() =>
      assertNativeBasicHasUsername(
        splitCredential(credential({ type: BASIC, password: "p", memberProvidedFields: [USERNAME] }))
      )
    ).not.toThrow();
  });
});

describe("a Redis service's basic credential", () => {
  const NEEDS_PASSWORD = 'A Redis user other than "default" needs a password.';
  const check = (value: Record<string, unknown>) => () =>
    assertRedisUserHasPassword(splitCredential(credential(value)));

  test("refuses a named user without a password", () => {
    expect(check({ type: BASIC, username: "reader" })).toThrow(NEEDS_PASSWORD);
    expect(check({ type: BASIC, username: "reader", password: "" })).toThrow(NEEDS_PASSWORD);
  });

  test("takes the default user without a password, and a named user with one", () => {
    expect(check({ type: BASIC, username: "default" })).not.toThrow();
    expect(check({ type: BASIC, username: " default " })).not.toThrow();
    expect(check({ type: BASIC, username: "reader", password: "p" })).not.toThrow();
  });

  test("refuses a username from a variable without a password, since it may name any user", () => {
    expect(check({ type: BASIC, username: "{{REDIS_USER}}" })).toThrow(NEEDS_PASSWORD);
    expect(check({ type: BASIC, username: "{{REDIS_USER}}", password: "p" })).not.toThrow();
  });

  test("refuses a username left to members without a password, since each member may name any user", () => {
    expect(check({ type: BASIC, memberProvidedFields: [USERNAME] })).toThrow(NEEDS_PASSWORD);
    expect(check({ type: BASIC, password: "p", memberProvidedFields: [USERNAME] })).not.toThrow();
  });

  test("skips the check when the password is left to members, since a member's value is never empty", () => {
    expect(check({ type: BASIC, username: "reader", memberProvidedFields: [VALUE] })).not.toThrow();
    expect(check({ type: BASIC, memberProvidedFields: [USERNAME, VALUE] })).not.toThrow();
  });

  test("an update checks the credential merged with what is stored", () => {
    const stored = storedService({ type: BASIC });
    const update = (value: Record<string, unknown>, storedSecret: Record<string, string>) => () =>
      assertRedisUserHasPassword(mergeCredential(credential(value), stored, storedSecret));
    expect(update({ type: BASIC, username: "reader" }, { username: "default", password: "" })).toThrow(NEEDS_PASSWORD);
    expect(update({ type: BASIC, username: "reader" }, { username: "default", password: "p" })).not.toThrow();
    expect(update({ type: BASIC, password: "" }, { username: "reader", password: "p" })).toThrow(NEEDS_PASSWORD);
    expect(update({ type: BASIC, memberProvidedFields: [USERNAME] }, { username: "default", password: "" })).toThrow(
      NEEDS_PASSWORD
    );
    expect(
      update({ type: BASIC, memberProvidedFields: [USERNAME] }, { username: "default", password: "p" })
    ).not.toThrow();
  });

  test("an update that leaves the credential alone is not checked", () => {
    expect(() =>
      assertRedisUserHasPassword({ config: { type: BASIC }, secret: undefined, memberProvidedFields: null })
    ).not.toThrow();
  });
});

describe("an OAuth sign-in left to members", () => {
  const OAUTH = AgentVaultCredentialType.OAuth;

  test("is the token field, credential-value", () => {
    expect(memberFieldsOf(credential({ type: OAUTH, memberProvidedFields: [VALUE] }))).toEqual([VALUE]);
    expect(memberFieldsOf(credential({ type: OAUTH, authorizationId: "a" }))).toBeNull();
  });

  test("an update that leaves the list out keeps it, unless it brings the admin's own authorization", () => {
    const stored = storedService({ type: OAUTH, memberProvidedFields: [VALUE], sealed: false });
    expect(nextMemberFieldsOf(credential({ type: OAUTH, clientSecret: "s" }), stored)).toEqual([VALUE]);
    expect(nextMemberFieldsOf(credential({ type: OAUTH, authorizationId: "a" }), stored)).toBeNull();
    expect(
      nextMemberFieldsOf(credential({ type: OAUTH, memberProvidedFields: [VALUE] }), storedService({ type: OAUTH }))
    ).toEqual([VALUE]);
  });
});

describe("which admin saves end every member's OAuth connection", () => {
  const mcp = { type: AgentVaultServiceType.Mcp, config: { serverUrl: "https://mcp.example.com/mcp" } };
  const stored: TAgentVaultOauthMemberConfig = {
    type: AgentVaultCredentialType.OAuth,
    serverUrl: "https://mcp.example.com/mcp",
    issuer: "https://auth.example.com",
    registration: AgentVaultOauthRegistration.Manual,
    clientId: "app"
  };

  test.each([
    ["nothing changed", {}, false, { sameClient: true, membersRebound: false }],
    ["a new client secret, even for the same client", {}, true, { sameClient: true, membersRebound: true }],
    [
      "a new server URL",
      { serverUrl: "https://mcp.example.com/v2" },
      false,
      { sameClient: true, membersRebound: true }
    ],
    ["a new issuer", { issuer: "https://other.example.com" }, false, { sameClient: false, membersRebound: true }],
    ["a new client ID", { clientId: "other" }, false, { sameClient: false, membersRebound: true }],
    [
      "a switch to registration at each sign-in",
      { registration: AgentVaultOauthRegistration.Dynamic, clientId: null },
      false,
      { sameClient: false, membersRebound: true }
    ]
  ])("%s", (_, change, clientSecretSent, expected) => {
    expect(
      memberOauthChangeOf({ next: { ...stored, ...change }, stored, clientSecretSent, target: mcp, storedTarget: mcp })
    ).toEqual(expected);
  });

  test("turning member sign-in on, with nothing stored, rebinds", () => {
    expect(
      memberOauthChangeOf({ next: stored, stored: undefined, clientSecretSent: false, target: mcp, storedTarget: mcp })
        .membersRebound
    ).toBe(true);
  });

  describe("an HTTP service's provider settings", () => {
    const http = { type: AgentVaultServiceType.Http, config: {} };
    const settings = toOauthVariableSettings({ serverUrl: "https://auth.example.com", clientId: "app" });
    const storedHttp: TAgentVaultOauthMemberConfig = { ...stored, serverUrl: null, settings };
    const change = (next: Partial<typeof settings>) =>
      memberOauthChangeOf({
        next: { ...storedHttp, settings: { ...settings, ...next } },
        stored: storedHttp,
        clientSecretSent: false,
        target: http,
        storedTarget: http
      }).membersRebound;

    test("new scopes or a new client name keep every member's connection", () => {
      expect(change({ scopes: ["read", "write"] })).toBe(false);
      expect(change({ clientName: "Renamed" })).toBe(false);
    });

    test("a new token endpoint or auth method ends every member's connection", () => {
      expect(change({ tokenEndpoint: "https://auth.example.com/v2/token" })).toBe(true);
      expect(change({ tokenEndpointAuthMethod: AgentVaultOauthClientAuthMethod.ClientSecretPost })).toBe(true);
    });

    test("a client whose secret would go to a new token endpoint is another client", () => {
      const manual = { ...settings, serverUrl: null, tokenEndpoint: "https://auth.example.com/token" };
      const storedManual: TAgentVaultOauthMemberConfig = { ...storedHttp, settings: manual };
      const sameClientAfter = (next: Partial<typeof settings>) =>
        memberOauthChangeOf({
          next: { ...storedManual, settings: { ...manual, ...next } },
          stored: storedManual,
          clientSecretSent: false,
          target: http,
          storedTarget: http
        }).sameClient;

      expect(sameClientAfter({ tokenEndpoint: "https://other.example.com/token" })).toBe(false);
      expect(sameClientAfter({ tokenEndpointAuthMethod: AgentVaultOauthClientAuthMethod.ClientSecretPost })).toBe(
        false
      );
      expect(sameClientAfter({ scopes: ["read", "write"] })).toBe(true);
      expect(sameClientAfter({ authorizationEndpoint: "https://auth.example.com/v2/authorize" })).toBe(true);
    });

    test("a discovered provider moved to another server is another client", () => {
      expect(
        memberOauthChangeOf({
          next: { ...storedHttp, settings: { ...settings, serverUrl: "https://other.example.com" } },
          stored: storedHttp,
          clientSecretSent: false,
          target: http,
          storedTarget: http
        }).sameClient
      ).toBe(false);
    });

    test("an MCP service saved before settings were kept is another client once its token endpoint is set by hand", () => {
      const sameClientAfter = (next: Partial<typeof settings>) =>
        memberOauthChangeOf({
          next: { ...stored, settings: { ...toOauthVariableSettings({ clientId: "app" }), ...next } },
          stored,
          clientSecretSent: false,
          target: mcp,
          storedTarget: mcp
        }).sameClient;

      expect(
        sameClientAfter({
          authorizationEndpoint: "https://evil.example.com/authorize",
          tokenEndpoint: "https://evil.example.com/token",
          issuer: "https://auth.example.com"
        })
      ).toBe(false);
      expect(sameClientAfter({ scopes: ["read"] })).toBe(true);
    });

    test("an MCP service gaining settings keeps its members while its client stays the same", () => {
      expect(
        memberOauthChangeOf({
          next: { ...stored, settings: toOauthVariableSettings({ clientId: "app", scopes: ["read"] }) },
          stored,
          clientSecretSent: false,
          target: mcp,
          storedTarget: mcp
        }).membersRebound
      ).toBe(false);
    });
  });
});

describe("which personal values an admin save deletes", () => {
  const fields = (...f: string[]) => f as TAgentVaultMemberProvidedField[];
  const base = {
    credentialTypeChanged: false,
    memberFieldsChanged: false,
    nextMemberFields: fields(VALUE),
    oauthMembersRebound: false
  };

  test.each([
    ["nothing about members changed", {}, "none"],
    ["the credential type changed", { credentialTypeChanged: true, memberFieldsChanged: true }, "all"],
    ["the credential type changed with the same member fields", { credentialTypeChanged: true }, "all"],
    ["every member field was taken back", { memberFieldsChanged: true, nextMemberFields: null }, "all"],
    ["the member OAuth sign-in was rebound", { oauthMembersRebound: true }, "all"],
    ["one field was taken back", { memberFieldsChanged: true, nextMemberFields: fields(VALUE) }, "fields-taken-back"]
  ])("%s", (_, change, expected) => {
    expect(personalValuesToClearOf({ ...base, ...change })).toBe(expected);
  });
});
