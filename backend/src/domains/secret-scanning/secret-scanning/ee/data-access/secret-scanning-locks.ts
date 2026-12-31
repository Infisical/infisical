import { pgAdvisoryLockHashText } from "@app/lib/crypto/hashtext";

// Frozen: pods of the previous release take these exact ids. Changing one would let an old and a new pod each create a
// finding for the same value during a deploy.
export const SECRET_SCANNING_LOCK_IDS = {
  findingLocations: (resourceId: string) => pgAdvisoryLockHashText(`secret-scanning-finding-locations:${resourceId}`),
  findingValues: (projectId: string) => pgAdvisoryLockHashText(`secret-scanning-finding-values:${projectId}`)
};
