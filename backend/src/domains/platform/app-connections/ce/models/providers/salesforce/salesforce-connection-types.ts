import { z } from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import {
  SalesforceConnectionSchema,
  ValidateSalesforceConnectionCredentialsSchema
} from "./salesforce-connection-schemas";

export type TSalesforceConnection = z.infer<typeof SalesforceConnectionSchema>;

export type TSalesforceConnectionInput = z.infer<typeof ValidateSalesforceConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.Salesforce;
  };

export type TValidateSalesforceConnectionCredentialsSchema = typeof ValidateSalesforceConnectionCredentialsSchema;

export type TSalesforceConnectionConfig = DiscriminativePick<
  TSalesforceConnection,
  "method" | "app" | "credentials"
> & {
  orgId: string;
};

export type TSalesforceTokenResponse = {
  access_token: string;
  instance_url: string;
  token_type: string;
  issued_at: string;
  signature?: string;
  scope?: string;
};

export type TSalesforceOauthApp = {
  identifier: string;
  developerName: string;
};

export type TSalesforceOauthUsageResponse = {
  apps: Array<{
    identifier: string;
    developerName: string;
  }>;
  currentPageUrl: string;
  nextPageUrl?: string | null;
};
