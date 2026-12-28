import { TStoreLocks } from "@app/domains/lib/transactions";

// Routes call it after the grant commits. Built outside the domain (projectAccessNotifierFactory): it uses legacy SMTP.
export type TProjectAccessNotifier = {
  notifyOrgAdminSelfGrant(input: {
    project: { id: string; name: string; orgId: string };
    orgAdminUserId: string;
  }): Promise<void>;
};

// No tables in CE. The runner only opens the tx that Projects Core and Access Control join via within(tx).
export type TProjectManagementStores = { locks: TStoreLocks };

// Secrets' folder access listing caches who can reach a project; a membership change must bump its version.
export type TFolderAccessRosterCache = {
  // Never throws: a failed bump only leaves the listing stale until its cache expires.
  invalidate(projectId: string): Promise<void>;
};
