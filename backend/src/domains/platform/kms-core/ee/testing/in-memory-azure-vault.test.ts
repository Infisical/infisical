import { randomBytes } from "node:crypto";
import { inspect } from "node:util";

import { AxiosHeaders, InternalAxiosRequestConfig, isAxiosError } from "axios";

import { AzureWrappedKey } from "../models/azure-wrapped-key";
import { InMemoryAzureVault, TAzureSentRequest, vaultErrorBody } from "./in-memory-azure-vault";

const VAULT_HOST = "contoso-prod.vault.azure.net";
const KEY_NAME = "project-wrapping-key";
const KEY_URL = `https://${VAULT_HOST}/keys/${KEY_NAME}`;
const CLIENT_SECRET = "Abc8Q.fake-client_secret-Value.x9Zt4";
const LIVE_TOKEN = "eyJ0eXAiOiJKV1QiLCJhbGciOiJSUzI1NiJ9.fake-access-token-1.fake-signature";
const OTHER_TOKEN = "eyJ0eXAiOiJKV1QiLCJhbGciOiJSUzI1NiJ9.fake-earlier-access-token.fake-signature";

const sentConfig = ({ url, method, token }: TAzureSentRequest): InternalAxiosRequestConfig => ({
  url,
  method,
  headers: new AxiosHeaders({ Authorization: `Bearer ${token ?? OTHER_TOKEN}` }),
  data: new URLSearchParams({ grant_type: "client_credentials", client_secret: CLIENT_SECRET }).toString()
});

const setup = () =>
  new InMemoryAzureVault({
    vaultHost: VAULT_HOST,
    keyName: KEY_NAME,
    isLiveToken: (token) => token === LIVE_TOKEN,
    sentConfigOf: sentConfig
  });

const signedWith = (token: string) => ({
  headers: { Authorization: `Bearer ${token}` },
  params: { "api-version": "7.4" }
});

const thrownBy = (call: Promise<unknown>): Promise<unknown> =>
  call.then(
    () => {
      throw new Error("Expected the call to fail");
    },
    (thrown: unknown) => thrown
  );

// The status, the body and the request ID of an error answer, which is all a caller of Key Vault gets.
const refusalOf = async (call: Promise<unknown>) => {
  const error = await thrownBy(call);
  if (!isAxiosError(error) || !error.response) throw new Error("Expected the vault to answer with an error status");
  const { status, headers } = error.response;
  return { status, body: error.response.data as unknown, requestId: headers["x-ms-request-id"] as unknown };
};

const operationBody = (value: Buffer) => ({ alg: "RSA-OAEP-256", value: value.toString("base64url") });

const wrapWith = (vault: InMemoryAzureVault, plaintext: Buffer) =>
  vault.post(`${KEY_URL}/wrapkey`, operationBody(plaintext), signedWith(LIVE_TOKEN));

const unwrapBlob = (vault: InMemoryAzureVault, blob: Buffer) => {
  const { keyVersion, ciphertext } = AzureWrappedKey.fromBytes(blob);
  return vault.post(`${KEY_URL}/${keyVersion}/unwrapkey`, operationBody(ciphertext), signedWith(LIVE_TOKEN));
};

const plaintextOf = (answer: { data: unknown }) => Buffer.from((answer.data as { value: string }).value, "base64url");

const keyNotFound = (named: string) => ({
  error: {
    code: "KeyNotFound",
    message: `A key with (name/id) ${named} was not found in this key vault. If you recently deleted this key you may be able to recover it using the correct recovery command. For help resolving this issue, please see https://go.microsoft.com/fwlink/?linkid=2125182`
  }
});

const BAD_PARAMETER = { error: { code: "BadParameter", message: "The parameter is incorrect.\r\n" } };

