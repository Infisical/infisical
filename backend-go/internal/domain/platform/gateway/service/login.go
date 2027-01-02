package service

import (
	"context"
	"log/slog"
	"strings"

	"github.com/infisical/api/internal/domain/platform/gateway/store"
	"github.com/infisical/api/internal/domain/platform/resourceauth/clients/awssts"
	resourceauthmodels "github.com/infisical/api/internal/domain/platform/resourceauth/models"
	resourceauth "github.com/infisical/api/internal/domain/platform/resourceauth/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// CredentialVerifier is the part of Resource Auth that checks what an agent presents at login.
// A refused credential is a *resourceauthmodels.LoginRefusalError.
type CredentialVerifier interface {
	VerifyAws(ctx context.Context, target resourceauth.LoginTarget, request awssts.SignedRequest) (*resourceauth.AwsLogin, error)
	VerifyGcp(ctx context.Context, target resourceauth.LoginTarget, jwt string) (*resourceauth.GcpLogin, error)
	VerifyKubernetes(ctx context.Context, target resourceauth.LoginTarget, jwt string, proxyResolver resourceauth.KubernetesProxyResolver) (*resourceauth.KubernetesLogin, error)
	VerifyEnrollmentToken(ctx context.Context, token string, expected resourceauthmodels.ResourceType) (*resourceauth.VerifiedEnrollmentToken, error)
}

// TokenIssuer is the part of Resource Auth that mints enrollment tokens and signs access tokens.
type TokenIssuer interface {
	MintEnrollmentToken(ctx context.Context, resource resourceauthmodels.ResourceRef, orgID string) (*resourceauth.MintedEnrollmentToken, error)
	IssueAccessToken(resource resourceauthmodels.ResourceRef, orgID string, tokenVersion int) (string, error)
}

// AuthMethods is the part of Resource Auth that stores how a gateway or relay signs in.
type AuthMethods interface {
	// FindMethod returns "" when nothing is configured.
	FindMethod(ctx context.Context, resource resourceauthmodels.ResourceRef) (resourceauthmodels.MethodType, error)
	SetMethod(ctx context.Context, in *resourceauth.SetMethodParams) (*resourceauth.AuthMethodView, error)
	FindKubernetesProxyOf(ctx context.Context, resource resourceauthmodels.ResourceRef) (*resourceauth.KubernetesProxy, error)
}

// KubernetesGatewayReview routes Kubernetes TokenReviews through a gateway and refuses review cycles.
type KubernetesGatewayReview interface {
	ProxyResolver() resourceauth.KubernetesProxyResolver
	AssertNoProxyCycle(ctx context.Context, gatewayID string, proxy KubernetesProxyChoice) error
}

// KubernetesProxyAttach checks the caller may attach the gateway or pool a review goes through.
type KubernetesProxyAttach interface {
	AssertKubernetesProxyAttachable(ctx context.Context, actor *auth.Identity, proxy KubernetesProxy, previousGatewayID string) error
}

// AuthMethodsTx is Resource Auth joined to the owner's transaction.
type AuthMethodsTx interface {
	ConsumeEnrollmentToken(ctx context.Context, enrollmentTokenID string) error
	DropPendingTokens(ctx context.Context, resource resourceauthmodels.ResourceRef) error
}

// LoginStores are the stores a login transaction writes.
type LoginStores struct {
	Gateways store.Gateways
	Relays   store.Relays
}

type LoginDeps struct {
	Tx            pgtx.Runner[LoginStores]
	Gateways      store.Gateways
	Relays        store.Relays
	Permission    Permission
	Verifier      CredentialVerifier
	Tokens        TokenIssuer
	AuthMethods   AuthMethods
	AuthMethodsTx func(tx *pgtx.Tx) AuthMethodsTx
	Review        KubernetesGatewayReview
	Attach        KubernetesProxyAttach
}

// LoginService signs gateways and relays in and manages how they do so (gateway-login/service.ts).
// The work is split with Resource Auth: this service authorizes the caller, loads the row and
// bumps its token version; Resource Auth verifies the credential and signs the token.
type LoginService struct {
	logger *slog.Logger
	deps   *LoginDeps
}

func NewLoginService(_ context.Context, logger *slog.Logger, deps *LoginDeps) *LoginService {
	return &LoginService{logger: logger, deps: deps}
}

// LoginResult is what the routers record on the login audit log and send back to the agent.
type LoginResult struct {
	AccessToken  string
	ResourceID   string
	ResourceName string
	OrgID        string
}

type AwsLoginResult struct {
	LoginResult
	resourceauth.AwsLogin
}

type GcpLoginResult struct {
	LoginResult
	resourceauth.GcpLogin
}

type TokenLoginResult struct {
	LoginResult
	EnrollmentTokenID string
}

// loginOwner is the gateway or relay row behind a resource reference.
type loginOwner struct {
	name string
	// orgID is empty for an instance relay.
	orgID      string
	identityID string
}

type loginIntent int

const (
	intentList loginIntent = iota
	intentEdit
	intentRevoke
)

func (s *LoginService) assertPermission(ctx context.Context, actor *auth.Identity, intent loginIntent, resourceType resourceauthmodels.ResourceType) error {
	gatewayActions := map[loginIntent]Action{intentList: ActionListGateways, intentEdit: ActionEditGateways, intentRevoke: ActionRevokeGatewayAccess}
	relayActions := map[loginIntent]Action{intentList: ActionListRelays, intentEdit: ActionEditRelays, intentRevoke: ActionRevokeRelayAccess}
	if resourceType == resourceauthmodels.ResourceGateway {
		return s.deps.Permission.Assert(ctx, actor, gatewayActions[intent], SubjectGateway)
	}
	return s.deps.Permission.Assert(ctx, actor, relayActions[intent], SubjectRelay)
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

// loadOwner returns nil when the resource is gone.
func loadOwner(ctx context.Context, stores LoginStores, resource resourceauthmodels.ResourceRef, from pgtx.ReadFrom) (*loginOwner, error) {
	if resource.Type == resourceauthmodels.ResourceGateway {
		gateway, err := stores.Gateways.FindByID(ctx, resource.ID, from)
		if err != nil || gateway == nil {
			return nil, err
		}
		return &loginOwner{name: gateway.Name(), orgID: gateway.OrgID(), identityID: deref(gateway.IdentityID())}, nil
	}
	relay, err := stores.Relays.FindByID(ctx, resource.ID, from)
	if err != nil || relay == nil {
		return nil, err
	}
	return &loginOwner{name: relay.Name(), orgID: deref(relay.OrgID()), identityID: deref(relay.Record().IdentityID)}, nil
}

func (s *LoginService) replicaStores() LoginStores {
	return LoginStores{Gateways: s.deps.Gateways, Relays: s.deps.Relays}
}

func resourceNotFound(resource resourceauthmodels.ResourceRef) error {
	return errutil.NotFound("%s %s not found", resource.Type.Label(), resource.ID)
}

func invalidCredentials(resource resourceauthmodels.ResourceRef) error {
	return errutil.Unauthorized("Invalid %s credentials", strings.ToLower(resource.Type.Label()))
}

func (s *LoginService) loadInActorOrg(ctx context.Context, actor *auth.Identity, resource resourceauthmodels.ResourceRef) (*loginOwner, error) {
	owner, err := loadOwner(ctx, s.replicaStores(), resource, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if owner == nil || owner.orgID != actor.OrgID.String() {
		return nil, resourceNotFound(resource)
	}
	return owner, nil
}

// loadForLogin answers an unknown resource and an instance relay alike: bad credentials.
func (s *LoginService) loadForLogin(ctx context.Context, resource resourceauthmodels.ResourceRef) (resourceauth.LoginTarget, error) {
	owner, err := loadOwner(ctx, s.replicaStores(), resource, pgtx.Replica)
	if err != nil {
		return resourceauth.LoginTarget{}, err
	}
	if owner == nil || owner.orgID == "" {
		return resourceauth.LoginTarget{}, invalidCredentials(resource)
	}
	return resourceauth.LoginTarget{Resource: resource, OrgID: owner.orgID, ResourceName: owner.name}, nil
}

// bumpTokenVersion invalidates the access tokens issued so far and clears the heartbeats. It
// returns nil when the resource is gone.
func bumpTokenVersion(ctx context.Context, stores LoginStores, resource resourceauthmodels.ResourceRef) (*int, error) {
	if resource.Type == resourceauthmodels.ResourceGateway {
		return stores.Gateways.BumpTokenVersion(ctx, resource.ID)
	}
	return stores.Relays.BumpTokenVersion(ctx, resource.ID)
}

// issue answers a resource deleted between the credential check and the bump like an unknown one.
func (s *LoginService) issue(ctx context.Context, target resourceauth.LoginTarget) (*LoginResult, error) {
	tokenVersion, err := bumpTokenVersion(ctx, s.replicaStores(), target.Resource)
	if err != nil {
		return nil, err
	}
	if tokenVersion == nil {
		return nil, invalidCredentials(target.Resource)
	}
	accessToken, err := s.deps.Tokens.IssueAccessToken(target.Resource, target.OrgID, *tokenVersion)
	if err != nil {
		return nil, err
	}
	return &LoginResult{AccessToken: accessToken, ResourceID: target.Resource.ID, ResourceName: target.ResourceName, OrgID: target.OrgID}, nil
}

func (s *LoginService) LoginWithAws(ctx context.Context, resource resourceauthmodels.ResourceRef, request awssts.SignedRequest) (*AwsLoginResult, error) {
	target, err := s.loadForLogin(ctx, resource)
	if err != nil {
		return nil, err
	}
	verified, err := s.deps.Verifier.VerifyAws(ctx, target, request)
	if err != nil {
		return nil, err
	}
	issued, err := s.issue(ctx, target)
	if err != nil {
		return nil, err
	}
	return &AwsLoginResult{LoginResult: *issued, AwsLogin: *verified}, nil
}

func (s *LoginService) LoginWithGcp(ctx context.Context, resource resourceauthmodels.ResourceRef, jwt string) (*GcpLoginResult, error) {
	target, err := s.loadForLogin(ctx, resource)
	if err != nil {
		return nil, err
	}
	verified, err := s.deps.Verifier.VerifyGcp(ctx, target, jwt)
	if err != nil {
		return nil, err
	}
	issued, err := s.issue(ctx, target)
	if err != nil {
		return nil, err
	}
	return &GcpLoginResult{LoginResult: *issued, GcpLogin: *verified}, nil
}

type KubernetesLoginResult struct {
	LoginResult
	resourceauth.KubernetesLogin
}

func (s *LoginService) LoginWithKubernetes(ctx context.Context, resource resourceauthmodels.ResourceRef, jwt string) (*KubernetesLoginResult, error) {
	target, err := s.loadForLogin(ctx, resource)
	if err != nil {
		return nil, err
	}
	verified, err := s.deps.Verifier.VerifyKubernetes(ctx, target, jwt, s.deps.Review.ProxyResolver())
	if err != nil {
		return nil, err
	}
	issued, err := s.issue(ctx, target)
	if err != nil {
		return nil, err
	}
	return &KubernetesLoginResult{LoginResult: *issued, KubernetesLogin: *verified}, nil
}

// LoginWithToken consumes the enrollment token in the same transaction as the version bump, so
// a token can never be spent without the bump that invalidates the access token it replaces.
func (s *LoginService) LoginWithToken(ctx context.Context, token string, expected resourceauthmodels.ResourceType) (*TokenLoginResult, error) {
	verified, err := s.deps.Verifier.VerifyEnrollmentToken(ctx, token, expected)
	if err != nil {
		return nil, err
	}
	linked := resourceauthmodels.ResourceRef{Type: expected, ID: verified.Resource.ID}

	var owner *loginOwner
	var tokenVersion *int
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, stores LoginStores, tx *pgtx.Tx) error {
		if err := s.deps.AuthMethodsTx(tx).ConsumeEnrollmentToken(ctx, verified.EnrollmentTokenID); err != nil {
			return err
		}
		var err error
		if owner, err = loadOwner(ctx, stores, linked, pgtx.Primary); err != nil {
			return err
		}
		if owner != nil {
			if tokenVersion, err = bumpTokenVersion(ctx, stores, linked); err != nil {
				return err
			}
		}
		if owner == nil || tokenVersion == nil {
			return resourceNotFound(linked)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if owner.orgID == "" {
		return nil, errutil.BadRequest("Enrollment token is not linked to a resource")
	}
	accessToken, err := s.deps.Tokens.IssueAccessToken(linked, owner.orgID, *tokenVersion)
	if err != nil {
		return nil, err
	}
	return &TokenLoginResult{
		LoginResult:       LoginResult{AccessToken: accessToken, ResourceID: linked.ID, ResourceName: owner.name, OrgID: owner.orgID},
		EnrollmentTokenID: verified.EnrollmentTokenID,
	}, nil
}

type MintedEnrollmentToken struct {
	resourceauth.MintedEnrollmentToken
	ResourceName string
}

// MintEnrollmentToken does not bump the token version: a running resource keeps working until
// it logs in with the new token.
func (s *LoginService) MintEnrollmentToken(ctx context.Context, actor *auth.Identity, resource resourceauthmodels.ResourceRef) (*MintedEnrollmentToken, error) {
	if err := s.assertPermission(ctx, actor, intentEdit, resource.Type); err != nil {
		return nil, err
	}
	owner, err := s.loadInActorOrg(ctx, actor, resource)
	if err != nil {
		return nil, err
	}
	minted, err := s.deps.Tokens.MintEnrollmentToken(ctx, resource, actor.OrgID.String())
	if err != nil {
		return nil, err
	}
	return &MintedEnrollmentToken{MintedEnrollmentToken: *minted, ResourceName: owner.name}, nil
}

type RevokedAccess struct {
	ResourceName string
	Method       resourceauthmodels.MethodType
}

func (s *LoginService) RevokeAccess(ctx context.Context, actor *auth.Identity, resource resourceauthmodels.ResourceRef) (*RevokedAccess, error) {
	if err := s.assertPermission(ctx, actor, intentRevoke, resource.Type); err != nil {
		return nil, err
	}
	owner, err := s.loadInActorOrg(ctx, actor, resource)
	if err != nil {
		return nil, err
	}
	label := resource.Type.Label()
	// Read without the legacy identity: an identity-bound resource with no binding is "not
	// configured", before the identity refusal.
	method, err := s.deps.AuthMethods.FindMethod(ctx, resource)
	if err != nil {
		return nil, err
	}
	if method == "" {
		return nil, errutil.NotFound("%s has no auth method configured", label)
	}
	if owner.identityID != "" {
		lower := strings.ToLower(label)
		return nil, errutil.BadRequest("Identity-bound %ss cannot be revoked directly. Create a new %s with AWS, GCP, Kubernetes, or Token auth instead.", lower, lower)
	}

	err = s.deps.Tx.Run(ctx, func(ctx context.Context, stores LoginStores, tx *pgtx.Tx) error {
		if err := s.deps.AuthMethodsTx(tx).DropPendingTokens(ctx, resource); err != nil {
			return err
		}
		tokenVersion, err := bumpTokenVersion(ctx, stores, resource)
		if err != nil {
			return err
		}
		if tokenVersion == nil {
			return resourceNotFound(resource)
		}
		// Routing only checks that a transport is recorded, so a running agent would keep
		// receiving traffic until it next authenticates. Clearing them cuts it off now.
		if resource.Type == resourceauthmodels.ResourceGateway {
			return stores.Gateways.ClearTransports(ctx, resource.ID)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return &RevokedAccess{ResourceName: owner.name, Method: method}, nil
}

type AuthMethodChange struct {
	ResourceName string
	AuthMethod   *resourceauth.AuthMethodView
}

// SetAuthMethod does not bump the token version: running resources keep their access token
// until they next log in.
func (s *LoginService) SetAuthMethod(ctx context.Context, actor *auth.Identity, resource resourceauthmodels.ResourceRef, authMethod resourceauth.SetMethodInput) (*AuthMethodChange, error) {
	if err := s.assertPermission(ctx, actor, intentEdit, resource.Type); err != nil {
		return nil, err
	}
	owner, err := s.loadInActorOrg(ctx, actor, resource)
	if err != nil {
		return nil, err
	}
	if owner.identityID != "" {
		label := strings.ToLower(resource.Type.Label())
		return nil, errutil.BadRequest("This %s is using legacy machine identity auth. Create a new %s with the desired auth method instead of migrating this one.", label, label)
	}
	if authMethod.Method == resourceauthmodels.MethodKubernetes && authMethod.Kubernetes != nil {
		config := authMethod.Kubernetes
		proxy := KubernetesProxyChoice{GatewayV2ID: config.GatewayV2ID, GatewayPoolID: config.GatewayPoolID}
		if resource.Type == resourceauthmodels.ResourceGateway {
			if err := s.deps.Review.AssertNoProxyCycle(ctx, resource.ID, proxy); err != nil {
				return nil, err
			}
		}
		// A reviewer gateway was only allowed through the gateway review exemption, so it is not
		// carried into another review mode as a kept attachment.
		previous, err := s.deps.AuthMethods.FindKubernetesProxyOf(ctx, resource)
		if err != nil {
			return nil, err
		}
		previousGatewayID := ""
		if previous != nil && previous.TokenReviewMode != resourceauthmodels.TokenReviewModeGateway {
			previousGatewayID = previous.GatewayV2ID
		}
		attach := KubernetesProxy{GatewayID: config.GatewayV2ID, GatewayPoolID: config.GatewayPoolID, TokenReviewMode: string(config.TokenReviewMode)}
		if err := s.deps.Attach.AssertKubernetesProxyAttachable(ctx, actor, attach, previousGatewayID); err != nil {
			return nil, err
		}
	}
	view, err := s.deps.AuthMethods.SetMethod(ctx, &resourceauth.SetMethodParams{
		Resource: resource, OrgID: actor.OrgID.String(), LegacyIdentityID: owner.identityID, AuthMethod: authMethod,
		ProxyResolver: s.deps.Review.ProxyResolver(),
	})
	if err != nil {
		return nil, err
	}
	return &AuthMethodChange{ResourceName: owner.name, AuthMethod: view}, nil
}
