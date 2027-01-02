package models

import (
	"fmt"
	"time"

	"github.com/google/uuid"

	mi "github.com/infisical/api/internal/domain/platform/machineidentities/models"
)

// AzureSettings name the tenant, the audience a managed identity token must carry, and the
// comma separated service principals allowed in; an empty list does not restrict.
type AzureSettings struct {
	TenantID                   string
	Resource                   string
	AllowedServicePrincipalIDs string
}

// AzureAuthRecord is an identity_azure_auths row.
type AzureAuthRecord struct {
	mi.AuthMethodRecord
	AzureSettings
}

// AzureChanges is a partial update: a nil field keeps its value.
type AzureChanges struct {
	TenantID                   *string
	Resource                   *string
	AllowedServicePrincipalIDs *string
}

// AzureCaller is the tenant and service principal (object ID) a verified Azure token names.
type AzureCaller struct {
	TenantID string
	ObjectID string
}

// AzureAuth is an identity's Azure Auth config: which tenant, and which service principals in
// it, may log in as it.
type AzureAuth struct {
	rec AzureAuthRecord
}

func NewAzureAuth(identityID uuid.UUID, policy mi.AccessTokenPolicy, s AzureSettings, now time.Time) *AzureAuth {
	return &AzureAuth{rec: AzureAuthRecord{AuthMethodRecord: newBase(identityID, policy, now), AzureSettings: s}}
}

func RestoreAzureAuth(rec *AzureAuthRecord) *AzureAuth { return &AzureAuth{rec: *rec} }

func (a *AzureAuth) Record() AzureAuthRecord      { return a.rec }
func (a *AzureAuth) ID() uuid.UUID                { return a.rec.ID }
func (a *AzureAuth) IdentityID() uuid.UUID        { return a.rec.IdentityID }
func (a *AzureAuth) TenantID() string             { return a.rec.TenantID }
func (a *AzureAuth) Resource() string             { return a.rec.Resource }
func (a *AzureAuth) Policy() mi.AccessTokenPolicy { return mi.RestoreAccessTokenPolicy(a.rec.Policy) }

func (a *AzureAuth) Update(c AzureChanges, policy mi.AccessTokenPolicy) {
	a.rec.TenantID = keep(a.rec.TenantID, c.TenantID)
	a.rec.Resource = keep(a.rec.Resource, c.Resource)
	a.rec.AllowedServicePrincipalIDs = keep(a.rec.AllowedServicePrincipalIDs, c.AllowedServicePrincipalIDs)
	a.rec.Policy = policy.Record()
}

// CallerRefusal is nil when the caller may log in.
func (a *AzureAuth) CallerRefusal(caller AzureCaller) *Refusal {
	if caller.TenantID != a.rec.TenantID {
		return &Refusal{"tenant_id_mismatch", "Tenant ID mismatch"}
	}
	if a.rec.AllowedServicePrincipalIDs != "" && !listIncludes(a.rec.AllowedServicePrincipalIDs, caller.ObjectID) {
		return &Refusal{"service_principal_not_allowed", fmt.Sprintf("Service principal '%s' not allowed", caller.ObjectID)}
	}
	return nil
}
