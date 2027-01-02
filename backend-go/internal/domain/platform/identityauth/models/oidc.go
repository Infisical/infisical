package models

import (
	"errors"
	"fmt"
	"maps"
	"strings"
	"time"

	"github.com/google/uuid"

	mi "github.com/infisical/api/internal/domain/platform/machineidentity/models"
)

// OIDCTemplateBindingRequiredMessage refuses a template-linked config that binds no workload.
const OIDCTemplateBindingRequiredMessage = "When using an auth template, set a subject or at least one claim binding to restrict which workloads can authenticate as this identity."

// OIDCSettings are the provider whose tokens an identity accepts and the claims they must carry.
// The CA certificate is encrypted under the organization's data key. Empty bound audiences do not
// restrict. ClaimMetadataMapping maps a token metadata key to the claim path it is copied from.
// TemplateID is the auth template the discovery URL, issuer, audiences and CA were copied from.
type OIDCSettings struct {
	DiscoveryURL           string
	EncryptedCACertificate []byte
	BoundIssuer            string
	BoundAudiences         string
	BoundClaims            map[string]string
	ClaimMetadataMapping   map[string]string
	BoundSubject           *string
	TemplateID             *uuid.UUID
}

// OIDCAuthRecord is an identity_oidc_auths row.
type OIDCAuthRecord struct {
	mi.AuthMethodConfigRecord
	OIDCSettings
}

// OIDCChanges is a partial update: a nil field keeps its value.
type OIDCChanges struct {
	DiscoveryURL           *string
	EncryptedCACertificate []byte
	BoundIssuer            *string
	BoundAudiences         *string
	BoundClaims            map[string]string
	ClaimMetadataMapping   map[string]string
	BoundSubject           *string
	// LinkTemplateID links a template; UnlinkTemplate removes the link and keeps the copied settings.
	LinkTemplateID *uuid.UUID
	UnlinkTemplate bool
}

// OIDCAuth is an identity's OIDC Auth config.
type OIDCAuth struct {
	rec OIDCAuthRecord
}

func NewOIDCAuth(identityID string, policy mi.AccessTokenPolicy, s *OIDCSettings, now time.Time) *OIDCAuth {
	if s.BoundClaims == nil {
		s.BoundClaims = map[string]string{}
	}
	return &OIDCAuth{rec: OIDCAuthRecord{AuthMethodConfigRecord: newBase(identityID, policy, now), OIDCSettings: *s}}
}

func RestoreOIDCAuth(rec *OIDCAuthRecord) *OIDCAuth {
	if rec.BoundClaims == nil {
		rec.BoundClaims = map[string]string{}
	}
	return &OIDCAuth{rec: *rec}
}

func (a *OIDCAuth) Record() OIDCAuthRecord {
	rec := a.rec
	rec.BoundClaims = maps.Clone(rec.BoundClaims)
	rec.ClaimMetadataMapping = maps.Clone(rec.ClaimMetadataMapping)
	return rec
}
func (a *OIDCAuth) ID() string                     { return a.rec.ID }
func (a *OIDCAuth) IdentityID() string             { return a.rec.IdentityID }
func (a *OIDCAuth) Policy() mi.AccessTokenPolicy   { return mi.RestoreAccessTokenPolicy(a.rec.Policy) }
func (a *OIDCAuth) DiscoveryURL() string           { return a.rec.DiscoveryURL }
func (a *OIDCAuth) BoundIssuer() string            { return a.rec.BoundIssuer }
func (a *OIDCAuth) EncryptedCACertificate() []byte { return a.rec.EncryptedCACertificate }
func (a *OIDCAuth) TemplateID() *uuid.UUID         { return a.rec.TemplateID }

// ErrOIDCTemplateBindingRequired carries OIDCTemplateBindingRequiredMessage.
var ErrOIDCTemplateBindingRequired = errors.New(OIDCTemplateBindingRequiredMessage) //nolint:staticcheck // the message matches the TS backend

// AssertOIDCTemplateBinding refuses a template-linked config with neither a bound subject nor a
// bound claim: a template identifies the issuer, not a workload, so any token that issuer signs
// could log in as the identity.
func AssertOIDCTemplateBinding(boundSubject string, boundClaims map[string]string) error {
	if boundSubject == "" && len(boundClaims) == 0 {
		return ErrOIDCTemplateBindingRequired
	}
	return nil
}

