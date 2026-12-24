import { AxiosError, AxiosRequestConfig, isAxiosError } from "axios";
import axiosRetry from "axios-retry";
import { z } from "zod";

import { DomainError, RuleViolationError } from "@app/domains/lib/errors";
import { ExternalKmsAzureSchema, TExternalKmsAzureSchema } from "@app/ee/services/external-kms/providers/model";
import { request } from "@app/lib/config/request";
import { crypto } from "@app/lib/crypto/cryptography";
import { logger } from "@app/lib/logger";
import { isValidAzureKeyVaultUrl } from "@app/lib/validator";

import { AzureWrappedKey } from "../../models/azure-wrapped-key";
import { TAzureKmsProvider } from "../../services/dependencies";
import { AzureAccessTokenCache, TAzureAccessTokenGrant } from "./azure-access-token-cache";
import {
  AzureKmsFailure,
  TAzureKmsErrorContext,
  toAzureKmsDomainError,
  toEntraFailure,
  toVaultFailure
} from "./azure-kms-errors";

type TAzureRequestConfig = Pick<AxiosRequestConfig, "headers" | "params" | "timeout" | "signal" | "axios-retry">;

// How a Key Vault is called. The server passes the SSRF-checked request helper; migrations and scripts, which run
// without the app's environment config, pass the plain client.
export type TAzureVaultTransport = {
  get(url: string, config: TAzureRequestConfig): Promise<{ data: unknown }>;
  post(url: string, body: unknown, config: TAzureRequestConfig): Promise<{ data: unknown }>;
};

export type TAzureKmsClientDeps = {
  inputs: unknown;
  // The Infisical KMS key these inputs belong to, named in what a project reader is told. Unset while creating one.
  kmsId?: string;
  tokenCache: AzureAccessTokenCache;
  vault: TAzureVaultTransport;
};

// Azure public cloud. Another cloud changes all three together, never one of them.
const ENTRA_AUTHORITY = "https://login.microsoftonline.com";
const VAULT_TOKEN_SCOPE = "https://vault.azure.net/.default";
const VAULT_API_VERSION = "7.4";

// The only RSA algorithm Key Vault does not mark as not recommended. The stored blob format names it.
const WRAP_ALGORITHM = "RSA-OAEP-256";
// RSA-OAEP-256 with the smallest key a vault holds (2048 bits) takes 190 bytes. Only a 32-byte data key is wrapped.
const MAX_PLAINTEXT_BYTES = 190;
const MAX_CIPHERTEXT_BYTES = 1024;

// Wraps and unwraps run wherever a project's key is needed, inside a caller's database transaction too, so they
// give up early. Saving a configuration never runs in one and makes up to four calls.
const USE_CALL_TIMEOUT_MS = 5_000;
const USE_DEADLINE_MS = 6_000;
const VALIDATE_CALL_TIMEOUT_MS = 10_000;
const VALIDATE_DEADLINE_MS = 20_000;

// One more try for a dropped connection or a 5xx. Never for a 429: Key Vault and Entra count the retry against the
// same limit, and the shared client would otherwise retry it three times.
const RETRY = {
  retries: 1,
  retryCondition: (error: AxiosError) => axiosRetry.isNetworkError(error) || (error.response?.status ?? 0) >= 500
};

const TokenResponseSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.coerce.number()
});

const KeyOperationResponseSchema = z.object({
  kid: z.string().min(1).optional(),
  value: z.string().min(1)
});

const KeyBundleSchema = z.object({
  key: z
    .object({
      kty: z.string().optional(),
      key_ops: z.array(z.string()).optional()
    })
    .optional(),
  attributes: z
    .object({
      enabled: z.boolean().optional(),
      exp: z.number().optional()
    })
    .optional(),
  managed: z.boolean().optional()
});

const RSA_KEY_TYPES = new Set(["RSA", "RSA-HSM"]);

type TCall = { signal: AbortSignal; timeoutMs: number };

// An Azure Key Vault key as an external KMS, over Key Vault's REST API: wrapkey and unwrapkey with RSA-OAEP-256,
// signed in as an Entra app with a client secret. What it stores for a wrapped key is AzureWrappedKey.
export class AzureKmsClient implements TAzureKmsProvider {
  private readonly vaultHost: string;

  private readonly tokenKey: string;

  private constructor(
    private readonly inputs: TExternalKmsAzureSchema,
    private readonly kmsId: string | undefined,
    private readonly tokenCache: AzureAccessTokenCache,
    private readonly vault: TAzureVaultTransport
  ) {
    this.vaultHost = new URL(inputs.vaultBaseUrl).hostname;
    this.tokenKey = AzureAccessTokenCache.keyOf({ ...inputs.credential.data, scope: VAULT_TOKEN_SCOPE });
  }

