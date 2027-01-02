// Package service holds the auth method use cases: attaching, updating, reading and revoking a
// method's config, and logging in through it.
// Spec: backend/src/domains/platform/machine-identities/ce/services.
//
// Every method follows the same two shapes. A config change goes through admin (find the identity
// through the actor's organization, check permissions, validate the token policy, write, emit the
// change event, and on removal revoke the method's tokens). A login verifies the credential the
// method understands and hands the verified caller to the shared login pipeline, which owns the
// identity checks and token issuance.
package service

import (
	"context"
	"log/slog"

	"github.com/google/uuid"

	eventmodels "github.com/infisical/api/internal/domain/platform/events/models"
	"github.com/infisical/api/internal/domain/platform/identityauth/store"
	mi "github.com/infisical/api/internal/domain/platform/machineidentities/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// AuthAction is the identity permission a config change needs (OrgPermissionIdentityActions; the
// project action of the same name guards a project identity).
type AuthAction string

const (
	ActionRead       AuthAction = "read"
	ActionEdit       AuthAction = "edit"
	ActionEditAuth   AuthAction = "edit-auth"
	ActionRevokeAuth AuthAction = "revoke-auth"
)

// ManagedIdentity is an identity found through the actor's organization, with the auth methods it
// has attached.
type ManagedIdentity struct {
	Identity    *mi.Identity
	OrgID       uuid.UUID
	AuthMethods []auth.IdentityAuthMethod
}

func (m *ManagedIdentity) has(method auth.IdentityAuthMethod) bool {
	for _, attached := range m.AuthMethods {
		if attached == method {
			return true
		}
	}
	return false
}

// IdentityDirectory finds an identity that holds a role in the organization, whichever
// organization or project owns it. It returns (nil, nil) when there is none.
type IdentityDirectory interface {
	FindOrgMemberIdentity(ctx context.Context, identityID string, orgID uuid.UUID) (*ManagedIdentity, error)
	// FindIdentityOrg is the organization that owns the identity; found is false when there is
	// no such identity.
	FindIdentityOrg(ctx context.Context, identityID string) (orgID uuid.UUID, found bool, err error)
}

// AuthAccessCheck is one permission question about an identity's auth.
type AuthAccessCheck struct {
	Identity *mi.Identity
	OrgID    uuid.UUID
	Action   AuthAction
	// BoundaryMessage is the refusal when the actor holds the action but is out-ranked by the
	// identity on the legacy privilege system.
	BoundaryMessage string
}

// Permissions answers whether the actor may act on an identity's auth. AssertManage also applies
// the privilege boundary on organizations that use the legacy privilege system; AssertAccess
// checks the action only.
type Permissions interface {
	AssertManage(ctx context.Context, actor *auth.Identity, check AuthAccessCheck) error
	AssertAccess(ctx context.Context, actor *auth.Identity, check AuthAccessCheck) error
}

type InstanceAdmins interface {
	IsInstanceAdminIdentity(ctx context.Context, identityID uuid.UUID) (bool, error)
}

type Plan interface {
	AllowsIPAllowlisting(ctx context.Context, orgID uuid.UUID) (bool, error)
	AllowsLDAP(ctx context.Context, orgID uuid.UUID) (bool, error)
}

type EventEmitter interface {
	EmitIn(ctx context.Context, tx *pgtx.Tx, events []eventmodels.Input) error
}

// TokenRevoker removes what was issued through an auth method, inside the transaction that
// removes the method.
type TokenRevoker interface {
	DeleteForAuthMethod(ctx context.Context, identityID uuid.UUID, method auth.IdentityAuthMethod) error
	InsertAuthMethodRevocation(ctx context.Context, identityID uuid.UUID, method auth.IdentityAuthMethod) error
}

// TokenCaches are the access token caches a config change leaves stale.
type TokenCaches interface {
	BumpRevocationVersion(ctx context.Context, identityID uuid.UUID) error
	InvalidateTrustedIPs(ctx context.Context, identityID uuid.UUID, method auth.IdentityAuthMethod) error
}

// Stores are the stores one config change writes through, bound to one transaction.
type Stores struct {
	AWS        store.AWSStore
	GCP        store.GCPStore
	Azure      store.AzureStore
	AliCloud   store.AliCloudStore
	OCI        store.OCIStore
	JWT        store.JWTStore
	OIDC       store.OIDCStore
	Kubernetes store.KubernetesStore
	LDAP       store.LDAPStore
	TLSCert    store.TLSCertStore
	SPIFFE     store.SPIFFEStore
	Tokens     TokenRevoker
}

// LoginClient is where a login came from.
type LoginClient struct {
	IPAddress string
	UserAgent string
}

// VerifiedLogin is what a method proved about the caller: the claims stored on the token for
// permission templates ({{identity.auth.<method>.<claim>}}).
type VerifiedLogin struct {
	IdentityAuth map[string]any
	// Confirmation is the token's cnf claim, binding it to the credential that logged in (TLS
	// Certificate Auth: x5t#S256); nil leaves the token unbound.
	Confirmation map[string]string
}

// LoginInput is one login through an auth method. Verify runs after the identity and its
// organization are loaded and before the disabled check, and returns a refusal built with
// identity.LoginRefusal when the credential does not satisfy the config.
type LoginInput struct {
	IdentityID       string
	AuthMethod       auth.IdentityAuthMethod
	OrganizationSlug *string
	Policy           mi.AccessTokenPolicy
	Client           LoginClient
	Verify           func(ctx context.Context, identity *mi.Identity) (*VerifiedLogin, error)
}

// IssuedLogin is a successful login.
type IssuedLogin struct {
	AccessToken string
	// TokenID and TokenTTL are the stored access token's id and TTL in seconds.
	TokenID  uuid.UUID
	TokenTTL int64
	Identity *mi.Identity
}

// LoginPipeline is the shared login flow (identity-login/service.ts): load the identity and its
// organization, verify, resolve the organization scope, refuse a disabled identity, record the
// login and issue the token.
type LoginPipeline interface {
	Login(ctx context.Context, in *LoginInput) (*IssuedLogin, error)
}

// Deps is everything the auth method services need.
type Deps struct {
	Tx             pgtx.Runner[Stores]
	Stores         Stores
	Directory      IdentityDirectory
	Permissions    Permissions
	InstanceAdmins InstanceAdmins
	Plan           Plan
	Events         EventEmitter
	TokenCaches    TokenCaches
	Login          LoginPipeline

	AWSSTS              AWSSTSClient
	GCP                 GCPTokenVerifier
	Azure               AzureTokenVerifier
	AliCloudSTS         AliCloudSTSClient
	OCIIdentity         OCIIdentityClient
	JWTKeys             JWTSignatureVerifier
	OIDC                OIDCTokenVerifier
	OIDCTemplates       OIDCTemplates
	Kubernetes          KubernetesAPI
	KubernetesGateways  KubernetesGateways
	KubernetesTemplates KubernetesTemplates
	LDAP                LDAPDirectory
	LDAPTemplates       LDAPTemplates
	Lockouts            Lockouts
	SPIFFEBundles       SPIFFEBundles
	SPIFFEKeyMisses     SPIFFEKeyMisses
	OrgCipher           OrgCipher
}

type Service struct {
	deps   *Deps
	logger *slog.Logger
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{deps: deps, logger: logger}
}
