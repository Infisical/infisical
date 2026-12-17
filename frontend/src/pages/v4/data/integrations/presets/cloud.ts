import type { FieldValues } from "react-hook-form";
import { z, type ZodTypeAny } from "zod";

import { APP_CONNECTION_MAP, getS3CompatibleProviderName } from "@app/helpers/appConnections";
import { AppConnection } from "@app/hooks/api/appConnections/enums";
import { AdcsConnectionMethod } from "@app/hooks/api/appConnections/types/adcs-connection";
import { AzureADCSConnectionMethod } from "@app/hooks/api/appConnections/types/azure-adcs-connection";
import { AzureAppConfigurationConnectionMethod } from "@app/hooks/api/appConnections/types/azure-app-configuration-connection";
import { AzureBlobStorageConnectionMethod } from "@app/hooks/api/appConnections/types/azure-blob-storage-connection";
import { AzureClientSecretsConnectionMethod } from "@app/hooks/api/appConnections/types/azure-client-secrets-connection";
import { AzureDevOpsConnectionMethod } from "@app/hooks/api/appConnections/types/azure-devops-connection";
import { AzureDNSConnectionMethod } from "@app/hooks/api/appConnections/types/azure-dns-connection";
import { AzureEntraIdConnectionMethod } from "@app/hooks/api/appConnections/types/azure-entra-id-connection";
import { AzureKeyVaultConnectionMethod } from "@app/hooks/api/appConnections/types/azure-key-vault-connection";
import { CloudflareConnectionMethod } from "@app/hooks/api/appConnections/types/cloudflare-connection";
import { DigitalOceanConnectionMethod } from "@app/hooks/api/appConnections/types/digital-ocean";
import { GcpConnectionMethod } from "@app/hooks/api/appConnections/types/gcp-connection";
import { HerokuConnectionMethod } from "@app/hooks/api/appConnections/types/heroku-connection";
import { MicrosoftIntuneConnectionMethod } from "@app/hooks/api/appConnections/types/microsoft-intune-connection";
import { OCIConnectionMethod } from "@app/hooks/api/appConnections/types/oci-connection";
import { OVHConnectionMethod } from "@app/hooks/api/appConnections/types/ovh-connection";
import { S3CompatibleConnectionMethod } from "@app/hooks/api/appConnections/types/s3-compatible-connection";
import { SalesforceConnectionMethod } from "@app/hooks/api/appConnections/types/salesforce-connection";
import { StripeConnectionMethod } from "@app/hooks/api/appConnections/types/stripe-connection";
import {
  adcsConnectionBaseFormSchema,
  azureAdcsConnectionFormSchema,
  azureAppConfigurationConnectionFormSchema,
  azureBlobStorageConnectionFormSchema,
  azureClientSecretsConnectionFormSchema,
  azureDevOpsConnectionFormSchema,
  azureDnsConnectionFormSchema,
  azureEntraIdConnectionFormSchema,
  azureKeyVaultConnectionFormSchema,
  cloudflareConnectionFormSchema,
  digitalOceanConnectionFormSchema,
  gcpConnectionFormSchema,
  herokuConnectionFormSchema,
  microsoftIntuneConnectionFormSchema,
  ociConnectionFormSchema,
  ovhConnectionFormSchema,
  buildS3CompatibleConnectionFormSchema,
  salesforceConnectionFormSchema,
  stripeConnectionFormSchema
} from "@app/lib/schemas/app-connections";
import type {
  AppConnectionFieldPreset,
  AppConnectionMethodPreset,
  AppConnectionPreset
} from "@app/pages/v4/components/app-connection-form";

import { appStateSuffix } from "../connection-redirect";
import {
  parseWorkloadIdentityProvider,
  randomGcpId,
  toWorkloadIdentityProvider,
  type WorkloadIdentityProviderParts
} from "./gcp-workload-identity";
import { methodLabel, ROTATION_VALUES, rotationFields, withRotation } from "./shared";

const UUID_PLACEHOLDER = "00000000-0000-0000-0000-000000000000";

const tenantIdField: AppConnectionFieldPreset = {
  name: "credentials.tenantId",
  label: "Tenant ID",
  mono: true,
  placeholder: UUID_PLACEHOLDER
};

const clientIdField: AppConnectionFieldPreset = {
  name: "credentials.clientId",
  label: "Client ID",
  mono: true,
  placeholder: UUID_PLACEHOLDER
};

const clientSecretField: AppConnectionFieldPreset = {
  name: "credentials.clientSecret",
  label: "Client secret",
  kind: "secret"
};

