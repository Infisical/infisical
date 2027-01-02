package models

// DeletionOrg is an organization named in a deletion assessment.
type DeletionOrg struct {
	ID   string
	Name string
}

// AdminOrg is an organization the user is the last admin of; RootOrgID is empty for a root org.
type AdminOrg struct {
	ID        string
	Name      string
	RootOrgID string
}

// AccountDeletion is whether a user may delete their own account, and which organizations go with it.
// Spec: backend/src/domains/platform/user-accounts/ce/models/account-deletion.ts.
type AccountDeletion struct {
	isOnlyServerAdmin bool
	lastMemberOrgs    []DeletionOrg
	lastAdminOrgs     []DeletionOrg
}

// AssessAccountDeletion drops last-admin orgs that are deleted with the account, or whose root is: sub-orgs cascade.
func AssessAccountDeletion(isOnlyServerAdmin bool, lastMemberOrgs []DeletionOrg, lastAdminOrgs []AdminOrg) *AccountDeletion {
	deleted := make(map[string]bool, len(lastMemberOrgs))
	for _, org := range lastMemberOrgs {
		deleted[org.ID] = true
	}
	blocking := []DeletionOrg{}
	for _, org := range lastAdminOrgs {
		if deleted[org.ID] || (org.RootOrgID != "" && deleted[org.RootOrgID]) {
			continue
		}
		blocking = append(blocking, DeletionOrg{ID: org.ID, Name: org.Name})
	}
	members := append([]DeletionOrg{}, lastMemberOrgs...)
	return &AccountDeletion{isOnlyServerAdmin: isOnlyServerAdmin, lastMemberOrgs: members, lastAdminOrgs: blocking}
}

func (d *AccountDeletion) CanDelete() bool {
	return !d.isOnlyServerAdmin && len(d.lastAdminOrgs) == 0
}

func (d *AccountDeletion) IsOnlyServerAdmin() bool { return d.isOnlyServerAdmin }

func (d *AccountDeletion) LastMemberOrgs() []DeletionOrg {
	return append([]DeletionOrg{}, d.lastMemberOrgs...)
}

func (d *AccountDeletion) LastAdminOrgs() []DeletionOrg {
	return append([]DeletionOrg{}, d.lastAdminOrgs...)
}
