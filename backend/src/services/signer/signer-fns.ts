import type { TActorContext } from "@app/domains/lib/actor-context";
import { NotFoundError } from "@app/lib/errors";

// Another org's signer answers the same 404 as a missing one, so a caller can't learn which IDs exist.
export const assertSignerInActorOrg = <T extends { ownerOrgId: string }>(
  signer: T | undefined,
  signerId: string,
  actor: TActorContext
): T => {
  if (!signer || signer.ownerOrgId !== actor.org.id) {
    throw new NotFoundError({ message: `Signer with ID '${signerId}' not found` });
  }
  return signer;
};
