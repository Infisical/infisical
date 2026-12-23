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

export const runAfterRevoke = async (
  type: Pick<TApprovalType, "outcome"> | undefined,
  args: { grant: TApprovalGrantView; actorId: string }
): Promise<void> => {
  if (type?.outcome.kind === "grant") await hookOf(type.outcome.afterRevoke)?.(args);
};
