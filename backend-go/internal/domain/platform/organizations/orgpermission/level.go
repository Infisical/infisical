package orgpermission

import (
	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// ActionScope limits an operation to root organizations or to sub-organizations.
type ActionScope string

const (
	ScopeAny                ActionScope = "any"
	ScopeParentOrganization ActionScope = "parent-organization"
	ScopeChildOrganization  ActionScope = "child-organization"
)

// Level is the organization a request acts at, root or sub-organization, and the rules that follow
// from its place in the organization tree.
type Level struct {
	OrgID     uuid.UUID
	RootOrgID uuid.UUID
}

func (l Level) IsSubOrg() bool { return l.RootOrgID != uuid.Nil && l.RootOrgID != l.OrgID }

func (l Level) AssertScope(scope ActionScope) error {
	if scope == ScopeParentOrganization && l.IsSubOrg() {
		return errutil.Forbidden("Child organization cannot do this operation")
	}
	if scope == ScopeChildOrganization && !l.IsSubOrg() {
		return errutil.Forbidden("Parent organization cannot do this operation")
	}
	return nil
}

// AssertCanLinkGroups refuses a root organization: groups belong to it, so only a sub-organization links them.
func (l Level) AssertCanLinkGroups() error {
	if !l.IsSubOrg() {
		return errutil.BadRequest("Organization membership cannot be created for groups in root organization")
	}
	return nil
}

func (l Level) AssertGroupIsLinkable(groupOrgID uuid.UUID, groupName string) error {
	if groupOrgID == l.OrgID {
		return errutil.BadRequest("Group '%s' belongs to this organization. Only groups from the parent organization can be linked to it.", groupName)
	}
	return nil
}

func (l Level) AssertGroupIsUnlinkable(groupOrgID uuid.UUID, groupName string) error {
	if groupOrgID == l.OrgID {
		return errutil.BadRequest("Group '%s' belongs to this organization and can't be unlinked from it. Delete the group instead.", groupName)
	}
	return nil
}

// IsLinkedFromRoot reports whether a member of this sub-organization belongs to its root organization.
func (l Level) IsLinkedFromRoot(memberOrgID uuid.UUID) bool {
	return l.IsSubOrg() && memberOrgID != l.OrgID
}

// IsGroupVisible reports whether the organization sees a group: its own and its root organization's.
func (l Level) IsGroupVisible(groupOrgID uuid.UUID) bool {
	return groupOrgID == l.OrgID || groupOrgID == l.RootOrgID
}
