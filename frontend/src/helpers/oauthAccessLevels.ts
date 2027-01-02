// The Secrets Management access levels a user picks from when authorizing an OAuth application. A level is offered
// when the application asked for every scope in `requires`.
export const SECRETS_MANAGEMENT_ACCESS_LEVELS = [
  {
    level: "describe",
    title: "Describe Only",
    badge: { label: "Metadata", variant: "neutral" },
    requires: ["secrets:describe"],
    scopes: ["secrets:describe"],
    description:
      "See projects, environments, folders, and metadata about secrets. Secret values are never readable."
  },
  {
    level: "read",
    title: "Read Only",
    badge: { label: "Read Values", variant: "info" },
    requires: ["secrets:read"],
    scopes: ["secrets:read"],
    description:
      "Everything in Describe Only, plus the ability to read secrets, including their values."
  },
  {
    level: "full",
    title: "Full Access",
    badge: { label: "Read + Write", variant: "warning" },
    requires: ["secrets:write"],
    scopes: ["secrets:describe", "secrets:read", "secrets:write"],
    description:
      "Everything in Read Only, plus create, change and delete secrets, environments, secret imports and dynamic secrets; attach gateways to dynamic secrets; create, renew and revoke dynamic secret leases; create folders; and create projects."
  }
] as const;

export const CERTIFICATE_MANAGER_ACCESS_LEVELS = [
  {
    level: "read",
    title: "Read Only",
    badge: { label: "Read", variant: "neutral" },
    requires: ["certificate-manager:read"],
    scopes: ["certificate-manager:read"],
    description:
      "See applications, certificates and their chains, certificate requests, certificate authorities, certificate profiles, certificate policies and certificate syncs. Private keys are never readable."
  },
  {
    level: "full",
    title: "Full Access",
    badge: { label: "Read + Write", variant: "warning" },
    requires: ["certificate-manager:read", "certificate-manager:write"],
    scopes: ["certificate-manager:read", "certificate-manager:write"],
    description:
      "Everything in Read Only, plus read private keys; create, change and delete applications; request, renew, revoke and delete certificates; and create and delete certificate authorities, certificate profiles, certificate policies and certificate syncs."
  }
] as const;

export const isAccessLevelOffered = (
  { requires }: { requires: readonly string[] },
  scopes: string[]
) => requires.every((scope) => scopes.includes(scope));

const getAccessLevel = <TLevel extends { requires: readonly string[] }>(
  levels: readonly TLevel[],
  scopes: string[]
) => [...levels].reverse().find((level) => isAccessLevelOffered(level, scopes));

export const getSecretsManagementAccessLevel = (scopes: string[]) =>
  getAccessLevel(SECRETS_MANAGEMENT_ACCESS_LEVELS, scopes);

export const getCertificateManagerAccessLevel = (scopes: string[]) =>
  getAccessLevel(CERTIFICATE_MANAGER_ACCESS_LEVELS, scopes);

