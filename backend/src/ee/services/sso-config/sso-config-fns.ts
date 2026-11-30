import { ConflictError } from "@app/lib/errors";
import { SsoProvider } from "@app/lib/types";

type TSsoConfigLookup = {
  findOne: (filter: { orgId: string; isActive: boolean }) => Promise<unknown>;
};

// An organization signs in through one SSO method at a time (SAML, OIDC or LDAP). Inactive configs of
// other methods are allowed, so a method can be prepared before it replaces the active one.
export const assertNoOtherActiveSsoMethod = async ({
  orgId,
  method,
  otherMethods
}: {
  orgId: string;
  method: SsoProvider;
  otherMethods: Partial<Record<SsoProvider, TSsoConfigLookup>>;
}) => {
  const lookups = Object.entries(otherMethods) as [SsoProvider, TSsoConfigLookup][];
  const activeConfigs = await Promise.all(lookups.map(([, dal]) => dal.findOne({ orgId, isActive: true })));

  const activeIndex = activeConfigs.findIndex(Boolean);
  if (activeIndex === -1) return;

  const [activeProvider] = lookups[activeIndex];
  const newName = method.toUpperCase();
  const activeName = activeProvider.toUpperCase();
  throw new ConflictError({
    message: `Cannot activate ${newName} SSO because ${activeName} SSO is active for this organization. Deactivate ${activeName} SSO first.`
  });
};
