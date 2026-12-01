import { TStoreLocks } from "@app/domains/lib/transactions";

// Telling a project's other admins when an org admin grants themself access. A router dependency called after commit
// until In-app Notifications provides an implementation (or consumes an event).
export type TProjectAccessNotifier = {
  notifyOrgAdminSelfGrant(input: {
    project: { id: string; name: string; orgId: string };
    orgAdminUserId: string;
  }): Promise<void>;
};

// Project Management owns no tables in CE. Its runner only opens the transaction that Projects Core and Access
// Control join through their within(tx).
export type TProjectManagementStores = { locks: TStoreLocks };
