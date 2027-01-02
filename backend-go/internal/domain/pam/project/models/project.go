// Package models holds what a new PAM project is seeded with. Exactly one PAM project per org holds every folder,
// account, template and membership; it is created on first use.
// Spec: backend/src/ee/services/pam-project/pam-project-bootstrap.ts.
package models

import (
	"github.com/google/uuid"
)

const ProjectName = "Privileged Access Manager"

// Template is a default account template seeded into a new PAM project.
type Template struct {
	Name     string
	Type     string
	Settings TemplateSettings
	// Policies is nil for types without a default policy.
	Policies *TemplatePolicies
}

type TemplateSettings struct {
	RecordingEnabled                  bool
	RecordingStorageBackend           string
	SessionLogMaskingBuiltInDetection bool
}

type TemplatePolicies struct {
	OutputMaskingPresets  []string
	OutputMaskingPatterns string
}

var defaultTemplateTypes = []string{
	"ssh", "postgres", "cockroachdb", "mysql", "mssql", "oracledb", "mongodb", "redis", "kubernetes", "aws-iam",
	"gcp-service-account", "azure-cli", "windows", "windows-ad", "snowflake", "clickhouse",
}

// DefaultTemplates is one template per account type, named after the type. Session log masking is on for every type
// that supports it; output masking of the account's credentials is on for SSH and Postgres.
func DefaultTemplates() []Template {
	templates := make([]Template, len(defaultTemplateTypes))
	for i, t := range defaultTemplateTypes {
		templates[i] = Template{
			Name: t, Type: t,
			Settings: TemplateSettings{
				RecordingEnabled: true, RecordingStorageBackend: "postgres",
				SessionLogMaskingBuiltInDetection: t != "windows" && t != "windows-ad",
			},
		}
		if t == "ssh" || t == "postgres" {
			templates[i].Policies = &TemplatePolicies{OutputMaskingPresets: []string{"account-credentials"}}
		}
	}
	return templates
}

// OrgAdmins are the org's current permanent admins, who become the new PAM project's admins.
type OrgAdmins struct {
	UserIDs     []uuid.UUID
	IdentityIDs []uuid.UUID
	GroupIDs    []uuid.UUID
}
