package models

import "github.com/google/uuid"

// ProjectSettingsRecord is a project's IaC settings as stored.
type ProjectSettingsRecord struct {
	ID            string
	ProjectID     string
	OrgID         string
	GatewayID     *string
	GatewayPoolID *string
}

// Executor is the gateway or gateway pool that executes a project's runs. At most one is set.
type Executor struct {
	GatewayID     *string
	GatewayPoolID *string
}

// ProjectSettings is one per project: the gateway or gateway pool that executes the runs of every stack in it.
type ProjectSettings struct {
	rec ProjectSettingsRecord
}

// NewProjectSettings returns settings with no executor that have not been stored yet.
func NewProjectSettings(projectID, orgID string) *ProjectSettings {
	return &ProjectSettings{rec: ProjectSettingsRecord{ID: uuid.NewString(), ProjectID: projectID, OrgID: orgID}}
}

// RestoreProjectSettings rebuilds settings from stored data. Only stores call it.
func RestoreProjectSettings(rec ProjectSettingsRecord) *ProjectSettings {
	return &ProjectSettings{rec: rec}
}

// Record returns the settings as stores and handlers read them.
func (p *ProjectSettings) Record() ProjectSettingsRecord { return p.rec }

func (p *ProjectSettings) ProjectID() string { return p.rec.ProjectID }

// Executor returns the gateway or pool that runs the project's jobs.
func (p *ProjectSettings) Executor() Executor {
	return Executor{GatewayID: p.rec.GatewayID, GatewayPoolID: p.rec.GatewayPoolID}
}

// HasExecutor reports whether a gateway or pool was chosen.
func (p *ProjectSettings) HasExecutor() bool {
	return deref(p.rec.GatewayID) != "" || deref(p.rec.GatewayPoolID) != ""
}

// SetExecutor chooses the gateway or pool; choosing neither clears it.
func (p *ProjectSettings) SetExecutor(e Executor) error {
	if deref(e.GatewayID) != "" && deref(e.GatewayPoolID) != "" {
		return ruleViolation("Choose a gateway or a gateway pool as the executor, not both")
	}
	p.rec.GatewayID, p.rec.GatewayPoolID = e.GatewayID, e.GatewayPoolID
	return nil
}

// MayBeRunBy reports whether a gateway, as a member of gatewayPoolIDs, may execute this project's jobs.
func (p *ProjectSettings) MayBeRunBy(gatewayID string, gatewayPoolIDs []string) bool {
	if p.rec.GatewayID != nil && *p.rec.GatewayID == gatewayID {
		return true
	}
	if p.rec.GatewayPoolID == nil || *p.rec.GatewayPoolID == "" {
		return false
	}
	for _, id := range gatewayPoolIDs {
		if id == *p.rec.GatewayPoolID {
			return true
		}
	}
	return false
}
