import { randomBytes } from "node:crypto";
import { inspect } from "node:util";

import { AxiosError, AxiosHeaders, AxiosRequestConfig, InternalAxiosRequestConfig, isAxiosError } from "axios";
import { afterEach, describe, expect, test, vi } from "vitest";

import {
  DependencyTimeoutError,
  DomainError,
  ExternalSystemError,
  RuleViolationError,
  StateConflictError
} from "@app/domains/lib/errors";
import { PRIVATE_ADDRESS_REFUSED_MESSAGE } from "@app/lib/validator";

import { AzureWrappedKey } from "../../models/azure-wrapped-key";
import {
  azureHttpFailure,
  azureNetworkFailure,
  freeTextOf,
  InMemoryAzureVault,
  TAzureFailure,
  TAzureKeyBundlePatch,
  TAzureSentRequest,
  TAzureVaultAnswer,
  TAzureVaultRequest,
  vaultErrorBody
} from "../../testing/in-memory-azure-vault";
import { AzureAccessTokenCache } from "./azure-access-token-cache";
import { AzureKmsClient } from "./azure-kms-client";

type TTokenEndpoint = (url: string, body: unknown, config: AxiosRequestConfig) => Promise<{ data: unknown }>;

const { tokenEndpoint, logger } = vi.hoisted(() => ({
  tokenEndpoint: vi.fn<TTokenEndpoint>(),
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

vi.mock("@app/lib/config/request", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/request")>()),
  request: { post: tokenEndpoint }
}));
vi.mock("@app/lib/logger", () => ({ logger }));

const TENANT_ID = "8f2b6c1e-3d4a-4b5c-9e6f-7a8b9c0d1e2f";
const CLIENT_ID = "1c9d4e7a-52b3-4f60-8a1d-6e5f4c3b2a10";
const CLIENT_SECRET = "Abc8Q.fake-client_secret-Value.x9Zt4";
const VAULT_NAME = "contoso-prod";
const VAULT_HOST = `${VAULT_NAME}.vault.azure.net`;
const KEY_NAME = "project-wrapping-key";
const KEY_URL = `https://${VAULT_HOST}/keys/${KEY_NAME}`;
const KMS_ID = "0d5c1a52-7b1e-4c3f-9a44-2f6f0c7d9e11";
const TOKEN_URL = `https://login.microsoftonline.com/${TENANT_ID}/oauth2/v2.0/token`;
const TOKEN_SCOPE = "https://vault.azure.net/.default";
const TRACE_ID = "0000aaaa-11bb-cccc-dd22-eeeeee333333";
const CORRELATION_ID = "aaaa0000-bb11-2222-33cc-444444dddddd";
// A token from before the test, standing in the Authorization header of requests that carry none of their own.
const EARLIER_TOKEN = "eyJ0eXAiOiJKV1QiLCJhbGciOiJSUzI1NiJ9.fake-earlier-access-token.fake-signature";

const USE_TIMEOUT_MS = 5_000;
const USE_DEADLINE_MS = 6_000;
const VALIDATE_TIMEOUT_MS = 10_000;
const VALIDATE_DEADLINE_MS = 20_000;

const BASE64URL_WITHOUT_PADDING = /^[A-Za-z0-9_-]+$/;

const azureInputs = () => ({
  credential: {
    type: "client-secret",
    data: { tenantId: TENANT_ID, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }
  },
  vaultBaseUrl: `https://${VAULT_HOST}`,
  keyName: KEY_NAME
});

// What axios keeps of a failed call: the bearer token in the headers and the client secret in the form body.
const sentConfig = ({ url, method, token }: TAzureSentRequest): InternalAxiosRequestConfig => ({
  url,
  method,
  headers: new AxiosHeaders({ Authorization: `Bearer ${token ?? EARLIER_TOKEN}` }),
  data: new URLSearchParams({
    grant_type: "client_credentials",
    scope: TOKEN_SCOPE,
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET
  }).toString()
});

const httpFailure = (sent: TAzureSentRequest, status: number, data: unknown, headers: Record<string, string> = {}) =>
  azureHttpFailure(sentConfig(sent), status, data, headers);

const networkFailure = (sent: TAzureSentRequest, code: string) => azureNetworkFailure(sentConfig(sent), code);

const entraErrorBody = (error: string, aadsts: string | undefined, sentence: string) => ({
  error,
  error_description: `${aadsts ? `${aadsts}: ` : ""}${sentence}\r\nTrace ID: ${TRACE_ID}\r\nCorrelation ID: ${CORRELATION_ID}\r\nTimestamp: 2016-01-09 02:02:12Z`,
  error_codes: [70011],
  timestamp: "2016-01-09 02:02:12Z",
  trace_id: TRACE_ID,
  correlation_id: CORRELATION_ID
});

// Key Vault's whole sentence for a key or a version it does not have.
const keyNotFoundMessage = (named: string) =>
  `A key with (name/id) ${named} was not found in this key vault. If you recently deleted this key you may be able to recover it using the correct recovery command. For help resolving this issue, please see https://go.microsoft.com/fwlink/?linkid=2125182`;

type TTokenRequest = { url: string; form: URLSearchParams; config: AxiosRequestConfig };

// What the token endpoint answers a request with when it does not issue a token.
const entraRefusalOf = (url: string, form: URLSearchParams): TAzureFailure | undefined => {
  if (url !== TOKEN_URL) {
    return { status: 400, body: entraErrorBody("invalid_request", "AADSTS90002", "Tenant not found.") };
  }
  if (form.get("grant_type") !== "client_credentials") {
    return { status: 400, body: entraErrorBody("unsupported_grant_type", "AADSTS70003", "Unsupported grant type.") };
  }
  if (form.get("client_id") !== CLIENT_ID) {
    return { status: 400, body: entraErrorBody("unauthorized_client", "AADSTS700016", "Application not found.") };
  }
  if (form.get("client_secret") !== CLIENT_SECRET) {
    return {
      status: 401,
      body: entraErrorBody("invalid_client", "AADSTS7000215", "Invalid client secret provided.")
    };
  }
  if (form.get("scope") !== TOKEN_SCOPE) {
    return { status: 400, body: entraErrorBody("invalid_scope", "AADSTS70011", "The scope is not valid.") };
  }
  return undefined;
};

// Microsoft Entra ID's token endpoint for one app registration with one client secret.
const fakeEntra = (expiresIn: unknown) => {
  const requests: TTokenRequest[] = [];
  const issued: string[] = [];
  const said: string[] = [];
  const revoked = new Set<string>();
  const state: { failure?: TAzureFailure; hanging: boolean } = { hanging: false };

  const answerWith = (url: string, failure: TAzureFailure): Promise<{ data: unknown }> => {
    if ("answer" in failure) return Promise.resolve({ data: failure.answer });
    if ("thrown" in failure) return Promise.reject(failure.thrown);
    const sent: TAzureSentRequest = { url, method: "post" };
    if ("network" in failure) return Promise.reject(networkFailure(sent, failure.network));
    said.push(...freeTextOf(failure.body));
    return Promise.reject(httpFailure(sent, failure.status, failure.body, failure.headers));
  };

  const post: TTokenEndpoint = (url, body, config) => {
    const form = body instanceof URLSearchParams ? body : new URLSearchParams();
    requests.push({ url, form, config });
    if (state.hanging) return new Promise(() => {});
    const failure = state.failure ?? entraRefusalOf(url, form);
    if (failure) return answerWith(url, failure);

    const accessToken = `eyJ0eXAiOiJKV1QiLCJhbGciOiJSUzI1NiJ9.fake-access-token-${issued.length + 1}.fake-signature`;
    issued.push(accessToken);
    return Promise.resolve({ data: { token_type: "Bearer", expires_in: expiresIn, access_token: accessToken } });
  };

  return {
    requests,
    issued,
    said,
    post,
    fail: (failure: TAzureFailure) => {
      state.failure = failure;
    },
    recover: () => {
      state.failure = undefined;
    },
    neverAnswer: () => {
      state.hanging = true;
    },
    revoke: (token: string) => {
      revoked.add(token);
    },
    isLive: (token: string) => issued.includes(token) && !revoked.has(token)
  };
};

const setup = async ({
  modulusLength = 2048,
  expiresIn = 3599
}: { modulusLength?: number; expiresIn?: unknown } = {}) => {
  Object.values(logger).forEach((log) => log.mockClear());
  const entra = fakeEntra(expiresIn);
  tokenEndpoint.mockReset();
  tokenEndpoint.mockImplementation(entra.post);
  const vault = new InMemoryAzureVault({
    vaultHost: VAULT_HOST,
    keyName: KEY_NAME,
    isLiveToken: entra.isLive,
    sentConfigOf: sentConfig,
    modulusLength
  });
  const tokenCache = new AzureAccessTokenCache();
  // The cipher service builds a client for every call, on the one cache of the process.
  const connect = (inputs: unknown = azureInputs(), kmsId: string | undefined = KMS_ID) =>
    AzureKmsClient.create({ inputs, kmsId, tokenCache, vault });
  return { entra, vault, tokenCache, connect, client: await connect() };
};

type THarness = Awaited<ReturnType<typeof setup>>;

const credentialsOf = (h: THarness) => [CLIENT_SECRET, EARLIER_TOKEN, ...h.entra.issued];

const logged = () => Object.values(logger).flatMap((log) => log.mock.calls.flat() as unknown[]);

// Every failure leaves as a domain error that carries no credential, with a plain cause, and is logged once.
const failureOf = async (
  h: THarness,
  action: () => Promise<unknown>,
  { warnings = 1 }: { warnings?: number } = {}
): Promise<DomainError> => {
  const warningsBefore = logger.warn.mock.calls.length;
  const error: unknown = await action().then(
    () => {
      throw new Error("Expected the call to fail");
    },
    (thrown: unknown) => thrown
  );

  expect(error).toBeInstanceOf(DomainError);
  const domainError = error as DomainError;
  expect(isAxiosError(domainError.cause)).toBe(false);
  expect(domainError.cause).not.toBeInstanceOf(AxiosError);
  const printed = [
    inspect(domainError, { depth: 10 }),
    domainError.message,
    String(domainError.cause),
    JSON.stringify(domainError),
    JSON.stringify({ ...domainError }),
    ...logged().map((argument) => inspect(argument, { depth: 10 }))
  ];
  credentialsOf(h).forEach((credential) => printed.forEach((text) => expect(text).not.toContain(credential)));
  expect(logger.warn.mock.calls.length - warningsBefore).toBe(warnings);
  expect(logger.error).not.toHaveBeenCalled();
  return domainError;
};

type TOutcome = "refused" | "unavailable" | "timeout";
type TAudience = "admin" | "reader";

const expectKind = (error: DomainError, audience: TAudience, outcome: TOutcome) => {
  if (outcome === "timeout") {
    expect(error.constructor).toBe(DependencyTimeoutError);
  } else if (outcome === "unavailable") {
    expect(error.constructor).toBe(ExternalSystemError);
  } else if (audience === "admin") {
    expect(error.constructor).toBe(RuleViolationError);
  } else {
    expect(error.constructor).toBe(StateConflictError);
    expect(error.name).toBe("ExternalKmsRefused");
  }
};

const expectSays = (error: DomainError, fragments: (string | undefined)[]) =>
  fragments.forEach((fragment) => fragment !== undefined && expect(error.message).toContain(fragment));

// A reader is never told which vault, key, tenant or app is behind the project, nor what Azure wrote.
const expectSafeForReader = (h: THarness, error: DomainError) =>
  [
    VAULT_HOST,
    VAULT_NAME,
    KEY_NAME,
    TENANT_ID,
    CLIENT_ID,
    "Azure said",
    "Trace ID",
    ...h.entra.said,
    ...h.vault.said
  ].forEach((hidden) => expect(error.message).not.toContain(hidden));

type TEntraFailureCase = {
  name: string;
  failure: TAzureFailure;
  outcome: TOutcome;
  adminSays: string[];
  readerSays: string[];
};

const AZURE_SAID = 'Azure said: "';

const ENTRA_FAILURES: TEntraFailureCase[] = [
  {
    name: "an expired client secret (AADSTS7000222)",
    failure: {
      status: 401,
      body: entraErrorBody(
        "invalid_client",
        "AADSTS7000222",
        `The provided client secret keys for app '${CLIENT_ID}' are expired. Visit the Azure portal to create new keys for your app.`
      )
    },
    outcome: "refused",
    adminSays: [
      `The client secret of Azure app '${CLIENT_ID}' has expired.`,
      `${AZURE_SAID}AADSTS7000222: The provided client secret keys for app '${CLIENT_ID}' are expired. Visit the Azure portal to create new keys for your app."`
    ],
    readerSays: [
      "the client secret Infisical signs in to Azure with has expired",
      "An organization admin must check",
      `(Azure error invalid_client / AADSTS7000222, request ID ${TRACE_ID})`
    ]
  },
  {
    name: "a wrong client secret (AADSTS7000215)",
    failure: {
      status: 401,
      body: entraErrorBody(
        "invalid_client",
        "AADSTS7000215",
        `Invalid client secret provided. Ensure the secret being sent in the request is the client secret value, not the client secret ID, for a secret added to app '${CLIENT_ID}'.`
      )
    },
    outcome: "refused",
    adminSays: [
      `Microsoft Entra ID rejected the client secret of Azure app '${CLIENT_ID}'. Enter the secret's value, not its secret ID.`,
      `${AZURE_SAID}AADSTS7000215: Invalid client secret provided. Ensure the secret being sent in the request is the client secret value, not the client secret ID, for a secret added to app '${CLIENT_ID}'."`
    ],
    readerSays: [
      "Microsoft Entra ID rejected the client secret Infisical signs in to Azure with",
      "An organization admin must check",
      `(Azure error invalid_client / AADSTS7000215, request ID ${TRACE_ID})`
    ]
  },
  {
    name: "an app that is not in the tenant (AADSTS700016)",
    failure: {
      status: 400,
      body: entraErrorBody(
        "unauthorized_client",
        "AADSTS700016",
        `Application with identifier '${CLIENT_ID}' was not found in the directory 'Contoso'.`
      )
    },
    outcome: "refused",
    adminSays: [
      `Azure app '${CLIENT_ID}' was not found in tenant '${TENANT_ID}'. Check the client ID and the tenant ID.`,
      `${AZURE_SAID}AADSTS700016: Application with identifier`
    ],
    readerSays: [
      "the Azure app Infisical signs in as was not found",
      `(Azure error unauthorized_client / AADSTS700016, request ID ${TRACE_ID})`
    ]
  },
  {
    name: "a tenant that does not exist (AADSTS90002)",
    failure: {
      status: 400,
      body: entraErrorBody(
        "invalid_request",
        "AADSTS90002",
        `Tenant '${TENANT_ID}' not found. Check to make sure you have the correct tenant ID and are signing into the correct cloud.`
      )
    },
    outcome: "refused",
    adminSays: [
      `Microsoft Entra ID tenant '${TENANT_ID}' was not found. Check the tenant ID.`,
      `${AZURE_SAID}AADSTS90002: Tenant`
    ],
    readerSays: [
      "the Microsoft Entra ID tenant Infisical signs in to was not found",
      `(Azure error invalid_request / AADSTS90002, request ID ${TRACE_ID})`
    ]
  },
  {
    name: "invalid_client with a code that has no wording of its own",
    failure: {
      status: 401,
      body: entraErrorBody(
        "invalid_client",
        "AADSTS7000229",
        "The client application is missing service principal in the tenant."
      )
    },
    outcome: "refused",
    adminSays: [
      `Microsoft Entra ID refused to sign in Azure app '${CLIENT_ID}'.`,
      `${AZURE_SAID}AADSTS7000229: The client application is missing service principal in the tenant."`
    ],
    readerSays: [
      "Microsoft Entra ID refused to sign Infisical in",
      `(Azure error invalid_client / AADSTS7000229, request ID ${TRACE_ID})`
    ]
  },
  {
    name: "invalid_client with no code at all",
    failure: { status: 401, body: { error: "invalid_client" } },
    outcome: "refused",
    adminSays: [`Microsoft Entra ID refused to sign in Azure app '${CLIENT_ID}'.`],
    readerSays: ["Microsoft Entra ID refused to sign Infisical in", "(Azure error invalid_client)"]
  },
  {
    name: "the error body of Microsoft's documentation (invalid_scope, AADSTS70011)",
    failure: {
      status: 400,
      body: {
        error: "invalid_scope",
        error_description:
          "AADSTS70011: The provided value for the input parameter 'scope' is not valid. The scope https://foo.microsoft.com/.default is not valid.\r\nTrace ID: 0000aaaa-11bb-cccc-dd22-eeeeee333333\r\nCorrelation ID: aaaa0000-bb11-2222-33cc-444444dddddd\r\nTimestamp: 2016-01-09 02:02:12Z",
        error_codes: [70011],
        timestamp: "YYYY-MM-DD HH:MM:SSZ",
        trace_id: "0000aaaa-11bb-cccc-dd22-eeeeee333333",
        correlation_id: "aaaa0000-bb11-2222-33cc-444444dddddd"
      }
    },
    outcome: "refused",
    adminSays: [
      `Microsoft Entra ID refused to sign in Azure app '${CLIENT_ID}'.`,
      `${AZURE_SAID}AADSTS70011: The provided value for the input parameter 'scope' is not valid. The scope https://foo.microsoft.com/.default is not valid."`
    ],
    readerSays: [
      "Microsoft Entra ID refused to sign Infisical in",
      "(Azure error invalid_scope / AADSTS70011, request ID 0000aaaa-11bb-cccc-dd22-eeeeee333333)"
    ]
  },
  {
    name: "temporarily_unavailable",
    failure: {
      status: 400,
      body: entraErrorBody(
        "temporarily_unavailable",
        undefined,
        "The server is temporarily too busy to handle the request."
      )
    },
    outcome: "unavailable",
    adminSays: ["Microsoft Entra ID could not issue an access token. Try again later."],
    readerSays: [
      "Microsoft Entra ID could not issue an access token",
      "Try again shortly.",
      "(Azure error temporarily_unavailable"
    ]
  },
  {
    name: "a 429 with a Retry-After",
    failure: { status: 429, body: "", headers: { "retry-after": "30" } },
    outcome: "unavailable",
    adminSays: [`Microsoft Entra ID is throttling sign-ins for Azure app '${CLIENT_ID}'. Wait a minute and try again.`],
    readerSays: ["Microsoft Entra ID is throttling Infisical's sign-ins", "Try again shortly."]
  },
  {
    name: "a 429 without a Retry-After",
    failure: {
      status: 429,
      body: entraErrorBody("invalid_request", "AADSTS90055", "Too many requests were received from this client.")
    },
    outcome: "unavailable",
    adminSays: [`Microsoft Entra ID is throttling sign-ins for Azure app '${CLIENT_ID}'.`],
    readerSays: [
      "Microsoft Entra ID is throttling Infisical's sign-ins",
      `(Azure error invalid_request / AADSTS90055, request ID ${TRACE_ID})`
    ]
  },
  {
    name: "a 500",
    failure: { status: 500, body: "<html><body>Internal Server Error</body></html>" },
    outcome: "unavailable",
    adminSays: ["Microsoft Entra ID could not issue an access token. Try again later."],
    readerSays: ["Microsoft Entra ID could not issue an access token", "Try again shortly."]
  },
  {
    name: "a dropped connection",
    failure: { network: "ECONNRESET" },
    outcome: "unavailable",
    adminSays: ["Infisical could not reach Microsoft Entra ID to sign in. Try again later."],
    readerSays: ["Infisical could not reach Microsoft Entra ID", "Try again shortly."]
  },
  {
    name: "a request that timed out",
    failure: { network: "ECONNABORTED" },
    outcome: "timeout",
    adminSays: [`Azure did not answer in time for key '${KEY_NAME}' in vault '${VAULT_HOST}'. Try again.`],
    readerSays: ["Azure did not answer in time", "Try again shortly."]
  },
  {
    name: "a 200 with an empty body",
    failure: { answer: {} },
    outcome: "unavailable",
    adminSays: ["Microsoft Entra ID could not issue an access token."],
    readerSays: ["Microsoft Entra ID could not issue an access token"]
  },
  {
    name: "a 200 with an empty access token",
    failure: { answer: { token_type: "Bearer", expires_in: 3599, access_token: "" } },
    outcome: "unavailable",
    adminSays: ["Microsoft Entra ID could not issue an access token."],
    readerSays: ["Microsoft Entra ID could not issue an access token"]
  },
  {
    name: "a 200 whose expires_in is not a number",
    failure: { answer: { token_type: "Bearer", expires_in: "soon", access_token: EARLIER_TOKEN } },
    outcome: "unavailable",
    adminSays: ["Microsoft Entra ID could not issue an access token."],
    readerSays: ["Microsoft Entra ID could not issue an access token"]
  },
  {
    name: "a 200 that is an HTML page",
    failure: { answer: "<html><body>Sign in to your account</body></html>" },
    outcome: "unavailable",
    adminSays: ["Microsoft Entra ID could not issue an access token."],
    readerSays: ["Microsoft Entra ID could not issue an access token"]
  },
  {
    name: "an error that is not from the HTTP client",
    failure: { thrown: new TypeError(`Invalid header value for ${CLIENT_SECRET}`) },
    outcome: "unavailable",
    adminSays: [`Infisical could not use Azure Key Vault '${VAULT_HOST}'.`],
    readerSays: ["the request to Azure failed", "Try again shortly."]
  }
];

type TVaultFailureCase = {
  name: string;
  failure: TAzureFailure;
  admin: TOutcome;
  reader: TOutcome;
  adminSays: string[];
  // What names the failing step: a wrap names the key, an unwrap the version it opens.
  adminSaysOfStep?: (action: "wrap" | "unwrap", key: string) => string[];
  readerSays: string[];
  // What the reader is given to quote to an admin, when Azure answered with a code.
  azureError?: string;
  namesKmsToReader?: boolean;
};

const VAULT_FAILURES: TVaultFailureCase[] = [
  {
    name: "a 401",
    failure: {
      status: 401,
      body: vaultErrorBody(
        "Unauthorized",
        `AKV10032: Invalid issuer. Expected one of https://sts.windows.net/72f988bf-86f1-41af-91ab-2d7cd011db47/, found https://sts.windows.net/${TENANT_ID}/.`
      )
    },
    admin: "refused",
    reader: "refused",
    adminSays: [
      `rejected the access token of Azure app '${CLIENT_ID}'. Check that the vault belongs to tenant '${TENANT_ID}'.`,
      `${AZURE_SAID}AKV10032: Invalid issuer.`
    ],
    readerSays: ["Azure Key Vault rejected Infisical's access token", "An organization admin must check"],
    azureError: "Unauthorized"
  },
  {
    name: "a 403 by RBAC",
    failure: {
      status: 403,
      body: vaultErrorBody(
        "Forbidden",
        `Caller is not authorized to perform action on resource.\r\nIf role assignments, deny assignments or role definitions were changed recently, please observe propagation time.\r\nCaller: appid=${CLIENT_ID};oid=5b1d7c4e-0a3f-4c2b-9d8e-7f6a5b4c3d2e\r\nAction: 'Microsoft.KeyVault/vaults/keys/wrap/action'`,
        "ForbiddenByRbac"
      )
    },
    admin: "refused",
    reader: "refused",
    adminSays: [
      "Assign it the Key Vault Crypto Service Encryption User role on the key or the vault, or the Wrap Key and Unwrap Key key permissions in the vault's access policy. A new role assignment can take several minutes to apply.",
      `${AZURE_SAID}Caller is not authorized to perform action on resource."`
    ],
    adminSaysOfStep: (action, key) => [
      `Azure app '${CLIENT_ID}' is not allowed to ${action} with ${key} in Azure Key Vault '${VAULT_HOST}'.`
    ],
    readerSays: [
      "the Azure app Infisical signs in as is not allowed to use the key",
      "An organization admin must check"
    ],
    azureError: "Forbidden / ForbiddenByRbac"
  },
  {
    name: "a 403 by the firewall",
    failure: {
      status: 403,
      body: vaultErrorBody(
        "Forbidden",
        "Client address is not authorized and caller is not a trusted service.\r\nClient address: 203.0.113.7",
        "ForbiddenByFirewall"
      )
    },
    admin: "refused",
    reader: "refused",
    adminSays: [
      `The firewall of Azure Key Vault '${VAULT_HOST}' blocked Infisical.`,
      `${AZURE_SAID}Client address is not authorized and caller is not a trusted service."`
    ],
    readerSays: ["the vault's firewall blocked Infisical"],
    azureError: "Forbidden / ForbiddenByFirewall"
  },
  {
    name: "a 403 because public access is disabled",
    failure: {
      status: 403,
      body: vaultErrorBody(
        "Forbidden",
        "Public network access is disabled and request is not from a trusted service nor via an approved private link.",
        "ForbiddenByConnection"
      )
    },
    admin: "refused",
    reader: "refused",
    adminSays: [
      `Public network access is disabled on Azure Key Vault '${VAULT_HOST}'.`,
      "EXTERNAL_KMS_ALLOW_INTERNAL_IP"
    ],
    readerSays: ["public network access is disabled on the vault"],
    azureError: "Forbidden / ForbiddenByConnection"
  },
  {
    name: "a 403 that gives no reason",
    failure: { status: 403, body: vaultErrorBody("Forbidden", "Operation is not permitted on this key.") },
    admin: "refused",
    reader: "refused",
    adminSays: [`${AZURE_SAID}Operation is not permitted on this key."`],
    adminSaysOfStep: (action, key) => [
      `Azure Key Vault '${VAULT_HOST}' refused to ${action} with ${key}. Check that the key version is enabled and not expired`
    ],
    readerSays: ["Azure Key Vault refused the request"],
    azureError: "Forbidden"
  },
  {
    name: "a 403 with an empty body",
    failure: { status: 403, body: "" },
    admin: "refused",
    reader: "refused",
    adminSays: [],
    adminSaysOfStep: (action, key) => [`Azure Key Vault '${VAULT_HOST}' refused to ${action} with ${key}.`],
    readerSays: ["Azure Key Vault refused the request"]
  },
  {
    name: "a 404",
    failure: {
      status: 404,
      body: vaultErrorBody("KeyNotFound", keyNotFoundMessage(KEY_NAME))
    },
    admin: "refused",
    reader: "refused",
    adminSays: [`${AZURE_SAID}${keyNotFoundMessage(KEY_NAME)}"`],
    adminSaysOfStep: (_action, key) => [
      `Azure Key Vault '${VAULT_HOST}' has no ${key}. Check the key name, and that the key was not deleted.`
    ],
    readerSays: ["the key, or the version of it that wrapped this project's key, was not found in the vault"],
    azureError: "KeyNotFound"
  },
  {
    name: "a 400",
    failure: { status: 400, body: vaultErrorBody("BadParameter", "The parameter is incorrect.\r\n") },
    admin: "refused",
    reader: "refused",
    adminSays: [`${AZURE_SAID}The parameter is incorrect."`],
    adminSaysOfStep: (action, key) => [
      action === "unwrap"
        ? `Azure Key Vault '${VAULT_HOST}' could not unwrap with ${key}: that version did not wrap this data, so the vault may hold a different key under this name.`
        : `Azure Key Vault '${VAULT_HOST}' rejected the request to wrap with ${key}.`
    ],
    readerSays: ["Azure Key Vault rejected the request"],
    azureError: "BadParameter"
  },
  {
    name: "a 429",
    failure: {
      status: 429,
      body: vaultErrorBody("Throttled", "Request was not processed because too many requests were received."),
      headers: { "retry-after": "2" }
    },
    admin: "unavailable",
    reader: "unavailable",
    adminSays: [`Azure Key Vault '${VAULT_HOST}' is throttling requests. Try again shortly.`],
    readerSays: ["Azure Key Vault is throttling requests to the vault", "Try again shortly."],
    azureError: "Throttled"
  },
  {
    name: "a 503",
    failure: { status: 503, body: vaultErrorBody("ServiceUnavailable", "The service is temporarily unavailable.") },
    admin: "unavailable",
    reader: "unavailable",
    adminSays: [`Azure Key Vault '${VAULT_HOST}' is unavailable. Try again later.`],
    readerSays: ["Azure Key Vault is unavailable", "Try again shortly."],
    azureError: "ServiceUnavailable"
  },
  {
    name: "an HTML page from a gateway",
    failure: { status: 502, body: "<html><head><title>502 Bad Gateway</title></head></html>" },
    admin: "unavailable",
    reader: "unavailable",
    adminSays: [`Azure Key Vault '${VAULT_HOST}' is unavailable. Try again later.`],
    readerSays: ["Azure Key Vault is unavailable"]
  },
  {
    name: "a vault name the DNS lookup does not find",
    failure: { thrown: Object.assign(new Error(`getaddrinfo ENOTFOUND ${VAULT_HOST}`), { code: "ENOTFOUND" }) },
    admin: "refused",
    reader: "unavailable",
    adminSays: [`Azure Key Vault '${VAULT_HOST}' was not found. Check the vault name.`],
    readerSays: ["the vault's address could not be found", "An organization admin must check"]
  },
  {
    name: "a vault name the HTTP client does not find",
    failure: { network: "ENOTFOUND" },
    admin: "refused",
    reader: "unavailable",
    adminSays: [`Azure Key Vault '${VAULT_HOST}' was not found. Check the vault name.`],
    readerSays: ["the vault's address could not be found"]
  },
  {
    name: "a vault name that resolves to no address",
    failure: { thrown: new Error("Could not resolve hostname to any IP address") },
    admin: "refused",
    reader: "unavailable",
    adminSays: [`Azure Key Vault '${VAULT_HOST}' was not found. Check the vault name.`],
    readerSays: ["the vault's address could not be found"]
  },
  {
    name: "a DNS lookup that fails for now (EAI_AGAIN)",
    failure: { thrown: Object.assign(new Error(`getaddrinfo EAI_AGAIN ${VAULT_HOST}`), { code: "EAI_AGAIN" }) },
    admin: "unavailable",
    reader: "unavailable",
    adminSays: [`Infisical could not reach Azure Key Vault '${VAULT_HOST}'. Try again later.`],
    readerSays: ["Infisical could not reach the vault", "Try again shortly."]
  },
  {
    name: "a dropped connection",
    failure: { network: "ECONNRESET" },
    admin: "unavailable",
    reader: "unavailable",
    adminSays: [`Infisical could not reach Azure Key Vault '${VAULT_HOST}'. Try again later.`],
    readerSays: ["Infisical could not reach the vault", "Try again shortly."]
  },
  {
    name: "a vault that resolves to a private address",
    failure: { thrown: new Error(PRIVATE_ADDRESS_REFUSED_MESSAGE) },
    admin: "refused",
    reader: "refused",
    adminSays: [
      `Azure Key Vault '${VAULT_HOST}' resolves to a private address.`,
      "On a self-hosted instance, set EXTERNAL_KMS_ALLOW_INTERNAL_IP to true."
    ],
    readerSays: [
      "the vault resolves to a private address, which this Infisical instance does not connect to",
      "An instance administrator must set EXTERNAL_KMS_ALLOW_INTERNAL_IP to true"
    ],
    namesKmsToReader: false
  },
  {
    name: "a request that timed out",
    failure: { network: "ECONNABORTED" },
    admin: "timeout",
    reader: "timeout",
    adminSays: [`Azure did not answer in time for key '${KEY_NAME}' in vault '${VAULT_HOST}'. Try again.`],
    readerSays: ["Azure did not answer in time", "Try again shortly."]
  },
  {
    name: "an error nobody expected",
    failure: {
      thrown: new TypeError(`Invalid character in header content ["Authorization"]: Bearer ${EARLIER_TOKEN}`)
    },
    admin: "unavailable",
    reader: "unavailable",
    adminSays: [`Infisical could not use Azure Key Vault '${VAULT_HOST}'.`],
    readerSays: ["the request to Azure failed", "Try again shortly."]
  },
  {
    name: "a thrown value that is not an error",
    failure: { thrown: { message: "boom", authorization: `Bearer ${EARLIER_TOKEN}`, clientSecret: CLIENT_SECRET } },
    admin: "unavailable",
    reader: "unavailable",
    adminSays: [`Infisical could not use Azure Key Vault '${VAULT_HOST}'.`],
    readerSays: ["the request to Azure failed"]
  }
];

const PROJECT_KEY_SENTENCE =
  "Infisical checked this by opening the key of a project that already uses this KMS, which this configuration must be able to do.";
const RESTORE_KEY_SENTENCE = "If the vault changed, restore the original key into it from a backup.";

const adminSaysOf = (c: TVaultFailureCase, unwrappedVersion?: string) => [
  ...c.adminSays,
  ...(c.adminSaysOfStep?.(
    unwrappedVersion ? "unwrap" : "wrap",
    unwrappedVersion ? `version '${unwrappedVersion}' of key '${KEY_NAME}'` : `key '${KEY_NAME}'`
  ) ?? [])
];

const kmsNamedToReader = `the external KMS with ID '${KMS_ID}' under Organization Settings > Encryption.`;

const EXPIRED_AT = new Date("2026-03-04T05:06:07Z");

type TUnusableKeyCase = {
  name: string;
  arrange: (vault: InMemoryAzureVault) => void;
  // Whether reading the key already shows it, before anything is wrapped.
  shownByTheKey: boolean;
  adminSays: string;
  // What is left of it when the app may not read the key, which is where the expiry date comes from.
  adminSaysUnread?: string;
  azureSaid: string;
  azureError: string;
  readerSays: string;
};

// What Key Vault does not wrap with, each answered with its own inner code.
const UNUSABLE_KEYS: TUnusableKeyCase[] = [
  {
    name: "a disabled current version",
    arrange: (vault) => vault.disableVersion(),
    shownByTheKey: true,
    adminSays: `The current version of key '${KEY_NAME}' in Azure Key Vault '${VAULT_HOST}' is disabled. Enable it, or create a new version.`,
    azureSaid: "Operation wrapKey is not allowed on a disabled key.",
    azureError: "Forbidden / KeyDisabled",
    readerSays: "the key version is disabled"
  },
  {
    name: "a key that may not wrap",
    arrange: (vault) => vault.permitOnly(["encrypt", "decrypt", "unwrapKey"]),
    shownByTheKey: true,
    adminSays: `Key '${KEY_NAME}' in Azure Key Vault '${VAULT_HOST}' does not permit the wrapKey and unwrapKey operations. Add both to the key's permitted operations.`,
    azureSaid: "Operation wrapKey is not permitted on this key.",
    azureError: "Forbidden / KeyOperationForbidden",
    readerSays: "the key does not permit the wrapKey and unwrapKey operations"
  },
  {
    name: "an expired current version",
    arrange: (vault) => vault.expireCurrentVersion(EXPIRED_AT),
    shownByTheKey: false,
    adminSays: `The current version of key '${KEY_NAME}' in Azure Key Vault '${VAULT_HOST}' expired on 2026-03-04, and Azure Key Vault does not wrap with an expired version. Create a new version of the key (rotate it), then try again.`,
    adminSaysUnread: `The current version of key '${KEY_NAME}' in Azure Key Vault '${VAULT_HOST}' expired, and Azure Key Vault does not wrap with an expired version. Create a new version of the key (rotate it), then try again.`,
    azureSaid: "Operation wrapKey is not allowed on an expired key.",
    azureError: "Forbidden / KeyExpired",
    readerSays: "the current version of the key has expired"
  },
  {
    name: "a current version that is not active yet",
    arrange: (vault) => vault.activateCurrentVersionOn(new Date("2031-01-01T00:00:00Z")),
    shownByTheKey: false,
    adminSays: `The current version of key '${KEY_NAME}' in Azure Key Vault '${VAULT_HOST}' is not active yet, and Azure Key Vault does not wrap with a version before its activation date. Set the activation date to now or earlier, or create a new version.`,
    azureSaid: "Operation wrapKey is not allowed because the 'not before' constraint on this key is not met.",
    azureError: "Forbidden / KeyNotYetValid",
    readerSays: "the current version of the key is not active yet"
  }
];

const readerFactsOf = (h: THarness, c: TVaultFailureCase, keyVersion?: string) => [
  c.azureError && `Azure error ${c.azureError}`,
  keyVersion && `key version ${keyVersion}`,
  "status" in c.failure ? `request ID ${h.vault.lastRequestId}` : undefined
];

const retryOf = (config: { "axios-retry"?: AxiosRequestConfig["axios-retry"] }) => {
  const retry = config["axios-retry"];
  if (!retry?.retryCondition) throw new Error("The request carries no retry rule of its own");
  return { retries: retry.retries, retryCondition: retry.retryCondition };
};

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const unhandledRejection = vi.fn();

afterEach(() => {
  vi.useRealTimers();
  process.off("unhandledRejection", unhandledRejection);
});

describe("AzureKmsClient.create", () => {
  test.each([
    ["a host that only starts like a vault", `https://${VAULT_HOST}.evil.example`],
    ["a vault name in the path of another host", `https://evil.example/${VAULT_HOST}`],
    ["a vault name as the user of another host", `https://${VAULT_HOST}@evil.example`],
    ["user credentials", `https://user:password@${VAULT_HOST}`],
    ["a port", `https://${VAULT_HOST}:8443`],
    ["a path", `https://${VAULT_HOST}/keys/${KEY_NAME}`],
    ["a query", `https://${VAULT_HOST}?api-version=7.4`],
    ["a fragment", `https://${VAULT_HOST}#keys`],
    ["a Managed HSM host", `https://${VAULT_NAME}.managedhsm.azure.net`],
    ["an Azure Government host", `https://${VAULT_NAME}.vault.usgovcloudapi.net`],
    ["the bare vault domain", "https://vault.azure.net"],
    ["http", `http://${VAULT_HOST}`],
    ["an IP address", "https://169.254.169.254"],
    ["no scheme", VAULT_HOST],
    ["nothing", ""]
  ])("should refuse a vault base URL with %s without calling out", async (_name, vaultBaseUrl) => {
    // Setup
    const h = await setup();

    // Action
    const error: unknown = await h.connect({ ...azureInputs(), vaultBaseUrl }).catch((thrown: unknown) => thrown);

    // Assert
    expect(error).toBeInstanceOf(Error);
    expect(inspect(error, { depth: 10 })).not.toContain(CLIENT_SECRET);
    expect(tokenEndpoint).not.toHaveBeenCalled();
    expect(h.vault.requests).toHaveLength(0);
  });

  test.each([
    ["a tenant ID that is a path", { tenantId: "common/../evil" }, {}],
    ["a client ID that is not a UUID", { clientId: "infisical" }, {}],
    ["an empty client secret", { clientSecret: "   " }, {}],
    ["a key name with a path separator", {}, { keyName: `${KEY_NAME}/versions` }],
    ["a key name that climbs out of the path", {}, { keyName: ".." }],
    ["an empty key name", {}, { keyName: "" }]
  ])("should refuse %s without calling out", async (_name, credential, change) => {
    // Setup
    const h = await setup();
    const { credential: valid, ...rest } = azureInputs();
    const inputs = { ...rest, ...change, credential: { ...valid, data: { ...valid.data, ...credential } } };

    // Action
    const error: unknown = await h.connect(inputs).catch((thrown: unknown) => thrown);

    // Assert
    expect(error).toBeInstanceOf(Error);
    expect(tokenEndpoint).not.toHaveBeenCalled();
    expect(h.vault.requests).toHaveLength(0);
  });

  test("should refuse inputs with no credential", async () => {
    // Setup
    const h = await setup();

    // Action + Assert
    await expect(h.connect({ vaultBaseUrl: `https://${VAULT_HOST}`, keyName: KEY_NAME })).rejects.toThrow();
  });

  test("should call the vault by its lowercased host whatever case and trailing slash it was given", async () => {
    // Setup
    const h = await setup();
    const client = await h.connect({ ...azureInputs(), vaultBaseUrl: `https://${VAULT_HOST.toUpperCase()}/` });

    // Action
    await client.encrypt(randomBytes(32));

    // Assert
    expect(h.vault.requests[0].url).toBe(`${KEY_URL}/wrapkey`);
  });

  test("should not call out to build a client", async () => {
    // Action
    const h = await setup();

    // Assert
    expect(tokenEndpoint).not.toHaveBeenCalled();
    expect(h.vault.requests).toHaveLength(0);
  });
});

describe("AzureKmsClient.cleanup", () => {
  test("should resolve with nothing to release", async () => {
    // Setup
    const h = await setup();

    // Action + Assert
    await expect(h.client.cleanup()).resolves.toBeUndefined();
  });
});

describe("AzureKmsClient.encrypt", () => {
  test("should wrap a data key into a blob that decrypts to the same bytes", async () => {
    // Setup
    const h = await setup();
    const dataKey = randomBytes(32);

    // Action
    const { encryptedBlob } = await h.client.encrypt(dataKey);
    const { data } = await h.client.decrypt(encryptedBlob);

    // Assert
    expect(data.equals(dataKey)).toBe(true);
    expect(encryptedBlob.includes(dataKey)).toBe(false);
  });

  test.each([[3072], [4096]])(
    "should round trip a data key through an RSA %i key",
    async (modulusLength) => {
      // Setup
      const h = await setup({ modulusLength });
      const dataKey = randomBytes(32);

      // Action
      const { encryptedBlob } = await h.client.encrypt(dataKey);
      const { data } = await h.client.decrypt(encryptedBlob);

      // Assert
      expect(AzureWrappedKey.fromBytes(encryptedBlob).ciphertext).toHaveLength(modulusLength / 8);
      expect(data.equals(dataKey)).toBe(true);
    },
    120_000
  );

  test("should name in the blob the key version the vault wrapped with", async () => {
    // Setup
    const h = await setup();

    // Action
    const { encryptedBlob } = await h.client.encrypt(randomBytes(32));

    // Assert
    const stored = AzureWrappedKey.fromBytes(encryptedBlob);
    expect(stored.keyVersion).toBe(h.vault.currentVersion);
    expect(stored.keyVersion).toMatch(/^[0-9a-f]{32}$/);
    expect(stored.ciphertext).toHaveLength(256);
  });

  test("should wrap with the newest version after a rotation and keep opening what older versions wrapped", async () => {
    // Setup
    const h = await setup();
    const oldVersion = h.vault.currentVersion;
    const oldKey = randomBytes(32);
    const { encryptedBlob: oldBlob } = await h.client.encrypt(oldKey);
    const newVersion = h.vault.rotate();
    h.vault.requests.length = 0;

    // Action
    const { data: reopened } = await h.client.decrypt(oldBlob);
    const newKey = randomBytes(32);
    const { encryptedBlob: newBlob } = await h.client.encrypt(newKey);
    const { data: reopenedNew } = await h.client.decrypt(newBlob);

    // Assert
    expect(reopened.equals(oldKey)).toBe(true);
    expect(reopenedNew.equals(newKey)).toBe(true);
    expect(AzureWrappedKey.fromBytes(newBlob).keyVersion).toBe(newVersion);
    expect(h.vault.requests.map((request) => request.url)).toEqual([
      `${KEY_URL}/${oldVersion}/unwrapkey`,
      `${KEY_URL}/wrapkey`,
      `${KEY_URL}/${newVersion}/unwrapkey`,
      `${KEY_URL}/${newVersion}/unwrapkey`
    ]);
  });

  test("should sign in with the client secret for the Key Vault scope", async () => {
    // Setup
    const h = await setup();

    // Action
    await h.client.encrypt(randomBytes(32));

    // Assert
    expect(h.entra.requests).toHaveLength(1);
    const [{ url, form, config }] = h.entra.requests;
    expect(url).toBe(TOKEN_URL);
    expect(Object.fromEntries(form)).toEqual({
      grant_type: "client_credentials",
      scope: "https://vault.azure.net/.default",
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET
    });
    expect(config.timeout).toBe(USE_TIMEOUT_MS);
    expect(config.signal).toBeInstanceOf(AbortSignal);
    expect(retryOf(config).retries).toBe(1);
  });

  test("should post the wrap without a version and then unwrap what it got with the version it was given", async () => {
    // Setup
    const h = await setup();
    const dataKey = randomBytes(32);

    // Action
    const { encryptedBlob } = await h.client.encrypt(dataKey);

    // Assert
    const stored = AzureWrappedKey.fromBytes(encryptedBlob);
    expect(h.vault.requests.map(({ method, url, body }) => ({ method, url, body }))).toEqual([
      {
        method: "post",
        url: `${KEY_URL}/wrapkey`,
        body: { alg: "RSA-OAEP-256", value: dataKey.toString("base64url") }
      },
      {
        method: "post",
        url: `${KEY_URL}/${h.vault.currentVersion}/unwrapkey`,
        body: { alg: "RSA-OAEP-256", value: stored.ciphertext.toString("base64url") }
      }
    ]);
  });

  test("should send every vault request with the bearer token, the API version, a timeout and its own retry rule", async () => {
    // Setup
    const h = await setup();

    // Action
    await h.client.encrypt(randomBytes(32));

    // Assert
    expect(h.vault.requests).toHaveLength(2);
    h.vault.requests.forEach(({ config }) => {
      expect(config.headers).toEqual({ Authorization: `Bearer ${h.entra.issued[0]}` });
      expect(config.params).toEqual({ "api-version": "7.4" });
      expect(config.timeout).toBe(USE_TIMEOUT_MS);
      expect(config.signal).toBeInstanceOf(AbortSignal);
      expect(config.signal?.aborted).toBe(false);
      expect(retryOf(config).retries).toBe(1);
    });
  });

  test.each([
    ["a dropped connection", (sent: TAzureSentRequest) => networkFailure(sent, "ECONNRESET"), true],
    ["a 500", (sent: TAzureSentRequest) => httpFailure(sent, 500, ""), true],
    ["a 503", (sent: TAzureSentRequest) => httpFailure(sent, 503, ""), true],
    ["a 429", (sent: TAzureSentRequest) => httpFailure(sent, 429, ""), false],
    ["a 400", (sent: TAzureSentRequest) => httpFailure(sent, 400, ""), false],
    ["a 401", (sent: TAzureSentRequest) => httpFailure(sent, 401, ""), false],
    ["a 403", (sent: TAzureSentRequest) => httpFailure(sent, 403, ""), false],
    ["a 404", (sent: TAzureSentRequest) => httpFailure(sent, 404, ""), false],
    ["a timeout", (sent: TAzureSentRequest) => networkFailure(sent, "ECONNABORTED"), false],
    ["a cancelled request", (sent: TAzureSentRequest) => networkFailure(sent, "ERR_CANCELED"), false],
    ["a vault name that does not resolve", (sent: TAzureSentRequest) => networkFailure(sent, "ENOTFOUND"), false]
  ])("should allow one more try after %s only when that can help", async (_name, failure, retried) => {
    // Setup
    const h = await setup();
    await h.client.encrypt(randomBytes(32));
    const sent: TAzureSentRequest = { url: `${KEY_URL}/wrapkey`, method: "post" };

    // Action
    const decisions = await Promise.all(
      [h.entra.requests[0].config, ...h.vault.requests.map((request) => request.config)].map((config) =>
        retryOf(config).retryCondition(failure(sent))
      )
    );

    // Assert
    expect(decisions).toEqual([retried, retried, retried]);
  });

  test("should send and read base64url without padding", async () => {
    // Setup
    const h = await setup();
    const dataKey = Buffer.from([0xfb, 0xff, 0xfe]);

    // Action
    const { encryptedBlob } = await h.client.encrypt(dataKey);
    const { data } = await h.client.decrypt(encryptedBlob);

    // Assert
    expect((h.vault.requests[0].body as { value: string }).value).toBe("-__-");
    h.vault.requests.forEach(({ body }) =>
      expect((body as { value: string }).value).toMatch(BASE64URL_WITHOUT_PADDING)
    );
    expect(data.equals(dataKey)).toBe(true);
  });

  test("should reuse the access token it has, across clients built on the same cache", async () => {
    // Setup
    const h = await setup();
    await h.client.encrypt(randomBytes(32));

    // Action
    const another = await h.connect();
    await another.encrypt(randomBytes(32));

    // Assert
    expect(h.entra.requests).toHaveLength(1);
    expect(h.vault.requests).toHaveLength(4);
  });

  test("should not hand the token of one client secret to a client with another", async () => {
    // Setup
    const h = await setup();
    await h.client.encrypt(randomBytes(32));
    const valid = azureInputs();
    const withOldSecret = await h.connect({
      ...valid,
      credential: {
        ...valid.credential,
        data: { ...valid.credential.data, clientSecret: "Zz9.rotated-away_secret-Value.Q1w2e3" }
      }
    });

    // Action
    const error = await failureOf(h, () => withOldSecret.encrypt(randomBytes(32)));

    // Assert
    expectKind(error, "reader", "refused");
    expect(h.entra.requests).toHaveLength(2);
    expect(h.vault.requests).toHaveLength(2);
  });

  test.each([
    ["190 bytes, the most an RSA 2048 key wraps", 190],
    ["one byte", 1]
  ])("should wrap %s", async (_name, length) => {
    // Setup
    const h = await setup();
    const plaintext = randomBytes(length);

    // Action
    const { encryptedBlob } = await h.client.encrypt(plaintext);
    const { data } = await h.client.decrypt(encryptedBlob);

    // Assert
    expect(data.equals(plaintext)).toBe(true);
  });

  test.each([
    ["nothing", 0],
    ["191 bytes", 191],
    ["a kilobyte", 1024]
  ])("should refuse to wrap %s without calling out", async (_name, length) => {
    // Setup
    const h = await setup();

    // Action
    const error = await failureOf(h, () => h.client.encrypt(Buffer.alloc(length, 7)), { warnings: 0 });

    // Assert
    expect(error.constructor).toBe(RuleViolationError);
    expect(error.message).toBe(`An Azure Key Vault key can wrap between 1 and 190 bytes, and was given ${length}.`);
    expect(tokenEndpoint).not.toHaveBeenCalled();
    expect(h.vault.requests).toHaveLength(0);
  });

  test.each([
    [
      "the vault host in another case",
      (version: string) => `https://${VAULT_HOST.toUpperCase()}/keys/${KEY_NAME}/${version}`
    ],
    [
      "the key name in another case",
      (version: string) => `https://${VAULT_HOST}/keys/${KEY_NAME.toUpperCase()}/${version}`
    ],
    ["the default port spelled out", (version: string) => `https://${VAULT_HOST}:443/keys/${KEY_NAME}/${version}`]
  ])("should accept a key identifier with %s", async (_name, kidOf) => {
    // Setup
    const h = await setup();
    h.vault.intercept("wrapkey", (_request, answer) => {
      const { data } = answer();
      return { data: { ...(data as object), kid: kidOf(h.vault.currentVersion) } };
    });
    const dataKey = randomBytes(32);

    // Action
    const { encryptedBlob } = await h.client.encrypt(dataKey);

    // Assert
    expect(AzureWrappedKey.fromBytes(encryptedBlob).keyVersion).toBe(h.vault.currentVersion);
    await expect(h.client.decrypt(encryptedBlob)).resolves.toEqual({ data: dataKey });
  });

  test.each<[string, (version: string) => unknown]>([
    ["another vault", (version) => `https://other-vault.vault.azure.net/keys/${KEY_NAME}/${version}`],
    [
      "a host that only starts like the vault",
      (version) => `https://${VAULT_HOST}.evil.example/keys/${KEY_NAME}/${version}`
    ],
    ["another key", (version) => `${KEY_URL}-2/${version}`],
    ["a secret, not a key", (version) => `https://${VAULT_HOST}/secrets/${KEY_NAME}/${version}`],
    ["http", (version) => `http://${VAULT_HOST}/keys/${KEY_NAME}/${version}`],
    ["no version", () => KEY_URL],
    ["an empty version", () => `${KEY_URL}/`],
    ["a segment after the version", (version) => `${KEY_URL}/${version}/unwrapkey`],
    ["a slash after the version", (version) => `${KEY_URL}/${version}/`],
    ["a version with a slash in it", (version) => `${KEY_URL}/${version.slice(0, 16)}/${version.slice(16)}`],
    ["a version with an encoded slash in it", (version) => `${KEY_URL}/${version.slice(0, 16)}%2F${version.slice(16)}`],
    ["a version that climbs out of the path", () => `${KEY_URL}/..%2F..%2Fsecrets`],
    ["a version with a character no version has", (version) => `${KEY_URL}/${version.slice(0, 31)}-`],
    ["a version of 65 characters", (version) => `${KEY_URL}/${version}${version}a`],
    ["only a version", (version) => version],
    ["text that is not a URL", () => "not a key identifier"],
    ["an empty string", () => ""],
    ["a number", () => 42],
    ["nothing", () => undefined]
  ])("should refuse a wrap whose key identifier is %s", async (_name, kidOf) => {
    // Setup
    const h = await setup();
    h.vault.intercept("wrapkey", (_request, answer) => {
      const { data } = answer();
      return { data: { ...(data as object), kid: kidOf(h.vault.currentVersion) } };
    });

    // Action
    const error = await failureOf(h, () => h.client.encrypt(randomBytes(32)));

    // Assert
    expectKind(error, "reader", "unavailable");
    expectSays(error, [
      "could not wrap this project's encryption key: Azure Key Vault returned a response Infisical did not expect"
    ]);
    expect(h.vault.operations()).toEqual(["wrapkey"]);
  });

  test.each<[string, (data: Record<string, unknown>) => unknown]>([
    ["no value", ({ value: _value, ...rest }) => rest],
    ["an empty value", (data) => ({ ...data, value: "" })],
    ["a value that is not text", (data) => ({ ...data, value: 42 })],
    ["a value that decodes to nothing", (data) => ({ ...data, value: "===" })],
    ["a ciphertext of 1025 bytes", (data) => ({ ...data, value: Buffer.alloc(1025, 1).toString("base64url") })],
    ["an HTML page", () => "<html><body>OK</body></html>"],
    ["no body", () => undefined],
    ["null", () => null]
  ])("should refuse a wrap answered with %s", async (_name, change) => {
    // Setup
    const h = await setup();
    h.vault.intercept("wrapkey", (_request, answer) => ({ data: change(answer().data as Record<string, unknown>) }));

    // Action
    const error = await failureOf(h, () => h.client.encrypt(randomBytes(32)));

    // Assert
    expectKind(error, "reader", "unavailable");
    expectSays(error, ["Azure Key Vault returned a response Infisical did not expect", kmsNamedToReader]);
    expect(h.vault.operations()).toEqual(["wrapkey"]);
  });

  test("should accept the largest ciphertext the blob holds", async () => {
    // Setup
    const h = await setup();
    const ciphertext = Buffer.alloc(1024, 1);
    h.vault.intercept("wrapkey", (_request, answer) => ({
      data: { ...(answer().data as object), value: ciphertext.toString("base64url") }
    }));
    const dataKey = randomBytes(32);
    h.vault.intercept("unwrapkey", () => ({ data: { value: dataKey.toString("base64url") } }));

    // Action
    const { encryptedBlob } = await h.client.encrypt(dataKey);

    // Assert
    expect(AzureWrappedKey.fromBytes(encryptedBlob).ciphertext.equals(ciphertext)).toBe(true);
  });

  test("should hand back no blob when the vault refuses to unwrap what it just wrapped", async () => {
    // Setup
    const h = await setup();
    h.vault.fail("unwrapkey", {
      status: 403,
      body: vaultErrorBody("Forbidden", "Caller is not authorized to perform action on resource.", "ForbiddenByRbac")
    });

    // Action
    const error = await failureOf(h, () => h.client.encrypt(randomBytes(32)));

    // Assert
    expectKind(error, "reader", "refused");
    expectSafeForReader(h, error);
    expectSays(error, [
      "Azure Key Vault could not wrap this project's encryption key: the Azure app Infisical signs in as is not allowed to use the key.",
      `(Azure error Forbidden / ForbiddenByRbac, key version ${h.vault.currentVersion}, request ID ${h.vault.lastRequestId})`
    ]);
    expect(h.vault.operations()).toEqual(["wrapkey", "unwrapkey"]);
  });

  test.each<[string, (dataKey: Buffer) => Buffer]>([
    ["other bytes of the same length", (dataKey) => Buffer.from(dataKey.map((byte) => 255 - byte))],
    ["one byte too few", (dataKey) => dataKey.subarray(0, 31)],
    ["one byte too many", (dataKey) => Buffer.concat([dataKey, Buffer.from([0])])]
  ])("should hand back no blob when what it wrapped unwraps to %s", async (_name, change) => {
    // Setup
    const h = await setup();
    const dataKey = randomBytes(32);
    h.vault.intercept("unwrapkey", () => ({ data: { value: change(dataKey).toString("base64url") } }));

    // Action
    const error = await failureOf(h, () => h.client.encrypt(dataKey));

    // Assert
    expectKind(error, "reader", "unavailable");
    expectSays(error, ["Azure Key Vault returned a response Infisical did not expect"]);
    expect(h.vault.operations()).toEqual(["wrapkey", "unwrapkey"]);
  });

  test.each(ENTRA_FAILURES)("should tell a reader when signing in fails with $name", async (c) => {
    // Setup
    const h = await setup();
    h.entra.fail(c.failure);

    // Action
    const error = await failureOf(h, () => h.client.encrypt(randomBytes(32)));

    // Assert
    expectKind(error, "reader", c.outcome);
    expectSafeForReader(h, error);
    expectSays(error, [
      "Azure Key Vault could not wrap this project's encryption key: ",
      kmsNamedToReader,
      ...c.readerSays
    ]);
    expect(h.vault.requests).toHaveLength(0);
  });

  test.each(VAULT_FAILURES)("should tell a reader when the wrap fails with $name", async (c) => {
    // Setup
    const h = await setup();
    h.vault.fail("wrapkey", c.failure);

    // Action
    const error = await failureOf(h, () => h.client.encrypt(randomBytes(32)));

    // Assert
    expectKind(error, "reader", c.reader);
    expectSafeForReader(h, error);
    expectSays(error, [
      "Azure Key Vault could not wrap this project's encryption key: ",
      c.namesKmsToReader === false ? undefined : kmsNamedToReader,
      ...c.readerSays,
      ...readerFactsOf(h, c)
    ]);
    expect(error.message).not.toContain("key version");
    expect(h.vault.operations()).toEqual(["wrapkey"]);
  });

  test.each(UNUSABLE_KEYS)("should tell a reader why the vault does not wrap with $name", async (c) => {
    // Setup
    const h = await setup();
    c.arrange(h.vault);

    // Action
    const error = await failureOf(h, () => h.client.encrypt(randomBytes(32)));

    // Assert
    expectKind(error, "reader", "refused");
    expectSafeForReader(h, error);
    expect(error.message).toBe(
      `Azure Key Vault could not wrap this project's encryption key: ${c.readerSays}. An organization admin must check ${kmsNamedToReader} (Azure error ${c.azureError}, request ID ${h.vault.lastRequestId})`
    );
    expect(h.vault.said).toEqual([c.azureSaid]);
    expect(h.vault.operations()).toEqual(["wrapkey"]);
  });

  test("should give up after 6 seconds when the vault never answers the wrap", async () => {
    // Setup
    const h = await setup();
    h.vault.intercept("wrapkey", () => new Promise(() => {}));
    vi.useFakeTimers();
    let settled = false;

    // Action
    const failing = failureOf(h, () => h.client.encrypt(randomBytes(32))).finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(USE_DEADLINE_MS - 1);
    const settledEarly = settled;
    await vi.advanceTimersByTimeAsync(1);
    const error = await failing;

    // Assert
    expect(settledEarly).toBe(false);
    expect(error.constructor).toBe(DependencyTimeoutError);
    expect(h.vault.requests[0].config.signal?.aborted).toBe(true);
  });
});

describe("AzureKmsClient.decrypt", () => {
  test("should open a blob with the version that wrapped it, not the current one", async () => {
    // Setup
    const h = await setup();
    const dataKey = randomBytes(32);
    const oldVersion = h.vault.currentVersion;
    const blob = h.vault.wrapOutside(dataKey);
    h.vault.rotate();
    h.vault.rotate();

    // Action
    const { data } = await h.client.decrypt(blob);

    // Assert
    expect(data.equals(dataKey)).toBe(true);
    expect(h.vault.requests.map(({ method, url, body }) => ({ method, url, body }))).toEqual([
      {
        method: "post",
        url: `${KEY_URL}/${oldVersion}/unwrapkey`,
        body: { alg: "RSA-OAEP-256", value: AzureWrappedKey.fromBytes(blob).ciphertext.toString("base64url") }
      }
    ]);
  });

  test("should send the unwrap with the bearer token, the API version, a timeout and its own retry rule", async () => {
    // Setup
    const h = await setup();
    const blob = h.vault.wrapOutside(randomBytes(32));

    // Action
    await h.client.decrypt(blob);

    // Assert
    const [{ config }] = h.vault.requests;
    expect(config.headers).toEqual({ Authorization: `Bearer ${h.entra.issued[0]}` });
    expect(config.params).toEqual({ "api-version": "7.4" });
    expect(config.timeout).toBe(USE_TIMEOUT_MS);
    expect(config.signal).toBeInstanceOf(AbortSignal);
    expect(retryOf(config).retries).toBe(1);
    expect(h.entra.requests[0].config.timeout).toBe(USE_TIMEOUT_MS);
  });

  test("should read a value the vault sends as padded base64", async () => {
    // Setup
    const h = await setup();
    const dataKey = Buffer.from([0xfb, 0xff, 0xfe, 0xfd]);
    const blob = h.vault.wrapOutside(dataKey);
    h.vault.intercept("unwrapkey", () => ({ data: { value: dataKey.toString("base64") } }));

    // Action
    const { data } = await h.client.decrypt(blob);

    // Assert
    expect(dataKey.toString("base64")).toBe("+//+/Q==");
    expect(data.equals(dataKey)).toBe(true);
  });

  test("should sign in once for many calls", async () => {
    // Setup
    const h = await setup();
    const blob = h.vault.wrapOutside(randomBytes(32));

    // Action
    await h.client.decrypt(blob);
    await (await h.connect()).decrypt(blob);
    await (await h.connect()).decrypt(blob);

    // Assert
    expect(h.entra.requests).toHaveLength(1);
    expect(h.vault.requests).toHaveLength(3);
  });

  test("should sign in once for calls made at the same time", async () => {
    // Setup
    const h = await setup();
    const blob = h.vault.wrapOutside(randomBytes(32));

    // Action
    await Promise.all([h.client.decrypt(blob), h.client.decrypt(blob), h.client.decrypt(blob)]);

    // Assert
    expect(h.entra.requests).toHaveLength(1);
    expect(h.vault.requests).toHaveLength(3);
  });

  test("should sign in for every call when the token is too short-lived to keep", async () => {
    // Setup
    const h = await setup({ expiresIn: 600 });
    const blob = h.vault.wrapOutside(randomBytes(32));

    // Action
    await h.client.decrypt(blob);
    await h.client.decrypt(blob);

    // Assert
    expect(h.entra.requests).toHaveLength(2);
  });

  test("should take the lifetime of a token given as text", async () => {
    // Setup
    const h = await setup({ expiresIn: "3599" });
    const blob = h.vault.wrapOutside(randomBytes(32));

    // Action
    await h.client.decrypt(blob);
    await h.client.decrypt(blob);

    // Assert
    expect(h.entra.requests).toHaveLength(1);
  });

  test.each([
    ["nothing", Buffer.alloc(0)],
    ["a header with no ciphertext", Buffer.from("0120", "hex")],
    ["another format byte", Buffer.concat([Buffer.from([0x02, 0x04]), Buffer.from("abcd"), Buffer.alloc(256, 1)])],
    ["a version that is a path", Buffer.concat([Buffer.from([0x01, 0x04]), Buffer.from("a/b1"), Buffer.alloc(256, 1)])],
    [
      "an AWS KMS ciphertext",
      Buffer.from("0102020078a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90", "hex")
    ],
    ["32 raw bytes", Buffer.alloc(32, 9)]
  ])("should refuse a blob that is %s without calling out", async (_name, blob) => {
    // Setup
    const h = await setup();

    // Action
    const error = await failureOf(h, () => h.client.decrypt(blob), { warnings: 0 });

    // Assert
    expect(error.constructor).toBe(RuleViolationError);
    expect(error.message).toBe("This project key was not wrapped by Azure Key Vault, or its stored value is damaged.");
    expect(tokenEndpoint).not.toHaveBeenCalled();
    expect(h.vault.requests).toHaveLength(0);
  });

  test("should tell a reader when the version that wrapped the blob is gone from the vault", async () => {
    // Setup
    const h = await setup();
    const oldVersion = h.vault.currentVersion;
    const blob = h.vault.wrapOutside(randomBytes(32));
    h.vault.rotate();
    h.vault.deleteVersion(oldVersion);

    // Action
    const error = await failureOf(h, () => h.client.decrypt(blob));

    // Assert
    expectKind(error, "reader", "refused");
    expectSafeForReader(h, error);
    expectSays(error, [
      "Azure Key Vault could not unwrap this project's encryption key: the key, or the version of it that wrapped this project's key, was not found in the vault.",
      `(Azure error KeyNotFound, key version ${oldVersion}, request ID ${h.vault.lastRequestId})`
    ]);
  });

  test("should tell a reader which version is disabled when it is the one that wrapped the blob", async () => {
    // Setup
    const h = await setup();
    const oldVersion = h.vault.currentVersion;
    const blob = h.vault.wrapOutside(randomBytes(32));
    h.vault.rotate();
    h.vault.disableVersion(oldVersion);

    // Action
    const error = await failureOf(h, () => h.client.decrypt(blob));

    // Assert
    expectKind(error, "reader", "refused");
    expectSafeForReader(h, error);
    expect(error.message).toBe(
      `Azure Key Vault could not unwrap this project's encryption key: the key version is disabled. An organization admin must check ${kmsNamedToReader} (Azure error Forbidden / KeyDisabled, key version ${oldVersion}, request ID ${h.vault.lastRequestId})`
    );
    expect(h.vault.said).toEqual(["Operation unwrapKey is not allowed on a disabled key."]);
  });

  test.each<[string, (vault: InMemoryAzureVault) => void]>([
    ["is disabled", (vault) => vault.disableVersion()],
    ["has expired", (vault) => vault.expireCurrentVersion(EXPIRED_AT)],
    ["is not active yet", (vault) => vault.activateCurrentVersionOn(new Date("2031-01-01T00:00:00Z"))]
  ])("should open what an older version wrapped while the current version %s", async (_name, arrange) => {
    // Setup
    const h = await setup();
    const dataKey = randomBytes(32);
    const blob = h.vault.wrapOutside(dataKey);
    h.vault.rotate();
    arrange(h.vault);

    // Action
    const { data } = await h.client.decrypt(blob);

    // Assert
    expect(data.equals(dataKey)).toBe(true);
  });

  test("should tell a reader when the blob was wrapped by another key", async () => {
    // Setup
    const h = await setup();
    const stored = AzureWrappedKey.fromBytes(h.vault.wrapOutside(randomBytes(32)));
    const foreign = AzureWrappedKey.create({ keyVersion: stored.keyVersion, ciphertext: randomBytes(256) }).toBytes();

    // Action
    const error = await failureOf(h, () => h.client.decrypt(foreign));

    // Assert
    expectKind(error, "reader", "refused");
    expectSafeForReader(h, error);
    expect(error.message).toBe(
      `Azure Key Vault could not unwrap this project's encryption key: Azure Key Vault rejected the request. An organization admin must check ${kmsNamedToReader} (Azure error BadParameter, key version ${stored.keyVersion}, request ID ${h.vault.lastRequestId})`
    );
    expect(h.vault.said).toEqual(["The parameter is incorrect."]);
  });

  test.each<[string, unknown]>([
    ["no value", { kid: `${KEY_URL}/0698c2156c1a4e1da5b6bab6f6422fd6` }],
    ["an empty value", { value: "" }],
    ["a value that decodes to nothing", { value: "=" }],
    ["a value that is not text", { value: { data: "AAAA" } }],
    ["an HTML page", "<html><body>OK</body></html>"],
    ["no body", undefined]
  ])("should tell a reader when the unwrap is answered with %s", async (_name, answer) => {
    // Setup
    const h = await setup();
    const blob = h.vault.wrapOutside(randomBytes(32));
    h.vault.fail("unwrapkey", { answer });

    // Action
    const error = await failureOf(h, () => h.client.decrypt(blob));

    // Assert
    expectKind(error, "reader", "unavailable");
    expectSays(error, [
      "Azure Key Vault could not unwrap this project's encryption key: Azure Key Vault returned a response Infisical did not expect.",
      `(key version ${h.vault.currentVersion})`
    ]);
  });

  test("should drop a token the vault rejects, without trying again in the same call", async () => {
    // Setup
    const h = await setup();
    const dataKey = randomBytes(32);
    const blob = h.vault.wrapOutside(dataKey);
    await h.client.decrypt(blob);
    h.entra.revoke(h.entra.issued[0]);
    h.vault.requests.length = 0;

    // Action
    const error = await failureOf(h, () => h.client.decrypt(blob));
    const signInsAfterTheRefusal = h.entra.requests.length;
    const requestsOfTheRefusedCall = h.vault.requests.length;
    const { data } = await h.client.decrypt(blob);

    // Assert
    expectKind(error, "reader", "refused");
    expectSays(error, ["Azure Key Vault rejected Infisical's access token", "Azure error Unauthorized"]);
    expect(signInsAfterTheRefusal).toBe(1);
    expect(requestsOfTheRefusedCall).toBe(1);
    expect(h.entra.requests).toHaveLength(2);
    expect(h.vault.requests[1].config.headers).toEqual({ Authorization: `Bearer ${h.entra.issued[1]}` });
    expect(data.equals(dataKey)).toBe(true);
  });

  test("should keep its token when the vault refuses for a reason other than the token", async () => {
    // Setup
    const h = await setup();
    const blob = h.vault.wrapOutside(randomBytes(32));
    h.vault.fail("unwrapkey", { status: 403, body: vaultErrorBody("Forbidden", "Not permitted.", "ForbiddenByRbac") });
    await failureOf(h, () => h.client.decrypt(blob));
    h.vault.recover("unwrapkey");

    // Action
    await h.client.decrypt(blob);

    // Assert
    expect(h.entra.requests).toHaveLength(1);
  });

  test("should answer with a refused sign-in it holds, without asking Entra or logging again", async () => {
    // Setup
    const h = await setup();
    const blob = h.vault.wrapOutside(randomBytes(32));
    h.entra.fail(ENTRA_FAILURES[0].failure);
    const first = await failureOf(h, () => h.client.decrypt(blob));

    // Action
    const second = await failureOf(h, () => h.client.decrypt(blob), { warnings: 0 });

    // Assert
    expect(second.message).toBe(first.message);
    expect(second.constructor).toBe(StateConflictError);
    expect(h.entra.requests).toHaveLength(1);
    expect(h.vault.requests).toHaveLength(0);
  });

  test("should sign in again right after Entra was unavailable", async () => {
    // Setup
    const h = await setup();
    const dataKey = randomBytes(32);
    const blob = h.vault.wrapOutside(dataKey);
    h.entra.fail({ status: 503, body: "" });
    await failureOf(h, () => h.client.decrypt(blob));
    h.entra.recover();

    // Action
    const { data } = await h.client.decrypt(blob);

    // Assert
    expect(data.equals(dataKey)).toBe(true);
    expect(h.entra.requests).toHaveLength(2);
  });

  test("should name no external KMS ID to a reader when it was given none", async () => {
    // Setup
    const h = await setup();
    const blob = h.vault.wrapOutside(randomBytes(32));
    const unnamed = await AzureKmsClient.create({ inputs: azureInputs(), tokenCache: h.tokenCache, vault: h.vault });
    h.vault.fail("unwrapkey", { status: 404, body: vaultErrorBody("KeyNotFound", "Not found.") });

    // Action
    const error = await failureOf(h, () => unnamed.decrypt(blob));

    // Assert
    expectSays(error, [
      "An organization admin must check this project's external KMS under Organization Settings > Encryption."
    ]);
    expect(error.message).not.toContain("with ID");
  });

  test("should log a failure with the facts an operator needs and no credential", async () => {
    // Setup
    const h = await setup();
    const blob = h.vault.wrapOutside(randomBytes(32));
    h.vault.fail("unwrapkey", {
      status: 403,
      body: vaultErrorBody("Forbidden", "Caller is not authorized.\r\nCaller: appid", "ForbiddenByRbac")
    });

    // Action
    await failureOf(h, () => h.client.decrypt(blob));

    // Assert
    expect(logger.warn.mock.calls).toEqual([
      [
        {
          operation: "unwrap",
          reason: "vault-permission",
          kmsId: KMS_ID,
          vaultHost: VAULT_HOST,
          keyName: KEY_NAME,
          keyVersion: h.vault.currentVersion,
          status: 403,
          azureCode: "Forbidden",
          azureInnerCode: "ForbiddenByRbac",
          azureRequestId: h.vault.lastRequestId,
          azureCorrelationId: undefined,
          azureMessage: "Caller is not authorized."
        },
        "Azure Key Vault KMS call failed [operation=unwrap] [reason=vault-permission]"
      ]
    ]);
  });

  test("should keep credentials Azure repeats out of the error, its cause and the log", async () => {
    // Setup
    const h = await setup();
    const blob = h.vault.wrapOutside(randomBytes(32));
    h.vault.intercept("unwrapkey", (request) => {
      const { Authorization: bearer } = request.config.headers as { Authorization: string };
      throw httpFailure(
        { url: request.url, method: "post" },
        403,
        vaultErrorBody(
          bearer.slice("Bearer ".length),
          `The token ${bearer} and secret ${CLIENT_SECRET} are refused.`,
          CLIENT_SECRET
        ),
        { "x-ms-request-id": bearer.slice("Bearer ".length) }
      );
    });

    // Action
    const error = await failureOf(h, () => h.client.decrypt(blob));

    // Assert
    expectKind(error, "reader", "refused");
    expect(error.message).toBe(
      `Azure Key Vault could not unwrap this project's encryption key: Azure Key Vault refused the request. An organization admin must check ${kmsNamedToReader} (key version ${h.vault.currentVersion})`
    );
  });

  test.each(ENTRA_FAILURES)("should tell a reader when signing in fails with $name", async (c) => {
    // Setup
    const h = await setup();
    const blob = h.vault.wrapOutside(randomBytes(32));
    h.entra.fail(c.failure);

    // Action
    const error = await failureOf(h, () => h.client.decrypt(blob));

    // Assert
    expectKind(error, "reader", c.outcome);
    expectSafeForReader(h, error);
    expectSays(error, [
      "Azure Key Vault could not unwrap this project's encryption key: ",
      kmsNamedToReader,
      ...c.readerSays
    ]);
    expect(h.vault.requests).toHaveLength(0);
  });

  test.each(VAULT_FAILURES)("should tell a reader when the unwrap fails with $name", async (c) => {
    // Setup
    const h = await setup();
    const blob = h.vault.wrapOutside(randomBytes(32));
    h.vault.fail("unwrapkey", c.failure);

    // Action
    const error = await failureOf(h, () => h.client.decrypt(blob));

    // Assert
    expectKind(error, "reader", c.reader);
    expectSafeForReader(h, error);
    expectSays(error, [
      "Azure Key Vault could not unwrap this project's encryption key: ",
      c.namesKmsToReader === false ? undefined : kmsNamedToReader,
      ...c.readerSays,
      ...readerFactsOf(h, c, h.vault.currentVersion)
    ]);
    expect(h.vault.operations()).toEqual(["unwrapkey"]);
  });

  test("should give up after 6 seconds and abort the request when the vault never answers", async () => {
    // Setup
    const h = await setup();
    const blob = h.vault.wrapOutside(randomBytes(32));
    h.vault.intercept("unwrapkey", () => new Promise(() => {}));
    vi.useFakeTimers();
    let settled = false;

    // Action
    const failing = failureOf(h, () => h.client.decrypt(blob)).finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(USE_DEADLINE_MS - 1);
    const settledEarly = settled;
    const abortedEarly = h.vault.requests[0].config.signal?.aborted;
    await vi.advanceTimersByTimeAsync(1);
    const error = await failing;

    // Assert
    expect(settledEarly).toBe(false);
    expect(abortedEarly).toBe(false);
    expect(error.constructor).toBe(DependencyTimeoutError);
    expectSafeForReader(h, error);
    expectSays(error, [
      "Azure Key Vault could not unwrap this project's encryption key: Azure did not answer in time. Try again shortly.",
      kmsNamedToReader
    ]);
    expect(h.vault.requests[0].config.signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("should give up after 6 seconds and abort the sign-in when Entra never answers", async () => {
    // Setup
    const h = await setup();
    const blob = h.vault.wrapOutside(randomBytes(32));
    h.entra.neverAnswer();
    vi.useFakeTimers();
    let settled = false;

    // Action
    const failing = failureOf(h, () => h.client.decrypt(blob)).finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(USE_DEADLINE_MS - 1);
    const settledEarly = settled;
    await vi.advanceTimersByTimeAsync(1);
    const error = await failing;

    // Assert
    expect(settledEarly).toBe(false);
    expect(error.constructor).toBe(DependencyTimeoutError);
    expect(h.entra.requests[0].config.signal).toHaveProperty("aborted", true);
    expect(h.vault.requests).toHaveLength(0);
  });

  test("should raise nothing unhandled, and log nothing more, when the abandoned request fails later", async () => {
    // Setup
    const h = await setup();
    const blob = h.vault.wrapOutside(randomBytes(32));
    const abandoned = deferred<TAzureVaultAnswer>();
    h.vault.intercept("unwrapkey", () => abandoned.promise);
    unhandledRejection.mockClear();
    process.on("unhandledRejection", unhandledRejection);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    // Action
    const failing = failureOf(h, () => h.client.decrypt(blob));
    await vi.advanceTimersByTimeAsync(USE_DEADLINE_MS);
    const error = await failing;
    abandoned.reject(
      networkFailure({ url: h.vault.requests[0].url, method: "post", token: h.entra.issued[0] }, "ERR_CANCELED")
    );
    await new Promise((resolve) => {
      setImmediate(resolve);
    });

    // Assert
    expect(error.constructor).toBe(DependencyTimeoutError);
    expect(unhandledRejection).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  test("should leave no timer running after a call that succeeds", async () => {
    // Setup
    const h = await setup();
    const blob = h.vault.wrapOutside(randomBytes(32));
    vi.useFakeTimers();

    // Action
    await h.client.decrypt(blob);

    // Assert
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("AzureKmsClient.validateConnection", () => {
  test("should accept a key it can read, wrap with and unwrap with", async () => {
    // Setup
    const h = await setup();

    // Action
    const valid = await h.client.validateConnection();

    // Assert
    expect(valid).toBe(true);
    expect(h.vault.requests.map(({ method, url }) => ({ method, url }))).toEqual([
      { method: "get", url: KEY_URL },
      { method: "post", url: `${KEY_URL}/wrapkey` },
      { method: "post", url: `${KEY_URL}/${h.vault.currentVersion}/unwrapkey` }
    ]);
  });

  test("should wrap 32 random bytes and unwrap the ciphertext it got back", async () => {
    // Setup
    const h = await setup();

    // Action
    await h.client.validateConnection();

    // Assert
    const [, wrap, unwrap] = h.vault.requests;
    const { value: probe } = wrap.body as { alg: string; value: string };
    expect(wrap.body).toEqual({ alg: "RSA-OAEP-256", value: probe });
    expect(Buffer.from(probe, "base64url")).toHaveLength(32);
    expect(unwrap.body).toEqual({
      alg: "RSA-OAEP-256",
      value: expect.stringMatching(BASE64URL_WITHOUT_PADDING) as string
    });
  });

  test("should send every request with the bearer token, the API version and the longer timeout", async () => {
    // Setup
    const h = await setup();

    // Action
    await h.client.validateConnection();

    // Assert
    expect(h.entra.requests[0].config.timeout).toBe(VALIDATE_TIMEOUT_MS);
    expect(h.vault.requests).toHaveLength(3);
    h.vault.requests.forEach(({ config }) => {
      expect(config.headers).toEqual({ Authorization: `Bearer ${h.entra.issued[0]}` });
      expect(config.params).toEqual({ "api-version": "7.4" });
      expect(config.timeout).toBe(VALIDATE_TIMEOUT_MS);
      expect(config.signal).toBeInstanceOf(AbortSignal);
      expect(retryOf(config).retries).toBe(1);
    });
  });

  test("should sign in again even when it holds a token, and leave the new token for later calls", async () => {
    // Setup
    const h = await setup();
    const { encryptedBlob } = await h.client.encrypt(randomBytes(32));
    h.vault.requests.length = 0;

    // Action
    await h.client.validateConnection();
    await h.client.decrypt(encryptedBlob);

    // Assert
    expect(h.entra.requests).toHaveLength(2);
    h.vault.requests.forEach(({ config }) =>
      expect(config.headers).toEqual({ Authorization: `Bearer ${h.entra.issued[1]}` })
    );
  });

  test("should ask Entra again while a refused sign-in is held", async () => {
    // Setup
    const h = await setup();
    h.entra.fail(ENTRA_FAILURES[1].failure);
    await failureOf(h, () => h.client.encrypt(randomBytes(32)));
    h.entra.recover();

    // Action
    const valid = await h.client.validateConnection();

    // Assert
    expect(valid).toBe(true);
    expect(h.entra.requests).toHaveLength(2);
  });

  test("should refuse a key the vault does not have, naming the key and the vault", async () => {
    // Setup
    const h = await setup();
    const client = await h.connect({ ...azureInputs(), keyName: "missing-key" });

    // Action
    const error = await failureOf(h, () => client.validateConnection());

    // Assert
    expect(error.constructor).toBe(RuleViolationError);
    expect(error.message).toBe(
      `Azure Key Vault '${VAULT_HOST}' has no key 'missing-key'. Check the key name, and that the key was not deleted. ${AZURE_SAID}${keyNotFoundMessage("missing-key")}"`
    );
    expect(h.vault.operations()).toEqual(["getkey"]);
  });

  test.each([
    ["by RBAC", "ForbiddenByRbac"],
    ["by an access policy", "AccessDenied"],
    ["without a reason", undefined]
  ])(
    "should accept an app that may wrap and unwrap but is refused %s when reading the key",
    async (_name, innerCode) => {
      // Setup
      const h = await setup();
      h.vault.fail("getkey", {
        status: 403,
        body: vaultErrorBody("Forbidden", "Caller is not authorized.", innerCode)
      });

      // Action
      const valid = await h.client.validateConnection();

      // Assert
      expect(valid).toBe(true);
      expect(h.vault.operations()).toEqual(["getkey", "wrapkey", "unwrapkey"]);
      expect(logger.warn).not.toHaveBeenCalled();
    }
  );

  test.each([
    ["the firewall", "ForbiddenByFirewall", `The firewall of Azure Key Vault '${VAULT_HOST}' blocked Infisical.`],
    [
      "disabled public access",
      "ForbiddenByConnection",
      `Public network access is disabled on Azure Key Vault '${VAULT_HOST}'.`
    ]
  ])("should refuse a vault whose key cannot be read because of %s", async (_name, innerCode, sentence) => {
    // Setup
    const h = await setup();
    h.vault.fail("getkey", { status: 403, body: vaultErrorBody("Forbidden", "Not authorized.", innerCode) });

    // Action
    const error = await failureOf(h, () => h.client.validateConnection());

    // Assert
    expect(error.constructor).toBe(RuleViolationError);
    expectSays(error, [sentence]);
    expect(h.vault.operations()).toEqual(["getkey"]);
  });

  test.each<[string, TAzureKeyBundlePatch, string]>([
    [
      "an elliptic curve key",
      { key: { kty: "EC" } },
      `Key '${KEY_NAME}' in Azure Key Vault '${VAULT_HOST}' is not an RSA key. Use an RSA or RSA-HSM key of 2048 bits or more.`
    ],
    [
      "a symmetric key",
      { key: { kty: "oct-HSM" } },
      `Key '${KEY_NAME}' in Azure Key Vault '${VAULT_HOST}' is not an RSA key. Use an RSA or RSA-HSM key of 2048 bits or more.`
    ],
    [
      "a key that belongs to a certificate",
      { managed: true },
      `Key '${KEY_NAME}' in Azure Key Vault '${VAULT_HOST}' belongs to a certificate, which replaces it on renewal. Create a key for Infisical instead.`
    ],
    [
      "a disabled key",
      { attributes: { enabled: false } },
      `The current version of key '${KEY_NAME}' in Azure Key Vault '${VAULT_HOST}' is disabled. Enable it, or create a new version.`
    ],
    [
      "a key that may not unwrap",
      { key: { key_ops: ["encrypt", "decrypt", "wrapKey"] } },
      `Key '${KEY_NAME}' in Azure Key Vault '${VAULT_HOST}' does not permit the wrapKey and unwrapKey operations. Add both to the key's permitted operations.`
    ],
    [
      "a key that may not wrap",
      { key: { key_ops: ["unwrapKey"] } },
      `Key '${KEY_NAME}' in Azure Key Vault '${VAULT_HOST}' does not permit the wrapKey and unwrapKey operations. Add both to the key's permitted operations.`
    ],
    [
      "a key with no permitted operations",
      { key: { key_ops: [] } },
      `Key '${KEY_NAME}' in Azure Key Vault '${VAULT_HOST}' does not permit the wrapKey and unwrapKey operations. Add both to the key's permitted operations.`
    ]
  ])("should refuse %s before wrapping anything", async (_name, patch, message) => {
    // Setup
    const h = await setup();
    h.vault.describeKeyAs(patch);

    // Action
    const error = await failureOf(h, () => h.client.validateConnection());

    // Assert
    expect(error.constructor).toBe(RuleViolationError);
    expect(error.message).toBe(message);
    expect(h.vault.operations()).toEqual(["getkey"]);
  });

  test.each<[string, TAzureKeyBundlePatch]>([
    ["no listed operations", { key: { key_ops: undefined } }],
    ["an HSM-backed RSA key", { key: { kty: "RSA-HSM" } }],
    ["no key type", { key: { kty: undefined } }],
    ["managed set to false", { managed: false }],
    ["an expiry in the future", { attributes: { exp: Math.floor(Date.now() / 1000) + 86_400 } }],
    ["an expiry that is not a number", { attributes: { exp: "never" } }]
  ])("should accept a key with %s", async (_name, patch) => {
    // Setup
    const h = await setup();
    h.vault.describeKeyAs(patch);

    // Action
    const valid = await h.client.validateConnection();

    // Assert
    expect(valid).toBe(true);
    expect(h.vault.operations()).toEqual(["getkey", "wrapkey", "unwrapkey"]);
  });

  test("should let the round trip decide when the key cannot be read as a key", async () => {
    // Setup
    const h = await setup();
    h.vault.fail("getkey", { answer: "<html><body>OK</body></html>" });

    // Action
    const valid = await h.client.validateConnection();

    // Assert
    expect(valid).toBe(true);
  });

  test.each(UNUSABLE_KEYS)("should refuse $name, by the key as read or by the wrap the vault refuses", async (c) => {
    // Setup
    const h = await setup();
    c.arrange(h.vault);

    // Action
    const error = await failureOf(h, () => h.client.validateConnection());

    // Assert
    expect(error.constructor).toBe(RuleViolationError);
    expect(error.message).toBe(c.shownByTheKey ? c.adminSays : `${c.adminSays} ${AZURE_SAID}${c.azureSaid}"`);
    expect(h.vault.operations()).toEqual(c.shownByTheKey ? ["getkey"] : ["getkey", "wrapkey"]);
  });

  test.each(UNUSABLE_KEYS)(
    "should refuse $name by what the vault answers the wrap when the app may not read the key",
    async (c) => {
      // Setup
      const h = await setup();
      c.arrange(h.vault);
      h.vault.fail("getkey", {
        status: 403,
        body: vaultErrorBody("Forbidden", "Caller is not authorized to perform action on resource.", "ForbiddenByRbac")
      });

      // Action
      const error = await failureOf(h, () => h.client.validateConnection());

      // Assert
      expect(error.constructor).toBe(RuleViolationError);
      expect(error.message).toBe(`${c.adminSaysUnread ?? c.adminSays} ${AZURE_SAID}${c.azureSaid}"`);
      expect(h.vault.operations()).toEqual(["getkey", "wrapkey"]);
    }
  );

  test("should take the day a version expired from the key, whatever this server's clock says", async () => {
    // Setup
    const h = await setup();
    h.vault.expireCurrentVersion(new Date("2099-12-31T23:59:59Z"));

    // Action
    const error = await failureOf(h, () => h.client.validateConnection());

    // Assert
    expect(error.constructor).toBe(RuleViolationError);
    expectSays(error, [
      `The current version of key '${KEY_NAME}' in Azure Key Vault '${VAULT_HOST}' expired on 2099-12-31,`
    ]);
  });

  test("should accept a key whose expiry has passed by this server's clock when the vault still wraps with it", async () => {
    // Setup
    const h = await setup();
    h.vault.describeKeyAs({ attributes: { exp: Math.floor(Date.now() / 1000) - 60 } });

    // Action
    const valid = await h.client.validateConnection();

    // Assert
    expect(valid).toBe(true);
    expect(h.vault.operations()).toEqual(["getkey", "wrapkey", "unwrapkey"]);
  });

  test.each([
    [
      "by RBAC",
      "ForbiddenByRbac",
      `Azure app '${CLIENT_ID}' is not allowed to wrap with key '${KEY_NAME}' in Azure Key Vault '${VAULT_HOST}'.`
    ],
    [
      "by an access policy",
      "AccessDenied",
      `Azure app '${CLIENT_ID}' is not allowed to wrap with key '${KEY_NAME}' in Azure Key Vault '${VAULT_HOST}'.`
    ],
    ["by the firewall", "ForbiddenByFirewall", `The firewall of Azure Key Vault '${VAULT_HOST}' blocked Infisical.`],
    [
      "because public access is disabled",
      "ForbiddenByConnection",
      `Public network access is disabled on Azure Key Vault '${VAULT_HOST}'.`
    ],
    ["without a reason", undefined, `Azure Key Vault '${VAULT_HOST}' refused to wrap with key '${KEY_NAME}'.`]
  ])(
    "should not call a wrap refused %s an expiry, though the key as read has expired",
    async (_name, innerCode, sentence) => {
      // Setup
      const h = await setup();
      h.vault.expireCurrentVersion(EXPIRED_AT);
      h.vault.fail("wrapkey", {
        status: 403,
        body: vaultErrorBody("Forbidden", "Caller is not authorized to perform action on resource.", innerCode)
      });

      // Action
      const error = await failureOf(h, () => h.client.validateConnection());

      // Assert
      expect(error.constructor).toBe(RuleViolationError);
      expect(error.message.startsWith(sentence)).toBe(true);
      expect(error.message).not.toContain("expired on");
      expect(error.message).not.toContain("Create a new version");
      expect(h.vault.operations()).toEqual(["getkey", "wrapkey"]);
    }
  );

  test("should refuse a key that wraps but may not unwrap", async () => {
    // Setup
    const h = await setup();
    h.vault.fail("unwrapkey", {
      status: 403,
      body: vaultErrorBody("Forbidden", "Caller is not authorized to perform action on resource.", "ForbiddenByRbac")
    });

    // Action
    const error = await failureOf(h, () => h.client.validateConnection());

    // Assert
    expect(error.constructor).toBe(RuleViolationError);
    expectSays(error, [
      `Azure app '${CLIENT_ID}' is not allowed to unwrap with version '${h.vault.currentVersion}' of key '${KEY_NAME}' in Azure Key Vault '${VAULT_HOST}'.`
    ]);
    expect(h.vault.operations()).toEqual(["getkey", "wrapkey", "unwrapkey"]);
  });

  test("should refuse a vault that unwraps its own ciphertext to other bytes", async () => {
    // Setup
    const h = await setup();
    h.vault.intercept("unwrapkey", () => ({ data: { value: randomBytes(32).toString("base64url") } }));

    // Action
    const error = await failureOf(h, () => h.client.validateConnection());

    // Assert
    expect(error.constructor).toBe(ExternalSystemError);
    expect(error.message).toBe(`Azure Key Vault '${VAULT_HOST}' returned a response Infisical did not expect.`);
  });

  test("should not keep a token the vault rejected while reading the key", async () => {
    // Setup
    const h = await setup();
    h.vault.fail("getkey", { status: 401, body: vaultErrorBody("Unauthorized", "AKV10022: Invalid audience.") });
    const error = await failureOf(h, () => h.client.validateConnection());
    h.vault.recover("getkey");

    // Action
    await h.client.encrypt(randomBytes(32));

    // Assert
    expect(error.constructor).toBe(RuleViolationError);
    expectSays(error, [`Azure Key Vault '${VAULT_HOST}' rejected the access token of Azure app '${CLIENT_ID}'.`]);
    expect(h.entra.requests).toHaveLength(2);
  });

  test.each([
    [
      "is unavailable",
      { status: 503, body: "" } as TAzureFailure,
      ExternalSystemError,
      "is unavailable. Try again later."
    ],
    ["throttles", { status: 429, body: "" } as TAzureFailure, ExternalSystemError, "is throttling requests."],
    ["times out", { network: "ECONNABORTED" } as TAzureFailure, DependencyTimeoutError, "did not answer in time"]
  ])("should not go on to wrap when reading the key %s", async (_name, failure, kind, sentence) => {
    // Setup
    const h = await setup();
    h.vault.fail("getkey", failure);

    // Action
    const error = await failureOf(h, () => h.client.validateConnection());

    // Assert
    expect(error.constructor).toBe(kind);
    expectSays(error, [sentence]);
    expect(h.vault.operations()).toEqual(["getkey"]);
  });

  test.each(ENTRA_FAILURES)("should tell the admin when signing in fails with $name", async (c) => {
    // Setup
    const h = await setup();
    h.entra.fail(c.failure);

    // Action
    const error = await failureOf(h, () => h.client.validateConnection());

    // Assert
    expectKind(error, "admin", c.outcome);
    expectSays(error, c.adminSays);
    expect(error.message).not.toContain("Trace ID");
    expect(error.message).not.toContain(PROJECT_KEY_SENTENCE);
    expect(h.vault.requests).toHaveLength(0);
  });

  test.each(VAULT_FAILURES)("should tell the admin when the wrap fails with $name", async (c) => {
    // Setup
    const h = await setup();
    h.vault.fail("wrapkey", c.failure);

    // Action
    const error = await failureOf(h, () => h.client.validateConnection());

    // Assert
    expectKind(error, "admin", c.admin);
    expectSays(error, [VAULT_HOST, ...adminSaysOf(c)]);
    expect(error.message).not.toContain("\n");
    expect(h.vault.operations()).toEqual(["getkey", "wrapkey"]);
  });

  test("should give up after 20 seconds and abort the request when the vault never answers", async () => {
    // Setup
    const h = await setup();
    h.vault.intercept("getkey", () => new Promise(() => {}));
    vi.useFakeTimers();
    let settled = false;

    // Action
    const failing = failureOf(h, () => h.client.validateConnection()).finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(VALIDATE_DEADLINE_MS - 1);
    const settledEarly = settled;
    await vi.advanceTimersByTimeAsync(1);
    const error = await failing;

    // Assert
    expect(settledEarly).toBe(false);
    expect(error.constructor).toBe(DependencyTimeoutError);
    expect(error.message).toBe(
      `Azure did not answer in time for key '${KEY_NAME}' in vault '${VAULT_HOST}'. Try again.`
    );
    expect(h.vault.requests[0].config.signal?.aborted).toBe(true);
    expect(h.vault.operations()).toEqual(["getkey"]);
  });

  test("should count the whole check against the 20 seconds, not each request", async () => {
    // Setup
    const h = await setup();
    const slow = (ms: number) => (_request: TAzureVaultRequest, answer: () => TAzureVaultAnswer) =>
      new Promise<TAzureVaultAnswer>((resolve) => {
        setTimeout(() => resolve(answer()), ms);
      });
    h.vault.intercept("getkey", slow(9_000));
    h.vault.intercept("wrapkey", slow(9_000));
    h.vault.intercept("unwrapkey", slow(9_000));
    vi.useFakeTimers();

    // Action
    const failing = failureOf(h, () => h.client.validateConnection());
    await vi.advanceTimersByTimeAsync(VALIDATE_DEADLINE_MS);
    const error = await failing;

    // Assert
    expect(error.constructor).toBe(DependencyTimeoutError);
    expect(h.vault.operations()).toEqual(["getkey", "wrapkey", "unwrapkey"]);
  });
});

describe("AzureKmsClient.validateUnwrap", () => {
  test("should prove the configuration with a fresh token and one unwrap of the blob it is given", async () => {
    // Setup
    const h = await setup();
    await h.client.encrypt(randomBytes(32));
    const oldVersion = h.vault.currentVersion;
    const blob = h.vault.wrapOutside(randomBytes(32));
    h.vault.rotate();
    h.vault.requests.length = 0;

    // Action
    const result = await h.client.validateUnwrap([blob]);

    // Assert
    expect(result).toBeUndefined();
    expect(h.entra.requests).toHaveLength(2);
    expect(h.vault.requests.map(({ method, url, body }) => ({ method, url, body }))).toEqual([
      {
        method: "post",
        url: `${KEY_URL}/${oldVersion}/unwrapkey`,
        body: { alg: "RSA-OAEP-256", value: AzureWrappedKey.fromBytes(blob).ciphertext.toString("base64url") }
      }
    ]);
    expect(h.vault.requests[0].config.headers).toEqual({ Authorization: `Bearer ${h.entra.issued[1]}` });
    expect(h.vault.requests[0].config.timeout).toBe(VALIDATE_TIMEOUT_MS);
    expect(h.entra.requests[1].config.timeout).toBe(VALIDATE_TIMEOUT_MS);
  });

  test.each<[string, (vault: InMemoryAzureVault) => void, string]>([
    ["has expired", (vault) => vault.expireCurrentVersion(EXPIRED_AT), "expired on 2026-03-04"],
    [
      "is not active yet",
      (vault) => vault.activateCurrentVersionOn(new Date("2031-01-01T00:00:00Z")),
      "is not active yet"
    ]
  ])(
    "should accept a key whose current version %s, which still opens what it wrapped",
    async (_name, arrange, refusal) => {
      // Setup
      const h = await setup();
      const blob = h.vault.wrapOutside(randomBytes(32));
      arrange(h.vault);

      // Action
      await h.client.validateUnwrap([blob]);
      const refusedWrap = await failureOf(h, () => h.client.validateConnection());

      // Assert
      expectSays(refusedWrap, [refusal]);
    }
  );

  test("should refuse a project key whose version is disabled, naming that version", async () => {
    // Setup
    const h = await setup();
    const oldVersion = h.vault.currentVersion;
    const blob = h.vault.wrapOutside(randomBytes(32));
    h.vault.rotate();
    h.vault.disableVersion(oldVersion);

    // Action
    const error = await failureOf(h, () => h.client.validateUnwrap([blob]));

    // Assert
    expect(error.constructor).toBe(RuleViolationError);
    expect(error.message).toBe(
      `Version '${oldVersion}' of key '${KEY_NAME}' in Azure Key Vault '${VAULT_HOST}' is disabled. Enable that version. ${PROJECT_KEY_SENTENCE} ${RESTORE_KEY_SENTENCE} ${AZURE_SAID}Operation unwrapKey is not allowed on a disabled key."`
    );
    expect(h.vault.operations()).toEqual(["unwrapkey"]);
  });

  test("should refuse a vault that holds another key under the same name, saying a project key was being opened", async () => {
    // Setup
    const h = await setup();
    const stored = AzureWrappedKey.fromBytes(h.vault.wrapOutside(randomBytes(32)));
    const foreign = AzureWrappedKey.create({ keyVersion: stored.keyVersion, ciphertext: randomBytes(256) }).toBytes();

    // Action
    const error = await failureOf(h, () => h.client.validateUnwrap([foreign]));

    // Assert
    expect(error.constructor).toBe(RuleViolationError);
    expect(error.message).toBe(
      `Azure Key Vault '${VAULT_HOST}' could not unwrap with version '${stored.keyVersion}' of key '${KEY_NAME}': that version did not wrap this data, so the vault may hold a different key under this name. ${PROJECT_KEY_SENTENCE} ${RESTORE_KEY_SENTENCE} ${AZURE_SAID}The parameter is incorrect."`
    );
  });

  test("should refuse a vault that lacks the version that wrapped the project key", async () => {
    // Setup
    const h = await setup();
    const oldVersion = h.vault.currentVersion;
    const blob = h.vault.wrapOutside(randomBytes(32));
    h.vault.rotate();
    h.vault.deleteVersion(oldVersion);

    // Action
    const error = await failureOf(h, () => h.client.validateUnwrap([blob]));

    // Assert
    expect(error.constructor).toBe(RuleViolationError);
    expectSays(error, [
      `Azure Key Vault '${VAULT_HOST}' has no version '${oldVersion}' of key '${KEY_NAME}'.`,
      PROJECT_KEY_SENTENCE
    ]);
    expect(h.vault.operations()).toEqual(["unwrapkey"]);
  });

  test("should unwrap one blob per key version with one token, and refuse a vault that lacks one of them", async () => {
    // Setup
    const h = await setup();
    const oldVersion = h.vault.currentVersion;
    const oldBlobs = [h.vault.wrapOutside(randomBytes(32)), h.vault.wrapOutside(randomBytes(32))];
    h.vault.rotate();
    const newVersion = h.vault.currentVersion;
    const blobs = [...oldBlobs, h.vault.wrapOutside(randomBytes(32))];

    // Action
    await h.client.validateUnwrap(blobs);
    const requests = h.vault.requests.map(({ url }) => url);
    const signIns = h.entra.requests.length;
    h.vault.deleteVersion(newVersion);
    const error = await failureOf(h, () => h.client.validateUnwrap(blobs));

    // Assert
    expect(requests).toEqual([`${KEY_URL}/${oldVersion}/unwrapkey`, `${KEY_URL}/${newVersion}/unwrapkey`]);
    expect(signIns).toBe(1);
    expectSays(error, [`Azure Key Vault '${VAULT_HOST}' has no version '${newVersion}' of key '${KEY_NAME}'.`]);
  });

  test("should refuse a blob that is not an Azure blob without calling out", async () => {
    // Setup
    const h = await setup();

    // Action
    const error = await failureOf(h, () => h.client.validateUnwrap([Buffer.alloc(40, 3)]), { warnings: 0 });

    // Assert
    expect(error.constructor).toBe(RuleViolationError);
    expect(error.message).toBe("This project key was not wrapped by Azure Key Vault, or its stored value is damaged.");
    expect(tokenEndpoint).not.toHaveBeenCalled();
    expect(h.vault.requests).toHaveLength(0);
  });

  test.each(ENTRA_FAILURES)("should tell the admin when signing in fails with $name", async (c) => {
    // Setup
    const h = await setup();
    const blob = h.vault.wrapOutside(randomBytes(32));
    h.entra.fail(c.failure);

    // Action
    const error = await failureOf(h, () => h.client.validateUnwrap([blob]));

    // Assert
    expectKind(error, "admin", c.outcome);
    expectSays(error, c.adminSays);
    expect(error.message).not.toContain("Trace ID");
    expect(error.message).not.toContain(PROJECT_KEY_SENTENCE);
    expect(error.message).not.toContain(RESTORE_KEY_SENTENCE);
    expect(h.vault.requests).toHaveLength(0);
  });

  test.each(VAULT_FAILURES)("should tell the admin when the unwrap fails with $name", async (c) => {
    // Setup
    const h = await setup();
    const blob = h.vault.wrapOutside(randomBytes(32));
    h.vault.fail("unwrapkey", c.failure);

    // Action
    const error = await failureOf(h, () => h.client.validateUnwrap([blob]));

    // Assert
    expectKind(error, "admin", c.admin);
    expectSays(error, [
      VAULT_HOST,
      ...adminSaysOf(c, h.vault.currentVersion),
      `${PROJECT_KEY_SENTENCE} ${RESTORE_KEY_SENTENCE}`
    ]);
    expect(h.vault.operations()).toEqual(["unwrapkey"]);
  });

  test("should give up after 20 seconds when the vault never answers", async () => {
    // Setup
    const h = await setup();
    const blob = h.vault.wrapOutside(randomBytes(32));
    h.vault.intercept("unwrapkey", () => new Promise(() => {}));
    vi.useFakeTimers();
    let settled = false;

    // Action
    const failing = failureOf(h, () => h.client.validateUnwrap([blob])).finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(VALIDATE_DEADLINE_MS - 1);
    const settledEarly = settled;
    await vi.advanceTimersByTimeAsync(1);
    const error = await failing;

    // Assert
    expect(settledEarly).toBe(false);
    expect(error.constructor).toBe(DependencyTimeoutError);
    expect(error.message).toBe(
      `Azure did not answer in time for key '${KEY_NAME}' in vault '${VAULT_HOST}'. Try again.`
    );
    expect(h.vault.requests[0].config.signal?.aborted).toBe(true);
  });
});
