import { describe, expect, it } from "vitest";

import {
  AddExternalKmsSchema,
  ExternalKmsProvider,
  ExternalKmsUpdateInputSchema,
  type Kms
} from "@app/hooks/api/kms/types";

import {
  type AzureDraft,
  azureCredentialInputsOf,
  azureDraftErrorOf,
  azureDraftOf,
  azureInputsOf
} from "./kms-azure";
import type { KmsFormMode } from "./kms-forms";

const TENANT_ID = "7f1c2a40-5b6d-4e8f-9a01-2b3c4d5e6f70";
const CLIENT_ID = "0a9b8c7d-6e5f-4a3b-8c2d-1e0f9a8b7c6d";

const draft: AzureDraft = {
  name: "payments-azure-key-vault",
  description: "",
  tenantId: TENANT_ID,
  clientId: CLIENT_ID,
  clientSecret: "abc~secret-value",
  vaultBaseUrl: "https://acme-payments.vault.azure.net",
  keyName: "infisical-kms"
};

const fieldErrorsOf = (mode: KmsFormMode, value: AzureDraft) =>
  (azureDraftErrorOf(mode, value)?.issues ?? []).map((issue) => [issue.path.at(-1), issue.message]);

const kmsWith = (configuration: Record<string, unknown>): Kms => ({
  id: "c4d7e9f1-2b3a-4c5d-8e6f-7a8b9c0d1e24",
  name: "payments-azure-key-vault",
  description: "Wraps project keys",
  orgId: "org",
  externalKms: {
    id: "ext",
    status: "Active",
    statusDetails: "",
    provider: ExternalKmsProvider.Azure,
    configuration
  }
});

describe("azure KMS payloads", () => {
  it("builds the create configuration the API takes", () => {
    const inputs = azureInputsOf({
      ...draft,
      tenantId: ` ${TENANT_ID} `,
      vaultBaseUrl: " https://acme-payments.vault.azure.net ",
      keyName: " infisical-kms "
    });

    expect(inputs).toEqual({
      credential: {
        type: "client-secret",
        data: { tenantId: TENANT_ID, clientId: CLIENT_ID, clientSecret: "abc~secret-value" }
      },
      vaultBaseUrl: "https://acme-payments.vault.azure.net",
      keyName: "infisical-kms"
    });
    expect(
      AddExternalKmsSchema.safeParse({
        name: draft.name,
        description: draft.description,
        configuration: { type: ExternalKmsProvider.Azure, inputs }
      }).success
    ).toBe(true);
  });

  it("sends only the credential when credentials are edited", () => {
    const inputs = azureCredentialInputsOf(draft);

    expect(Object.keys(inputs)).toEqual(["credential"]);
    expect(inputs.credential).toEqual({
      type: "client-secret",
      data: { tenantId: TENANT_ID, clientId: CLIENT_ID, clientSecret: "abc~secret-value" }
    });
    expect(
      ExternalKmsUpdateInputSchema.safeParse({ type: ExternalKmsProvider.Azure, inputs }).success
    ).toBe(true);
  });
});

describe("azure KMS draft", () => {
  it("prefills the identifiers from the saved configuration", () => {
    const loaded = azureDraftOf(
      kmsWith({
        credential: { type: "client-secret", data: { tenantId: TENANT_ID, clientId: CLIENT_ID } },
        vaultBaseUrl: "https://acme-payments.vault.azure.net",
        keyName: "infisical-kms"
      })
    );

    expect(loaded).toEqual({ ...draft, description: "Wraps project keys", clientSecret: "" });
  });

  it("never reads a client secret out of the loaded KMS", () => {
    const loaded = azureDraftOf(
      kmsWith({
        credential: {
          type: "client-secret",
          data: { tenantId: TENANT_ID, clientId: CLIENT_ID, clientSecret: "typed-in-demo" }
        },
        vaultBaseUrl: "https://acme-payments.vault.azure.net",
        keyName: "infisical-kms"
      })
    );

    expect(loaded.clientSecret).toBe("");
    expect(JSON.stringify(loaded)).not.toContain("typed-in-demo");
  });

  it("starts empty without a KMS", () => {
    expect(azureDraftOf()).toEqual({
      name: "",
      description: "",
      tenantId: "",
      clientId: "",
      clientSecret: "",
      vaultBaseUrl: "",
      keyName: ""
    });
  });
});

