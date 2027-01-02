package models

// Org membership invitation states, as stored in memberships.status.
const (
	OrgMembershipInvited  = "invited"
	OrgMembershipAccepted = "accepted"
)

// OrgMembershipState is what an org membership's status and active flag allow. A row with no status (a
// group's or an identity's) is not an invitation.
type OrgMembershipState struct {
	status string
	active bool
}

func OrgMembershipStateOf(status string, isActive bool) OrgMembershipState {
	return OrgMembershipState{status: status, active: isActive}
}

func (s OrgMembershipState) IsPendingInvitation() bool { return s.status == OrgMembershipInvited }
func (s OrgMembershipState) IsAccepted() bool          { return s.status == OrgMembershipAccepted }
func (s OrgMembershipState) AllowsSignIn() bool        { return s.active && !s.IsPendingInvitation() }
