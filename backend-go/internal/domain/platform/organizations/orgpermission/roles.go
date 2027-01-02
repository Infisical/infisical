// Package orgpermission answers what an actor may do at an organization: the organization permission
// subjects and actions, the built-in roles, the root and sub-organization level rules, and the service
// that builds an actor's permission from its org roles and privileges.
package orgpermission

import (
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	accesscontrol "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
)

const (
	RoleAdmin    = "admin"
	RoleMember   = "member"
	RoleNoAccess = "no-access"
	RoleCustom   = "custom"

	// CreatorRole is what the user who creates an organization holds in it.
	CreatorRole = RoleAdmin

	NoAdminLeftMessage = "This action would leave the organization with no admin. Promote another user to admin first."
)

// BuiltInSlugs are the roles every organization has, in the order they are listed.
var BuiltInSlugs = []string{RoleAdmin, RoleMember, RoleNoAccess}

// MembershipRoleSlugs also lists "custom", the marker stored on a membership that holds a custom role.
var MembershipRoleSlugs = []string{RoleAdmin, RoleMember, RoleNoAccess, RoleCustom}

func IsBuiltInRole(slug string) bool { return slices.Contains(BuiltInSlugs, slug) }

// BuiltInRole is a built-in role as the role routes return it.
type BuiltInRole struct {
	ID          uuid.UUID
	Name        string
	Slug        string
	OrgID       uuid.UUID
	Description string
	Permissions []casl.Rule
	CreatedAt   time.Time
	UpdatedAt   time.Time
}

// The ids are placeholders clients have always received for the built-in roles.
var builtInRoleDetails = []BuiltInRole{
	{ID: uuid.MustParse("b11b49a9-09a9-4443-916a-4246f9ff2c69"), Name: "Admin", Slug: RoleAdmin, Description: "Complete administration access over the organization"},
	{ID: uuid.MustParse("b11b49a9-09a9-4443-916a-4246f9ff2c70"), Name: "Member", Slug: RoleMember, Description: "Non-administrative role in an organization"},
	{ID: uuid.MustParse("b10d49a9-09a9-4443-916a-4246f9ff2c72"), Name: "No Access", Slug: RoleNoAccess, Description: "No access to any resources in the organization"},
}

// BuiltInRoles lists the built-in roles of an organization, stamped with now.
func BuiltInRoles(orgID uuid.UUID, now time.Time) []BuiltInRole {
	roles := make([]BuiltInRole, len(builtInRoleDetails))
	for i, role := range builtInRoleDetails {
		role.OrgID = orgID
		role.Permissions = builtInRules(role.Slug)
		role.CreatedAt, role.UpdatedAt = now, now
		roles[i] = role
	}
	return roles
}

func builtInRules(slug string) []casl.Rule {
	switch slug {
	case RoleAdmin:
		return slices.Clone(adminRules)
	case RoleMember:
		return slices.Clone(memberRules)
	default:
		return []casl.Rule{}
	}
}

// RulesFor returns the rules one grant gives at an organization: a custom role or privilege its own
// rules, a built-in role the rules defined here.
func RulesFor(grant accesscontrol.Grant) ([]casl.Rule, error) {
	if grant.IsCustom() {
		return grant.CustomRules()
	}
	slug, _ := grant.BuiltInSlug()
	if !IsBuiltInRole(slug) {
		return nil, errutil.NotFound("Organization role '%s' not found", slug).WithName("OrgRoleInvalid")
	}
	return builtInRules(slug), nil
}

// RolesNeedingBounds drops the roles anyone may grant because they give nothing.
func RolesNeedingBounds(slugs []string) []string {
	var bounded []string
	for _, slug := range slugs {
		if slug != RoleNoAccess {
			bounded = append(bounded, slug)
		}
	}
	return bounded
}

var rootOnlySubjects = []string{
	SubjectSso,
	SubjectLdap,
	SubjectScim,
	SubjectGithubOrgSync,
	SubjectGithubOrgSyncManual,
	SubjectBilling,
	SubjectSubOrganization,
}

// AssertAllowedInSubOrg refuses role rules on subjects only a root organization has.
func AssertAllowedInSubOrg(rules []casl.Rule) error {
	var refused []string
	for _, rule := range rules {
		for _, subject := range rule.Subject {
			if slices.Contains(rootOnlySubjects, subject) && !slices.Contains(refused, subject) {
				refused = append(refused, subject)
			}
		}
	}
	if len(refused) > 0 {
		return errutil.BadRequest("Suborganization contains invalid permission subjects: %s", strings.Join(refused, ","))
	}
	return nil
}

// MemberKind is a kind of organization member. Each is managed through its own permission subject.
type MemberKind string

const (
	MemberUser     MemberKind = "user"
	MemberIdentity MemberKind = "identity"
	MemberGroup    MemberKind = "group"
)

// Subject is the permission subject that guards members of this kind. The actions are the same for
// every kind: read, create, edit, delete and grant-privileges.
func (k MemberKind) Subject() string {
	switch k {
	case MemberIdentity:
		return SubjectIdentity
	case MemberGroup:
		return SubjectGroups
	default:
		return SubjectMember
	}
}
