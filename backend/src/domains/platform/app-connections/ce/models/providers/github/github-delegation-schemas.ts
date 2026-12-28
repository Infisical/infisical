import { z } from "zod";

export const GitHubRepositoryIdSchema = z.number().int().positive().safe();
export const GitHubRepositoryIdsSchema = z
  .array(GitHubRepositoryIdSchema)
  .min(1)
  .max(500)
  .refine((ids) => new Set(ids).size === ids.length, "Select each repository only once");

const permissions = z.object({ contents: z.enum(["read", "write"]) }).strict();

export const GitHubDelegationCredentialSchema = z
  .object({
    type: z.literal("github-app"),
    connectionId: z.string().uuid(),
    repositories: z.object({ type: z.literal("selected"), ids: GitHubRepositoryIdsSchema }).strict(),
    permissions,
    maxSessionSeconds: z.number().int().min(60).max(3600)
  })
  .strict();

export const GitHubDelegationPermissionsSchema = permissions.extend({ metadata: z.literal("read") });

export type TGitHubDelegationCredential = z.infer<typeof GitHubDelegationCredentialSchema>;
export type TGitHubDelegationScope = {
  accountId: number;
  repositories: { id: number; fullName: string }[];
  permissions: z.infer<typeof GitHubDelegationPermissionsSchema>;
};