// AssertTemplateBindingAfter checks the template binding rule against the config as the changes
// would leave it.
func (a *OIDCAuth) AssertTemplateBindingAfter(c *OIDCChanges) error {
	linked := a.rec.TemplateID != nil && !c.UnlinkTemplate || c.LinkTemplateID != nil
	if !linked {
		return nil
	}
	subject := ""
	if a.rec.BoundSubject != nil {
		subject = *a.rec.BoundSubject
	}
	claims := a.rec.BoundClaims
	if c.BoundClaims != nil {
		claims = c.BoundClaims
	}
	return AssertOIDCTemplateBinding(keep(subject, c.BoundSubject), claims)
}

func (a *OIDCAuth) Update(c *OIDCChanges, policy mi.AccessTokenPolicy) {
	a.rec.DiscoveryURL = keep(a.rec.DiscoveryURL, c.DiscoveryURL)
	a.rec.BoundIssuer = keep(a.rec.BoundIssuer, c.BoundIssuer)
	a.rec.BoundAudiences = keep(a.rec.BoundAudiences, c.BoundAudiences)
	if c.BoundSubject != nil {
		subject := *c.BoundSubject
		a.rec.BoundSubject = &subject
	}
	if c.EncryptedCACertificate != nil {
		a.rec.EncryptedCACertificate = c.EncryptedCACertificate
	}
	if c.BoundClaims != nil {
		a.rec.BoundClaims = maps.Clone(c.BoundClaims)
	}
	if c.ClaimMetadataMapping != nil {
		a.rec.ClaimMetadataMapping = maps.Clone(c.ClaimMetadataMapping)
	}
	switch {
	case c.LinkTemplateID != nil:
		id := *c.LinkTemplateID
		a.rec.TemplateID = &id
	case c.UnlinkTemplate:
		a.rec.TemplateID = nil
	}
	a.rec.Policy = policy.Record()
}

// ClaimsRefusal checks the subject, audiences and bound claims, in that order. It is nil when the
// token may log in. The issuer is checked with the signature.
func (a *OIDCAuth) ClaimsRefusal(claims map[string]any) *ClaimsRefusal {
	unauthorized := func(reasonCode, message string) *ClaimsRefusal {
		return &ClaimsRefusal{Refusal: Refusal{ReasonCode: reasonCode, Message: message}}
	}
	if a.rec.BoundSubject != nil && *a.rec.BoundSubject != "" && !SingleClaimMatchesPolicy(claims["sub"], *a.rec.BoundSubject) {
		return &ClaimsRefusal{Forbidden: true, Refusal: Refusal{Message: "Access denied: OIDC subject not allowed."}}
	}
	if a.rec.BoundAudiences != "" {
		allowed := false
		for _, policyValue := range SplitPolicyValues(a.rec.BoundAudiences) {
			if AudienceMatchesPolicy(claims["aud"], policyValue) {
				allowed = true
				break
			}
		}
		if !allowed {
			return unauthorized("audience_not_allowed", "Access denied: OIDC audience not allowed.")
		}
	}
	if failure := FindBoundClaimFailure(claims, a.rec.BoundClaims); failure != nil {
		if failure.Missing {
			return unauthorized("missing_claim", fmt.Sprintf("Access denied: token has no %s field", failure.ClaimKey))
		}
		return unauthorized("claim_not_allowed", "Access denied: OIDC claim not allowed.")
	}
	return nil
}

// jsString spells a decoded JSON value the way JavaScript's toString does.
func jsString(value any) string {
	switch v := value.(type) {
	case string:
		return v
	case bool:
		if v {
			return "true"
		}
		return "false"
	case float64:
		return jsNumberString(v)
	case []any:
		parts := make([]string, len(v))
		for i, entry := range v {
			if entry != nil {
				parts[i] = jsString(entry)
			}
		}
		return strings.Join(parts, ",")
	}
	return "[object Object]"
}

// MapClaimMetadata copies the claims the mapping names into token metadata. It refuses the first
// mapped claim (in the order Postgres stores the mapping's keys) the token has no value for.
func (a *OIDCAuth) MapClaimMetadata(claims map[string]any) (map[string]string, *Refusal) {
	keys := boundClaimKeys(a.rec.ClaimMetadataMapping)
	mapped := make(map[string]string, len(keys))
	for _, metadataKey := range keys {
		claimKey := a.rec.ClaimMetadataMapping[metadataKey]
		value, _ := ClaimByPath(claims, claimKey)
		if isJSFalsy(value) {
			return nil, &Refusal{ReasonCode: "missing_metadata_claim", Message: fmt.Sprintf("Access denied: token has no %s field", claimKey)}
		}
		mapped[metadataKey] = jsString(value)
	}
	return mapped, nil
}
