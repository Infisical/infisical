// Package models holds audit reports: a batch of CSV reports a user asks to have generated and
// emailed for one project or for their organization.
//
// A report belongs to exactly one scope. Its configs are stored already normalized (every input
// defaulted), so the generation worker reads exactly what the request asked for.
package models

import (
	"fmt"
	"strings"
	"time"
)

// Status is where a report is in its generation.
type Status string

const (
	StatusPending    Status = "pending"
	StatusProcessing Status = "processing"
	StatusCompleted  Status = "completed"
	// StatusPartial is a delivered report where at least one CSV hit the row cap.
	StatusPartial Status = "partial"
	StatusFailed  Status = "failed"
)

// MaxInFlight is how many pending or processing reports a project or organization may have.
const MaxInFlight = 1

// MaxEmailRecipients caps the recipients named on one request.
const MaxEmailRecipients = 20

// Type names one CSV of a batch. Project and org types never share a value.
type Type string

const (
	TypeStaleSecrets               Type = "STALE_SECRETS"
	TypeDuplicateSecrets           Type = "DUPLICATE_SECRETS"
	TypeSecretValidationCompliance Type = "SECRET_VALIDATION_COMPLIANCE"
	TypeUpcomingRotations          Type = "UPCOMING_ROTATIONS"
	TypeFailedRotations            Type = "FAILED_ROTATIONS"
	TypeUpcomingReminders          Type = "UPCOMING_REMINDERS"
	TypeSecretAccessLog            Type = "SECRET_ACCESS_LOG"

	TypeOrgUsageSummary       Type = "ORG_USAGE_SUMMARY"
	TypeOrgNeedsAttention     Type = "ORG_NEEDS_ATTENTION"
	TypeOrgAuthMethods        Type = "ORG_AUTH_METHODS"
	TypeOrgStaticSecretUsage  Type = "ORG_STATIC_SECRET_USAGE"
	TypeOrgSecretAccessVolume Type = "ORG_SECRET_ACCESS_VOLUME"
)

var ProjectTypes = []Type{TypeStaleSecrets, TypeDuplicateSecrets, TypeSecretValidationCompliance,
	TypeUpcomingRotations, TypeFailedRotations, TypeUpcomingReminders, TypeSecretAccessLog}

var OrgTypes = []Type{TypeOrgUsageSummary, TypeOrgNeedsAttention, TypeOrgAuthMethods,
	TypeOrgStaticSecretUsage, TypeOrgSecretAccessVolume}

// Label is the report's display name, used in the email, the CSV file name and refusals.
func (t Type) Label() string {
	switch t {
	case TypeStaleSecrets:
		return "Stale Secrets"
	case TypeDuplicateSecrets:
		return "Duplicate Secrets"
	case TypeSecretValidationCompliance:
		return "Secret Validation Compliance Violations"
	case TypeUpcomingRotations:
		return "Upcoming Rotations"
	case TypeFailedRotations:
		return "Failed Rotations"
	case TypeUpcomingReminders:
		return "Upcoming Reminders"
	case TypeSecretAccessLog:
		return "Secret Access Log"
	case TypeOrgUsageSummary:
		return "Usage Summary"
	case TypeOrgNeedsAttention:
		return "Needs Attention"
	case TypeOrgAuthMethods:
		return "Auth Methods (Past 7 Days)"
	case TypeOrgStaticSecretUsage:
		return "Static Secret Usage (Past 12 Weeks)"
	case TypeOrgSecretAccessVolume:
		return "Secret Access Volume (Past 7 Days)"
	}
	return string(t)
}

// RequiresClickHouse is true for org reports built from audit logs stored in ClickHouse.
func (t Type) RequiresClickHouse() bool {
	return t == TypeOrgAuthMethods || t == TypeOrgSecretAccessVolume
}

// Config is one requested CSV and its normalized inputs.
type Config struct {
	Type   Type
	Inputs map[string]any
}

// ResultEntry is what the worker recorded for one CSV.
type ResultEntry struct {
	Type      Type
	RowCount  float64
	Truncated bool
}

// Report is one row of audit_reports. Exactly one of ProjectID and OrgID is set.
type Report struct {
	ID                string
	ProjectID         *string
	OrgID             *string
	RequestedByUserID *string
	Status            Status
	Configs           []Config
	EmailRecipients   []string
	ResultSummary     []ResultEntry
	ErrorMessage      *string
	CreatedAt         time.Time
	UpdatedAt         time.Time
}

// NewProjectReport is a pending report for a project. configs must come from CheckBatch.
func NewProjectReport(projectID, requestedBy string, configs []Config, recipients []string) *Report {
	return &Report{ProjectID: &projectID, RequestedByUserID: &requestedBy, Status: StatusPending,
		Configs: configs, EmailRecipients: recipients}
}

// NewOrgReport is a pending report for an organization. configs must come from CheckBatch.
func NewOrgReport(orgID, requestedBy string, configs []Config, recipients []string) *Report {
	return &Report{OrgID: &orgID, RequestedByUserID: &requestedBy, Status: StatusPending,
		Configs: configs, EmailRecipients: recipients}
}

// InProject is false for an org report or another project's report, which present as not found.
func (r *Report) InProject(projectID string) bool {
	return r.ProjectID != nil && *r.ProjectID == projectID
}

// InOrg is false for a project report or another organization's report.
func (r *Report) InOrg(orgID string) bool { return r.OrgID != nil && *r.OrgID == orgID }

// Delivered is true once the report was emailed; a redelivered job leaves it alone.
func (r *Report) Delivered() bool {
	return r.Status == StatusCompleted || r.Status == StatusPartial
}

// DeliveredStatus is partial when any CSV hit the row cap.
func DeliveredStatus(results []ResultEntry) Status {
	for _, r := range results {
		if r.Truncated {
			return StatusPartial
		}
	}
	return StatusCompleted
}

// Types lists the requested CSV types in order.
func (r *Report) Types() []string {
	out := make([]string, 0, len(r.Configs))
	for _, c := range r.Configs {
		out = append(out, string(c.Type))
	}
	return out
}

// CheckBatch refuses a batch naming one type twice.
func CheckBatch(configs []Config) error {
	seen := map[Type]bool{}
	for _, c := range configs {
		if seen[c.Type] {
			return fmt.Errorf("Each report type can only be requested once per batch: %s", c.Type) //nolint:staticcheck // message matches the TS backend
		}
		seen[c.Type] = true
	}
	return nil
}

// RequiringClickHouse returns the quoted labels of the configs that need ClickHouse audit logs.
func RequiringClickHouse(configs []Config) string {
	var labels []string
	for _, c := range configs {
		if c.Type.RequiresClickHouse() {
			labels = append(labels, "'"+c.Type.Label()+"'")
		}
	}
	return strings.Join(labels, ", ")
}

// NormalizeRecipients trims, lowercases and dedupes emails, keeping first-seen order.
func NormalizeRecipients(emails []string) []string {
	seen := map[string]bool{}
	out := make([]string, 0, len(emails))
	for _, e := range emails {
		e = strings.ToLower(strings.TrimSpace(e))
		if !seen[e] {
			seen[e] = true
			out = append(out, e)
		}
	}
	return out
}
