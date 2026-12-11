import { TEntitlementOrg, TEntitlementsResponse } from "../../ce/services/helpers/license-server-types";

export type TLicenseServerEntitlements = {
  // Null when the License Server is not configured or cannot be read.
  getEntitlements(org: TEntitlementOrg): Promise<TEntitlementsResponse | null>;
  // Self-hosted: drops the cached token so the next call exchanges the key again, sending the instance's org.
  renewInstanceToken(): void;
};
