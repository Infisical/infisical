import { constants, generateKeyPairSync, KeyObject, privateDecrypt, publicEncrypt, randomBytes } from "node:crypto";

import { AxiosError, AxiosHeaders, InternalAxiosRequestConfig } from "axios";

import { TAzureVaultTransport } from "../clients/external-kms/azure-kms-client";
import { AzureWrappedKey } from "../models/azure-wrapped-key";

export type TAzureFailure =
  // The service answered with an error status.
  | { status: number; body?: unknown; headers?: Record<string, string> }
  // The HTTP client gave up without a response.
  | { network: string }
  // Something else was thrown, as the request helper does before it sends anything.
  | { thrown: unknown }
  // The service answered 200 with this body.
  | { answer: unknown };

export type TAzureSentRequest = { url: string; method: "get" | "post"; token?: string };

// What the HTTP client throws for an error status. `sent` is what it keeps of the request, credentials included.
export const azureHttpFailure = (
  sent: InternalAxiosRequestConfig,
  status: number,
  data: unknown,
  headers: Record<string, string> = {}
) =>
  new AxiosError(
    `Request failed with status code ${status}`,
    status >= 500 ? AxiosError.ERR_BAD_RESPONSE : AxiosError.ERR_BAD_REQUEST,
    sent,
    {},
    { status, statusText: "", headers: new AxiosHeaders(headers), config: sent, data }
  );

export const azureNetworkFailure = (sent: InternalAxiosRequestConfig, code: string) =>
  new AxiosError(code === "ECONNABORTED" ? "timeout of 5000ms exceeded" : code, code, sent, {});

export const vaultErrorBody = (code: string, message: string, innerCode?: string) => ({
  error: { code, message, ...(innerCode && { innererror: { code: innerCode } }) }
});

// Key Vault's one answer to a value it cannot use: a ciphertext the named version did not wrap, or a plaintext
// too long for the key. The line break is part of what it sends.
const BAD_PARAMETER = vaultErrorBody("BadParameter", "The parameter is incorrect.\r\n");

// The sentences of an error body, which only an admin may be shown.
export const freeTextOf = (body: unknown): string[] => {
  if (typeof body === "string") return body ? [body] : [];
  if (!body || typeof body !== "object") return [];
  const { error, error_description: description } = body as { error?: unknown; error_description?: unknown };
  const texts: unknown[] = [description, (error as { message?: unknown } | undefined)?.message];
  return texts
    .filter((text): text is string => typeof text === "string")
    .map((text) => text.split("\r\n")[0].replace(/^AADSTS\d+: /, ""))
    .filter(Boolean);
};

type TKeyPair = { publicKey: KeyObject; privateKey: KeyObject };

// Generating an RSA key is slow and key material is not state, so the n-th version of every vault shares a key.
const keyPairs = new Map<string, TKeyPair>();
const keyPairOf = (modulusLength: number, ordinal: number): TKeyPair => {
  const id = `${modulusLength}:${ordinal}`;
  const pair = keyPairs.get(id) ?? generateKeyPairSync("rsa", { modulusLength });
  keyPairs.set(id, pair);
  return pair;
};

