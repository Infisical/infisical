import { ExternalIdentity } from "./external-identity";

const alias = (externalId: string, userId: string) => ({ externalId, userId });

describe("ExternalIdentity.resolveAssertedProfileName", () => {
  test("uses the structured claims when the given name is asserted", () => {
    expect(
      ExternalIdentity.resolveAssertedProfileName({ givenName: "Jane", familyName: "Doe", displayName: "Jane Doe" })
    ).toEqual({
      firstName: "Jane",
      lastName: "Doe"
    });
  });

  test("keeps the given name even when no surname is asserted", () => {
    expect(ExternalIdentity.resolveAssertedProfileName({ givenName: "Jane" })).toEqual({
      firstName: "Jane",
      lastName: ""
    });
  });

  // The regression this function exists for: the composite name carries the surname already, so
  // taking the surname from family_name as well rendered it twice ("Jane Doe Doe").
  test("removes the surname from the composite name when the given name is missing", () => {
    expect(ExternalIdentity.resolveAssertedProfileName({ familyName: "Doe", displayName: "Jane Doe" })).toEqual({
      firstName: "Jane",
      lastName: "Doe"
    });
  });

  test("removes a multi-part surname from the composite name", () => {
    expect(
      ExternalIdentity.resolveAssertedProfileName({ familyName: "García López", displayName: "Juan García López" })
    ).toEqual({
      firstName: "Juan",
      lastName: "García López"
    });
  });

  // A family-name-first locale puts the surname at the start, so the suffix match must not fire and
  // the whole name is kept as-is rather than being split on a guess.
  test("keeps the whole composite name when the surname is not a trailing part of it", () => {
    expect(ExternalIdentity.resolveAssertedProfileName({ familyName: "Nagy", displayName: "Nagy János" })).toEqual({
      firstName: "Nagy János",
      lastName: ""
    });
  });

  test("keeps the whole composite name when a suffix follows the surname", () => {
    expect(ExternalIdentity.resolveAssertedProfileName({ familyName: "Doe", displayName: "Jane Doe Jr." })).toEqual({
      firstName: "Jane Doe Jr.",
      lastName: ""
    });
  });

  test("keeps the whole composite name when only part of the surname trails it", () => {
    expect(
      ExternalIdentity.resolveAssertedProfileName({ familyName: "García López", displayName: "Juan López" })
    ).toEqual({
      firstName: "Juan López",
      lastName: ""
    });
  });

  test("keeps the composite name when no surname is asserted", () => {
    expect(ExternalIdentity.resolveAssertedProfileName({ displayName: "Jane Doe" })).toEqual({
      firstName: "Jane Doe",
      lastName: ""
    });
  });

  // Stripping here would leave an empty first name, so the composite is kept whole instead.
  test("keeps the composite name when it consists only of the surname", () => {
    expect(ExternalIdentity.resolveAssertedProfileName({ familyName: "Doe", displayName: "Doe" })).toEqual({
      firstName: "Doe",
      lastName: ""
    });
  });

  test("still resolves when the given name repeats the surname", () => {
    expect(ExternalIdentity.resolveAssertedProfileName({ familyName: "Doe", displayName: "Doe Doe" })).toEqual({
      firstName: "Doe",
      lastName: "Doe"
    });
  });

  test("ignores whitespace-only assertions", () => {
    expect(
      ExternalIdentity.resolveAssertedProfileName({ givenName: "   ", familyName: "  ", displayName: "  Jane Doe  " })
    ).toEqual({
      firstName: "Jane Doe",
      lastName: ""
    });
  });

  // Every one of these attributes is multi-valued in the LDAP schema, so ldapjs returns a string[]
  // for any entry that carries a second value, and an IdP can assert a JSON array just as well.
  test("takes the first value when an assertion is multi-valued", () => {
    expect(
      ExternalIdentity.resolveAssertedProfileName({
        givenName: ["Jane", "Janet"],
        familyName: ["Doe", "Smith"],
        displayName: "Jane Doe"
      })
    ).toEqual({ firstName: "Jane", lastName: "Doe" });
  });

  test("removes the surname from a multi-valued composite name", () => {
    expect(
      ExternalIdentity.resolveAssertedProfileName({ familyName: "Doe", displayName: ["Jane Doe", "jdoe"] })
    ).toEqual({
      firstName: "Jane",
      lastName: "Doe"
    });
  });

  // ldapjs renders an attribute with no values as an empty array rather than omitting it.
  test("ignores empty and whitespace-only values inside an assertion", () => {
    expect(
      ExternalIdentity.resolveAssertedProfileName({
        givenName: [],
        familyName: ["  ", "Doe"],
        displayName: ["Jane Doe"]
      })
    ).toEqual({
      firstName: "Jane",
      lastName: "Doe"
    });
  });

  test("returns null when nothing usable is asserted", () => {
    expect(ExternalIdentity.resolveAssertedProfileName({})).toBeNull();
    expect(ExternalIdentity.resolveAssertedProfileName({ familyName: "Doe" })).toBeNull();
    expect(
      ExternalIdentity.resolveAssertedProfileName({ givenName: null, familyName: null, displayName: null })
    ).toBeNull();
    expect(ExternalIdentity.resolveAssertedProfileName({ givenName: [], familyName: [], displayName: [] })).toBeNull();
  });
});

