package models

import (
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/bmatcuk/doublestar/v4"

	"github.com/infisical/api/internal/platform/errutil"
)

// KubernetesConfigRecord is the stored form of a Kubernetes auth config. An
// empty KubernetesHost, GatewayV2ID or GatewayPoolID means "none"; nil
// encrypted secrets mean "not configured".
type KubernetesConfigRecord struct {
	ID                                  string
	KubernetesHost                      string
	TokenReviewMode                     KubernetesTokenReviewMode
	GatewayV2ID                         string
	GatewayPoolID                       string
	AllowedNamespaces                   string
	AllowedNames                        string
	AllowedAudience                     string
	VerifyTLSCertificate                bool
	EncryptedKubernetesCaCertificate    []byte
	EncryptedKubernetesTokenReviewerJwt []byte
	CreatedAt                           time.Time
	UpdatedAt                           time.Time
}

// KubernetesDestination is everything that decides where a reviewer token
// would be sent and who could read it in transit. CaCertificate nil means
// "keep the stored one".
type KubernetesDestination struct {
	TokenReviewMode      KubernetesTokenReviewMode
	KubernetesHost       string
	GatewayV2ID          string
	GatewayPoolID        string
	VerifyTLSCertificate bool
	CaCertificate        *string
}

// ReviewedServiceAccount is what a TokenReview says about a presented token.
type ReviewedServiceAccount struct {
	Namespace          string
	ServiceAccountName string
	Audiences          []string
}

// KubernetesConfig is how a cluster's service accounts enroll a resource:
// where the TokenReview is sent and which namespaces, service account names
// and audience the reviewed token must match.
type KubernetesConfig struct {
	rec KubernetesConfigRecord
}

// NewKubernetesConfig accepts empty allowlists and a missing host on purpose:
// the host is checked when the destination is validated, and
// AssertServiceAccountAllowed refuses an empty allowlist at login.
func NewKubernetesConfig(rec *KubernetesConfigRecord) (*KubernetesConfig, error) {
	if rec.TokenReviewMode != TokenReviewModeAPI && rec.TokenReviewMode != TokenReviewModeGateway {
		return nil, errutil.BadRequest("Unknown Kubernetes token review mode \"%s\"", rec.TokenReviewMode)
	}
	return &KubernetesConfig{rec: *rec}, nil
}

func RestoreKubernetesConfig(rec *KubernetesConfigRecord) *KubernetesConfig {
	return &KubernetesConfig{rec: *rec}
}

func (c *KubernetesConfig) Record() KubernetesConfigRecord { return c.rec }
func (c *KubernetesConfig) ID() string                     { return c.rec.ID }

// IsProxied reports whether the review is tunnelled through a gateway or pool.
func (c *KubernetesConfig) IsProxied() bool {
	return c.rec.GatewayV2ID != "" || c.rec.GatewayPoolID != ""
}

// IsGatewayReviewer reports whether the proxying gateway reviews with its own
// service account. Only a proxied review can be: a direct one always reviews from Infisical.
func (c *KubernetesConfig) IsGatewayReviewer() bool {
	return c.IsProxied() && c.rec.TokenReviewMode == TokenReviewModeGateway
}

func (c *KubernetesConfig) HasTokenReviewerJwt() bool {
	return len(c.rec.EncryptedKubernetesTokenReviewerJwt) > 0
}

func matchesAnyPattern(value, csv string) bool {
	for _, entry := range splitCSV(csv) {
		if entry == value {
			return true
		}
		if ok, err := doublestar.Match(entry, value); err == nil && ok {
			return true
		}
	}
	return false
}

// AssertServiceAccountAllowed refuses a reviewed token outside the allowlists.
// With no allowlist any pod in the cluster could enroll, so that is refused too.
func (c *KubernetesConfig) AssertServiceAccountAllowed(reviewed ReviewedServiceAccount, lc LoginContext) error {
	namespaces := strings.TrimSpace(c.rec.AllowedNamespaces)
	names := strings.TrimSpace(c.rec.AllowedNames)
	who := map[string]any{"namespace": reviewed.Namespace, "serviceAccountName": reviewed.ServiceAccountName}

	if namespaces == "" && names == "" {
		return RefuseLogin(ReasonNoAllowlistConfigured, "Access denied: Kubernetes auth method has no allowlist configured.", lc, nil)
	}
	if namespaces != "" && !matchesAnyPattern(reviewed.Namespace, c.rec.AllowedNamespaces) {
		return RefuseLogin(ReasonNamespaceNotAllowed,
			fmt.Sprintf("Access denied: Kubernetes namespace '%s' is not allowed.", reviewed.Namespace), lc, who)
	}
	if names != "" && !matchesAnyPattern(reviewed.ServiceAccountName, c.rec.AllowedNames) {
		return RefuseLogin(ReasonNameNotAllowed,
			fmt.Sprintf("Access denied: Kubernetes service account '%s' is not allowed.", reviewed.ServiceAccountName), lc, who)
	}
	if strings.TrimSpace(c.rec.AllowedAudience) != "" && !slices.Contains(reviewed.Audiences, c.rec.AllowedAudience) {
		return RefuseLogin(ReasonAudienceNotAllowed,
			fmt.Sprintf("Access denied: the service account token does not carry the required audience '%s'.", c.rec.AllowedAudience), lc, who)
	}
	return nil
}

// DestinationChangedFrom reports whether next would send the stored reviewer
// token somewhere it was never validated against. The host alone is not
// enough: the review mode, the proxying gateway, the trusted CA and TLS
// verification all move it. storedCa is this config's decrypted CA.
func (c *KubernetesConfig) DestinationChangedFrom(next KubernetesDestination, storedCa string) bool {
	nextMode := next.TokenReviewMode
	if nextMode == "" {
		nextMode = TokenReviewModeAPI
	}
	return c.rec.TokenReviewMode != nextMode ||
		c.rec.KubernetesHost != next.KubernetesHost ||
		c.rec.GatewayV2ID != next.GatewayV2ID ||
		c.rec.GatewayPoolID != next.GatewayPoolID ||
		c.rec.VerifyTLSCertificate != next.VerifyTLSCertificate ||
		(next.CaCertificate != nil && *next.CaCertificate != storedCa)
}
