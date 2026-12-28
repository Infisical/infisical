import * as React from "react";
import { Icon, type IconName } from "@infisical/cipher/ui/icon";
import { NameLine } from "@infisical/cipher/ui/name-line";

import { MCP_APP_MAP } from "@app/helpers/agentVaultMcpApps";
import { APP_CONNECTION_MAP } from "@app/helpers/appConnections";
import { AUDIT_LOG_STREAM_PROVIDER_MAP } from "@app/helpers/auditLogStreams";
import { HONEY_TOKEN_MAP } from "@app/helpers/honeyTokens";
import { PKI_DISCOVERY_TYPE_MAP } from "@app/helpers/pkiDiscovery";
import { PKI_SYNC_MAP } from "@app/helpers/pkiSyncs";
import { SECRET_ROTATION_MAP } from "@app/helpers/secretRotationsV2";
import { SECRET_SCANNING_DATA_SOURCE_MAP } from "@app/helpers/secretScanningV2";
import { SECRET_SYNC_MAP } from "@app/helpers/secretSyncs";
import type { AppConnection } from "@app/hooks/api/appConnections/enums";
import type { LogProvider } from "@app/hooks/api/auditLogStreams/enums";
import type { HoneyTokenType } from "@app/hooks/api/honeyTokens/enums";
import { identityAuthToNameMap } from "@app/hooks/api/identities/constants";
import { IdentityAuthMethod } from "@app/hooks/api/identities/enums";
import type { PkiDiscoveryType } from "@app/hooks/api/pkiDiscovery/types";
import type { PkiSync } from "@app/hooks/api/pkiSyncs";
import type { SecretRotation } from "@app/hooks/api/secretRotationsV2";
import type { SecretScanningDataSource } from "@app/hooks/api/secretScanningV2";
import type { SecretSync } from "@app/hooks/api/secretSyncs";

import { ProviderIcon } from "./provider-icon";

export type Provider = { name: string; image?: string };

type ProviderKeys = {
  "app-connection": AppConnection;
  "audit-log-stream": LogProvider;
  "honey-token": HoneyTokenType;
  "identity-auth": IdentityAuthMethod;
  "mcp-app": string;
  "pki-discovery": PkiDiscoveryType;
  "pki-sync": PkiSync;
  "secret-rotation": SecretRotation;
  "secret-scanning": SecretScanningDataSource;
  "secret-sync": SecretSync;
};

export type ProviderKind = keyof ProviderKeys;

const IDENTITY_AUTH_IMAGES: Partial<Record<IdentityAuthMethod, string>> = {
  [IdentityAuthMethod.AWS_AUTH]: "Amazon Web Services.png",
  [IdentityAuthMethod.GCP_AUTH]: "Google Cloud Platform.png",
  [IdentityAuthMethod.AZURE_AUTH]: "Microsoft Azure.png",
  [IdentityAuthMethod.KUBERNETES_AUTH]: "Kubernetes.png",
  [IdentityAuthMethod.ALICLOUD_AUTH]: "Alibaba Cloud.png",
  [IdentityAuthMethod.OCI_AUTH]: "Oracle.png",
  [IdentityAuthMethod.LDAP_AUTH]: "LDAP.png"
};

const IDENTITY_AUTH_GLYPHS: Partial<Record<IdentityAuthMethod, IconName>> = {
  [IdentityAuthMethod.TOKEN_AUTH]: "key",
  [IdentityAuthMethod.UNIVERSAL_AUTH]: "id-badge",
  [IdentityAuthMethod.JWT_AUTH]: "braces",
  [IdentityAuthMethod.OIDC_AUTH]: "sign-in",
  [IdentityAuthMethod.TLS_CERT_AUTH]: "cert",
  [IdentityAuthMethod.SPIFFE_AUTH]: "shield-check"
};

const glyphOf = (kind: ProviderKind | undefined, key: unknown) =>
  kind === "identity-auth" ? IDENTITY_AUTH_GLYPHS[key as IdentityAuthMethod] : undefined;

const PROVIDERS: { [K in ProviderKind]: (key: ProviderKeys[K]) => Provider | undefined } = {
  "app-connection": (key) => APP_CONNECTION_MAP[key],
  "audit-log-stream": (key) => AUDIT_LOG_STREAM_PROVIDER_MAP[key],
  "honey-token": (key) => HONEY_TOKEN_MAP[key],
  "identity-auth": (key) =>
    identityAuthToNameMap[key]
      ? { name: identityAuthToNameMap[key], image: IDENTITY_AUTH_IMAGES[key] }
      : undefined,
  "mcp-app": (key) => MCP_APP_MAP[key],
  "pki-discovery": (key) => PKI_DISCOVERY_TYPE_MAP[key],
  "pki-sync": (key) => PKI_SYNC_MAP[key],
  "secret-rotation": (key) => SECRET_ROTATION_MAP[key],
  "secret-scanning": (key) => SECRET_SCANNING_DATA_SOURCE_MAP[key],
  "secret-sync": (key) => SECRET_SYNC_MAP[key]
};

/** The name and logo file of a provider, from the helper map that owns its kind. */
export const providerOf = <K extends ProviderKind>(kind: K, key: ProviderKeys[K]) =>
  PROVIDERS[kind](key);

type ProviderSource =
  | { [K in ProviderKind]: { kind: K; value: ProviderKeys[K]; provider?: never } }[ProviderKind]
  | { kind?: never; value?: never; provider: Provider };

/**
 * The provider logo for a Cipher media slot (option rows, triggers, chips, badges, titles), a
 * glyph for an identity auth method with no vendor, or undefined, which then shows its name alone.
 */
export const providerMedia = <K extends ProviderKind>(
  kind: K,
  key: ProviderKeys[K],
  size: "sm" | "md" | "xl" = "sm"
) => {
  const image = providerOf(kind, key)?.image;
  if (image) return <ProviderIcon icon={image} alt="" size={size} />;
  const glyph = glyphOf(kind, key);
  return glyph ? <Icon name={glyph} /> : undefined;
};

/**
 * A provider or integration name with its logo leading. Children replace the provider's own name,
 * such as a connection's name beside its app's logo.
 */
export function ProviderLabel({
  size,
  children,
  kind,
  value,
  provider,
  ...props
}: ProviderSource & { size?: "sm" | "md" } & React.ComponentPropsWithRef<"div">) {
  const image = (provider ?? providerOf(kind as ProviderKind, value as never))?.image;
  const glyph = provider ? undefined : glyphOf(kind, value);
  let media: React.ReactNode;
  if (image) media = <ProviderIcon icon={image} alt="" size={size ?? "md"} />;
  else if (glyph) media = <Icon name={glyph} />;
  return (
    <NameLine {...props} media={media}>
      {children ?? (provider ?? providerOf(kind as ProviderKind, value as never))?.name}
    </NameLine>
  );
}
