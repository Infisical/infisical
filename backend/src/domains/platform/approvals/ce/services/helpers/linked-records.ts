import { RuleViolationError } from "@app/domains/lib/errors";

import { TAutoApprovalEvidence } from "../../models/auto-approval-types";
import { TApprovalsLocks, TLinkedRecord } from "../dependencies";

type TClaimedRecord = TAutoApprovalEvidence["inputs"][number];

// Takes the linked-record locks for the records an auto-approval claims, then refuses when another request of the
// policy already used one. The caller's transaction holds the locks until it commits.
export const claimUnusedLinkedRecords = async ({
  locks,
  policyId,
  records,
  isUsed
}: {
  locks: Pick<TApprovalsLocks, "linkedRecords">;
  policyId: string;
  records: TClaimedRecord[];
  isUsed: (record: TLinkedRecord) => Promise<boolean>;
}): Promise<void> => {
  if (!records.length) return;
  await locks.linkedRecords(policyId, records);
  const used = await Promise.all(
    records.map(async (record) =>
      (await isUsed({
        policyId,
        connectionId: record.connectionId,
        subject: record.subject,
        stableId: record.stableId,
        recordId: record.id
      }))
        ? record
        : null
    )
  );
  const taken = used.find(Boolean);
  if (taken) {
    throw new RuleViolationError({ message: `${taken.label} ${taken.id} was just used for another request` });
  }
};
