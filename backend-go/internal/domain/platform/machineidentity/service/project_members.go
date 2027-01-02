package service

import (
	"context"
	"fmt"
	"time"

	acmodels "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const temporaryModeRelative = "relative"

// ProjectRoleRequest is a project role as a client asks for it.
type ProjectRoleRequest struct {
	Role                     string
	IsTemporary              bool
	TemporaryMode            string
	TemporaryRange           string
	TemporaryAccessStartTime *time.Time
}

// ProjectRoleGrant is a resolved project role to store: CustomRoleID is set for a project custom role,
// Temporary for a temporary one.
type ProjectRoleGrant struct {
	Role         string
	CustomRoleID *string
	Temporary    *acmodels.Window
}

// ProjectMembers writes the project memberships of identities a project manages.
type ProjectMembers interface {
	// ProjectType is the project's product type, empty when the project does not exist.
	ProjectType(ctx context.Context, projectID string) (string, error)
	// AssertCanGrantRoles refuses with the message unless the actor may give each role to an identity.
	AssertCanGrantRoles(ctx context.Context, actor *auth.Identity, projectID string, roleSlugs []string, message string) error
	// ResolveCustomRoles maps each slug that names one of the project's custom roles to its id.
	ResolveCustomRoles(ctx context.Context, projectID string, slugs []string) (map[string]string, error)
	AddProjectMemberIn(ctx context.Context, tx *pgtx.Tx, orgID, projectID, identityID string, roles []ProjectRoleGrant) error
	// AssertKeepsAdminIn refuses with the message when removing the identity leaves the project without an admin.
	AssertKeepsAdminIn(ctx context.Context, tx *pgtx.Tx, projectID, identityID, refusal string) error
}

var builtInProjectRoles = map[string]bool{
	"admin": true, "member": true, "viewer": true, "no-access": true, "custom": true,
	"ssh-host-bootstrapper": true, "cryptographic-operator": true,
}

func isBuiltInProjectRole(slug string) bool { return builtInProjectRoles[slug] }

// projectPolicy is what a project's product type decides about identity roles (ProjectProductPolicy in TS).
type projectPolicy struct {
	label string
	// retainSubject is set for products whose projects take only admin and member and must keep an admin.
	retainSubject string
}

func projectPolicyFor(projectType string) projectPolicy {
	switch projectType {
	case "cert-manager":
		return projectPolicy{label: "Certificate Manager", retainSubject: "Certificate Manager"}
	case "pam":
		return projectPolicy{label: "Privileged Access Manager", retainSubject: "Privileged Access Manager"}
	case "agent-vault":
		return projectPolicy{label: "Agent Vault", retainSubject: "This project"}
	default:
		return projectPolicy{}
	}
}

func (p projectPolicy) adminOrMemberOnly() bool { return p.retainSubject != "" }

func (p projectPolicy) defaultRole() string {
	if p.adminOrMemberOnly() {
		return "member"
	}
	return noAccessRole
}

func (p projectPolicy) assertAllowsRoles(roles []ProjectRoleRequest) error {
	if !p.adminOrMemberOnly() {
		return nil
	}
	for _, role := range roles {
		if role.Role != "admin" && role.Role != "member" {
			return errutil.BadRequest("%s", fmt.Sprintf("%s only supports Admin and Member roles.", p.label))
		}
	}
	return nil
}

func (p projectPolicy) retainAdminRefusal() (string, bool) {
	if !p.adminOrMemberOnly() {
		return "", false
	}
	return p.retainSubject + " must keep at least one admin", true
}
