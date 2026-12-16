import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { JenkinsConnectionMethod } from "./jenkins-connection-enums";

// Credentials embedded in the URL would be returned with the sanitized connection, and request
// paths are appended to the URL, so a query or fragment would end up in the middle of every request
const isValidInstanceUrl = (value: string) => {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
};

export const JenkinsConnectionApiTokenCredentialsSchema = z.object({
  instanceUrl: z
    .string()
    .trim()
    .min(1, "Instance URL required")
    .max(255)
    .refine(isValidInstanceUrl, "Instance URL must be an http or https URL without credentials, a query, or a fragment")
    .describe(AppConnections.CREDENTIALS.JENKINS.instanceUrl),
  username: z
    .string()
    .trim()
    .min(1, "Username required")
    .max(255)
    .describe(AppConnections.CREDENTIALS.JENKINS.username),
  apiToken: z
    .string()
    .trim()
    .min(1, "API token required")
    .max(255)
    .describe(AppConnections.CREDENTIALS.JENKINS.apiToken)
});

export const BaseJenkinsConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Jenkins)
});

export const JenkinsConnectionSchema = z.discriminatedUnion("method", [
  BaseJenkinsConnectionSchema.extend({
    method: z.literal(JenkinsConnectionMethod.ApiToken),
    credentials: JenkinsConnectionApiTokenCredentialsSchema
  })
]);

export const ValidateJenkinsConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(JenkinsConnectionMethod.ApiToken)
      .describe(AppConnections.CREATE(AppConnectionProvider.Jenkins).method),
    credentials: JenkinsConnectionApiTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Jenkins).credentials
    )
  })
]);
