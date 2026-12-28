// What identity providers assert about a person, read the way every provider's sign-in reads it.

// Every one of these is multi-valued in the LDAP schema, so ldapjs hands back a string[] whenever
// the entry carries more than one value, and an IdP can assert a JSON array just as well.
type TAssertedName = string | string[] | null;

type TAssertedProfile = {
  // OIDC `given_name` / LDAP `givenName`.
  givenName?: TAssertedName;
  // OIDC `family_name` / LDAP `sn`.
  familyName?: TAssertedName;
  // The composite display name: OIDC `name` / LDAP `cn`.
  displayName?: TAssertedName;
};

export type TAliasUserIdsInput = {
  identifiers: string[];
  aliases: { externalId: string; userId: string }[];
};

export class ExternalIdentity {
  private constructor() {}

  static resolveAssertedProfileName({
    givenName,
    familyName,
    displayName
  }: TAssertedProfile): { firstName: string; lastName: string } | null {
    const firstValue = (value?: TAssertedName) =>
      (Array.isArray(value) ? value.find((entry) => entry?.trim()) : value)?.trim();

    const given = firstValue(givenName);
    const family = firstValue(familyName);
    const display = firstValue(displayName);

    if (given) return { firstName: given, lastName: family || "" };
    if (!display) return null;

    if (family && display.endsWith(` ${family}`)) {
      const remainder = display.slice(0, -(family.length + 1)).trim();
      if (remainder) return { firstName: remainder, lastName: family };
    }

    return { firstName: display, lastName: "" };
  }

  static resolveAliasUserIds({ identifiers, aliases }: TAliasUserIdsInput) {
    // externalId is case-sensitive, so don't fold it. Folding could collapse two different IdP
    // subjects onto one identifier.
    const userIdsByExternalId = new Map<string, Set<string>>();
    aliases.forEach((alias) => {
      const userIds = userIdsByExternalId.get(alias.externalId);
      if (userIds) {
        userIds.add(alias.userId);
      } else {
        userIdsByExternalId.set(alias.externalId, new Set([alias.userId]));
      }
    });

    const userIdByIdentifier = new Map<string, string>();
    const ambiguousIdentifiers: string[] = [];

    identifiers.forEach((identifier) => {
      const matchedUserIds = userIdsByExternalId.get(identifier);
      if (!matchedUserIds?.size) return;

      // Several aliases on the same user (an OIDC row plus a SAML row) is one account, not a
      // conflict. Two different users is a real conflict, and guessing wrong grants access to the
      // wrong person, so bail.
      if (matchedUserIds.size > 1) {
        ambiguousIdentifiers.push(identifier);
        return;
      }

      const [userId] = [...matchedUserIds];
      userIdByIdentifier.set(identifier, userId);
    });

    return { userIdByIdentifier, ambiguousIdentifiers };
  }
}
