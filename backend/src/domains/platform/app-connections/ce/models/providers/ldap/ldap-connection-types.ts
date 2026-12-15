import { z } from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import { LdapConnectionSchema, ValidateLdapConnectionCredentialsSchema } from "./ldap-connection-schemas";

export type TLdapConnection = z.infer<typeof LdapConnectionSchema>;

export type TLdapConnectionInput = z.infer<typeof ValidateLdapConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.LDAP;
  };

export type TValidateLdapConnectionCredentialsSchema = typeof ValidateLdapConnectionCredentialsSchema;

export type TLdapConnectionConfig = DiscriminativePick<
  TLdapConnectionInput,
  "method" | "app" | "credentials" | "gatewayId" | "gatewayPoolId"
> & {
  orgId: string;
};
