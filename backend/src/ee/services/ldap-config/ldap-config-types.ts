import { TActorInput } from "@app/lib/types";

export const LDAP_CONFIG_AUDIT_FIELDS = [
  "isActive",
  "url",
  "bindDN",
  "searchBase",
  "searchFilter",
  "uniqueUserAttribute",
  "groupSearchBase",
  "groupSearchFilter"
] as const;

export type TLdapConfigAuditFields = Pick<TCreateLdapCfgDTO, (typeof LDAP_CONFIG_AUDIT_FIELDS)[number]>;

export type TCreateLdapCfgDTO = {
  isActive: boolean;
  url: string;
  bindDN: string;
  bindPass: string;
  uniqueUserAttribute: string;
  searchBase: string;
  searchFilter: string;
  groupSearchBase: string;
  groupSearchFilter: string;
  caCert: string;
  clientCertificate: string;
  clientKeyCertificate: string;
} & TActorInput;
