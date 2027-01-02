package models

import (
	"fmt"
	"strings"
	"time"
)

// Roles an Agent Vault membership can be given.
const (
	RoleAdmin  = "admin"
	RoleMember = "member"
	// RoleNoAccess confers nothing, so changing a member who holds it is never bounded.
	RoleNoAccess = "no-access"
)

// MaxNamed is how many actors one membership change may name.
const MaxNamed = 100

// ValidRole refuses a role Agent Vault does not issue.
func ValidRole(role string) error {
	if role != RoleAdmin && role != RoleMember {
		return fmt.Errorf("Invalid product role '%s'. Expected: admin, member", role)
	}
	return nil
}

// Ref names an actor by its kind and id.
type Ref struct {
	Type Type
	ID   string
}

func (r Ref) Key() string { return string(r.Type) + ":" + r.ID }

// NamedRef is an actor as the request named it: by id, email or username.
type NamedRef struct {
	Ref
	Identifier string
}

// Name is what the audit log calls an actor.
type Name struct {
	Name  string
	Email *string
}

// Membership is an actor's project membership with the roles it holds.
type Membership struct {
	ID        string
	Actor     Ref
	CreatedAt time.Time
	Roles     []string
}

// HoldsOnly reports whether the membership holds exactly this one role.
func (m Membership) HoldsOnly(role string) bool { return len(m.Roles) == 1 && m.Roles[0] == role }

// Written is a member a change added or whose role it set.
type Written struct {
	Ref
	Role    string
	AddedAt time.Time
	Name    *Name
}

// Removed is a member a change removed.
type Removed struct {
	Ref
	Name *Name
}

// IDsOf lists the ids of the actors of one kind, in order.
func IDsOf(actors []Ref, t Type) []string {
	ids := []string{}
	for _, a := range actors {
		if a.Type == t {
			ids = append(ids, a.ID)
		}
	}
	return ids
}

// RefsOf drops how each actor was named.
func RefsOf(named []NamedRef) []Ref {
	refs := make([]Ref, len(named))
	for i, n := range named {
		refs[i] = n.Ref
	}
	return refs
}

// OrgStanding is what the organization says about actors about to gain or change access.
type OrgStanding struct {
	ActiveGroups map[string]bool
	// IdentitiesWithRow and UsersWithRow have an org-scope membership row, active or not.
	IdentitiesWithRow map[string]bool
	UsersWithRow      map[string]bool
	// ActiveUsers and ActiveIdentities reach the org through an active row of their own or an active group.
	ActiveUsers      map[string]bool
	ActiveIdentities map[string]bool
	// IdentityProject is the project an identity is scoped to, when it is.
	IdentityProject map[string]string
}

// AddableRefusal is why actors cannot hold access to a project. Missing and foreign refusals come first; the
// deactivated and strangers are reported together.
type AddableRefusal struct {
	MissingGroups     []string
	MissingIdentities []string
	ForeignIdentities []string
	Deactivated       []NamedRef
	Strangers         []NamedRef
}

// CheckAddable sorts actors by why the organization refuses them project access. It returns nil when none is refused.
func CheckAddable(actors []NamedRef, s OrgStanding, projectID string) *AddableRefusal {
	r := &AddableRefusal{}
	refs := RefsOf(actors)
	for _, id := range IDsOf(refs, TypeGroup) {
		if !s.ActiveGroups[id] {
			r.MissingGroups = append(r.MissingGroups, id)
		}
	}
	for _, id := range IDsOf(refs, TypeMachineIdentity) {
		if !s.IdentitiesWithRow[id] && !s.ActiveIdentities[id] {
			r.MissingIdentities = append(r.MissingIdentities, id)
		}
	}
	if len(r.MissingGroups) > 0 || len(r.MissingIdentities) > 0 {
		return r
	}
	for _, id := range IDsOf(refs, TypeMachineIdentity) {
		if p := s.IdentityProject[id]; p != "" && p != projectID {
			r.ForeignIdentities = append(r.ForeignIdentities, id)
		}
	}
	if len(r.ForeignIdentities) > 0 {
		return r
	}
	for _, a := range actors {
		var active, hasRow bool
		switch a.Type {
		case TypeUser:
			active, hasRow = s.ActiveUsers[a.ID], s.UsersWithRow[a.ID]
		case TypeMachineIdentity:
			active, hasRow = s.ActiveIdentities[a.ID], s.IdentitiesWithRow[a.ID]
		case TypeGroup:
			continue
		}
		switch {
		case active:
		case hasRow:
			r.Deactivated = append(r.Deactivated, a)
		default:
			r.Strangers = append(r.Strangers, a)
		}
	}
	if len(r.Deactivated) > 0 || len(r.Strangers) > 0 {
		return r
	}
	return nil
}

// Quoted lists ids as 'a', 'b'.
func Quoted(ids []string) string {
	quoted := make([]string, len(ids))
	for i, id := range ids {
		quoted[i] = "'" + id + "'"
	}
	return strings.Join(quoted, ", ")
}

// OrgMessage says why the deactivated and the strangers were refused, naming each by label.
func (r *AddableRefusal) OrgMessage(label func(NamedRef) string) string {
	list := func(actors []NamedRef) string {
		names := make([]string, len(actors))
		for i, a := range actors {
			names[i] = label(a)
		}
		return Quoted(names)
	}
	var reasons []string
	if n := len(r.Deactivated); n > 0 {
		verb, them := "are", "those members"
		if n == 1 {
			verb, them = "is", "them"
		}
		reasons = append(reasons, fmt.Sprintf("%s %s deactivated in this organization. Reactivate %s before changing their Agent Vault access.", list(r.Deactivated), verb, them))
	}
	if n := len(r.Strangers); n > 0 {
		verb := "are not members"
		if n == 1 {
			verb = "is not a member"
		}
		reasons = append(reasons, fmt.Sprintf("%s %s of this organization. Invite them to the organization first.", list(r.Strangers), verb))
	}
	return strings.Join(reasons, " ")
}