  // Parses only. Every call to Azure happens in a method, where its failure is worded.
  static async create(deps: TAzureKmsClientDeps): Promise<AzureKmsClient> {
    const inputs = await ExternalKmsAzureSchema.parseAsync(deps.inputs);
    // The access token works on every vault the app can reach, so it must only ever be sent to a Key Vault host.
    // The schema already checks this; it is repeated here because this is the code that sends the token.
    if (!isValidAzureKeyVaultUrl(inputs.vaultBaseUrl)) {
      throw new RuleViolationError({ message: "Vault base URL must be an Azure Key Vault URL." });
    }
    return new AzureKmsClient(inputs, deps.kmsId, deps.tokenCache, deps.vault);
  }

  // Proves the configuration can wrap and unwrap, which is what every later use needs. Reading the key is only for
  // a clearer refusal: an app allowed to wrap and unwrap but not to read the key is a valid setup.
  async validateConnection(): Promise<boolean> {
    return this.run("validate", "admin", VALIDATE_DEADLINE_MS, VALIDATE_CALL_TIMEOUT_MS, async (call) => {
      const accessToken = await this.signIn(call, { fresh: true });
      const key = await this.readKey(accessToken, call);
      const plaintext = crypto.randomBytes(32);
      let wrapped: AzureWrappedKey;
      try {
        wrapped = await this.wrap(plaintext, accessToken, call);
      } catch (error) {
        // Azure says the version expired, not when. The date comes from the key as read, when it could be read.
        if (error instanceof AzureKmsFailure && error.reason === "key-expired" && key.expiresAt) {
          throw new AzureKmsFailure("key-expired", { ...error.detail, keyExpiredAt: key.expiresAt });
        }
        throw error;
      }
      const unwrapped = await this.unwrap(wrapped, accessToken, call);
      if (!AzureKmsClient.sameBytes(plaintext, unwrapped)) throw new AzureKmsFailure("unexpected-response");
      return true;
    });
  }

  // For a configuration change on a key projects already use: what must keep working is opening the keys they hold,
  // wrapped by versions that may since have expired, which Azure still unwraps with but no longer wraps with.
  // One unwrap per key version among them: a vault restored from a backup holds only the versions that backup had.
  async validateUnwrap(encryptedBlobs: Buffer[]): Promise<void> {
    const byVersion = new Map(
      encryptedBlobs.map((blob) => AzureWrappedKey.fromBytes(blob)).map((wrapped) => [wrapped.keyVersion, wrapped])
    );
    await this.run(
      "unwrap",
      "admin",
      VALIDATE_DEADLINE_MS,
      VALIDATE_CALL_TIMEOUT_MS,
      async (call) => {
        const accessToken = await this.signIn(call, { fresh: true });
        // shortcut: one deadline for every version, enough for the few a key has in use; scale it if keys reach dozens.
        for (const wrapped of byVersion.values()) {
          // eslint-disable-next-line no-await-in-loop -- stops at the first version the vault cannot open
          await this.unwrap(wrapped, accessToken, call);
        }
      },
      { openingExistingProjectKey: true }
    );
  }

  async encrypt(data: Buffer): Promise<{ encryptedBlob: Buffer<ArrayBuffer> }> {
    if (data.length < 1 || data.length > MAX_PLAINTEXT_BYTES) {
      throw new RuleViolationError({
        message: `An Azure Key Vault key can wrap between 1 and ${MAX_PLAINTEXT_BYTES} bytes, and was given ${data.length}.`
      });
    }
    return this.run("wrap", "reader", USE_DEADLINE_MS, USE_CALL_TIMEOUT_MS, async (call) => {
      const accessToken = await this.signIn(call, { fresh: false });
      const wrapped = await this.wrap(data, accessToken, call);
      // Wrap and unwrap are separate permissions and separate key operations, and the caller discards every other
      // copy of this key once it has the blob. A blob that cannot be opened again must never be handed back.
      const unwrapped = await this.unwrap(wrapped, accessToken, call);
      if (!AzureKmsClient.sameBytes(data, unwrapped)) throw new AzureKmsFailure("unexpected-response");
      return { encryptedBlob: wrapped.toBytes() };
    });
  }

  async decrypt(encryptedBlob: Buffer): Promise<{ data: Buffer<ArrayBuffer> }> {
    const wrapped = AzureWrappedKey.fromBytes(encryptedBlob);
    return this.run("unwrap", "reader", USE_DEADLINE_MS, USE_CALL_TIMEOUT_MS, async (call) => {
      const accessToken = await this.signIn(call, { fresh: false });
      return { data: await this.unwrap(wrapped, accessToken, call) };
    });
  }

