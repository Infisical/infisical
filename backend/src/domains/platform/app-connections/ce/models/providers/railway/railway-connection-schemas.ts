import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { RailwayConnectionMethod } from "./railway-connection-constants";

export const RailwayConnectionMethodSchema = z
  .nativeEnum(RailwayConnectionMethod)
  .describe(AppConnections.CREATE(AppConnectionProvider.Railway).method);

export const RailwayConnectionAccessTokenCredentialsSchema = z.object({
  apiToken: z
    .string()
    .trim()
    .min(1, "API Token required")
    .max(255)
    .describe(AppConnections.CREDENTIALS.RAILWAY.apiToken)
});

const BaseRailwayConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Railway)
});

export const RailwayConnectionSchema = BaseRailwayConnectionSchema.extend({
  method: RailwayConnectionMethodSchema,
  credentials: RailwayConnectionAccessTokenCredentialsSchema
});

export const ValidateRailwayConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: RailwayConnectionMethodSchema,
    credentials: RailwayConnectionAccessTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Railway).credentials
    )
  })
]);

export const RailwayResourceSchema = z.object({
  node: z.object({
    id: z.string(),
    name: z.string()
  })
});

export const RailwayProjectEdgeSchema = z.object({
  node: z.object({
    id: z.string(),
    name: z.string(),
    services: z.object({
      edges: z.array(RailwayResourceSchema)
    }),
    environments: z.object({
      edges: z.array(RailwayResourceSchema)
    })
  })
});

export const RailwayProjectsListSchema = z.object({
  projects: z.object({
    edges: z.array(RailwayProjectEdgeSchema)
  })
});

export const RailwayAccountWorkspaceListSchema = z.object({
  me: z.object({
    workspaces: z.array(
      z.object({
        id: z.string(),
        name: z.string()
      })
    )
  })
});

export const RailwayWorkspaceProjectsListSchema = z.object({
  workspace: z.object({
    projects: z.object({
      edges: z.array(RailwayProjectEdgeSchema)
    })
  })
});

export const RailwayGetProjectsByProjectTokenSchema = z.object({
  projectToken: z.object({
    project: RailwayProjectEdgeSchema.shape.node
  })
});

export const RailwayGetSubscriptionTypeSchema = z.object({
  project: z.object({
    subscriptionType: z.enum(["free", "hobby", "pro", "trial"])
  })
});
