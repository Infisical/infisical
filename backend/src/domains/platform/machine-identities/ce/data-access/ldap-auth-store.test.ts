import { LdapAuth, TLdapAuthRecord } from "../models/ldap-auth";
import { describeAuthMethodStoreContract, inMemoryIdentityId } from "../testing/auth-method-store-contract";
import { InMemoryAuthMethodStore } from "../testing/in-memory-auth-method-store";
import { ldapAuthFactory } from "../testing/ldap-auth-factory";

describeAuthMethodStoreContract(
  "LdapAuthStore contract: in memory",
  async () => ({
    store: new InMemoryAuthMethodStore((record: TLdapAuthRecord) => LdapAuth.restore(record)),
    newIdentityId: inMemoryIdentityId
  }),
  ldapAuthFactory
);
