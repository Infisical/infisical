// Package models holds an organization's mappings from identity provider groups to org roles.
package models

import (
	"slices"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

const (
	RoleCustom   = "custom"
	RoleNoAccess = "no-access"
)

var builtInRoles = []string{"admin", "member", RoleNoAccess}

// IsBuiltInRole reports whether slug names a built-in org role rather than a custom one.
func IsBuiltInRole(slug string) bool { return slices.Contains(builtInRoles, slug) }

// Mapping is the org role a group from the identity provider gives its members. Role is a built-in
// role slug, or "custom" with RoleID naming the org's custom role.
type Mapping struct {
	GroupName string
	Role      string
	RoleID    *uuid.UUID
}

func (m Mapping) sameRole(other Mapping) bool {
	if m.Role != other.Role || (m.RoleID == nil) != (other.RoleID == nil) {
		return false
	}
	return m.RoleID == nil || *m.RoleID == *other.RoleID
}

// Row is one stored mapping.
type Row struct {
	ID        uuid.UUID
	OrgID     uuid.UUID
	GroupName string
	Role      string
	RoleID    *uuid.UUID
	CreatedAt time.Time
	UpdatedAt time.Time
}

// Mappings is every group to org role mapping of an org, read and replaced as one set.
type Mappings struct {
	orgID uuid.UUID
	rows  []Row
}

// New builds a set and refuses a group mapped twice.
func New(orgID uuid.UUID, mappings []Mapping, now time.Time) (*Mappings, error) {
	seen := map[string]bool{}
	rows := make([]Row, 0, len(mappings))
	for _, m := range mappings {
		if seen[m.GroupName] {
			return nil, errutil.BadRequest("Group '%s' is mapped more than once. Map each group to a single organization role.", m.GroupName)
		}
		seen[m.GroupName] = true
		rows = append(rows, Row{ID: uuid.New(), OrgID: orgID, GroupName: m.GroupName, Role: m.Role, RoleID: m.RoleID, CreatedAt: now, UpdatedAt: now})
	}
	return &Mappings{orgID: orgID, rows: rows}, nil
}

// Restore trusts stored data; only stores call it.
func Restore(orgID uuid.UUID, rows []Row) *Mappings {
	return &Mappings{orgID: orgID, rows: slices.Clone(rows)}
}

func (m *Mappings) OrgID() uuid.UUID { return m.orgID }
func (m *Mappings) Rows() []Row      { return slices.Clone(m.rows) }

func (m *Mappings) Mappings() []Mapping {
	out := make([]Mapping, len(m.rows))
	for i, r := range m.rows {
		out[i] = Mapping{GroupName: r.GroupName, Role: r.Role, RoleID: r.RoleID}
	}
	return out
}

// RoleFor returns nil when the group is not mapped: its members get the org's default role.
func (m *Mappings) RoleFor(groupName string) *Mapping {
	for _, mapping := range m.Mappings() {
		if mapping.GroupName == groupName {
			return &mapping
		}
	}
	return nil
}

// IsRoleMapped reports whether any group maps to the custom role.
func (m *Mappings) IsRoleMapped(roleID uuid.UUID) bool {
	return slices.ContainsFunc(m.rows, func(r Row) bool { return r.RoleID != nil && *r.RoleID == roleID })
}

func byGroup(mappings []Mapping) map[string]Mapping {
	out := make(map[string]Mapping, len(mappings))
	for _, m := range mappings {
		out[m.GroupName] = m
	}
	return out
}

// AssertUnchangedSince refuses when the set differs from expected (in any order): the caller
// authorized replacing exactly expected, so a save made since must not be overwritten unchecked.
func (m *Mappings) AssertUnchangedSince(expected []Mapping) error {
	current, want := byGroup(m.Mappings()), byGroup(expected)
	same := len(m.rows) == len(expected) && len(current) == len(want)
	for group, mapping := range current {
		other, ok := want[group]
		same = same && ok && mapping.sameRole(other)
	}
	if !same {
		return errutil.Conflict("The group to organization role mappings were changed by another user while you were saving. Reload the mappings and try again.")
	}
	return nil
}

// ChangesTo lists what replacing this set with next changes, for the privilege boundary: mappings
// that newly grant a role, and current ones that stop granting theirs. A No Access mapping grants
// nothing, so losing it is not a replacement.
func (m *Mappings) ChangesTo(next *Mappings) (granted, replaced []Mapping) {
	current, upcoming := byGroup(m.Mappings()), byGroup(next.Mappings())
	for _, mapping := range next.Mappings() {
		if existing, ok := current[mapping.GroupName]; !ok || !existing.sameRole(mapping) {
			granted = append(granted, mapping)
		}
	}
	for _, mapping := range m.Mappings() {
		replacement, ok := upcoming[mapping.GroupName]
		if mapping.Role != RoleNoAccess && (!ok || !mapping.sameRole(replacement)) {
			replaced = append(replaced, mapping)
		}
	}
	return granted, replaced
}
