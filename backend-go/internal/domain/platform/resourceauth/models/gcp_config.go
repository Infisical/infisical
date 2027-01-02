package models

import (
	"fmt"
	"slices"
	"time"

	"github.com/infisical/api/internal/platform/errutil"
)

// GcpConfigRecord is the stored form of a GCP auth config.
type GcpConfigRecord struct {
	ID                     string
	Type                   GcpAuthType
	AllowedServiceAccounts string
	AllowedProjects        string
	AllowedZones           string
	CreatedAt              time.Time
	UpdatedAt              time.Time
}

// GcpCaller is the identity a verified GCP token proves. Project and zone are
// only known for a Compute Engine instance token.
type GcpCaller struct {
	Email            string
	HasComputeEngine bool
	ProjectID        string
	Zone             string
}

// GcpConfig is who may enroll a resource over GCP: the service accounts,
// projects and zones the verified token must match.
type GcpConfig struct {
	rec GcpConfigRecord
}

// NewGcpConfig accepts empty or zone-only allowlists on purpose:
// AssertCallerAllowed refuses them at login with a reason the operator can act on.
func NewGcpConfig(authType GcpAuthType, allowedServiceAccounts, allowedProjects, allowedZones string) (*GcpConfig, error) {
	if authType != GcpAuthGce && authType != GcpAuthIam {
		return nil, errutil.BadRequest("Unknown GCP auth type \"%s\"", authType)
	}
	return &GcpConfig{rec: GcpConfigRecord{
		Type: authType, AllowedServiceAccounts: allowedServiceAccounts, AllowedProjects: allowedProjects, AllowedZones: allowedZones,
	}}, nil
}

func RestoreGcpConfig(rec *GcpConfigRecord) *GcpConfig { return &GcpConfig{rec: *rec} }

func (c *GcpConfig) Record() GcpConfigRecord        { return c.rec }
func (c *GcpConfig) ID() string                     { return c.rec.ID }
func (c *GcpConfig) AllowedServiceAccounts() string { return c.rec.AllowedServiceAccounts }
func (c *GcpConfig) AllowedProjects() string        { return c.rec.AllowedProjects }
func (c *GcpConfig) AllowedZones() string           { return c.rec.AllowedZones }

// Type is iam only when stored as iam; anything else verifies as a Compute Engine ID token.
func (c *GcpConfig) Type() GcpAuthType {
	if c.rec.Type == GcpAuthIam {
		return GcpAuthIam
	}
	return GcpAuthGce
}

func (c *GcpConfig) AssertCallerAllowed(caller GcpCaller, lc LoginContext) error {
	serviceAccounts := splitCSV(c.rec.AllowedServiceAccounts)
	projects := splitCSV(c.rec.AllowedProjects)
	zones := splitCSV(c.rec.AllowedZones)

	// Zone names are a global namespace, so a zone-only config restricts nobody.
	if len(serviceAccounts) == 0 && len(projects) == 0 {
		message := "Access denied: GCP auth method has no allowlist configured."
		if len(zones) > 0 {
			message = "Access denied: GCP auth method restricts only by zone, which any GCP customer can match. Add an allowed service account or project."
		}
		return RefuseLogin(ReasonNoAllowlistConfigured, message, lc, nil)
	}
	if len(serviceAccounts) > 0 && !slices.Contains(serviceAccounts, caller.Email) {
		return RefuseLogin(ReasonServiceAccountNotAllowed,
			fmt.Sprintf("Access denied: GCP service account not allowed. [service-account=%s]", caller.Email), lc,
			map[string]any{"serviceAccountEmail": caller.Email})
	}
	if len(projects) == 0 && len(zones) == 0 {
		return nil
	}
	// A GKE workload identity token has no compute_engine claim; skipping would authenticate anything.
	if c.rec.Type != GcpAuthGce || !caller.HasComputeEngine {
		return RefuseLogin(ReasonComputeEngineDetailsMissing,
			"Access denied: this GCP token carries no Compute Engine instance details, so the allowed projects and zones cannot be verified. Remove those allowlists and restrict by service account instead, or authenticate from a Compute Engine instance.",
			lc, map[string]any{"serviceAccountEmail": caller.Email})
	}
	if len(projects) > 0 && !slices.Contains(projects, caller.ProjectID) {
		return RefuseLogin(ReasonProjectNotAllowed,
			fmt.Sprintf("Access denied: GCP project not allowed. [project=%s]", caller.ProjectID), lc,
			map[string]any{"serviceAccountEmail": caller.Email, "projectId": caller.ProjectID})
	}
	if len(zones) > 0 && !slices.Contains(zones, caller.Zone) {
		return RefuseLogin(ReasonZoneNotAllowed,
			fmt.Sprintf("Access denied: GCP zone not allowed. [zone=%s]", caller.Zone), lc,
			map[string]any{"serviceAccountEmail": caller.Email, "projectId": caller.ProjectID, "zone": caller.Zone})
	}
	return nil
}
