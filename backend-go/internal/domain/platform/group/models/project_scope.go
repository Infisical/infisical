package models

import (
	"github.com/google/uuid"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/platform/errutil"
)

type ProjectScope struct {
	ID                 string
	OrgID              uuid.UUID
	Type               string
	NewPrivilegeSystem bool
}

func (p *ProjectScope) Scope() access.Scope { return access.ProjectScope(p.OrgID, p.ID) }

func (p *ProjectScope) LabelsForRestrictedRoles() (label, retainAdmin string) {
	switch p.Type {
	case "certificate-manager":
		return "Certificate Manager", "Certificate Manager"
	case "agent-vault":
		return "Agent Vault", "This project"
	case "pam":
		return "Privileged Access Manager", "Privileged Access Manager"
	default:
		return "", ""
	}
}

func (p *ProjectScope) AssertAllowsRoles(roles []access.RoleInput) error {
	label, _ := p.LabelsForRestrictedRoles()
	if label == "" {
		return nil
	}
	for _, role := range roles {
		if role.Role != "admin" && role.Role != "member" {
			return errutil.BadRequest("%s only supports Admin and Member roles.", label)
		}
	}
	if len(roles) > 1 {
		return errutil.BadRequest("%s memberships hold a single role.", label)
	}
	return nil
}