const azureCertificateFields: readonly AppConnectionFieldPreset[] = [
  tenantIdField,
  clientIdField,
  {
    name: "credentials.certificateBody",
    label: "Certificate",
    kind: "textarea",
    placeholder: "-----BEGIN CERTIFICATE-----",
    description: "The PEM-encoded certificate uploaded to your Azure app registration."
  },
  {
    name: "credentials.privateKey",
    label: "Private key",
    kind: "secret",
    placeholder: "PEM-encoded private key",
    description: "Used only to sign the client assertion; it is never sent to Azure."
  }
];

const azureStorageAccountNameField: AppConnectionFieldPreset = {
  name: "credentials.accountName",
  label: "Storage account name",
  mono: true,
  placeholder: "mystorageaccount",
  description: "The name in https://<account>.blob.core.windows.net."
};

const AZURE_SCOPES = {
  vault: "https://vault.azure.net/.default openid offline_access",
  appConfiguration: "https://azconfig.io/.default openid offline_access",
  graph: "https://graph.microsoft.com/.default openid offline_access"
};

/** Azure OAuth: tenant ID (and organization for DevOps) sit at the form root in main's schemas. */
const azureOAuthMethod = (
  app: AppConnection,
  value: string,
  scope: string,
  withOrgName = false
): AppConnectionMethodPreset => ({
  value,
  label: methodLabel(value as Parameters<typeof methodLabel>[0]),
  credentials: {},
  fields: [
    { ...tenantIdField, name: "tenantId" },
    ...(withOrgName
      ? [{ name: "orgName", label: "Organization name", mono: true } as AppConnectionFieldPreset]
      : [])
  ],
  redirect: {
    submitLabel: "Connect to Azure",
    href: ({ values, option }) => {
      if (typeof option?.oauthClientId !== "string" || !option.oauthClientId) return undefined;
      const tenantId = (values.tenantId as string | undefined)?.trim();
      const query = new URLSearchParams({
        client_id: option.oauthClientId,
        response_type: "code",
        redirect_uri: `${window.location.origin}/organization/app-connections/azure/oauth/callback`,
        response_mode: "query",
        scope,
        state: appStateSuffix(app, {
          tenantId,
          ...(withOrgName ? { orgName: (values.orgName as string | undefined)?.trim() } : {})
        })
      });
      return `https://login.microsoftonline.com/${encodeURIComponent(tenantId || "common")}/oauth2/v2.0/authorize?${query}`;
    },
    unconfigured: "This server has no Azure OAuth application configured.",
    credentials: ({ callback, stored }) => ({
      code: callback.code ?? "",
      tenantId: stored.tenantId,
      ...(withOrgName ? { orgName: stored.orgName } : {})
    })
  }
});

const okmsFields: readonly AppConnectionFieldPreset[] = [
  {
    name: "credentials.okmsDomain",
    label: "REST API endpoint",
    mono: true,
    placeholder: "https://eu-west-rbx.okms.ovh.net"
  },
  {
    name: "credentials.okmsId",
    label: "KMS ID",
    mono: true,
    description: "Find it in the OVHcloud Control Panel."
  }
];

/** Main turns rotation off when the person picks this method, so a hidden toggle can't send it. */
const withoutRotationFor = (method: string, schema: ZodTypeAny) =>
  z.preprocess(
    (raw) =>
      typeof raw === "object" && raw !== null && (raw as { method?: unknown }).method === method
        ? { ...raw, isAutoRotationEnabled: false }
        : raw,
    schema
  );

const listFormat = new Intl.ListFormat("en");

