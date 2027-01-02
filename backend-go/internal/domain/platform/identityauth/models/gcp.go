package models

import (
	"strings"
	"time"

	"github.com/google/uuid"

	mi "github.com/infisical/api/internal/domain/platform/machineidentities/models"
	"github.com/infisical/api/internal/platform/errutil"
)

const gcpTrustBindingRequiredMessage = "Configure at least one allowed GCP service account, or for GCE identities an allowed project."

// GCPAuthType is what a login presents: a Compute Engine ID token or a JWT a service account signed.
type GCPAuthType string

const (
	GCPAuthTypeGCE GCPAuthType = "gce"
	GCPAuthTypeIAM GCPAuthType = "iam"
)

// GCPSettings are the allow lists, comma separated. A nil or empty list does not restrict; rows
// written before the lists defaulted to "" hold NULL, which the API shows as null.
type GCPSettings struct {
	Type                   GCPAuthType
	AllowedServiceAccounts *string
	AllowedProjects        *string
	AllowedZones           *string
}

// GCPAuthRecord is an identity_gcp_auths row.
type GCPAuthRecord struct {
	mi.AuthMethodRecord
	GCPSettings
}

// GCPChanges is a partial update: a nil field keeps its value.
type GCPChanges struct {
	Type                   *GCPAuthType
	AllowedServiceAccounts *string
	AllowedProjects        *string
	AllowedZones           *string
}

// GCPComputeEngine is the instance a GCE ID token was minted on.
type GCPComputeEngine struct {
	ProjectID string
	Zone      string
}

// GCPCaller is who a verified GCP token proves. Only a token minted on an instance carries the
// Compute Engine details.
type GCPCaller struct {
	Email         string
	ComputeEngine *GCPComputeEngine
}

// GCPAuth is an identity's GCP Auth config: which service accounts, and for GCE which projects
// and zones, may log in as it.
type GCPAuth struct {
	rec GCPAuthRecord
}

func NewGCPAuth(identityID uuid.UUID, policy mi.AccessTokenPolicy, s GCPSettings, now time.Time) (*GCPAuth, error) {
	if err := assertGCPTrustBinding(s); err != nil {
		return nil, err
	}
	return &GCPAuth{rec: GCPAuthRecord{AuthMethodRecord: newBase(identityID, policy, now), GCPSettings: s}}, nil
}

func RestoreGCPAuth(rec *GCPAuthRecord) *GCPAuth { return &GCPAuth{rec: *rec} }

func (a *GCPAuth) Record() GCPAuthRecord        { return a.rec }
func (a *GCPAuth) ID() uuid.UUID                { return a.rec.ID }
func (a *GCPAuth) IdentityID() uuid.UUID        { return a.rec.IdentityID }
func (a *GCPAuth) Type() GCPAuthType            { return a.rec.Type }
func (a *GCPAuth) Policy() mi.AccessTokenPolicy { return mi.RestoreAccessTokenPolicy(a.rec.Policy) }

// A list like "," is not empty as a string but names nothing, so entries are counted.
func hasListEntry(list *string) bool {
	if list == nil {
		return false
	}
	for _, entry := range splitCommaList(*list) {
		if entry != "" {
			return true
		}
	}
	return false
}

func listIncludes(list, value string) bool {
	for _, entry := range strings.Split(list, ",") {
		if strings.TrimSpace(entry) == value {
			return true
		}
	}
	return false
}

// Zones are shared by every GCP customer, so a zone alone does not tie the identity to an owner.
// A project does, but only a GCE token carries one.
func hasGCPTrustBinding(s GCPSettings) bool {
	if hasListEntry(s.AllowedServiceAccounts) {
		return true
	}
	return s.Type != GCPAuthTypeIAM && hasListEntry(s.AllowedProjects)
}

func assertGCPTrustBinding(s GCPSettings) error {
	if !hasGCPTrustBinding(s) {
		return errutil.BadRequest(gcpTrustBindingRequiredMessage)
	}
	return nil
}

// HasTrustBinding is false only for a config stored before the binding was required.
func (a *GCPAuth) HasTrustBinding() bool { return hasGCPTrustBinding(a.rec.GCPSettings) }

func (a *GCPAuth) settingsAfter(c GCPChanges) GCPSettings {
	next := a.rec.GCPSettings
	if c.Type != nil {
		next.Type = *c.Type
	}
	if c.AllowedServiceAccounts != nil {
		next.AllowedServiceAccounts = c.AllowedServiceAccounts
	}
	if c.AllowedProjects != nil {
		next.AllowedProjects = c.AllowedProjects
	}
	if c.AllowedZones != nil {
		next.AllowedZones = c.AllowedZones
	}
	return next
}

// AssertUpdateKeepsTrustBinding is checked before the token policy, so an update that breaks both
// answers with the binding error.
func (a *GCPAuth) AssertUpdateKeepsTrustBinding(c GCPChanges) error {
	return assertGCPTrustBinding(a.settingsAfter(c))
}

func (a *GCPAuth) Update(c GCPChanges, policy mi.AccessTokenPolicy) error {
	next := a.settingsAfter(c)
	if err := assertGCPTrustBinding(next); err != nil {
		return err
	}
	a.rec.GCPSettings = next
	a.rec.Policy = policy.Record()
	return nil
}

// CallerRefusal is nil when the caller may log in.
func (a *GCPAuth) CallerRefusal(caller GCPCaller) *Refusal {
	set := func(list *string) bool { return list != nil && *list != "" }
	s := a.rec.GCPSettings
	gce := s.Type == GCPAuthTypeGCE
	// Without the details a token minted off an instance would pass the project and zone lists unchecked.
	if gce && (set(s.AllowedProjects) || set(s.AllowedZones)) && caller.ComputeEngine == nil {
		return &Refusal{"compute_engine_details_missing", "Access denied: GCP identity token is missing the Compute Engine details required to verify it."}
	}
	if set(s.AllowedServiceAccounts) && !listIncludes(*s.AllowedServiceAccounts, caller.Email) {
		return &Refusal{"service_account_not_allowed", "Access denied: GCP service account not allowed."}
	}
	if gce && set(s.AllowedProjects) && !listIncludes(*s.AllowedProjects, caller.ComputeEngine.ProjectID) {
		return &Refusal{"project_not_allowed", "Access denied: GCP project not allowed."}
	}
	if gce && set(s.AllowedZones) && !listIncludes(*s.AllowedZones, caller.ComputeEngine.Zone) {
		return &Refusal{"zone_not_allowed", "Access denied: GCP zone not allowed."}
	}
	return nil
}
