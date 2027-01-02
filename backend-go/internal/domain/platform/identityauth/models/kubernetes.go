package models

import (
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	mi "github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/platform/permission/picomatch"
)

// KubernetesTokenReviewMode is who reviews a service account token: the cluster's API server
// asked with a reviewer JWT, or a gateway deployed in the cluster with its own service account.
type KubernetesTokenReviewMode string

const (
	KubernetesReviewAPI     KubernetesTokenReviewMode = "api"
	KubernetesReviewGateway KubernetesTokenReviewMode = "gateway"
)

// The connection rules the attach route, the service and a linked template's settings share.
const (
	KubernetesHostRequiredMessage    = "When token review mode is set to API, a Kubernetes host must be provided"
	KubernetesGatewayRequiredMessage = "When token review mode is set to Gateway, a gateway or gateway pool must be selected"
	KubernetesGatewayConflictMessage = "Cannot specify both a gateway and a gateway pool"
	KubernetesCACertRequiredMessage  = "A CA certificate is required when TLS certificate verification is enabled. Either paste the Kubernetes API server's CA certificate or disable verification."
	KubernetesTLSConflictMessage     = "TLS certificate verification cannot be disabled when a CA certificate is provided. Either remove the CA certificate or enable verification."
)

// KubernetesConnectionFields are the connection settings of a request. VerifyTLSCertificate is
// nil when the request left it out.
type KubernetesConnectionFields struct {
	TokenReviewMode      KubernetesTokenReviewMode
	KubernetesHost       string
	CACert               string
	VerifyTLSCertificate *bool
	HasGateway           bool
	HasGatewayPool       bool
}

// KubernetesConnectionIssue is a broken connection rule and the request field it is reported on.
type KubernetesConnectionIssue struct {
	Path    string
	Message string
}

// ValidateKubernetesConnection lists the cross-field rules the settings break. An empty mode is
// API mode.
func ValidateKubernetesConnection(f KubernetesConnectionFields) []KubernetesConnectionIssue {
	var issues []KubernetesConnectionIssue
	mode := f.TokenReviewMode
	if mode == "" {
		mode = KubernetesReviewAPI
	}
	if mode == KubernetesReviewAPI && f.KubernetesHost == "" {
		issues = append(issues, KubernetesConnectionIssue{"kubernetesHost", KubernetesHostRequiredMessage})
	}
	if mode == KubernetesReviewGateway && !f.HasGateway && !f.HasGatewayPool {
		issues = append(issues, KubernetesConnectionIssue{"gatewayId", KubernetesGatewayRequiredMessage})
	}
	if f.HasGateway && f.HasGatewayPool {
		issues = append(issues, KubernetesConnectionIssue{"gatewayPoolId", KubernetesGatewayConflictMessage})
	}
	if mode == KubernetesReviewAPI && f.VerifyTLSCertificate != nil {
		if *f.VerifyTLSCertificate && f.CACert == "" {
			issues = append(issues, KubernetesConnectionIssue{"caCert", KubernetesCACertRequiredMessage})
		}
		if !*f.VerifyTLSCertificate && f.CACert != "" {
			issues = append(issues, KubernetesConnectionIssue{"verifyTlsCertificate", KubernetesTLSConflictMessage})
		}
	}
	return issues
}

// KubernetesSettings are where an identity's service account tokens are reviewed and which
// accounts may log in. AllowedNamespaces and AllowedNames are comma separated globs; an empty
// allowed value does not restrict. The reviewer JWT and CA certificate are encrypted under the
// organization's data key.
//
// RetiredGatewayID is the gateway v1 column. Nothing can resolve it any more, but a row that has
// only it must never be dialed directly: that would send the reviewer JWT straight to the
// customer's API server from the platform. GatewayID (the gatewayV2Id column) is the API's
// gatewayId.
type KubernetesSettings struct {
	KubernetesHost            *string
	TokenReviewMode           string
	AllowedNamespaces         string
	AllowedNames              string
	AllowedAudience           string
	EncryptedTokenReviewerJWT []byte
	EncryptedCACertificate    []byte
	RetiredGatewayID          *uuid.UUID
	GatewayID                 *uuid.UUID
	GatewayPoolID             *uuid.UUID
	VerifyTLSCertificate      bool
	// TemplateID is the auth template the connection settings were copied from.
	TemplateID *uuid.UUID
	// ReviewerJWTFromTemplate: the stored reviewer JWT came from the template, so the identity's
	// admin never saw it.
	ReviewerJWTFromTemplate bool
}

