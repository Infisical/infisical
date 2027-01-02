package models

import "github.com/infisical/api/internal/platform/errutil"

// Approver names a user or a group on a policy step, a request step or a policy's bypass list.
type Approver struct {
	Type ApproverType
	ID   string
}

func UserApprover(id string) Approver  { return Approver{Type: ApproverTypeUser, ID: id} }
func GroupApprover(id string) Approver { return Approver{Type: ApproverTypeGroup, ID: id} }

// ApproverFromColumns reads the userId/groupId column pair approver rows store.
func ApproverFromColumns(userID, groupID *string) (Approver, error) {
	if userID != nil && *userID != "" {
		return UserApprover(*userID), nil
	}
	if groupID != nil && *groupID != "" {
		return GroupApprover(*groupID), nil
	}
	return Approver{}, errutil.BadRequest("An approver row names neither a user nor a group")
}

// Columns is the inverse of ApproverFromColumns.
func (a Approver) Columns() (userID, groupID *string) {
	if a.Type == ApproverTypeUser {
		return &a.ID, nil
	}
	return nil, &a.ID
}

func (a Approver) IsGroup() bool { return a.Type == ApproverTypeGroup }

func distinctApproverCount(approvers []Approver) int {
	seen := map[Approver]struct{}{}
	for _, a := range approvers {
		seen[a] = struct{}{}
	}
	return len(seen)
}

// ApproverIdentity is a user together with the groups they belong to, which is what naming an approver is
// checked against. Read the groups from the primary: a lagging replica can still count a removed member.
type ApproverIdentity struct {
	userID   string
	groupIDs map[string]struct{}
}

func NewApproverIdentity(userID string, groupIDs []string) ApproverIdentity {
	set := make(map[string]struct{}, len(groupIDs))
	for _, id := range groupIDs {
		set[id] = struct{}{}
	}
	return ApproverIdentity{userID: userID, groupIDs: set}
}

func (i ApproverIdentity) UserID() string { return i.userID }

func (i ApproverIdentity) BelongsTo(groupID string) bool {
	_, ok := i.groupIDs[groupID]
	return ok
}

// GroupIDs returns the identity's groups in no particular order.
func (i ApproverIdentity) GroupIDs() []string {
	ids := make([]string, 0, len(i.groupIDs))
	for id := range i.groupIDs {
		ids = append(ids, id)
	}
	return ids
}

// IsNamedIn reports whether the list names the user directly or through one of their groups.
func (i ApproverIdentity) IsNamedIn(approvers []Approver) bool {
	for _, a := range approvers {
		if a.Type == ApproverTypeUser && a.ID == i.userID {
			return true
		}
		if a.Type == ApproverTypeGroup && i.BelongsTo(a.ID) {
			return true
		}
	}
	return false
}
