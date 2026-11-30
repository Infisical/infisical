// Tells a project's other admins that an org admin made themself its admin. Called after the grant committed, only
// when it created the membership.
export type TProjectAccessNotifier = {
  notifyOrgAdminSelfGrant(input: {
    project: { id: string; name: string; orgId: string };
    orgAdminUserId: string;
  }): Promise<void>;
};
