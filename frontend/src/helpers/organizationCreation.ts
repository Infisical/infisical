import type { QueryClient } from "@tanstack/react-query";

import { SessionStorageKeys } from "@app/const";
import { MfaMethod } from "@app/hooks/api/auth/types";
import { organizationKeys } from "@app/hooks/api/organization/queries";

// The no-org route may have cached an empty, inactive organization list.
// Invalidating it alone does not make ensureQueryData fetch the new membership.
export const clearCreatedOrganizationListCache = (queryClient: QueryClient) => {
  queryClient.removeQueries({
    queryKey: organizationKeys.getUserOrganizationsWithSubOrgs,
    exact: true
  });
};

export const prepareCreatedOrganizationMfaHandoff = (
  queryClient: QueryClient,
  organizationId: string,
  { token, mfaMethod }: { token: string; mfaMethod?: MfaMethod }
) => {
  clearCreatedOrganizationListCache(queryClient);
  sessionStorage.setItem(SessionStorageKeys.MFA_TEMP_TOKEN, token);

  // Match the normal organization-selection MFA handoff. Never put the token in the URL.
  return { org_id: organizationId, mfa_method: mfaMethod ?? MfaMethod.EMAIL };
};
