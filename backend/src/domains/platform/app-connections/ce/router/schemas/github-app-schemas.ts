import { z } from "zod";

export const GitHubAppSummarySchema = z.object({
  id: z.string().uuid().nullable(),
  orgId: z.string().uuid(),
  projectId: z.string().nullable(),
  name: z.string(),
  appId: z.string(),
  slug: z.string(),
  clientId: z.string().nullable(),
  owner: z.string().nullable(),
  host: z.string().nullable(),
  instanceType: z.enum(["cloud", "server"]).nullable(),
  connectionCount: z.number(),
  createdAt: z.date().nullable(),
  updatedAt: z.date().nullable()
});

export const InitiateGitHubManifestSchema = z
  .object({
    name: z.string().trim().min(1).max(64),
    instanceType: z.enum(["cloud", "server"]).default("cloud"),
    githubOrg: z.string().trim().optional(),
    githubHost: z.string().trim().optional(),
    installState: z.string().trim().min(1),
    projectId: z.string().trim().optional(),
    gatewayId: z.string().uuid().optional(),
    gatewayPoolId: z.string().uuid().optional()
  })
  .refine((data) => !(data.gatewayId && data.gatewayPoolId), {
    message: "Cannot specify both a gateway and a gateway pool",
    path: ["gatewayPoolId"]
  });
