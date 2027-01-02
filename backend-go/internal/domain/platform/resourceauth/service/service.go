// Package service is how a deployed component (a gateway, relay, KMIP server
// or Agent Vault proxy) is configured to log in and proves who it is.
//
// One Service covers the three TS services: the auth-method configuration
// (method.go), the login checks for AWS, GCP, Kubernetes and enrollment tokens
// (login.go), and the tokens a resource logs in with and is handed back
// (this file). It checks no permission and no license: the owner of the
// resource (Gateway, KMIP, Agent Vault) does before calling, loads its own
// row and bumps its own tokenVersion.
package service

import (
	"context"
	"log/slog"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"github.com/infisical/api/internal/domain/platform/resourceauth/clients/awssts"
	"github.com/infisical/api/internal/domain/platform/resourceauth/clients/kubernetes"
	"github.com/infisical/api/internal/domain/platform/resourceauth/models"
	"github.com/infisical/api/internal/domain/platform/resourceauth/store"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Stores is what one transaction works with.
type Stores struct {
	Bindings         store.Bindings
	EnrollmentTokens store.EnrollmentTokens
}

// Cipher encrypts and decrypts with one organization's data key.
type Cipher interface {
	Encrypt(plaintext []byte) ([]byte, error)
	Decrypt(ciphertext []byte) ([]byte, error)
}

// OrgDataKeys hands out the cipher of an organization's data key (KMS).
type OrgDataKeys interface {
	OrgCipher(ctx context.Context, orgID string) (Cipher, error)
}

// AwsSts replays a signed GetCallerIdentity request and reports who signed it.
type AwsSts interface {
	GetCallerIdentity(ctx context.Context, request awssts.SignedRequest, login models.LoginContext) (account, arn string, err error)
}

// GcpTokens verifies a Compute Engine ID token or an IAM-signed JWT.
type GcpTokens interface {
	Verify(ctx context.Context, authType models.GcpAuthType, jwt, audience string, login models.LoginContext) (models.GcpCaller, error)
}

// Kubernetes reaches a cluster's API server directly from Infisical.
type Kubernetes interface {
	AssertHostAllowed(ctx context.Context, kubernetesHost string) error
	DirectExecutor(kubernetesHost, caCertificate string, verifyTLSCertificate bool) kubernetes.Target
	ValidateReachable(ctx context.Context, check kubernetes.ReachabilityCheck) error
	ReviewServiceAccountToken(ctx context.Context, review kubernetes.TokenReview) (models.ReviewedServiceAccount, error)
}

type Deps struct {
	Tx pgtx.Runner[Stores]
	// Bindings and EnrollmentTokens read outside a transaction.
	Bindings         store.Bindings
	EnrollmentTokens store.EnrollmentTokens
	IdentityNames    store.IdentityNames
	OrgDataKeys      OrgDataKeys
	AwsSts           AwsSts
	GcpTokens        GcpTokens
	Kubernetes       Kubernetes
	AuthSecret       string
}

type Service struct {
	logger     *slog.Logger
	deps       *Deps
	tx         pgtx.Runner[Stores]
	authSecret []byte
	now        func() time.Time
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{
		logger:     logger.With(slog.String("service", "resourceauth")),
		deps:       deps,
		tx:         deps.Tx,
		authSecret: []byte(deps.AuthSecret),
		now:        time.Now,
	}
}

// MintedEnrollmentToken carries the plain token, which is shown once.
type MintedEnrollmentToken struct {
	ID        string
	Token     string
	ExpiresAt time.Time
	TTL       int
	CreatedAt time.Time
}

// MintEnrollmentToken replaces the resource's pending token with a new one.
// It refuses unless the resource is bound to the token method. tokenVersion is
// not bumped, so a running resource keeps working until it enrolls again.
func (s *Service) MintEnrollmentToken(ctx context.Context, resource models.ResourceRef, orgID string) (*MintedEnrollmentToken, error) {
	var minted *MintedEnrollmentToken
	err := s.tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		binding, err := st.Bindings.FindByResource(ctx, resource, pgtx.Primary)
		if err != nil {
			return err
		}
		if !binding.AcceptsEnrollmentTokens() {
			current := "none"
			if binding != nil {
				current = string(binding.Method())
			}
			return errutil.BadRequest("%s is not configured for token authentication (current method: %s)", resource.Type.Label(), current)
		}
		if _, err := st.EnrollmentTokens.DeleteForBinding(ctx, binding.ID()); err != nil {
			return err
		}
		token, plain, err := models.IssueEnrollmentToken(orgID, binding.ID(), resource.Type, s.now())
		if err != nil {
			return errutil.InternalServer("Failed to create enrollment token").WithErrf("MintEnrollmentToken: %w", err)
		}
		if err := st.EnrollmentTokens.Insert(ctx, token); err != nil {
			return err
		}
		rec := token.Record()
		minted = &MintedEnrollmentToken{ID: rec.ID, Token: plain, ExpiresAt: rec.ExpiresAt, TTL: rec.TTL, CreatedAt: rec.CreatedAt}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return minted, nil
}

// IssueAccessToken signs the resource's access token. It never expires: the
// owner's tokenVersion, checked on every request, is the only kill switch.
func (s *Service) IssueAccessToken(resource models.ResourceRef, orgID string, tokenVersion int) (string, error) {
	idClaim := resource.Type.AccessTokenIDClaim()
	if idClaim == "" {
		return "", errutil.InternalServer("Failed to issue access token").WithErrf("IssueAccessToken: unknown resource type %q", resource.Type)
	}
	token, err := jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.MapClaims{
		idClaim:         resource.ID,
		"orgId":         orgID,
		"authTokenType": string(resource.Type.AccessTokenType()),
		"tokenVersion":  tokenVersion,
		"iat":           s.now().Unix(),
	}).SignedString(s.authSecret)
	if err != nil {
		return "", errutil.InternalServer("Failed to issue access token").WithErrf("IssueAccessToken: %w", err)
	}
	return token, nil
}
