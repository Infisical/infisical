package models

import (
	"time"

	"github.com/google/uuid"

	mi "github.com/infisical/api/internal/domain/platform/machineidentities/models"
)

// aliCloudAuthType is the only type: the caller signs an STS GetCallerIdentity request with its
// RAM credentials.
const aliCloudAuthType = "iam"

// AliCloudAuthRecord is an identity_alicloud_auths row. AllowedARNs is a comma separated list of
// RAM user or role ARNs, matched exactly. The table has no accessTokenPeriod column, so its
// tokens are never periodic.
type AliCloudAuthRecord struct {
	mi.AuthMethodRecord
	Type        string
	AllowedARNs string
}

// AliCloudCaller is the RAM principal Alibaba Cloud STS says signed the request.
type AliCloudCaller struct {
	ARN string
}

// AliCloudAuth is an identity's Alibaba Cloud Auth config: which RAM users and roles may log in as it.
type AliCloudAuth struct {
	rec AliCloudAuthRecord
}

func NewAliCloudAuth(identityID uuid.UUID, policy mi.AccessTokenPolicy, allowedARNs string, now time.Time) *AliCloudAuth {
	return &AliCloudAuth{rec: AliCloudAuthRecord{
		AuthMethodRecord: newBase(identityID, policy, now), Type: aliCloudAuthType, AllowedARNs: allowedARNs,
	}}
}

func RestoreAliCloudAuth(rec *AliCloudAuthRecord) *AliCloudAuth { return &AliCloudAuth{rec: *rec} }

func (a *AliCloudAuth) Record() AliCloudAuthRecord { return a.rec }
func (a *AliCloudAuth) ID() uuid.UUID              { return a.rec.ID }
func (a *AliCloudAuth) IdentityID() uuid.UUID      { return a.rec.IdentityID }
func (a *AliCloudAuth) Policy() mi.AccessTokenPolicy {
	return mi.RestoreAccessTokenPolicy(a.rec.Policy)
}

// Update replaces the allow list: every update names it.
func (a *AliCloudAuth) Update(allowedARNs string, policy mi.AccessTokenPolicy) {
	a.rec.AllowedARNs = allowedARNs
	a.rec.Policy = policy.Record()
}

// CallerRefusal is nil when the caller may log in.
func (a *AliCloudAuth) CallerRefusal(caller AliCloudCaller) *Refusal {
	if a.rec.AllowedARNs != "" && !listIncludes(a.rec.AllowedARNs, caller.ARN) {
		return &Refusal{"arn_not_allowed", "Access denied: Alibaba Cloud account ARN not allowed."}
	}
	return nil
}
