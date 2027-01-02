package models

import (
	"fmt"
	"maps"
	"time"

	"github.com/google/uuid"

	mi "github.com/infisical/api/internal/domain/platform/machineidentities/models"
)

// JWTConfigurationType says where a JWT Auth config's signing keys come from.
type JWTConfigurationType string

const (
	JWTConfigurationJWKS   JWTConfigurationType = "jwks"
	JWTConfigurationStatic JWTConfigurationType = "static"
)

// JWTSettings are the signing keys of an identity's tokens and the claims they must carry. The
// CA certificate and the public keys (one comma separated PEM list) are encrypted under the
// organization's data key. Empty bound values do not restrict.
type JWTSettings struct {
	ConfigurationType   string
	JWKSURL             string
	EncryptedJWKSCACert []byte
	EncryptedPublicKeys []byte
	BoundIssuer         string
	BoundAudiences      string
	BoundClaims         map[string]string
	BoundSubject        string
}

// JWTAuthRecord is an identity_jwt_auths row.
type JWTAuthRecord struct {
	mi.AuthMethodRecord
	JWTSettings
}

// JWTChanges is a partial update: a nil field keeps its value.
type JWTChanges struct {
	ConfigurationType   *string
	JWKSURL             *string
	EncryptedJWKSCACert []byte
	EncryptedPublicKeys []byte
	BoundIssuer         *string
	BoundAudiences      *string
	BoundClaims         map[string]string
	BoundSubject        *string
}

// JWTClaimsRefusal says why a verified token may not log in. A Forbidden refusal is a 403 that
// is not audited; the others are 401s whose reason code reaches the failed-login audit log.
type JWTClaimsRefusal struct {
	Forbidden bool
	Refusal
}

// JWTAuth is an identity's JWT Auth config.
type JWTAuth struct {
	rec JWTAuthRecord
}

func NewJWTAuth(identityID uuid.UUID, policy mi.AccessTokenPolicy, s JWTSettings, now time.Time) *JWTAuth {
	if s.BoundClaims == nil {
		s.BoundClaims = map[string]string{}
	}
	return &JWTAuth{rec: JWTAuthRecord{AuthMethodRecord: newBase(identityID, policy, now), JWTSettings: s}}
}

func RestoreJWTAuth(rec JWTAuthRecord) *JWTAuth {
	if rec.BoundClaims == nil {
		rec.BoundClaims = map[string]string{}
	}
	return &JWTAuth{rec: rec}
}

func (a *JWTAuth) Record() JWTAuthRecord {
	rec := a.rec
	rec.BoundClaims = maps.Clone(rec.BoundClaims)
	return rec
}
func (a *JWTAuth) ID() uuid.UUID                { return a.rec.ID }
func (a *JWTAuth) IdentityID() uuid.UUID        { return a.rec.IdentityID }
func (a *JWTAuth) Policy() mi.AccessTokenPolicy { return mi.RestoreAccessTokenPolicy(a.rec.Policy) }
func (a *JWTAuth) IsJWKS() bool {
	return a.rec.ConfigurationType == string(JWTConfigurationJWKS)
}
func (a *JWTAuth) JWKSURL() string             { return a.rec.JWKSURL }
func (a *JWTAuth) EncryptedJWKSCACert() []byte { return a.rec.EncryptedJWKSCACert }
func (a *JWTAuth) EncryptedPublicKeys() []byte { return a.rec.EncryptedPublicKeys }

func (a *JWTAuth) Update(c JWTChanges, policy mi.AccessTokenPolicy) {
	a.rec.ConfigurationType = keep(a.rec.ConfigurationType, c.ConfigurationType)
	a.rec.JWKSURL = keep(a.rec.JWKSURL, c.JWKSURL)
	a.rec.BoundIssuer = keep(a.rec.BoundIssuer, c.BoundIssuer)
	a.rec.BoundAudiences = keep(a.rec.BoundAudiences, c.BoundAudiences)
	a.rec.BoundSubject = keep(a.rec.BoundSubject, c.BoundSubject)
	if c.EncryptedJWKSCACert != nil {
		a.rec.EncryptedJWKSCACert = c.EncryptedJWKSCACert
	}
	if c.EncryptedPublicKeys != nil {
		a.rec.EncryptedPublicKeys = c.EncryptedPublicKeys
	}
	if c.BoundClaims != nil {
		a.rec.BoundClaims = maps.Clone(c.BoundClaims)
	}
	a.rec.Policy = policy.Record()
}

// isJSFalsy mirrors the `!claim` checks of the TS backend on decoded JSON.
func isJSFalsy(value any) bool {
	switch v := value.(type) {
	case nil:
		return true
	case string:
		return v == ""
	case bool:
		return !v
	case float64:
		return v == 0 || v != v
	}
	return false
}

// ClaimsRefusal checks the issuer, subject, audiences and bound claims, in that order. It is nil
// when the token may log in.
func (a *JWTAuth) ClaimsRefusal(claims map[string]any) *JWTClaimsRefusal {
	unauthorized := func(reasonCode, message string) *JWTClaimsRefusal {
		return &JWTClaimsRefusal{Refusal: Refusal{ReasonCode: reasonCode, Message: message}}
	}
	forbidden := func(message string) *JWTClaimsRefusal {
		return &JWTClaimsRefusal{Forbidden: true, Refusal: Refusal{Message: message}}
	}

	if a.rec.BoundIssuer != "" {
		if issuer, ok := claims["iss"].(string); !ok || issuer != a.rec.BoundIssuer {
			return forbidden("Access denied: issuer mismatch")
		}
	}
	if a.rec.BoundSubject != "" {
		if isJSFalsy(claims["sub"]) {
			return unauthorized("missing_subject", "Access denied: token has no subject field")
		}
		if !SingleClaimMatchesPolicy(claims["sub"], a.rec.BoundSubject) {
			return forbidden("Access denied: subject not allowed")
		}
	}
	if a.rec.BoundAudiences != "" {
		if isJSFalsy(claims["aud"]) {
			return unauthorized("missing_audience", "Access denied: token has no audience field")
		}
		allowed := false
		for _, policyValue := range SplitPolicyValues(a.rec.BoundAudiences) {
			if AudienceMatchesPolicy(claims["aud"], policyValue) {
				allowed = true
				break
			}
		}
		if !allowed {
			return unauthorized("audience_not_allowed", "Access denied: token audience not allowed")
		}
	}
	if failure := FindBoundClaimFailure(claims, a.rec.BoundClaims); failure != nil {
		if failure.Missing {
			return unauthorized("missing_claim", fmt.Sprintf("Access denied: token has no %s field", failure.ClaimKey))
		}
		return unauthorized("claim_mismatch", fmt.Sprintf("Access denied: claim mismatch for field %s", failure.ClaimKey))
	}
	return nil
}
