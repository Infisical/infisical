import { TActorInput } from "@app/lib/types";

export type TLDAPConfig = {
  id: string;
  organization: string;
  isActive: boolean;
  url: string;
  bindDN: string;
  bindPass: string;
  uniqueUserAttribute: string;
  searchBase: string;
  groupSearchBase: string;
  groupSearchFilter: string;
  caCert: string;
  clientCertificate?: string;
  clientKeyCertificate?: string;
};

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

export type TLdapLoginDTO = {
  ldapConfigId: string;
  externalId: string;
  username: string;
  firstName: string;
  lastName: string;
  email: string;
  orgId: string;
  ip: string;
  userAgent: string;
  groups?: {
    dn: string;
    cn: string;
  }[];
  callbackPort?: number;
};
