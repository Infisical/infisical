package models

import (
	"github.com/google/uuid"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/platform/errutil"
)

type Project struct {
	ID                 string
	OrgID              uuid.UUID
	Type               string
	Version            int
	Name               string
	DefaultRole        string
	DefaultCustomRole  *string
	NewPrivilegeSystem bool
}

func (p *Project) Scope() access.Scope { return access.ProjectScope(p.OrgID, p.ID) }

func (p *Project) RetainedAdminLabel() string {
	switch p.Type {
	case "pam":
		return "Privileged Access Manager"
	case "certificate-manager":
		return "Certificate Manager"
	case "agent-vault":
		return "This project"
	default:
		return ""
	}
}

func (p *Project) AssertAllowsRoles(roles []access.RoleInput) error {
	label := p.RetainedAdminLabel()
	if label == "" {
		return nil
	}
	if p.Type == "agent-vault" {
		label = "Agent Vault"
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