/** Main builds the S3 Compatible schema from the server's allowed storage hostnames. */
export const s3CompatiblePreset = (allowedStorageHostnames: string[]): AppConnectionPreset => {
  const supported = listFormat.format([
    "AWS S3",
    "Cloudflare R2",
    "Google Cloud Storage",
    "OCI Object Storage",
    ...allowedStorageHostnames
  ]);
  const customHost = (values: FieldValues) => {
    const host = getS3CompatibleProviderName(
      String(values.credentials?.endpoint ?? ""),
      allowedStorageHostnames
    );
    return Boolean(host && allowedStorageHostnames.includes(host));
  };
  return {
    app: AppConnection.S3Compatible,
    name: APP_CONNECTION_MAP[AppConnection.S3Compatible].name,
    schema: buildS3CompatibleConnectionFormSchema(allowedStorageHostnames),
    methods: [
      {
        value: S3CompatibleConnectionMethod.AccessKey,
        label: methodLabel(S3CompatibleConnectionMethod.AccessKey),
        credentials: { endpoint: "", accessKeyId: "", secretAccessKey: "" },
        fields: [
          {
            name: "credentials.endpoint",
            label: "Endpoint",
            mono: true,
            placeholder: "https://s3.us-east-1.amazonaws.com",
            description: `The S3 API endpoint, without the bucket name. Supports ${supported}.`
          },
          {
            name: "credentials.region",
            label: "Region",
            mono: true,
            optional: true,
            placeholder: "us-east-1",
            description: "Leave blank unless your server expects a region other than us-east-1.",
            visible: customHost
          },
          { name: "credentials.accessKeyId", label: "Access key ID", mono: true },
          { name: "credentials.secretAccessKey", label: "Secret access key", kind: "secret" }
        ],
        toPayload: ({ region, ...credentials }) =>
          customHost({ credentials }) ? { ...credentials, region } : credentials
      }
    ]
  };
};

/** Main's GCP form names the service account suffix from the organization ID. */
export const gcpPreset = (orgId?: string): AppConnectionPreset => {
  const suffix = orgId?.split("-").slice(0, 2).join("-");
  return {
    app: AppConnection.GCP,
    name: APP_CONNECTION_MAP[AppConnection.GCP].name,
    schema: gcpConnectionFormSchema,
    methods: [
      {
        value: GcpConnectionMethod.ServiceAccountImpersonation,
        label: methodLabel(GcpConnectionMethod.ServiceAccountImpersonation),
        credentials: { serviceAccountEmail: "" },
        fields: [
          {
            name: "credentials.serviceAccountEmail",
            label: "Service account email",
            mono: true,
            placeholder: "name@my-project.iam.gserviceaccount.com",
            description: suffix
              ? `The service account ID must end with ${suffix}, for example service-account-${suffix}@my-project.iam.gserviceaccount.com.`
              : "The service account ID must end with the first two segments of your organization ID."
          }
        ]
      },
      {
        value: GcpConnectionMethod.WorkloadIdentityFederation,
        label: methodLabel(GcpConnectionMethod.WorkloadIdentityFederation),
        description:
          "Infisical shows the values and gcloud commands that set up GCP once it is created.",
        // A getter, so each new form suggests its own pool and provider IDs
        get credentials() {
          return {
            projectNumber: "",
            poolId: randomGcpId(),
            providerId: randomGcpId(),
            serviceAccountEmail: ""
          };
        },
        fields: [
          {
            name: "credentials.projectNumber",
            label: "Project number",
            mono: true,
            placeholder: "123456789012",
            description:
              'The number of the GCP project that holds the workload identity pool. Find it with gcloud projects describe <PROJECT_ID> --format="value(projectNumber)".'
          },
          {
            name: "credentials.poolId",
            label: "Pool ID",
            mono: true,
            description:
              "The workload identity pool that trusts this connection. The setup commands create it if it doesn't exist."
          },
          {
            name: "credentials.providerId",
            label: "Provider ID",
            mono: true,
            description:
              "The pool's OIDC provider. The setup commands create it if it doesn't exist."
          },
          {
            name: "credentials.serviceAccountEmail",
            label: "Service account email",
            optional: true,
            mono: true,
            placeholder: "infisical@my-project.iam.gserviceaccount.com",
            description:
              "The service account Infisical impersonates. Leave it empty to grant GCP roles to the connection's principal directly."
          }
        ],
        toPayload: (credentials) => ({
          workloadIdentityProvider: toWorkloadIdentityProvider(
            credentials as WorkloadIdentityProviderParts
          ),
          serviceAccountEmail:
            (credentials.serviceAccountEmail as string | undefined)?.trim() || undefined
        }),
        fromStored: (stored) => ({
          ...(parseWorkloadIdentityProvider(
            stored.workloadIdentityProvider as string | undefined
          ) ?? {
            projectNumber: "",
            poolId: "",
            providerId: ""
          }),
          serviceAccountEmail: (stored.serviceAccountEmail as string | undefined) ?? ""
        })
      }
    ]
  };
};