// KubernetesAuthRecord is an identity_kubernetes_auths row.
type KubernetesAuthRecord struct {
	mi.AuthMethodConfigRecord
	KubernetesSettings
}

// KubernetesAuth is an identity's Kubernetes Auth config.
type KubernetesAuth struct {
	rec KubernetesAuthRecord
}

func NewKubernetesAuth(identityID string, policy mi.AccessTokenPolicy, s *KubernetesSettings, now time.Time) *KubernetesAuth {
	return &KubernetesAuth{rec: KubernetesAuthRecord{AuthMethodConfigRecord: newBase(identityID, policy, now), KubernetesSettings: *s}}
}

func RestoreKubernetesAuth(rec *KubernetesAuthRecord) *KubernetesAuth {
	return &KubernetesAuth{rec: *rec}
}

func (a *KubernetesAuth) Record() KubernetesAuthRecord { return a.rec }
func (a *KubernetesAuth) ID() string                   { return a.rec.ID }
func (a *KubernetesAuth) IdentityID() string           { return a.rec.IdentityID }
func (a *KubernetesAuth) Policy() mi.AccessTokenPolicy {
	return mi.RestoreAccessTokenPolicy(a.rec.Policy)
}

func (a *KubernetesAuth) KubernetesHost() string {
	if a.rec.KubernetesHost == nil {
		return ""
	}
	return *a.rec.KubernetesHost
}
func (a *KubernetesAuth) TokenReviewMode() string           { return a.rec.TokenReviewMode }
func (a *KubernetesAuth) AllowedAudience() string           { return a.rec.AllowedAudience }
func (a *KubernetesAuth) GatewayID() *uuid.UUID             { return a.rec.GatewayID }
func (a *KubernetesAuth) GatewayPoolID() *uuid.UUID         { return a.rec.GatewayPoolID }
func (a *KubernetesAuth) VerifyTLSCertificate() bool        { return a.rec.VerifyTLSCertificate }
func (a *KubernetesAuth) TemplateID() *uuid.UUID            { return a.rec.TemplateID }
func (a *KubernetesAuth) ReviewerJWTFromTemplate() bool     { return a.rec.ReviewerJWTFromTemplate }
func (a *KubernetesAuth) EncryptedTokenReviewerJWT() []byte { return a.rec.EncryptedTokenReviewerJWT }
func (a *KubernetesAuth) EncryptedCACertificate() []byte    { return a.rec.EncryptedCACertificate }
func (a *KubernetesAuth) HasTokenReviewerJWT() bool         { return len(a.rec.EncryptedTokenReviewerJWT) > 0 }

// StoredGatewayID is the gateway the stored config sends through, counting the retired column.
func (a *KubernetesAuth) StoredGatewayID() *uuid.UUID {
	if a.rec.GatewayID != nil {
		return a.rec.GatewayID
	}
	return a.rec.RetiredGatewayID
}

// IsPinnedToRetiredGateway: the config only names a gateway v1, which no longer exists.
func (a *KubernetesAuth) IsPinnedToRetiredGateway() bool {
	return a.rec.RetiredGatewayID != nil && a.rec.GatewayID == nil && a.rec.GatewayPoolID == nil
}

var kubernetesHostScheme = regexp.MustCompile(`^https?://`)

// APIServerTarget is the API server's host and port with the scheme dropped; port is 0 when the
// host names none. ok is false without a host.
func (a *KubernetesAuth) APIServerTarget() (host string, port int, ok bool) {
	kubernetesHost := a.KubernetesHost()
	if kubernetesHost == "" {
		return "", 0, false
	}
	parts := strings.Split(kubernetesHostScheme.ReplaceAllString(kubernetesHost, ""), ":")
	if len(parts) > 1 && parts[1] != "" {
		port, _ = strconv.Atoi(parts[1]) //nolint:errcheck // the pattern above only lets digits through
	}
	return parts[0], port, true
}

// KubernetesHostPort reads the host and port a probe tunnels to from a host URL, defaulting the
// port to 443.
func KubernetesHostPort(kubernetesHost string) (host string, port int, err error) {
	parsed, err := url.Parse(kubernetesHost)
	if err != nil {
		return "", 0, err
	}
	port = 443
	if parsed.Port() != "" {
		if port, err = strconv.Atoi(parsed.Port()); err != nil {
			return "", 0, err
		}
	}
	return parsed.Hostname(), port, nil
}