describe("ExternalIdentity.resolveAliasUserIds", () => {
  test("resolves an identifier to the user its alias points at", () => {
    const { userIdByIdentifier, ambiguousIdentifiers } = ExternalIdentity.resolveAliasUserIds({
      identifiers: ["m249913@one.example.com"],
      aliases: [alias("m249913@one.example.com", "user-1")]
    });

    expect(userIdByIdentifier.get("m249913@one.example.com")).toBe("user-1");
    expect(ambiguousIdentifiers).toEqual([]);
  });

  // externalId is case-sensitive (OIDC Core says so for `sub`), so a differently-cased identifier
  // is a different subject and must not resolve.
  test("does not match an identifier whose case differs from the stored externalId", () => {
    const { userIdByIdentifier, ambiguousIdentifiers } = ExternalIdentity.resolveAliasUserIds({
      identifiers: ["m249913@one.example.com"],
      aliases: [alias("M249913@One.Example.com", "user-1")]
    });

    expect(userIdByIdentifier.size).toBe(0);
    expect(ambiguousIdentifiers).toEqual([]);
  });

  test("treats one user holding several aliases under the same externalId as one account", () => {
    const { userIdByIdentifier, ambiguousIdentifiers } = ExternalIdentity.resolveAliasUserIds({
      identifiers: ["upn@example.com"],
      aliases: [alias("upn@example.com", "user-1"), alias("upn@example.com", "user-1")]
    });

    expect(userIdByIdentifier.get("upn@example.com")).toBe("user-1");
    expect(ambiguousIdentifiers).toEqual([]);
  });

  test("reports an identifier that reaches two distinct users as ambiguous and resolves it to nobody", () => {
    const { userIdByIdentifier, ambiguousIdentifiers } = ExternalIdentity.resolveAliasUserIds({
      identifiers: ["upn@example.com"],
      aliases: [alias("upn@example.com", "user-1"), alias("upn@example.com", "user-2")]
    });

    expect(userIdByIdentifier.has("upn@example.com")).toBe(false);
    expect(ambiguousIdentifiers).toEqual(["upn@example.com"]);
  });

  // Counterpart to the test above: matching is exact, so case-variant aliases on two different
  // people are two different subjects, not an ambiguity.
  test("keeps case-variant aliases on different accounts distinct rather than ambiguous", () => {
    const { userIdByIdentifier, ambiguousIdentifiers } = ExternalIdentity.resolveAliasUserIds({
      identifiers: ["upn@example.com"],
      aliases: [alias("UPN@Example.com", "user-1"), alias("upn@example.com", "user-2")]
    });

    expect(userIdByIdentifier.get("upn@example.com")).toBe("user-2");
    expect(ambiguousIdentifiers).toEqual([]);
  });

  test("leaves an identifier with no alias unresolved", () => {
    const { userIdByIdentifier, ambiguousIdentifiers } = ExternalIdentity.resolveAliasUserIds({
      identifiers: ["nobody@example.com"],
      aliases: [alias("upn@example.com", "user-1")]
    });

    expect(userIdByIdentifier.size).toBe(0);
    expect(ambiguousIdentifiers).toEqual([]);
  });

  test("handles empty inputs", () => {
    expect(ExternalIdentity.resolveAliasUserIds({ identifiers: [], aliases: [] })).toEqual({
      userIdByIdentifier: new Map(),
      ambiguousIdentifiers: []
    });
  });
});
