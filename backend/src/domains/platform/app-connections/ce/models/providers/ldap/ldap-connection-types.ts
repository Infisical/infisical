import { z } from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { AppConnectionProvider } from "../../app-connection-enums";
import {
  CreateLdapConnectionSchema,
  LdapConnectionSchema,
  ValidateLdapConnectionCredentialsSchema
} from "./ldap-connection-schemas";

export type TLdapConnection = z.infer<typeof LdapConnectionSchema>;

export type TLdapConnectionInput = z.infer<typeof CreateLdapConnectionSchema> & {
  app: AppConnectionProvider.LDAP;
};

export type TValidateLdapConnectionCredentialsSchema = typeof ValidateLdapConnectionCredentialsSchema;

export type TLdapConnectionConfig = DiscriminativePick<
  TLdapConnectionInput,
  "method" | "app" | "credentials" | "gatewayId" | "gatewayPoolId"
> & {
  orgId: string;
};
