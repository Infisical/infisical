import {
  describeLdapGroupMapStoreContract,
  inMemoryLdapGroupMapStoreFixture
} from "../testing/ldap-group-map-store-contract";

describeLdapGroupMapStoreContract("in memory", inMemoryLdapGroupMapStoreFixture);