func matchesAnyPattern(patterns, value string) bool {
	for _, pattern := range strings.Split(patterns, ",") {
		pattern = strings.TrimSpace(pattern)
		if pattern == value || picomatch.IsMatch(value, pattern) {
			return true
		}
	}
	return false
}

// ReviewRefusal checks the reviewed service account's namespace, name and audiences, in that
// order. It is nil when the account may log in.
func (a *KubernetesAuth) ReviewRefusal(namespace, name string, audiences []string) *Refusal {
	if a.rec.AllowedNamespaces != "" && !matchesAnyPattern(a.rec.AllowedNamespaces, namespace) {
		return &Refusal{ReasonCode: "namespace_not_allowed", Message: "Access denied: K8s namespace not allowed."}
	}
	if a.rec.AllowedNames != "" && !matchesAnyPattern(a.rec.AllowedNames, name) {
		return &Refusal{ReasonCode: "name_not_allowed", Message: "Access denied: K8s name not allowed."}
	}
	if a.rec.AllowedAudience != "" {
		for _, audience := range audiences {
			if audience == a.rec.AllowedAudience {
				return nil
			}
		}
		return &Refusal{ReasonCode: "audience_not_allowed", Message: "Access denied: K8s audience not allowed."}
	}
	return nil
}

// KubernetesGatewayChange replaces the gateway a config sends through; both nil sends directly.
// It clears the retired gateway v1 pin, or the config's logins would stay refused with no way to
// detach.
type KubernetesGatewayChange struct {
	GatewayID     *uuid.UUID
	GatewayPoolID *uuid.UUID
}

// KubernetesReviewerJWTChange replaces the stored reviewer JWT; a nil Encrypted removes it.
type KubernetesReviewerJWTChange struct {
	Encrypted    []byte
	FromTemplate bool
}

// KubernetesCACertChange replaces the stored CA certificate; a nil Encrypted removes it.
type KubernetesCACertChange struct {
	Encrypted []byte
}

// KubernetesChanges is a partial update: a nil field keeps its value.
type KubernetesChanges struct {
	// KubernetesHost: SetKubernetesHost with a nil KubernetesHost clears the host.
	SetKubernetesHost    bool
	KubernetesHost       *string
	TokenReviewMode      *string
	AllowedNamespaces    *string
	AllowedNames         *string
	AllowedAudience      *string
	VerifyTLSCertificate *bool
	Gateway              *KubernetesGatewayChange
	ReviewerJWT          *KubernetesReviewerJWTChange
	CACert               *KubernetesCACertChange
	// LinkTemplateID links a template; UnlinkTemplate removes the link and keeps the copied settings.
	LinkTemplateID *uuid.UUID
	UnlinkTemplate bool
}

func (a *KubernetesAuth) Update(c *KubernetesChanges, policy mi.AccessTokenPolicy) {
	if c.SetKubernetesHost {
		a.rec.KubernetesHost = c.KubernetesHost
	}
	a.rec.TokenReviewMode = keep(a.rec.TokenReviewMode, c.TokenReviewMode)
	a.rec.AllowedNamespaces = keep(a.rec.AllowedNamespaces, c.AllowedNamespaces)
	a.rec.AllowedNames = keep(a.rec.AllowedNames, c.AllowedNames)
	a.rec.AllowedAudience = keep(a.rec.AllowedAudience, c.AllowedAudience)
	if c.VerifyTLSCertificate != nil {
		a.rec.VerifyTLSCertificate = *c.VerifyTLSCertificate
	}
	if c.Gateway != nil {
		a.rec.GatewayID, a.rec.GatewayPoolID, a.rec.RetiredGatewayID = c.Gateway.GatewayID, c.Gateway.GatewayPoolID, nil
	}
	if c.ReviewerJWT != nil {
		a.rec.EncryptedTokenReviewerJWT, a.rec.ReviewerJWTFromTemplate = c.ReviewerJWT.Encrypted, c.ReviewerJWT.FromTemplate
	}
	if c.CACert != nil {
		a.rec.EncryptedCACertificate = c.CACert.Encrypted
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

// KubernetesServiceAccount reads system:serviceaccount:<namespace>:<name>, the username a
// TokenReview gives a service account.
func KubernetesServiceAccount(username string) (namespace, name string, ok bool) {
	parts := strings.Split(username, ":")
	if len(parts) == 4 && parts[0] == "system" && parts[1] == "serviceaccount" {
		return parts[2], parts[3], true
	}
	return "", "", false
}