// The user picks one access level per product rather than individual scopes. A level is offered when the application
// asked for the scope it is named by (`requires`), and only scopes the application asked for are ever granted.
export const PRODUCT_ACCESS = [
  {
    key: "secrets-management",
    product: "Secrets Management",
    levels: SECRETS_MANAGEMENT_ACCESS_LEVELS,
    // A capability is granted when any one of its scopes is. The MCP tools accept read in place of describe.
    capabilities: [
      {
        label: "List projects, environments and folders",
        anyOf: ["secrets:describe", "secrets:read"]
      },
      { label: "See secret keys and metadata", anyOf: ["secrets:describe", "secrets:read"] },
      { label: "See secret version history", anyOf: ["secrets:describe", "secrets:read"] },
      { label: "See secret imports", anyOf: ["secrets:describe", "secrets:read"] },
      { label: "See insights, such as stale secrets", anyOf: ["secrets:describe", "secrets:read"] },
      { label: "See audit logs", anyOf: ["secrets:describe", "secrets:read"] },
      { label: "List dynamic secrets", anyOf: ["secrets:describe", "secrets:read"] },
      { label: "Read secret values", anyOf: ["secrets:read"], isSensitive: true },
      { label: "Create and change secrets", anyOf: ["secrets:write"], isSensitive: true },
      { label: "Delete secrets", anyOf: ["secrets:write"], isSensitive: true },
      {
        label: "Create, change and delete environments",
        anyOf: ["secrets:write"],
        isSensitive: true
      },
      { label: "Create, change and delete secret imports", anyOf: ["secrets:write"] },
      {
        label: "Create, change and delete dynamic secrets, and attach gateways to them",
        anyOf: ["secrets:write"],
        isSensitive: true
      },
      {
        label: "Create, renew and revoke dynamic secret leases",
        anyOf: ["secrets:write"],
        isSensitive: true
      },
      { label: "Create folders and projects", anyOf: ["secrets:write"] }
    ]
  } as const,
  {
    key: "certificate-manager",
    product: "Certificate Manager",
    levels: CERTIFICATE_MANAGER_ACCESS_LEVELS,
    capabilities: [
      {
        label: "List applications and their certificate profiles",
        anyOf: ["certificate-manager:read"]
      },
      {
        label: "Search certificates and see which are expiring",
        anyOf: ["certificate-manager:read"]
      },
      { label: "See certificate details and chains", anyOf: ["certificate-manager:read"] },
      { label: "See the status of certificate requests", anyOf: ["certificate-manager:read"] },
      {
        label: "List certificate authorities, certificate profiles and certificate policies",
        anyOf: ["certificate-manager:read"]
      },
      { label: "List certificate syncs", anyOf: ["certificate-manager:read"] },
      {
        label: "Read certificate private keys",
        anyOf: ["certificate-manager:write"],
        isSensitive: true
      },
      {
        label: "Create, change and delete applications",
        anyOf: ["certificate-manager:write"],
        isSensitive: true
      },
      {
        label: "Request and renew certificates",
        anyOf: ["certificate-manager:write"],
        isSensitive: true
      },
      {
        label: "Revoke and delete certificates",
        anyOf: ["certificate-manager:write"],
        isSensitive: true
      },
      {
        label: "Create and delete certificate authorities",
        anyOf: ["certificate-manager:write"],
        isSensitive: true
      },
      {
        label: "Create and delete certificate profiles and certificate policies",
        anyOf: ["certificate-manager:write"]
      },
      {
        label: "Create and delete certificate syncs",
        anyOf: ["certificate-manager:write"],
        isSensitive: true
      }
    ]
  } as const
];

export const NO_ACCESS_LEVEL = {
  level: "none",
  title: "No Access",
  badge: { label: "None", variant: "neutral" },
  scopes: [],
  description: "The application can't use this product."
} as const;

export const getRequestedProductAccess = (requestedScopes: string[]) => {
  return PRODUCT_ACCESS.filter(({ levels }) =>
    levels.some((level) => isAccessLevelOffered(level, requestedScopes))
  ).map((productAccess) => ({
    ...productAccess,
    levels: [
      NO_ACCESS_LEVEL,
      ...productAccess.levels.filter((level) => isAccessLevelOffered(level, requestedScopes))
    ]
  }));
};

export type TRequestedProductAccess = ReturnType<typeof getRequestedProductAccess>[number];

export const getProductGrantedScopes = (
  productAccess: TRequestedProductAccess,
  level: string,
  requestedScopes: string[]
): string[] =>
  (productAccess.levels.find((offered) => offered.level === level)?.scopes ?? []).filter((scope) =>
    requestedScopes.includes(scope)
  );

export const getProductCapabilities = (
  productAccess: TRequestedProductAccess,
  grantedScopes: string[]
) =>
  productAccess.capabilities.map((capability) => ({
    label: capability.label,
    isSensitive: "isSensitive" in capability && capability.isSensitive,
    isGranted: capability.anyOf.some((scope) => grantedScopes.includes(scope))
  }));
