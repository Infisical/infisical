import { TTransaction } from "@app/domains/lib/transactions";

import { hookOf, TApprovalGrantView, TApprovalRequestView, TApprovalType } from "../dependencies";

// Call it in the transaction that writes the grant, everywhere one is issued, so an approval never commits without
// its access.
export const applyGrantWithin = async (
  tx: TTransaction,
  type: Pick<TApprovalType, "outcome">,
  args: { request: TApprovalRequestView; grant: TApprovalGrantView }
): Promise<void> => {
  if (type.outcome.kind !== "grant") return;
  await hookOf(type.outcome.applyInTransaction)?.(tx, args);
};

// Call it in the transaction that revokes the grants, and the returned callback once that commits.
export const endRevokedAccessWithin = async (
  tx: TTransaction,
  type: Pick<TApprovalType, "outcome"> | undefined,
  { grants, actorId }: { grants: TApprovalGrantView[]; actorId: string }
): Promise<() => void> => {
  const revoke = type?.outcome.kind === "grant" ? hookOf(type.outcome.revokeInTransaction) : undefined;
  const signals: (() => void)[] = [];
  for (const grant of revoke ? grants : []) {
    // eslint-disable-next-line no-await-in-loop
    signals.push(await revoke!(tx, { grant, actorId }));
  }
  return () => signals.forEach((send) => send());
};
