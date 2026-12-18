// The Secrets Management access levels a user picks from when authorizing an OAuth application. A level is offered
// when the application asked for the scope it's named by (`requires`).
export const SECRETS_MANAGEMENT_ACCESS_LEVELS = [
  {
    level: "describe",
    title: "Describe Only",
    badge: { label: "Metadata", variant: "neutral" },
    requires: "secrets:describe",
    scopes: ["secrets:describe"],
    description:
      "See projects, environments, folders, and metadata about secrets. Secret values are never readable."
  },
  {
    level: "read",
    title: "Read Only",
    badge: { label: "Read Values", variant: "info" },
    requires: "secrets:read",
    scopes: ["secrets:read"],
    description:
      "Everything in Describe Only, plus the ability to read secrets, including their values."
  },
  {
    level: "full",
    title: "Full Access",
    badge: { label: "Read + Write", variant: "warning" },
    requires: "secrets:write",
    scopes: ["secrets:describe", "secrets:read", "secrets:write"],
    description:
      "Everything in Read Only, plus create, change and delete secrets, environments, secret imports and dynamic secrets, attach gateways to dynamic secrets, create, renew and revoke dynamic secret leases, create folders, and create projects."
  }
] as const;

// The highest level a set of granted scopes reaches.
export const getSecretsManagementAccessLevel = (scopes: string[]) =>
  [...SECRETS_MANAGEMENT_ACCESS_LEVELS]
    .reverse()
    .find(({ requires }) => scopes.includes(requires)) ?? SECRETS_MANAGEMENT_ACCESS_LEVELS[0];
