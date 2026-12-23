import { z } from "zod";

import { TLdapConnection } from "@app/domains/platform/app-connections/ce/module";

import {
  CreateLdapPasswordRotationSchema,
  LdapPasswordRotationGeneratedCredentialsSchema,
  LdapPasswordRotationListItemSchema,
  LdapPasswordRotationSchema
} from "./ldap-password-rotation-schemas";

export enum LdapPasswordRotationMethod {
  ConnectionPrincipal = "connection-principal",
  TargetPrincipal = "target-principal"
}

export type TLdapPasswordRotation = z.infer<typeof LdapPasswordRotationSchema>;

export type TLdapPasswordRotationInput = z.infer<typeof CreateLdapPasswordRotationSchema>;

export type TLdapPasswordRotationListItem = z.infer<typeof LdapPasswordRotationListItemSchema>;

export type TLdapPasswordRotationWithConnection = TLdapPasswordRotation & {
  connection: TLdapConnection;
};

export type TLdapPasswordRotationGeneratedCredentials = z.infer<typeof LdapPasswordRotationGeneratedCredentialsSchema>;
