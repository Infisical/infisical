import { z } from "zod";

import { AGENT_VAULT_GITHUB } from "@app/lib/api-docs/agent-vault-github";

export const GitHubRepositoryIdSchema = z.number().int().positive().safe();
export const GitHubRepositoryIdsSchema = z
  .array(GitHubRepositoryIdSchema)
  .min(1)
  .max(500)
  .refine((ids) => new Set(ids).size === ids.length, "Select each repository only once");

const permissions = z.object({ contents: z.enum(["read", "write"]).describe(AGENT_VAULT_GITHUB.contents) }).strict();

export const GitHubDelegationCredentialSchema = z
  .object({
    type: z.literal("github-app").describe(AGENT_VAULT_GITHUB.credentialType),
    connectionId: z.string().uuid().toLowerCase().describe(AGENT_VAULT_GITHUB.connectionId),
    repositories: z
      .object({
        type: z.literal("selected").describe(AGENT_VAULT_GITHUB.repositoriesType),
        ids: GitHubRepositoryIdsSchema.describe(AGENT_VAULT_GITHUB.repositoryIds)
      })
      .strict()
      .describe(AGENT_VAULT_GITHUB.repositories),
    permissions: permissions.describe(AGENT_VAULT_GITHUB.permissions),
    maxSessionSeconds: z.number().int().min(60).max(3600).describe(AGENT_VAULT_GITHUB.maxSessionSeconds)
  })
  .strict();

export const GitHubDelegationPermissionsSchema = permissions.extend({
  metadata: z.literal("read").describe(AGENT_VAULT_GITHUB.metadata)
});

export type TGitHubDelegationCredential = z.infer<typeof GitHubDelegationCredentialSchema>;
export type TGitHubDelegationScope = {
  accountId: number;
  repositories: { id: number; fullName: string }[];
  permissions: z.infer<typeof GitHubDelegationPermissionsSchema>;
};