const OAEP_SHA256 = { padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" };
const BASE64URL_WITHOUT_PADDING = /^[A-Za-z0-9_-]+$/;

export type TAzureVaultOperation = "getkey" | "wrapkey" | "unwrapkey";
type TVaultConfig = Parameters<TAzureVaultTransport["post"]>[2];
export type TAzureVaultAnswer = { data: unknown };
export type TAzureVaultRequest = {
  method: "get" | "post";
  url: string;
  operation: TAzureVaultOperation;
  keyName: string;
  keyVersion?: string;
  body?: unknown;
  config: TVaultConfig;
};
export type TAzureVaultInterceptor = (
  request: TAzureVaultRequest,
  answer: () => TAzureVaultAnswer
) => TAzureVaultAnswer | Promise<TAzureVaultAnswer>;
type TKeyVersion = TKeyPair & { id: string; enabled: boolean; expiresAt?: Date; notBefore?: Date };
export type TAzureKeyBundlePatch = {
  key?: Record<string, unknown>;
  attributes?: Record<string, unknown>;
  managed?: boolean;
};

export type TInMemoryAzureVaultOptions = {
  vaultHost: string;
  keyName: string;
  // Whether Entra issued this token and has not revoked it.
  isLiveToken: (token: string) => boolean;
  // What the HTTP client keeps of a request it sent, which is where a failed call carries the credentials.
  sentConfigOf: (sent: TAzureSentRequest) => InternalAxiosRequestConfig;
  modulusLength?: number;
};

const bearerTokenOf = (request: TAzureVaultRequest): string | undefined => {
  const { Authorization: header } = (request.config.headers ?? {}) as { Authorization?: unknown };
  return typeof header === "string" && header.startsWith("Bearer ") ? header.slice("Bearer ".length) : undefined;
};

const sentBy = (request: TAzureVaultRequest): TAzureSentRequest => ({
  url: request.url,
  method: request.method,
  token: bearerTokenOf(request)
});

// One Azure Key Vault holding one RSA key, with real RSA-OAEP-256. It answers what Key Vault's REST API answers:
// a wrap without a version uses the newest one and names it in `kid`, and an unwrap needs the version that wrapped.
export class InMemoryAzureVault implements TAzureVaultTransport {
  readonly requests: TAzureVaultRequest[] = [];

  readonly said: string[] = [];

  lastRequestId = "";

  private readonly versions: TKeyVersion[] = [];

  private readonly interceptors = new Map<TAzureVaultOperation, TAzureVaultInterceptor>();

  private bundlePatch: TAzureKeyBundlePatch = {};

  private keyOperations = ["encrypt", "decrypt", "sign", "verify", "wrapKey", "unwrapKey"];

  private readonly keyUrl: string;

  constructor(private readonly options: TInMemoryAzureVaultOptions) {
    this.keyUrl = `https://${options.vaultHost}/keys/${options.keyName}`;
    this.rotate(options.modulusLength);
  }

  get currentVersion(): string {
    return this.versions[this.versions.length - 1].id;
  }

  // A new version becomes the current one. Older versions keep unwrapping what they wrapped.
  rotate(modulusLength: number = 2048): string {
    const id = randomBytes(16).toString("hex");
    this.versions.push({ id, enabled: true, ...keyPairOf(modulusLength, this.versions.length) });
    return id;
  }

  deleteVersion(id: string): void {
    this.versions.splice(
      this.versions.findIndex((version) => version.id === id),
      1
    );
  }

  // Key Vault neither wraps nor unwraps with a disabled version, and never falls back to an older one.
  disableVersion(id: string = this.currentVersion): void {
    this.versionOf(id).enabled = false;
  }

  // Key Vault stops wrapping with an expired version and keeps unwrapping with it. The vault's clock decides, not
  // the caller's, so the version counts as expired whatever the date is.
  expireCurrentVersion(expiresAt: Date): void {
    this.versionOf(this.currentVersion).expiresAt = expiresAt;
  }

  // Before its activation date a version does not wrap either, and unwraps all the same.
  activateCurrentVersionOn(notBefore: Date): void {
    this.versionOf(this.currentVersion).notBefore = notBefore;
  }

  permitOnly(keyOperations: string[]): void {
    this.keyOperations = keyOperations;
  }

  describeKeyAs(patch: TAzureKeyBundlePatch): void {
    this.bundlePatch = patch;
  }

  intercept(operation: TAzureVaultOperation, interceptor: TAzureVaultInterceptor): void {
    this.interceptors.set(operation, interceptor);
  }

  fail(operation: TAzureVaultOperation, failure: TAzureFailure): void {
    this.intercept(operation, (request) => {
      if ("answer" in failure) return { data: failure.answer };
      if ("thrown" in failure) throw failure.thrown;
      if ("network" in failure) {
        throw azureNetworkFailure(this.options.sentConfigOf(sentBy(request)), failure.network);
      }
      throw this.refuse(request, failure.status, failure.body, failure.headers);
    });
  }

  recover(operation: TAzureVaultOperation): void {
    this.interceptors.delete(operation);
  }

  operations(): TAzureVaultOperation[] {
    return this.requests.map((request) => request.operation);
  }

  // What an earlier call stored for a key wrapped by one of this key's versions.
  wrapOutside(plaintext: Buffer, keyVersion: string = this.currentVersion): Buffer {
    const version = this.versionOf(keyVersion);
    const ciphertext = publicEncrypt({ key: version.publicKey, ...OAEP_SHA256 }, plaintext);
    return AzureWrappedKey.create({ keyVersion, ciphertext }).toBytes();
  }

  private versionOf(id: string): TKeyVersion {
    const version = this.versions.find((candidate) => candidate.id === id);
    if (!version) throw new Error(`The vault has no version ${id}`);
    return version;
  }

  readonly get: TAzureVaultTransport["get"] = (url, config) => this.handle("get", url, undefined, config);

  readonly post: TAzureVaultTransport["post"] = (url, body, config) => this.handle("post", url, body, config);

  private async handle(method: "get" | "post", url: string, body: unknown, config: TVaultConfig) {
    const request = this.routeOf(method, url, body, config);
    this.requests.push(request);
    const interceptor = this.interceptors.get(request.operation);
    return interceptor ? interceptor(request, () => this.answer(request)) : this.answer(request);
  }

  // Key Vault's routes: GET /keys/{name}, POST /keys/{name}[/{version}]/wrapkey and .../unwrapkey.
  private routeOf(method: "get" | "post", url: string, body: unknown, config: TVaultConfig): TAzureVaultRequest {
    const { protocol, hostname, pathname } = new URL(url);
    if (protocol !== "https:" || hostname !== this.options.vaultHost) {
      throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: "ENOTFOUND" });
    }
    const [, collection, keyName, ...rest] = pathname.split("/");
    const action = method === "get" ? "getkey" : rest.pop();
    const [keyVersion, ...extra] = rest;
    const known = action === "getkey" || action === "wrapkey" || action === "unwrapkey";
    if (collection !== "keys" || !keyName || !known || keyVersion === "" || extra.length > 0) {
      throw azureHttpFailure(
        this.options.sentConfigOf({ url, method }),
        404,
        vaultErrorBody("ResourceNotFound", "The request path was not found.")
      );
    }
    return { method, url, operation: action, keyName, keyVersion, body, config };
  }

  private answer(request: TAzureVaultRequest): TAzureVaultAnswer {
    const token = bearerTokenOf(request);
    if (!token) {
      throw this.refuse(
        request,
        401,
        vaultErrorBody("Unauthorized", "AKV10000: Request is missing a Bearer, PoP, or MTLS_POP token.")
      );
    }
    if (!this.options.isLiveToken(token)) {
      throw this.refuse(request, 401, vaultErrorBody("Unauthorized", "[Unknown] Error validating token: 'S2S12086'."));
    }
    const apiVersion = (request.config.params as Record<string, unknown> | undefined)?.["api-version"];
    if (apiVersion !== "7.4") {
      const message =
        apiVersion === undefined
          ? "api-version must be specified"
          : `The specified version (${String(apiVersion)}) is not recognized. Consider using the latest supported version (7.6).`;
      throw this.refuse(request, 400, vaultErrorBody("BadParameter", message));
    }
    const version = request.keyVersion
      ? this.versions.find((candidate) => candidate.id === request.keyVersion)
      : this.versions[this.versions.length - 1];
    if (request.keyName.toLowerCase() !== this.options.keyName.toLowerCase() || !version) {
      const named = [request.keyName, request.keyVersion].filter(Boolean).join("/");
      throw this.refuse(
        request,
        404,
        vaultErrorBody(
          "KeyNotFound",
          `A key with (name/id) ${named} was not found in this key vault. If you recently deleted this key you may be able to recover it using the correct recovery command. For help resolving this issue, please see https://go.microsoft.com/fwlink/?linkid=2125182`
        )
      );
    }
    if (request.operation === "getkey") return { data: this.bundleOf(version) };

    const { alg, value } = (request.body ?? {}) as { alg?: unknown; value?: unknown };
    if (alg !== "RSA-OAEP-256" || typeof value !== "string" || !BASE64URL_WITHOUT_PADDING.test(value)) {
      throw this.refuse(request, 400, BAD_PARAMETER);
    }
    const operation = request.operation === "wrapkey" ? "wrapKey" : "unwrapKey";
    const forbid = (message: string, innerCode: string) =>
      this.refuse(request, 403, vaultErrorBody("Forbidden", message, innerCode));
    if (!version.enabled) throw forbid(`Operation ${operation} is not allowed on a disabled key.`, "KeyDisabled");
    if (!this.keyOperations.includes(operation)) {
      throw forbid(`Operation ${operation} is not permitted on this key.`, "KeyOperationForbidden");
    }
    if (request.operation === "wrapkey" && version.notBefore) {
      throw forbid(
        "Operation wrapKey is not allowed because the 'not before' constraint on this key is not met.",
        "KeyNotYetValid"
      );
    }
    if (request.operation === "wrapkey" && version.expiresAt) {
      throw forbid("Operation wrapKey is not allowed on an expired key.", "KeyExpired");
    }

    const input = Buffer.from(value, "base64url");
    let output: Buffer;
    try {
      output =
        request.operation === "wrapkey"
          ? publicEncrypt({ key: version.publicKey, ...OAEP_SHA256 }, input)
          : privateDecrypt({ key: version.privateKey, ...OAEP_SHA256 }, input);
    } catch {
      throw this.refuse(request, 400, BAD_PARAMETER);
    }
    return { data: { kid: `${this.keyUrl}/${version.id}`, value: output.toString("base64url") } };
  }

  private bundleOf(version: TKeyVersion) {
    const seconds = (date: Date) => Math.floor(date.getTime() / 1000);
    return {
      key: {
        kid: `${this.keyUrl}/${version.id}`,
        kty: "RSA",
        key_ops: this.keyOperations,
        e: "AQAB",
        ...this.bundlePatch.key
      },
      attributes: {
        enabled: version.enabled,
        ...(version.notBefore && { nbf: seconds(version.notBefore) }),
        ...(version.expiresAt && { exp: seconds(version.expiresAt) }),
        created: 1_750_000_000,
        updated: 1_750_000_000,
        recoveryLevel: "Recoverable",
        ...this.bundlePatch.attributes
      },
      ...(this.bundlePatch.managed !== undefined && { managed: this.bundlePatch.managed })
    };
  }

  private refuse(request: TAzureVaultRequest, status: number, body: unknown, headers: Record<string, string> = {}) {
    this.lastRequestId = `3d4c5b6a-7f8e-4d9c-8b7a-${String(this.requests.length).padStart(12, "0")}`;
    this.said.push(...freeTextOf(body));
    return azureHttpFailure(this.options.sentConfigOf(sentBy(request)), status, body, {
      "x-ms-request-id": this.lastRequestId,
      ...headers
    });
  }
}