describe("InMemoryAzureVault", () => {
  test("should fail the way the HTTP client does, with the credentials in what it throws", async () => {
    // Setup
    const vault = setup();
    vault.fail("getkey", { status: 403, body: vaultErrorBody("Forbidden", "Not authorized.") });

    // Action
    const error = await thrownBy(vault.get(KEY_URL, signedWith(LIVE_TOKEN)));

    // Assert
    expect(isAxiosError(error)).toBe(true);
    const printed = inspect(error, { depth: 10 });
    expect(printed).toContain(LIVE_TOKEN);
    expect(printed).toContain(CLIENT_SECRET);
  });

  test("should reject a token Entra did not issue", async () => {
    // Setup
    const vault = setup();

    // Action
    const refusal = await refusalOf(vault.get(KEY_URL, signedWith(OTHER_TOKEN)));

    // Assert
    expect(refusal).toEqual({
      status: 401,
      body: { error: { code: "Unauthorized", message: "[Unknown] Error validating token: 'S2S12086'." } },
      requestId: vault.lastRequestId
    });
    expect(vault.lastRequestId).not.toBe("");
  });

  test("should reject a request that carries no token", async () => {
    // Setup
    const vault = setup();

    // Action
    const refusal = await refusalOf(vault.get(KEY_URL, { params: { "api-version": "7.4" } }));

    // Assert
    expect(refusal.status).toBe(401);
    expect(refusal.body).toEqual({
      error: { code: "Unauthorized", message: "AKV10000: Request is missing a Bearer, PoP, or MTLS_POP token." }
    });
  });

  test.each([
    ["no API version", undefined, "api-version must be specified"],
    [
      "an API version it does not know",
      "1.0",
      "The specified version (1.0) is not recognized. Consider using the latest supported version (7.6)."
    ]
  ])("should reject a request with %s", async (_name, apiVersion, message) => {
    // Setup
    const vault = setup();
    const config = { ...signedWith(LIVE_TOKEN), params: apiVersion ? { "api-version": apiVersion } : {} };

    // Action
    const refusal = await refusalOf(vault.get(KEY_URL, config));

    // Assert
    expect(refusal.status).toBe(400);
    expect(refusal.body).toEqual({ error: { code: "BadParameter", message } });
  });

  test("should unwrap, with the version its wrap named, what it wrapped", async () => {
    // Setup
    const vault = setup();
    const value = Buffer.from("a 32-byte data key, or close to it").toString("base64url");
    const body = (wrapped: string) => ({ alg: "RSA-OAEP-256", value: wrapped });

    // Action
    const wrap = await vault.post(`${KEY_URL}/wrapkey`, body(value), signedWith(LIVE_TOKEN));
    const { kid, value: ciphertext } = wrap.data as { kid: string; value: string };
    const unwrap = await vault.post(`${kid}/unwrapkey`, body(ciphertext), signedWith(LIVE_TOKEN));

    // Assert
    expect(kid).toBe(`${KEY_URL}/${vault.currentVersion}`);
    expect(ciphertext).not.toBe(value);
    expect((unwrap.data as { value: string }).value).toBe(value);
  });

  test("should have no key under another name", async () => {
    // Setup
    const vault = setup();
    const anotherKey = `https://${VAULT_HOST}/keys/another-key`;

    // Action
    const read = await refusalOf(vault.get(anotherKey, signedWith(LIVE_TOKEN)));
    const wrapped = await refusalOf(
      vault.post(`${anotherKey}/wrapkey`, operationBody(randomBytes(32)), signedWith(LIVE_TOKEN))
    );

    // Assert
    expect(read.status).toBe(404);
    expect(read.body).toEqual(keyNotFound("another-key"));
    expect(wrapped).toEqual({ status: 404, body: keyNotFound("another-key"), requestId: vault.lastRequestId });
  });

  test("should have no version it never made, or no longer has", async () => {
    // Setup
    const vault = setup();
    const deleted = vault.currentVersion;
    const blob = vault.wrapOutside(randomBytes(32));
    vault.rotate();
    vault.deleteVersion(deleted);

    // Action
    const refusal = await refusalOf(unwrapBlob(vault, blob));

    // Assert
    expect(refusal.status).toBe(404);
    expect(refusal.body).toEqual(keyNotFound(`${KEY_NAME}/${deleted}`));
  });

  test("should neither wrap nor unwrap with a disabled version, and still describe it", async () => {
    // Setup
    const vault = setup();
    const blob = vault.wrapOutside(randomBytes(32));
    vault.disableVersion();

    // Action
    const wrapped = await refusalOf(wrapWith(vault, randomBytes(32)));
    const unwrapped = await refusalOf(unwrapBlob(vault, blob));
    const key = await vault.get(KEY_URL, signedWith(LIVE_TOKEN));

    // Assert
    expect(wrapped.status).toBe(403);
    expect(wrapped.body).toEqual({
      error: {
        code: "Forbidden",
        message: "Operation wrapKey is not allowed on a disabled key.",
        innererror: { code: "KeyDisabled" }
      }
    });
    expect(unwrapped).toEqual({
      status: 403,
      body: {
        error: {
          code: "Forbidden",
          message: "Operation unwrapKey is not allowed on a disabled key.",
          innererror: { code: "KeyDisabled" }
        }
      },
      requestId: vault.lastRequestId
    });
    expect(key.data).toMatchObject({
      key: { kid: `${KEY_URL}/${vault.currentVersion}` },
      attributes: { enabled: false }
    });
  });

  test("should not fall back to an older version when the current one is disabled, and keep unwrapping with the older one", async () => {
    // Setup
    const vault = setup();
    const dataKey = randomBytes(32);
    const blob = vault.wrapOutside(dataKey);
    vault.rotate();
    vault.disableVersion();

    // Action
    const wrapped = await refusalOf(wrapWith(vault, randomBytes(32)));
    const unwrapped = await unwrapBlob(vault, blob);

    // Assert
    expect(wrapped.status).toBe(403);
    expect(wrapped.body).toMatchObject({ error: { innererror: { code: "KeyDisabled" } } });
    expect(plaintextOf(unwrapped).equals(dataKey)).toBe(true);
  });

  test("should not wrap with an expired current version, and keep unwrapping with it", async () => {
    // Setup
    const vault = setup();
    const dataKey = randomBytes(32);
    const blob = vault.wrapOutside(dataKey);
    vault.expireCurrentVersion(new Date("2026-03-04T05:06:07Z"));

    // Action
    const wrapped = await refusalOf(wrapWith(vault, randomBytes(32)));
    const unwrapped = await unwrapBlob(vault, blob);
    const key = await vault.get(KEY_URL, signedWith(LIVE_TOKEN));

    // Assert
    expect(wrapped.status).toBe(403);
    expect(wrapped.body).toEqual({
      error: {
        code: "Forbidden",
        message: "Operation wrapKey is not allowed on an expired key.",
        innererror: { code: "KeyExpired" }
      }
    });
    expect(plaintextOf(unwrapped).equals(dataKey)).toBe(true);
    expect(key.data).toMatchObject({ attributes: { enabled: true, exp: 1_772_600_767 } });
  });

  test("should not wrap with a current version before its activation date, and keep unwrapping with it", async () => {
    // Setup
    const vault = setup();
    const dataKey = randomBytes(32);
    const blob = vault.wrapOutside(dataKey);
    vault.activateCurrentVersionOn(new Date("2031-01-01T00:00:00Z"));

    // Action
    const wrapped = await refusalOf(wrapWith(vault, randomBytes(32)));
    const unwrapped = await unwrapBlob(vault, blob);
    const key = await vault.get(KEY_URL, signedWith(LIVE_TOKEN));

    // Assert
    expect(wrapped.status).toBe(403);
    expect(wrapped.body).toEqual({
      error: {
        code: "Forbidden",
        message: "Operation wrapKey is not allowed because the 'not before' constraint on this key is not met.",
        innererror: { code: "KeyNotYetValid" }
      }
    });
    expect(plaintextOf(unwrapped).equals(dataKey)).toBe(true);
    expect(key.data).toMatchObject({ attributes: { enabled: true, nbf: 1_924_992_000 } });
  });

  test("should refuse an operation the key does not permit, and list the ones it does", async () => {
    // Setup
    const vault = setup();
    const dataKey = randomBytes(32);
    const blob = vault.wrapOutside(dataKey);
    vault.permitOnly(["encrypt", "decrypt", "unwrapKey"]);

    // Action
    const wrapped = await refusalOf(wrapWith(vault, randomBytes(32)));
    const unwrapped = await unwrapBlob(vault, blob);
    const key = await vault.get(KEY_URL, signedWith(LIVE_TOKEN));

    // Assert
    expect(wrapped.status).toBe(403);
    expect(wrapped.body).toEqual({
      error: {
        code: "Forbidden",
        message: "Operation wrapKey is not permitted on this key.",
        innererror: { code: "KeyOperationForbidden" }
      }
    });
    expect(plaintextOf(unwrapped).equals(dataKey)).toBe(true);
    expect(key.data).toMatchObject({ key: { key_ops: ["encrypt", "decrypt", "unwrapKey"] } });
  });

  test.each<[string, (vault: InMemoryAzureVault, blob: Buffer) => Promise<unknown>]>([
    [
      "the current version, of what an older version wrapped",
      (vault, blob) => {
        const { ciphertext } = AzureWrappedKey.fromBytes(blob);
        const current = `${KEY_URL}/${vault.rotate()}/unwrapkey`;
        return vault.post(current, operationBody(ciphertext), signedWith(LIVE_TOKEN));
      }
    ],
    [
      "no version named, of what an older version wrapped",
      (vault, blob) => {
        vault.rotate();
        return vault.post(
          `${KEY_URL}/unwrapkey`,
          operationBody(AzureWrappedKey.fromBytes(blob).ciphertext),
          signedWith(LIVE_TOKEN)
        );
      }
    ],
    [
      "the right version, of bytes no key wrapped",
      (vault, blob) => {
        const { keyVersion } = AzureWrappedKey.fromBytes(blob);
        return unwrapBlob(vault, AzureWrappedKey.create({ keyVersion, ciphertext: randomBytes(256) }).toBytes());
      }
    ]
  ])("should say only that the parameter is incorrect when asked to unwrap, with %s", async (_name, unwrap) => {
    // Setup
    const vault = setup();
    const blob = vault.wrapOutside(randomBytes(32));

    // Action
    const refusal = await refusalOf(unwrap(vault, blob));

    // Assert
    expect(refusal).toEqual({ status: 400, body: BAD_PARAMETER, requestId: vault.lastRequestId });
  });

  test("should wrap 190 bytes with an RSA 2048 key and say only that the parameter is incorrect to 191", async () => {
    // Setup
    const vault = setup();
    const longest = randomBytes(190);

    // Action
    const wrapped = await wrapWith(vault, longest);
    const { kid, value } = wrapped.data as { kid: string; value: string };
    const unwrapped = await vault.post(`${kid}/unwrapkey`, { alg: "RSA-OAEP-256", value }, signedWith(LIVE_TOKEN));
    const refusal = await refusalOf(wrapWith(vault, randomBytes(191)));

    // Assert
    expect(plaintextOf(unwrapped).equals(longest)).toBe(true);
    expect(refusal.status).toBe(400);
    expect(refusal.body).toEqual(BAD_PARAMETER);
  });

  test("should not be found under another host", async () => {
    // Setup
    const vault = setup();

    // Action
    const error = await thrownBy(
      vault.get(`https://another-vault.vault.azure.net/keys/${KEY_NAME}`, signedWith(LIVE_TOKEN))
    );

    // Assert
    expect(isAxiosError(error)).toBe(false);
    expect((error as { code?: string }).code).toBe("ENOTFOUND");
    expect(vault.requests).toHaveLength(0);
  });
});