describe("azure KMS field errors", () => {
  it("accepts a complete draft in every mode", () => {
    expect(azureDraftErrorOf("create", draft)).toBeUndefined();
    expect(azureDraftErrorOf("details", draft)).toBeUndefined();
    expect(azureDraftErrorOf("credentials", draft)).toBeUndefined();
  });

  it.each<[keyof AzureDraft, string, string]>([
    ["tenantId", "", "Tenant ID must be a UUID."],
    ["tenantId", "contoso.onmicrosoft.com", "Tenant ID must be a UUID."],
    ["clientId", "", "Client ID must be a UUID."],
    ["clientId", "infisical-kms-app", "Client ID must be a UUID."],
    ["clientSecret", "", "Client secret is required."],
    ["clientSecret", "   ", "Client secret is required."],
    ["clientSecret", "s".repeat(257), "Client secret can't be longer than 256 characters."],
    ["keyName", "", "Key name is required."],
    ["keyName", "infisical_kms", "Key name can only contain letters, digits and hyphens."],
    ["keyName", "k".repeat(128), "Key name can't be longer than 127 characters."],
    ["vaultBaseUrl", "", "Vault base URL is required."],
    [
      "vaultBaseUrl",
      "acme-payments",
      "Vault base URL must look like https://my-vault.vault.azure.net."
    ],
    [
      "vaultBaseUrl",
      "http://acme-payments.vault.azure.net",
      "Vault base URL must look like https://my-vault.vault.azure.net."
    ],
    [
      "vaultBaseUrl",
      "https://acme-payments.example.com",
      "Vault base URL must look like https://my-vault.vault.azure.net."
    ],
    [
      "vaultBaseUrl",
      "https://acme-payments.vault.usgovcloudapi.net",
      "Azure Government, Azure China and Azure Germany vaults aren't supported. Use a vault in the Azure public cloud, for example https://my-vault.vault.azure.net."
    ],
    [
      "vaultBaseUrl",
      "https://acme-payments.vault.azure.cn",
      "Azure Government, Azure China and Azure Germany vaults aren't supported. Use a vault in the Azure public cloud, for example https://my-vault.vault.azure.net."
    ],
    [
      "vaultBaseUrl",
      "https://acme-payments.vault.microsoftazure.de",
      "Azure Government, Azure China and Azure Germany vaults aren't supported. Use a vault in the Azure public cloud, for example https://my-vault.vault.azure.net."
    ],
    [
      "vaultBaseUrl",
      "https://acme-payments.managedhsm.azure.net",
      "Managed HSM isn't supported. Use an Azure Key Vault URL, for example https://my-vault.vault.azure.net. Premium vaults hold HSM-backed keys."
    ],
    [
      "vaultBaseUrl",
      "https://acme-payments.vault.azure.net/keys/infisical-kms/0123456789abcdef0123456789abcdef",
      "Enter only the vault URL, for example https://my-vault.vault.azure.net, and put the key name in the key name field."
    ],
    [
      "vaultBaseUrl",
      "https://acme-payments.vault.azure.net/keys/infisical-kms?api-version=7.4",
      "Enter only the vault URL, for example https://my-vault.vault.azure.net, and put the key name in the key name field."
    ],
    [
      "vaultBaseUrl",
      "https://acme-payments.vault.azure.net:8443",
      "Vault base URL must look like https://my-vault.vault.azure.net."
    ],
    [
      "vaultBaseUrl",
      "https://user:pass@acme-payments.vault.azure.net",
      "Vault base URL must look like https://my-vault.vault.azure.net."
    ],
    [
      "vaultBaseUrl",
      "https://acme-payments.vault.azure.net/?api-version=7.4",
      "Vault base URL must look like https://my-vault.vault.azure.net."
    ],
    [
      "vaultBaseUrl",
      "https://acme-payments.vault.azure.net/#keys",
      "Vault base URL must look like https://my-vault.vault.azure.net."
    ]
  ])("create with %s %j reports one issue, %j, on that field", (field, value, message) => {
    expect(fieldErrorsOf("create", { ...draft, [field]: value })).toEqual([[field, message]]);
  });

  it.each(["https://Acme-Payments.vault.azure.net", "https://acme-payments.vault.azure.net/"])(
    "accepts the vault base URL %s",
    (vaultBaseUrl) => {
      expect(azureDraftErrorOf("create", { ...draft, vaultBaseUrl })).toBeUndefined();
    }
  );

  it("requires the alias only where the alias is shown", () => {
    expect(fieldErrorsOf("create", { ...draft, name: "" }).map(([field]) => field)).toContain(
      "name"
    );
    expect(fieldErrorsOf("details", { ...draft, name: "" }).map(([field]) => field)).toContain(
      "name"
    );
    expect(azureDraftErrorOf("credentials", { ...draft, name: "" })).toBeUndefined();
  });

  it("requires a new client secret when credentials are edited, and ignores the locked fields", () => {
    expect(
      fieldErrorsOf("credentials", {
        ...draft,
        clientSecret: "",
        vaultBaseUrl: "not a url",
        keyName: ""
      })
    ).toEqual([["clientSecret", "Client secret is required."]]);
  });

  it("ignores the credential fields when only details are edited", () => {
    expect(
      azureDraftErrorOf("details", { ...draft, tenantId: "", clientId: "", clientSecret: "" })
    ).toBeUndefined();
  });
});
