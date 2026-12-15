import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import { IntuneRevocationErrorCode } from "./microsoft-intune-connection-enums";
import {
  MicrosoftIntuneConnectionClientSecretOutputCredentialsSchema,
  MicrosoftIntuneConnectionSchema,
  ValidateMicrosoftIntuneConnectionCredentialsSchema
} from "./microsoft-intune-connection-schemas";

export type TMicrosoftIntuneConnection = z.infer<typeof MicrosoftIntuneConnectionSchema>;

export type TMicrosoftIntuneConnectionInput = z.infer<typeof ValidateMicrosoftIntuneConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.MicrosoftIntune;
  };

export type TValidateMicrosoftIntuneConnectionCredentialsSchema =
  typeof ValidateMicrosoftIntuneConnectionCredentialsSchema;

export type TMicrosoftIntuneConnectionConfig = DiscriminativePick<
  TMicrosoftIntuneConnectionInput,
  "method" | "app" | "credentials"
> & {
  orgId: string;
};

export type TMicrosoftIntuneConnectionCredentials = z.infer<
  typeof MicrosoftIntuneConnectionClientSecretOutputCredentialsSchema
>;

export type TMicrosoftEntraTokenResponse = {
  token_type: string;
  expires_in: number;
  access_token: string;
};

export type TMicrosoftGraphServicePrincipalEndpoint = {
  id: string;
  providerName?: string;
  providerResourceId?: string;
  uri: string;
};

export type TMicrosoftGraphServicePrincipalEndpointsResponse = {
  value: TMicrosoftGraphServicePrincipalEndpoint[];
};

export type TIntuneScepValidationResponse = {
  code?: string;
  errorDescription?: string;
};

export type TIntuneRevocationRequest = {
  requestContext: string;
  serialNumber: string;
  issuerName?: string | null;
};

export type TIntuneRevocationResult = {
  requestContext: string;
  succeeded: boolean;
  errorCode: IntuneRevocationErrorCode;
  errorMessage: string | null;
};
