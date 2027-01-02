package models

import (
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// MemberKind is the kind of principal a signer membership holds.
type MemberKind string

const (
	MemberUser     MemberKind = "user"
	MemberIdentity MemberKind = "identity"
	MemberGroup    MemberKind = "group"
)

// Label is how refusals name the kind of principal being added.
func (k MemberKind) Label() string {
	switch k {
	case MemberUser:
		return "user"
	case MemberIdentity:
		return "identity"
	case MemberGroup:
		return "group"
	}
	return string(k)
}

// AccessLabel is how the "grant access first" refusal names the kind of principal.
func (k MemberKind) AccessLabel() string {
	if k == MemberIdentity {
		return "machine identity"
	}
	return k.Label()
}

// RemovesApprover reports whether dropping or downgrading this kind of member also drops it from the signer's
// approval policy. Identities are never approvers.
func (k MemberKind) RemovesApprover() bool { return k != MemberIdentity }

// ParseMemberRole accepts the built-in signer roles a membership can be given.
func ParseMemberRole(slug string) (Role, error) {
	role, ok := ParseRole(slug)
	if !ok {
		return "", errutil.BadRequest("Unknown signer role '%s'. Expected one of: admin, operator, auditor.", slug)
	}
	return role, nil
}

// MemberDetails is what a listing shows of the member's user, identity or group. Which fields apply depends on the
// member's kind.
type MemberDetails struct {
	Name       *string
	Email      *string
	Username   *string
	AuthMethod *string
	Slug       *string
}

// UserDetails builds a user's details: the full name, or no name when both parts are blank.
func UserDetails(firstName, lastName, email *string, username string) *MemberDetails {
	var parts []string
	for _, part := range []*string{firstName, lastName} {
		if part != nil && strings.TrimSpace(*part) != "" {
			parts = append(parts, *part)
		}
	}
	details := &MemberDetails{Email: email, Username: &username}
	if len(parts) > 0 {
		name := strings.Join(parts, " ")
		details.Name = &name
	}
	return details
}

// Member is one signer membership with its role.
type Member struct {
	MembershipID    uuid.UUID
	SignerID        uuid.UUID
	ActorUserID     *uuid.UUID
	ActorIdentityID *uuid.UUID
	ActorGroupID    *uuid.UUID
	Role            string
	CustomRoleID    *uuid.UUID
	CreatedAt       time.Time
	UpdatedAt       time.Time
	// Details is nil when the principal no longer exists.
	Details *MemberDetails
}

// Kind is the kind of principal the membership holds.
func (m *Member) Kind() MemberKind {
	switch {
	case m.ActorUserID != nil:
		return MemberUser
	case m.ActorIdentityID != nil:
		return MemberIdentity
	default:
		return MemberGroup
	}
}

// MemberRef names one principal of a kind.
type MemberRef struct {
	Kind MemberKind
	ID   uuid.UUID
}

func (r MemberRef) String() string { return fmt.Sprintf("%s '%s'", r.Kind, r.ID) }

// NotMemberError is the refusal for a principal with no membership on the signer.
func NotMemberError(ref MemberRef, signerID uuid.UUID) error {
	return errutil.NotFound("No signer membership found for %s '%s' on signer '%s'.", ref.Kind, ref.ID, signerID)
}

// MemberNotFoundError is the refusal for a signer missing from the request's project.
func MemberNotFoundError(signerID uuid.UUID) error {
	return errutil.NotFound("Signer with id '%s' not found.", signerID)
}

// OrgPresence is what the organization holds for a principal about to be added.
type OrgPresence struct {
	// HasRow is a direct organization membership.
	HasRow bool
	// RowActive is whether that direct membership is active.
	RowActive bool
	// ActiveAccess is active organization access through the direct row or a group.
	ActiveAccess bool
}

// AssertCanJoin refuses a principal that is deactivated in or absent from the organization. A group needs its own
// organization row; a user or identity may reach the organization through a group.
func (p OrgPresence) AssertCanJoin(kind MemberKind) error {
	if p.HasRow && !p.RowActive {
		return errutil.BadRequest("The actor is deactivated in this organization. Reactivate them before granting them access.")
	}
	if p.HasRow || (kind != MemberGroup && p.ActiveAccess) {
		return nil
	}
	return errutil.BadRequest("The actor is not a member of this organization. Invite them to the organization first.")
}

// GroupMember is a user or identity in a group.
type GroupMember struct {
	GroupID  uuid.UUID
	MemberID uuid.UUID
}

// EffectiveMember is a user or identity that can act on a signer, directly or through groups.
type EffectiveMember struct {
	ID          uuid.UUID
	Role        string
	IsDirect    bool
	ViaGroupIDs []uuid.UUID
}

var builtInRoleRank = map[string]int{string(RoleAdmin): 3, string(RoleOperator): 2, string(RoleAuditor): 1}

// displayedGroupRole picks which of two group roles to show for a member reached only through groups: the
// higher built-in role, else the built-in one, else the first alphabetically.
func displayedGroupRole(a, b string) string {
	aRank, aOK := builtInRoleRank[a]
	bRank, bOK := builtInRoleRank[b]
	switch {
	case aOK && bOK:
		if bRank > aRank {
			return b
		}
		return a
	case aOK:
		return a
	case bOK:
		return b
	case a < b:
		return a
	}
	return b
}

// ResolveEffectiveMembers merges the signer's direct memberships of one kind with the members of its group
// memberships. A direct membership's role wins over any group role. Members come back in first-seen order.
func ResolveEffectiveMembers(kind MemberKind, members []Member, expansions []GroupMember) []EffectiveMember {
	byID := map[uuid.UUID]*EffectiveMember{}
	var order []uuid.UUID
	add := func(e *EffectiveMember) {
		if _, ok := byID[e.ID]; !ok {
			order = append(order, e.ID)
		}
		byID[e.ID] = e
	}
	groupRoles := map[uuid.UUID]string{}
	for i := range members {
		m := &members[i]
		direct := m.ActorUserID
		if kind == MemberIdentity {
			direct = m.ActorIdentityID
		}
		if direct != nil && m.Role != "" {
			add(&EffectiveMember{ID: *direct, Role: m.Role, IsDirect: true, ViaGroupIDs: []uuid.UUID{}})
		}
		if m.ActorGroupID != nil && m.Role != "" {
			groupRoles[*m.ActorGroupID] = m.Role
		}
	}
	for _, exp := range expansions {
		role, ok := groupRoles[exp.GroupID]
		if !ok {
			continue
		}
		existing, ok := byID[exp.MemberID]
		if !ok {
			add(&EffectiveMember{ID: exp.MemberID, Role: role, ViaGroupIDs: []uuid.UUID{exp.GroupID}})
			continue
		}
		if !containsUUID(existing.ViaGroupIDs, exp.GroupID) {
			existing.ViaGroupIDs = append(existing.ViaGroupIDs, exp.GroupID)
		}
		if !existing.IsDirect {
			existing.Role = displayedGroupRole(existing.Role, role)
		}
	}
	out := make([]EffectiveMember, 0, len(order))
	for _, id := range order {
		out = append(out, *byID[id])
	}
	return out
}

func containsUUID(ids []uuid.UUID, id uuid.UUID) bool {
	for _, v := range ids {
		if v == id {
			return true
		}
	}
	return false
}

// BulkAddPlan is the outcome of resolving a bulk add of users to a signer.
type BulkAddPlan struct {
	// Add is the users to add, in request order.
	Add []MemberRef
	// Labels maps each user to the id or email the request named them by.
	Labels     map[uuid.UUID]string
	Skipped    []string
	Unresolved []string
}

// PlanUserBulkAdd resolves requested ids and emails to users: emails with no user and users that are not project
// members are unresolved, users already on the signer are skipped. Ids come first, then emails, each user once.
func PlanUserBulkAdd(userIDs []uuid.UUID, emails []string, usersByEmail map[string]uuid.UUID, projectMembers, signerMembers map[uuid.UUID]bool) BulkAddPlan {
	plan := BulkAddPlan{Labels: map[uuid.UUID]string{}, Skipped: []string{}, Unresolved: []string{}}
	for _, email := range emails {
		if _, ok := usersByEmail[email]; !ok {
			plan.Unresolved = append(plan.Unresolved, email)
		}
	}
	type candidate struct {
		id    uuid.UUID
		label string
	}
	var candidates []candidate
	seen := map[uuid.UUID]bool{}
	for _, id := range userIDs {
		if !seen[id] {
			seen[id] = true
			candidates = append(candidates, candidate{id, id.String()})
		}
	}
	for _, email := range emails {
		if id, ok := usersByEmail[email]; ok && !seen[id] {
			seen[id] = true
			candidates = append(candidates, candidate{id, email})
		}
	}
	for _, c := range candidates {
		switch {
		case !projectMembers[c.id]:
			plan.Unresolved = append(plan.Unresolved, c.label)
		case signerMembers[c.id]:
			plan.Skipped = append(plan.Skipped, c.label)
		default:
			plan.Add = append(plan.Add, MemberRef{Kind: MemberUser, ID: c.id})
			plan.Labels[c.id] = c.label
		}
	}
	return plan
}

// SortMembers orders memberships oldest first, as they were added.
func SortMembers(members []Member) {
	sort.SliceStable(members, func(i, j int) bool {
		if members[i].CreatedAt.Equal(members[j].CreatedAt) {
			return members[i].MembershipID.String() < members[j].MembershipID.String()
		}
		return members[i].CreatedAt.Before(members[j].CreatedAt)
	})
}
