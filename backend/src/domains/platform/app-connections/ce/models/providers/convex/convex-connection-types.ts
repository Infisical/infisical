import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { AppConnectionProvider } from "../../app-connection-enums";
import {
  ConvexConnectionSchema,
  CreateConvexConnectionSchema,
  ValidateConvexConnectionCredentialsSchema
} from "./convex-connection-schemas";

export type TConvexConnection = z.infer<typeof ConvexConnectionSchema>;

export type TConvexConnectionInput = z.infer<typeof CreateConvexConnectionSchema> & {
  app: AppConnectionProvider.Convex;
};

export type TValidateConvexConnectionCredentialsSchema = typeof ValidateConvexConnectionCredentialsSchema;

export type TConvexConnectionConfig = DiscriminativePick<TConvexConnectionInput, "method" | "app" | "credentials"> & {
  orgId: string;
};

export type TConvexDeployment = {
  name: string;
  type: string;
};

export type TConvexApiDeployment = {
  name: string;
  deploymentType: string;
  deploymentUrl?: string;
};
