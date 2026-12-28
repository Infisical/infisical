import { z } from "zod";

import { TAgentVaultAllowedAppConfigs } from "@app/db/schemas";

import { AgentVaultKnownMcpApp, findKnownMcpApp, KNOWN_MCP_APP_NAMES } from "../agent-vault/agent-vault-known-mcp-apps";

// A project's saved allowed apps. `apps` holds a switch per key; a key missing from it follows `allowOtherApps`.
export type TAllowedAppsConfig = {
  apps: Record<string, boolean>;
  allowOtherApps: boolean;
};

export type TAllowedAppsPatch = {
  apps?: Partial<Record<AgentVaultKnownMcpApp, boolean>>;
  allowOtherApps?: boolean;
};

const KNOWN_KEYS = Object.values(AgentVaultKnownMcpApp);

// Runs on every sign-in and refresh, so a malformed row never throws: anything but a boolean is left out, and the key
// follows allowOtherApps. Keys this release doesn't know are kept, so a save here doesn't drop a switch a newer release
// wrote, but nothing reads them.
const StoredAppsSchema = z.record(z.unknown()).catch({});

const onlyBooleans = (apps: Record<string, unknown>): Record<string, boolean> =>
  Object.fromEntries(Object.entries(apps).filter((entry): entry is [string, boolean] => typeof entry[1] === "boolean"));

const readStoredApps = (raw: unknown) => onlyBooleans(StoredAppsSchema.parse(raw));

export const toAllowedAppsConfig = (
  row: Pick<TAgentVaultAllowedAppConfigs, "apps" | "allowOtherApps"> | undefined
): TAllowedAppsConfig | null => (row ? { apps: readStoredApps(row.apps), allowOtherApps: row.allowOtherApps } : null);

const isKnownKeyAllowed = (config: TAllowedAppsConfig, key: AgentVaultKnownMcpApp) =>
  Object.hasOwn(config.apps, key) ? config.apps[key] : config.allowOtherApps;

// No saved config allows every app. An OAuth application registered in the organization, and any client ID we don't
// recognize, falls under allowOtherApps.
export const isAppAllowed = (config: TAllowedAppsConfig | null, clientId: string) => {
  if (!config) return true;
  const known = findKnownMcpApp(clientId);
  return known ? isKnownKeyAllowed(config, known.key) : config.allowOtherApps;
};

export const resolveAllowedApps = (config: TAllowedAppsConfig | null) => ({
  apps: KNOWN_KEYS.map((key) => ({
    key,
    name: KNOWN_MCP_APP_NAMES[key],
    allowed: config ? isKnownKeyAllowed(config, key) : true
  })),
  allowOtherApps: config?.allowOtherApps ?? true
});

// The first save stores every app recognized at that moment, so turning off Other apps later never turns off an app
// that was listed when the project saved its choice. Only an app recognized in a later release follows Other apps.
export const createConfig = (patch: TAllowedAppsPatch): TAllowedAppsConfig => ({
  apps: Object.fromEntries(KNOWN_KEYS.map((key) => [key, patch.apps?.[key] ?? true])),
  allowOtherApps: patch.allowOtherApps ?? true
});

export const applyPatch = (config: TAllowedAppsConfig, patch: TAllowedAppsPatch): TAllowedAppsConfig => ({
  apps: { ...config.apps, ...onlyBooleans(patch.apps ?? {}) },
  allowOtherApps: patch.allowOtherApps ?? config.allowOtherApps
});

// The audit names only the switches a save actually flipped, so re-sending a value that is already set logs nothing.
export const changedSwitches = (before: TAllowedAppsConfig | null, patch: TAllowedAppsPatch): TAllowedAppsPatch => {
  const current = resolveAllowedApps(before);
  const apps = Object.fromEntries(
    Object.entries(onlyBooleans(patch.apps ?? {})).filter(
      ([key, allowed]) => current.apps.find((app) => app.key === key)?.allowed !== allowed
    )
  );
  return {
    ...(Object.keys(apps).length > 0 && { apps }),
    ...(patch.allowOtherApps !== undefined &&
      patch.allowOtherApps !== current.allowOtherApps && { allowOtherApps: patch.allowOtherApps })
  };
};

export const appNotAllowedMessage = ({
  projectName,
  clientId,
  clientName,
  host
}: {
  projectName: string;
  clientId: string;
  clientName: string;
  host: string | null;
}) => {
  const known = findKnownMcpApp(clientId);
  if (known) return `Project ${projectName} doesn't allow ${known.name}. Ask a project admin if you need it.`;
  const app = host ? `${clientName} (${host})` : clientName;
  return `Project ${projectName} doesn't allow apps Infisical doesn't recognize, such as ${app}. Ask a project admin if you need it.`;
};

export const appNoLongerAllowedMessage = (clientId: string) => {
  const known = findKnownMcpApp(clientId);
  return `${known ? known.name : "This app"} isn't allowed in this project anymore.`;
};