export const CLOUD_PRESETS: Partial<Record<AppConnection, AppConnectionPreset>> = {
  [AppConnection.GCP]: gcpPreset(),
  [AppConnection.AzureKeyVault]: {
    app: AppConnection.AzureKeyVault,
    name: APP_CONNECTION_MAP[AppConnection.AzureKeyVault].name,
    schema: withoutRotationFor(
      AzureKeyVaultConnectionMethod.ManagedIdentity,
      withRotation(azureKeyVaultConnectionFormSchema)
    ),
    values: { gatewayId: null, gatewayPoolId: null, ...ROTATION_VALUES },
    methods: [
      azureOAuthMethod(
        AppConnection.AzureKeyVault,
        AzureKeyVaultConnectionMethod.OAuth,
        AZURE_SCOPES.vault
      ),
      {
        value: AzureKeyVaultConnectionMethod.ClientSecret,
        label: methodLabel(AzureKeyVaultConnectionMethod.ClientSecret),
        credentials: { tenantId: "", clientId: "", clientSecret: "" },
        fields: [tenantIdField, clientIdField, clientSecretField, ...rotationFields(true)]
      },
      {
        value: AzureKeyVaultConnectionMethod.Certificate,
        label: methodLabel(AzureKeyVaultConnectionMethod.Certificate),
        credentials: { tenantId: "", clientId: "", certificateBody: "", privateKey: "" },
        fields: azureCertificateFields
      },
      {
        value: AzureKeyVaultConnectionMethod.ManagedIdentity,
        label: methodLabel(AzureKeyVaultConnectionMethod.ManagedIdentity),
        description: "Infisical shows the federated credential to add in Azure once it is created.",
        credentials: { tenantId: "", clientId: "" },
        fields: [
          tenantIdField,
          { ...clientIdField, description: "The client ID of the user-assigned managed identity." }
        ]
      }
    ]
  },
  [AppConnection.AzureAppConfiguration]: {
    app: AppConnection.AzureAppConfiguration,
    name: APP_CONNECTION_MAP[AppConnection.AzureAppConfiguration].name,
    schema: withoutRotationFor(
      AzureAppConfigurationConnectionMethod.ManagedIdentity,
      withRotation(azureAppConfigurationConnectionFormSchema)
    ),
    values: ROTATION_VALUES,
    methods: [
      azureOAuthMethod(
        AppConnection.AzureAppConfiguration,
        AzureAppConfigurationConnectionMethod.OAuth,
        AZURE_SCOPES.appConfiguration
      ),
      {
        value: AzureAppConfigurationConnectionMethod.ClientSecret,
        label: methodLabel(AzureAppConfigurationConnectionMethod.ClientSecret),
        credentials: { tenantId: "", clientId: "", clientSecret: "" },
        fields: [tenantIdField, clientIdField, clientSecretField, ...rotationFields(true)]
      },
      {
        value: AzureAppConfigurationConnectionMethod.ManagedIdentity,
        label: methodLabel(AzureAppConfigurationConnectionMethod.ManagedIdentity),
        description: "Infisical shows the federated credential to add in Azure once it is created.",
        credentials: { tenantId: "", clientId: "" },
        fields: [
          tenantIdField,
          { ...clientIdField, description: "The client ID of the user-assigned managed identity." }
        ]
      }
    ]
  },
  [AppConnection.AzureClientSecrets]: {
    app: AppConnection.AzureClientSecrets,
    name: APP_CONNECTION_MAP[AppConnection.AzureClientSecrets].name,
    schema: withoutRotationFor(
      AzureClientSecretsConnectionMethod.ManagedIdentity,
      withRotation(azureClientSecretsConnectionFormSchema)
    ),
    values: ROTATION_VALUES,
    methods: [
      azureOAuthMethod(
        AppConnection.AzureClientSecrets,
        AzureClientSecretsConnectionMethod.OAuth,
        AZURE_SCOPES.graph
      ),
      {
        value: AzureClientSecretsConnectionMethod.ClientSecret,
        label: methodLabel(AzureClientSecretsConnectionMethod.ClientSecret),
        credentials: { tenantId: "", clientId: "", clientSecret: "" },
        fields: [tenantIdField, clientIdField, clientSecretField, ...rotationFields(true)]
      },
      {
        value: AzureClientSecretsConnectionMethod.Certificate,
        label: methodLabel(AzureClientSecretsConnectionMethod.Certificate),
        credentials: { tenantId: "", clientId: "", certificateBody: "", privateKey: "" },
        fields: azureCertificateFields
      },
      {
        value: AzureClientSecretsConnectionMethod.ManagedIdentity,
        label: methodLabel(AzureClientSecretsConnectionMethod.ManagedIdentity),
        description: "Infisical shows the federated credential to add in Azure once it is created.",
        credentials: { tenantId: "", clientId: "" },
        fields: [
          tenantIdField,
          { ...clientIdField, description: "The client ID of the user-assigned managed identity." }
        ]
      }
    ]
  },
  [AppConnection.MicrosoftIntune]: {
    app: AppConnection.MicrosoftIntune,
    name: APP_CONNECTION_MAP[AppConnection.MicrosoftIntune].name,
    schema: microsoftIntuneConnectionFormSchema,
    methods: [
      {
        value: MicrosoftIntuneConnectionMethod.ClientSecret,
        label: methodLabel(MicrosoftIntuneConnectionMethod.ClientSecret),
        credentials: { tenantId: "", clientId: "", clientSecret: "" },
        fields: [
          tenantIdField,
          {
            ...clientIdField,
            description:
              "The Entra app registration granted the Intune SCEP challenge validation permission."
          },
          clientSecretField
        ]
      }
    ]
  },
  [AppConnection.AzureDevOps]: {
    app: AppConnection.AzureDevOps,
    name: APP_CONNECTION_MAP[AppConnection.AzureDevOps].name,
    schema: withoutRotationFor(
      AzureDevOpsConnectionMethod.ManagedIdentity,
      withRotation(azureDevOpsConnectionFormSchema)
    ),
    values: ROTATION_VALUES,
    methods: [
      azureOAuthMethod(
        AppConnection.AzureDevOps,
        AzureDevOpsConnectionMethod.OAuth,
        AZURE_SCOPES.appConfiguration,
        true
      ),
      {
        value: AzureDevOpsConnectionMethod.AccessToken,
        label: methodLabel(AzureDevOpsConnectionMethod.AccessToken),
        credentials: { accessToken: "", orgName: "" },
        fields: [
          { name: "credentials.accessToken", label: "Personal access token", kind: "secret" },
          {
            name: "credentials.orgName",
            label: "Organization name",
            mono: true,
            placeholder: "myorganization"
          }
        ]
      },
      {
        value: AzureDevOpsConnectionMethod.ClientSecret,
        label: methodLabel(AzureDevOpsConnectionMethod.ClientSecret),
        credentials: { tenantId: "", orgName: "", clientId: "", clientSecret: "" },
        fields: [
          tenantIdField,
          {
            name: "credentials.orgName",
            label: "Organization name",
            mono: true,
            placeholder: "myorganization"
          },
          clientIdField,
          clientSecretField,
          ...rotationFields(true)
        ]
      },
      {
        value: AzureDevOpsConnectionMethod.ManagedIdentity,
        label: methodLabel(AzureDevOpsConnectionMethod.ManagedIdentity),
        description: "Infisical shows the federated credential to add in Azure once it is created.",
        credentials: { tenantId: "", clientId: "", orgName: "" },
        fields: [
          tenantIdField,
          { ...clientIdField, description: "The client ID of the user-assigned managed identity." },
          {
            name: "credentials.orgName",
            label: "Organization name",
            mono: true,
            placeholder: "myorganization"
          }
        ]
      }
    ]
  },
  [AppConnection.AzureADCS]: {
    app: AppConnection.AzureADCS,
    name: APP_CONNECTION_MAP[AppConnection.AzureADCS].name,
    schema: azureAdcsConnectionFormSchema,
    methods: [
      {
        value: AzureADCSConnectionMethod.UsernamePassword,
        label: methodLabel(AzureADCSConnectionMethod.UsernamePassword),
        credentials: {
          adcsUrl: "",
          username: "",
          password: "",
          sslRejectUnauthorized: true,
          sslCertificate: ""
        },
        fields: [
          {
            name: "credentials.adcsUrl",
            label: "ADCS URL",
            mono: true,
            placeholder: "https://adcs.example.com"
          },
          {
            name: "credentials.username",
            label: "Username",
            mono: true,
            placeholder: "DOMAIN\\username or user@domain.com"
          },
          { name: "credentials.password", label: "Password", kind: "secret" },
          {
            name: "credentials.sslCertificate",
            label: "SSL certificate",
            kind: "textarea",
            optional: true,
            placeholder: "-----BEGIN CERTIFICATE-----",
            visible: (values) => String(values.credentials?.adcsUrl ?? "").startsWith("https://")
          },
          {
            name: "credentials.sslRejectUnauthorized",
            label: "Reject unauthorized certificates",
            kind: "switch",
            description: "Turn off only in test environments with self-signed certificates.",
            visible: (values) => String(values.credentials?.adcsUrl ?? "").startsWith("https://")
          }
        ]
      }
    ]
  },
  [AppConnection.ADCS]: {
    app: AppConnection.ADCS,
    name: APP_CONNECTION_MAP[AppConnection.ADCS].name,
    schema: adcsConnectionBaseFormSchema,
    values: { gatewayId: null, gatewayPoolId: null },
    methods: [
      {
        value: AdcsConnectionMethod.UsernamePassword,
        label: methodLabel(AdcsConnectionMethod.UsernamePassword),
        credentials: { host: "", username: "", password: "" },
        fields: [
          {
            name: "credentials.host",
            label: "CA host",
            mono: true,
            placeholder: "ca01.corp.example.com",
            description: "The FQDN, hostname or IP the gateway uses to reach the CA server."
          },
          {
            name: "credentials.username",
            label: "Username",
            mono: true,
            placeholder: "DOMAIN\\username or user@domain.com"
          },
          { name: "credentials.password", label: "Password", kind: "secret" }
        ]
      },
      {
        value: AdcsConnectionMethod.Kerberos,
        label: methodLabel(AdcsConnectionMethod.Kerberos),
        credentials: { host: "", username: "", password: "", realm: "", kdcAddress: "", spn: "" },
        fields: [
          {
            name: "credentials.host",
            label: "CA host",
            mono: true,
            placeholder: "ca01.corp.example.com",
            description:
              "The CA server's FQDN, such as ca01.corp.example.com. For an IP address or alias, also set SPN."
          },
          {
            name: "credentials.username",
            label: "Username",
            mono: true,
            placeholder: "svc-pki",
            description: "The account's pre-Windows 2000 logon name, such as svc-pki."
          },
          { name: "credentials.password", label: "Password", kind: "secret" },
          {
            name: "credentials.realm",
            label: "Realm",
            mono: true,
            placeholder: "CORP.EXAMPLE.COM",
            description:
              "Your Active Directory domain's DNS name, such as CORP.EXAMPLE.COM. Not the short name like CORP."
          },
          {
            name: "credentials.kdcAddress",
            label: "KDC address",
            mono: true,
            optional: true,
            placeholder: "dc01.corp.example.com",
            description:
              "A domain controller to sign in through. Leave blank to find one through DNS."
          },
          {
            name: "credentials.spn",
            label: "SPN",
            mono: true,
            optional: true,
            placeholder: "host/ca01.corp.example.com",
            description: "Leave blank to use host/ followed by the CA host."
          }
        ]
      }
    ]
  },
  [AppConnection.AzureDNS]: {
    app: AppConnection.AzureDNS,
    name: APP_CONNECTION_MAP[AppConnection.AzureDNS].name,
    schema: withoutRotationFor(
      AzureDNSConnectionMethod.ManagedIdentity,
      withRotation(azureDnsConnectionFormSchema)
    ),
    values: ROTATION_VALUES,
    methods: [
      {
        value: AzureDNSConnectionMethod.ClientSecret,
        label: methodLabel(AzureDNSConnectionMethod.ClientSecret),
        credentials: { tenantId: "", clientId: "", clientSecret: "", subscriptionId: "" },
        fields: [
          tenantIdField,
          clientIdField,
          clientSecretField,
          {
            name: "credentials.subscriptionId",
            label: "Subscription ID",
            mono: true,
            placeholder: UUID_PLACEHOLDER
          },
          ...rotationFields(true)
        ]
      },
      {
        value: AzureDNSConnectionMethod.ManagedIdentity,
        label: methodLabel(AzureDNSConnectionMethod.ManagedIdentity),
        description: "Infisical shows the federated credential to add in Azure once it is created.",
        credentials: { tenantId: "", clientId: "", subscriptionId: "" },
        fields: [
          tenantIdField,
          { ...clientIdField, description: "The client ID of the user-assigned managed identity." },
          {
            name: "credentials.subscriptionId",
            label: "Subscription ID",
            mono: true,
            placeholder: UUID_PLACEHOLDER
          }
        ]
      }
    ]
  },
  [AppConnection.AzureEntraId]: {
    app: AppConnection.AzureEntraId,
    name: APP_CONNECTION_MAP[AppConnection.AzureEntraId].name,
    schema: withoutRotationFor(
      AzureEntraIdConnectionMethod.ManagedIdentity,
      withRotation(azureEntraIdConnectionFormSchema)
    ),
    values: ROTATION_VALUES,
    methods: [
      {
        value: AzureEntraIdConnectionMethod.ClientSecret,
        label: methodLabel(AzureEntraIdConnectionMethod.ClientSecret),
        credentials: { tenantId: "", clientId: "", clientSecret: "" },
        fields: [tenantIdField, clientIdField, clientSecretField, ...rotationFields(true)]
      },
      {
        value: AzureEntraIdConnectionMethod.ManagedIdentity,
        label: methodLabel(AzureEntraIdConnectionMethod.ManagedIdentity),
        description: "Infisical shows the federated credential to add in Azure once it is created.",
        credentials: { tenantId: "", clientId: "" },
        fields: [
          tenantIdField,
          { ...clientIdField, description: "The client ID of the user-assigned managed identity." }
        ]
      }
    ]
  },
  [AppConnection.Heroku]: {
    app: AppConnection.Heroku,
    name: APP_CONNECTION_MAP[AppConnection.Heroku].name,
    schema: herokuConnectionFormSchema,
    methods: [
      {
        value: HerokuConnectionMethod.AuthToken,
        label: methodLabel(HerokuConnectionMethod.AuthToken),
        credentials: { authToken: "" },
        fields: [{ name: "credentials.authToken", label: "Auth token", kind: "secret" }]
      },
      {
        value: HerokuConnectionMethod.OAuth,
        label: methodLabel(HerokuConnectionMethod.OAuth),
        credentials: { code: "custom" },
        fields: [],
        redirect: {
          submitLabel: "Connect to Heroku",
          href: ({ option }) => {
            if (typeof option?.oauthClientId !== "string" || !option.oauthClientId)
              return undefined;
            const query = new URLSearchParams({
              client_id: option.oauthClientId,
              response_type: "code",
              scope: "write-protected"
            });
            return `https://id.heroku.com/oauth/authorize?${query}`;
          },
          unconfigured: "This server has no Heroku OAuth application configured.",
          credentials: ({ callback }) => ({ code: callback.code ?? "" })
        }
      }
    ]
  },
  [AppConnection.Stripe]: {
    app: AppConnection.Stripe,
    name: APP_CONNECTION_MAP[AppConnection.Stripe].name,
    schema: stripeConnectionFormSchema,
    methods: [
      {
        value: StripeConnectionMethod.OAuth,
        label: methodLabel(StripeConnectionMethod.OAuth),
        credentials: { code: "custom" },
        fields: [],
        redirect: {
          submitLabel: "Connect to Stripe",
          href: ({ option }) => {
            if (
              typeof option?.oauthClientId !== "string" ||
              !option.oauthClientId ||
              typeof option.oauthAuthorizeUrl !== "string" ||
              !option.oauthAuthorizeUrl
            )
              return undefined;
            const url = new URL(option.oauthAuthorizeUrl);
            url.searchParams.set("client_id", option.oauthClientId);
            url.searchParams.set(
              "redirect_uri",
              `${window.location.origin}/organization/app-connections/stripe/oauth/callback`
            );
            return url.toString();
          },
          unconfigured: "This server has no Stripe application configured.",
          credentials: ({ callback }) => ({ code: callback.code ?? "" })
        }
      }
    ]
  },
  [AppConnection.OCI]: {
    app: AppConnection.OCI,
    name: APP_CONNECTION_MAP[AppConnection.OCI].name,
    schema: ociConnectionFormSchema,
    methods: [
      {
        value: OCIConnectionMethod.AccessKey,
        label: methodLabel(OCIConnectionMethod.AccessKey),
        credentials: { userOcid: "", tenancyOcid: "", region: "", fingerprint: "", privateKey: "" },
        fields: [
          {
            name: "credentials.userOcid",
            label: "User OCID",
            mono: true,
            placeholder: "ocid1.user.oc1..aaaa",
            description:
              "Find it in the OCI console under Identity > Domains > your domain > Users."
          },
          {
            name: "credentials.tenancyOcid",
            label: "Tenancy OCID",
            mono: true,
            placeholder: "ocid1.tenancy.oc1..aaaa",
            description: "Find it in the OCI console under Administration > Tenancy details."
          },
          { name: "credentials.region", label: "Region", mono: true, placeholder: "us-ashburn-1" },
          {
            name: "credentials.fingerprint",
            label: "Fingerprint",
            mono: true,
            placeholder: "00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00",
            description: "The fingerprint of the public key on your OCI API key."
          },
          {
            name: "credentials.privateKey",
            label: "Private key",
            kind: "secret",
            placeholder: "PEM-encoded private key"
          }
        ]
      }
    ]
  },
  [AppConnection.S3Compatible]: s3CompatiblePreset([]),
  [AppConnection.AzureBlobStorage]: {
    app: AppConnection.AzureBlobStorage,
    name: APP_CONNECTION_MAP[AppConnection.AzureBlobStorage].name,
    schema: azureBlobStorageConnectionFormSchema,
    methods: [
      {
        value: AzureBlobStorageConnectionMethod.ClientSecret,
        label: methodLabel(AzureBlobStorageConnectionMethod.ClientSecret),
        credentials: { accountName: "", tenantId: "", clientId: "", clientSecret: "" },
        fields: [
          azureStorageAccountNameField,
          tenantIdField,
          clientIdField,
          {
            ...clientSecretField,
            description:
              "The app registration needs the Storage Blob Delegator role on the storage account and the Storage Blob Data Contributor role on the recordings container."
          }
        ]
      },
      {
        value: AzureBlobStorageConnectionMethod.AccessKey,
        label: methodLabel(AzureBlobStorageConnectionMethod.AccessKey),
        credentials: { accountName: "", accountKey: "" },
        fields: [
          azureStorageAccountNameField,
          { name: "credentials.accountKey", label: "Account key", kind: "secret" }
        ]
      }
    ]
  },
  [AppConnection.DigitalOcean]: {
    app: AppConnection.DigitalOcean,
    name: APP_CONNECTION_MAP[AppConnection.DigitalOcean].name,
    schema: digitalOceanConnectionFormSchema,
    methods: [
      {
        value: DigitalOceanConnectionMethod.ApiToken,
        label: methodLabel(DigitalOceanConnectionMethod.ApiToken),
        credentials: { apiToken: "" },
        fields: [{ name: "credentials.apiToken", label: "API token", kind: "secret" }]
      }
    ]
  },
  [AppConnection.Cloudflare]: {
    app: AppConnection.Cloudflare,
    name: APP_CONNECTION_MAP[AppConnection.Cloudflare].name,
    schema: cloudflareConnectionFormSchema,
    methods: [
      {
        value: CloudflareConnectionMethod.ApiToken,
        label: methodLabel(CloudflareConnectionMethod.ApiToken),
        credentials: { accountId: "", apiToken: "" },
        fields: [
          {
            name: "credentials.accountId",
            label: "Account ID",
            mono: true,
            placeholder: "802fcff12d4340f8e22feb5dd1d6ecac"
          },
          { name: "credentials.apiToken", label: "API token", kind: "secret" }
        ]
      }
    ]
  },
  [AppConnection.OVH]: {
    app: AppConnection.OVH,
    name: APP_CONNECTION_MAP[AppConnection.OVH].name,
    schema: ovhConnectionFormSchema,
    methods: [
      {
        value: OVHConnectionMethod.Certificate,
        label: methodLabel(OVHConnectionMethod.Certificate),
        credentials: { privateKey: "", certificate: "", okmsDomain: "", okmsId: "" },
        fields: [
          {
            name: "credentials.privateKey",
            label: "Private key",
            kind: "secret",
            placeholder: "PEM-encoded private key"
          },
          {
            name: "credentials.certificate",
            label: "Certificate",
            kind: "textarea",
            placeholder: "-----BEGIN CERTIFICATE-----"
          },
          ...okmsFields
        ]
      },
      {
        value: OVHConnectionMethod.Token,
        label: methodLabel(OVHConnectionMethod.Token),
        credentials: { token: "", okmsDomain: "", okmsId: "" },
        fields: [{ name: "credentials.token", label: "Token", kind: "secret" }, ...okmsFields]
      }
    ]
  },
  [AppConnection.Salesforce]: {
    app: AppConnection.Salesforce,
    name: APP_CONNECTION_MAP[AppConnection.Salesforce].name,
    schema: salesforceConnectionFormSchema,
    methods: [
      {
        value: SalesforceConnectionMethod.ClientCredentials,
        label: methodLabel(SalesforceConnectionMethod.ClientCredentials),
        credentials: { instanceUrl: "", consumerKey: "", consumerSecret: "" },
        fields: [
          {
            name: "credentials.instanceUrl",
            label: "Instance URL",
            mono: true,
            placeholder: "my-org.my.salesforce.com",
            description: "Your Salesforce My Domain URL."
          },
          {
            name: "credentials.consumerKey",
            label: "Consumer key",
            mono: true,
            placeholder: "3MVG9..."
          },
          { name: "credentials.consumerSecret", label: "Consumer secret", kind: "secret" }
        ]
      }
    ]
  }
};
