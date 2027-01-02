// Package models holds the organization: the container every product builds on. Organization carries
// the columns this domain decides on; View is the whole row, columns other domains own included
// (SSO, MFA, secret sharing, AI, billing), and only routes that return the organization read it.
package models

import (
	"encoding/json"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// Record is the organization as stored. RootOrgID and ParentOrgID are nil for a root organization.
type Record struct {
	ID                                  uuid.UUID
	Name                                string
	Slug                                string
	RootOrgID                           *uuid.UUID
	ParentOrgID                         *uuid.UUID
	CreatedByUserID                     *uuid.UUID
	OrgWideSecretValueTrackingEnabled   bool
	ShouldUseNewPrivilegeSystem         bool
	PrivilegeUpgradeInitiatedAt         *time.Time
	PrivilegeUpgradeInitiatedByUsername *string
	CreatedAt                           time.Time
	UpdatedAt                           time.Time
}

type Organization struct {
	record Record
}

// Restore trusts stored data; only stores call it.
func Restore(record Record) *Organization { return &Organization{record: record} }

func (o *Organization) Record() Record { return o.record }
func (o *Organization) ID() uuid.UUID  { return o.record.ID }
func (o *Organization) Name() string   { return o.record.Name }
func (o *Organization) Slug() string   { return o.record.Slug }

// RootID is the root of the organization's tree: the organization itself for a root organization.
func (o *Organization) RootID() uuid.UUID {
	if o.record.RootOrgID != nil {
		return *o.record.RootOrgID
	}
	return o.record.ID
}

func (o *Organization) IsSubOrg() bool { return o.record.RootOrgID != nil }

func (o *Organization) UsesNewPrivilegeSystem() bool { return o.record.ShouldUseNewPrivilegeSystem }

// UpgradePrivilegeSystem is one-way: denials are only recorded on the new privilege system.
func (o *Organization) UpgradePrivilegeSystem(initiatedByUsername string, at time.Time) error {
	if o.record.ShouldUseNewPrivilegeSystem {
		return errutil.BadRequest("Privilege system already upgraded")
	}
	o.record.ShouldUseNewPrivilegeSystem = true
	o.record.PrivilegeUpgradeInitiatedAt = &at
	o.record.PrivilegeUpgradeInitiatedByUsername = &initiatedByUsername
	o.record.UpdatedAt = at
	return nil
}

// View is the organization row as the API returns it. It has no rules: decide on Organization.
// Created is a root organization just inserted: its view plus the creation facts the view leaves out.
type Created struct {
	View
	CreatedByUserID                   *uuid.UUID
	OrgWideSecretValueTrackingEnabled bool
}

type View struct {
	ID                                    uuid.UUID
	Name                                  string
	CustomerID                            *string
	Slug                                  string
	CreatedAt                             time.Time
	UpdatedAt                             time.Time
	AuthEnforced                          *bool
	GoogleSsoAuthEnforced                 bool
	ScimEnabled                           *bool
	KmsDefaultKeyID                       *uuid.UUID
	DefaultMembershipRole                 string
	EnforceMfa                            bool
	AllowedMfaMethods                     []string
	SsoMfaTrust                           string
	TrustSsoEmails                        bool
	AllowSecretSharingOutsideOrganization *bool
	ShouldUseNewPrivilegeSystem           bool
	PrivilegeUpgradeInitiatedByUsername   *string
	PrivilegeUpgradeInitiatedAt           *time.Time
	BypassOrgAuthEnabled                  bool
	UserTokenExpiration                   *string
	SecretsProductEnabled                 *bool
	PkiProductEnabled                     *bool
	KmsProductEnabled                     *bool
	ScannerProductEnabled                 *bool
	ShareSecretsProductEnabled            *bool
	MaxSharedSecretLifetime               *int
	MaxSharedSecretViewLimit              *int
	BlockDuplicateSecretSyncDestinations  bool
	AllowCrossProjectSecretSharing        bool
	RequireGatewayPools                   bool
	McpEnabled                            bool
	RootOrgID                             *uuid.UUID
	ParentOrgID                           *uuid.UUID
	SecretShareBrandConfig                json.RawMessage
}