  // Nothing to release: every request is one-shot over the shared HTTP client.
  // eslint-disable-next-line class-methods-use-this
  async cleanup(): Promise<void> {
    return Promise.resolve();
  }

  private async signIn(call: TCall, { fresh }: { fresh: boolean }): Promise<string> {
    const requestToken = () => this.requestToken(call);
    return fresh
      ? this.tokenCache.refresh(this.tokenKey, requestToken)
      : this.tokenCache.get(this.tokenKey, requestToken);
  }

  private async requestToken(call: TCall): Promise<TAzureAccessTokenGrant> {
    const { tenantId, clientId, clientSecret } = this.inputs.credential.data;
    try {
      const { data } = await request.post<unknown>(
        `${ENTRA_AUTHORITY}/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`,
        new URLSearchParams({
          grant_type: "client_credentials",
          scope: VAULT_TOKEN_SCOPE,
          client_id: clientId,
          client_secret: clientSecret
        }),
        { timeout: call.timeoutMs, signal: call.signal, "axios-retry": RETRY }
      );
      const parsed = TokenResponseSchema.safeParse(data);
      if (!parsed.success) throw new AzureKmsFailure("entra-unavailable");
      return { accessToken: parsed.data.access_token, expiresInSeconds: parsed.data.expires_in };
    } catch (error) {
      throw toEntraFailure(error, [clientSecret]);
    }
  }

  private async readKey(accessToken: string, call: TCall): Promise<{ expiresAt?: Date }> {
    let data: unknown;
    try {
      ({ data } = await this.vault.get(this.keyUrl(), AzureKmsClient.vaultRequest(accessToken, call)));
    } catch (error) {
      const failure = this.vaultFailure(error, accessToken);
      // Not allowed to read the key: the wrap and unwrap that follow decide.
      if (
        failure.detail.status === 403 &&
        failure.reason !== "vault-firewall" &&
        failure.reason !== "vault-public-access-disabled"
      ) {
        return {};
      }
      throw failure;
    }

    const parsed = KeyBundleSchema.safeParse(data);
    if (!parsed.success) return {};
    const { key, attributes, managed } = parsed.data;
    if (key?.kty && !RSA_KEY_TYPES.has(key.kty)) throw new AzureKmsFailure("key-type");
    if (managed === true) throw new AzureKmsFailure("key-managed");
    if (attributes?.enabled === false) throw new AzureKmsFailure("key-disabled");
    if (key?.key_ops && !(key.key_ops.includes("wrapKey") && key.key_ops.includes("unwrapKey"))) {
      throw new AzureKmsFailure("key-operations");
    }
    return { expiresAt: attributes?.exp ? new Date(attributes.exp * 1000) : undefined };
  }

  // Without a version Key Vault wraps with the key's current one and names it in the response. That name is stored
  // with the ciphertext, because it is the only version that will ever unwrap it.
  private async wrap(plaintext: Buffer, accessToken: string, call: TCall): Promise<AzureWrappedKey> {
    let data: unknown;
    try {
      ({ data } = await this.vault.post(
        `${this.keyUrl()}/wrapkey`,
        { alg: WRAP_ALGORITHM, value: plaintext.toString("base64url") },
        AzureKmsClient.vaultRequest(accessToken, call)
      ));
    } catch (error) {
      throw this.vaultFailure(error, accessToken);
    }

    const parsed = KeyOperationResponseSchema.safeParse(data);
    if (!parsed.success) throw new AzureKmsFailure("unexpected-response");
    const keyVersion = this.keyVersionOf(parsed.data.kid);
    const ciphertext = Buffer.from(parsed.data.value, "base64url");
    if (!keyVersion || ciphertext.length < 1 || ciphertext.length > MAX_CIPHERTEXT_BYTES) {
      throw new AzureKmsFailure("unexpected-response");
    }
    return AzureWrappedKey.create({ keyVersion, ciphertext });
  }

  private async unwrap(wrapped: AzureWrappedKey, accessToken: string, call: TCall): Promise<Buffer<ArrayBuffer>> {
    let data: unknown;
    try {
      ({ data } = await this.vault.post(
        `${this.keyUrl()}/${encodeURIComponent(wrapped.keyVersion)}/unwrapkey`,
        { alg: WRAP_ALGORITHM, value: wrapped.ciphertext.toString("base64url") },
        AzureKmsClient.vaultRequest(accessToken, call)
      ));
    } catch (error) {
      throw this.vaultFailure(error, accessToken, wrapped.keyVersion);
    }

    const parsed = KeyOperationResponseSchema.safeParse(data);
    if (!parsed.success) throw new AzureKmsFailure("unexpected-response", { keyVersion: wrapped.keyVersion });
    const plaintext = Buffer.from(parsed.data.value, "base64url");
    if (plaintext.length < 1) throw new AzureKmsFailure("unexpected-response", { keyVersion: wrapped.keyVersion });
    return plaintext;
  }

