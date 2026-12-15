import { RuleViolationError } from "@app/domains/lib/errors";

import { LdapGroupMap } from "./ldap-group-map";

describe("LdapGroupMap", () => {
  describe("matchCn", () => {
    test("should prefer an exact match over case variants", () => {
      // Action
      const matched = LdapGroupMap.matchCn("Engineers", ["engineers", "Engineers", "ENGINEERS"]);

      // Assert
      expect(matched).toBe("Engineers");
    });

    test("should take the directory's spelling when one case variant matches", () => {
      // Action
      const matched = LdapGroupMap.matchCn("engineers", ["Engineers", "Engineers", "Sales"]);

      // Assert
      expect(matched).toBe("Engineers");
    });

    test("should refuse a CN that matches several case variants and none exactly", () => {
      // Action
      const match = () => LdapGroupMap.matchCn("engineers", ["Engineers", "ENGINEERS"]);

      // Assert
      expect(match).toThrow(RuleViolationError);
      expect(match).toThrow(
        "Multiple LDAP groups match CN 'engineers' case-insensitively: Engineers, ENGINEERS. Enter the exact CN of the intended group."
      );
    });

    test("should find nothing for a CN the directory doesn't have", () => {
      // Action
      const matched = LdapGroupMap.matchCn("Engineers", ["Sales"]);

      // Assert
      expect(matched).toBeNull();
    });
  });

  test("should pick the groups whose CN the member belongs to, ignoring case", () => {
    // Setup
    const maps = [
      LdapGroupMap.create({ ldapConfigId: "ldap-1", ldapGroupCN: "Engineers", groupId: "group-1" }),
      LdapGroupMap.create({ ldapConfigId: "ldap-1", ldapGroupCN: "Sales", groupId: "group-2" }),
      LdapGroupMap.create({ ldapConfigId: "ldap-1", ldapGroupCN: "Engineers", groupId: "group-3" })
    ];

    // Action
    const groupIds = LdapGroupMap.groupIdsFor(maps, ["engineers", "Admins"]);

    // Assert
    expect(groupIds).toEqual(["group-1", "group-3"]);
  });
});
