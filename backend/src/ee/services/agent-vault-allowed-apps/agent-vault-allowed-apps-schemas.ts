import { z } from "zod";

import { AGENT_VAULT } from "@app/lib/api-docs";

import { AgentVaultKnownMcpApp } from "../agent-vault/agent-vault-known-mcp-apps";

export const AgentVaultAllowedAppsUpdateSchema = z
  .object({
    apps: z
      .record(z.nativeEnum(AgentVaultKnownMcpApp), z.boolean())
      .refine((apps) => Object.keys(apps).length > 0, "Name at least one app to change, or leave out apps")
      .optional()
      .describe(AGENT_VAULT.ALLOWED_APPS.updateApps),
    allowOtherApps: z.boolean().optional().describe(AGENT_VAULT.ALLOWED_APPS.updateAllowOtherApps)
  })
  .refine((body) => body.apps !== undefined || body.allowOtherApps !== undefined, {
    message: "Send apps, allowOtherApps or both"
  });

export const AgentVaultAllowedAppsResponseSchema = z.object({
  allowedApps: z.object({
    apps: z
      .object({
        key: z.nativeEnum(AgentVaultKnownMcpApp).describe(AGENT_VAULT.ALLOWED_APPS.key),
        name: z.string().describe(AGENT_VAULT.ALLOWED_APPS.name),
        allowed: z.boolean().describe(AGENT_VAULT.ALLOWED_APPS.allowed)
      })
      .array()
      .describe(AGENT_VAULT.ALLOWED_APPS.apps),
    allowOtherApps: z.boolean().describe(AGENT_VAULT.ALLOWED_APPS.allowOtherApps)
  })
});