  // The version from "https://<vault>/keys/<name>/<version>", and only if it names the configured vault and key.
  // Never read from the key itself afterwards: a rotation in between would label the blob with the wrong version.
  private keyVersionOf(kid: string | undefined): string | null {
    if (!kid) return null;
    let url: URL;
    try {
      url = new URL(kid);
    } catch {
      return null;
    }
    const [root, collection, name, version, ...rest] = url.pathname.split("/");
    const namesThisKey =
      url.protocol === "https:" &&
      url.hostname.toLowerCase() === this.vaultHost.toLowerCase() &&
      root === "" &&
      collection === "keys" &&
      name?.toLowerCase() === this.inputs.keyName.toLowerCase() &&
      rest.length === 0;
    return namesThisKey && version && AzureWrappedKey.isKeyVersion(version) ? version : null;
  }

  private keyUrl(): string {
    return `https://${this.vaultHost}/keys/${encodeURIComponent(this.inputs.keyName)}`;
  }

  private static vaultRequest(accessToken: string, call: TCall): TAzureRequestConfig {
    return {
      headers: { Authorization: `Bearer ${accessToken}` },
      params: { "api-version": VAULT_API_VERSION },
      timeout: call.timeoutMs,
      signal: call.signal,
      "axios-retry": RETRY
    };
  }

  private vaultFailure(error: unknown, accessToken: string, keyVersion?: string): AzureKmsFailure {
    const failure = toVaultFailure(error, [accessToken, this.inputs.credential.data.clientSecret], keyVersion);
    // A cached token the vault no longer takes is dropped, so the next call signs in again.
    if (isAxiosError(error) && error.response?.status === 401) this.tokenCache.evict(this.tokenKey, accessToken);
    return failure;
  }

  // One deadline for the whole operation, which also bounds what the per-request timeout does not: the DNS lookup
  // the request helper makes before it sends anything. Every failure leaves as a domain error worded for `audience`.
  private async run<T>(
    operation: TAzureKmsErrorContext["operation"],
    audience: TAzureKmsErrorContext["audience"],
    deadlineMs: number,
    timeoutMs: number,
    work: (call: TCall) => Promise<T>,
    context: Pick<TAzureKmsErrorContext, "openingExistingProjectKey"> = {}
  ): Promise<T> {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new AzureKmsFailure("timeout"));
      }, deadlineMs);
    });
    const working = work({ signal: controller.signal, timeoutMs });
    // Past the deadline the work is abandoned, and its own failure must not surface as an unhandled rejection.
    working.catch(() => undefined);
    try {
      return await Promise.race([working, deadline]);
    } catch (error) {
      throw this.toDomainError(error, { operation, audience, ...context });
    } finally {
      clearTimeout(timer);
    }
  }

  private toDomainError(
    error: unknown,
    context: Pick<TAzureKmsErrorContext, "operation" | "audience" | "openingExistingProjectKey">
  ): DomainError {
    if (error instanceof DomainError) return error;
    const failure = error instanceof AzureKmsFailure ? error : new AzureKmsFailure("unexpected");
    const { tenantId, clientId } = this.inputs.credential.data;
    if (!failure.logged) {
      failure.logged = true;
      // Safe fields only. The caught error holds the bearer token and the client secret, and is never logged.
      logger.warn(
        {
          operation: context.operation,
          reason: failure.reason,
          kmsId: this.kmsId,
          vaultHost: this.vaultHost,
          keyName: this.inputs.keyName,
          keyVersion: failure.detail.keyVersion,
          status: failure.detail.status,
          azureCode: failure.detail.code,
          azureInnerCode: failure.detail.innerCode,
          azureRequestId: failure.detail.requestId,
          azureCorrelationId: failure.detail.correlationId,
          azureMessage: failure.detail.upstreamMessage
        },
        `Azure Key Vault KMS call failed [operation=${context.operation}] [reason=${failure.reason}]`
      );
    }
    return toAzureKmsDomainError(failure, {
      ...context,
      vaultHost: this.vaultHost,
      keyName: this.inputs.keyName,
      tenantId,
      clientId,
      kmsId: this.kmsId
    });
  }

  private static sameBytes(a: Buffer, b: Buffer): boolean {
    return a.length === b.length && crypto.nativeCrypto.timingSafeEqual(a, b);
  }
}
