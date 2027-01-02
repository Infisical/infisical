package models

import (
	"github.com/infisical/api/internal/platform/errutil"
)

type Project struct {
	ID, Name, Type                       string
	legacyPrivileges, newPrivilegeSystem bool
}

func RestoreProject(id, name, kind string, legacy, newSystem bool) *Project {
	return &Project{ID: id, Name: name, Type: kind, legacyPrivileges: legacy, newPrivilegeSystem: newSystem}
}

func (p *Project) AssertAllowsAdditionalPrivileges() error {
	if !p.legacyPrivileges {
		return errutil.BadRequest("Additional privileges are not available for project '%s'. Use project roles or folder access controls instead.", p.Name)
	}
	return nil
}

func (p *Project) UsesNewPrivilegeSystem() bool { return p.newPrivilegeSystem }

func (p *Project) NeedsFolderGrantBoundary() bool {
	return !p.newPrivilegeSystem && p.Type == "secret-manager"
}
