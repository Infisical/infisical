package service

import (
	"context"
	"fmt"
	"time"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/domain/platform/machineidentity/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

const (
	tokenAuthMethod      = auth.IdentityAuthMethodToken
	tokenAuthNotAttached = "The identity does not have Token Auth"
)

type ResourceLimits interface {
	ResourceLimits(ctx context.Context, orgID string) licensemodels.ResourceLimits
}

type TokenAuthDeps struct {
	Admin        *AuthMethodAdmin
	TokenAuths   store.TokenAuthStore
	Tokens       store.AccessTokenStore
	AccessTokens *AccessTokens
	Login        *Login
	Limits       ResourceLimits
	// MaxTokenAgeSeconds caps how long any token lives.
	MaxTokenAgeSeconds int64
	Now                func() time.Time
}

// TokenAuth has no login: an admin creates the identity's tokens, and only these are persisted.
type TokenAuth struct {
	deps TokenAuthDeps
}

func NewTokenAuth(deps TokenAuthDeps) *TokenAuth {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	return &TokenAuth{deps: deps}
}

// TokenAuthSettings is the policy an attach or update asks for. A nil field is
// zero on attach and keeps its value on update.
type TokenAuthSettings struct {
	IdentityID                string
	TTL, MaxTTL, NumUsesLimit *int64
	TrustedIPs                []string
}

// TokenAuthConfig is a Token Auth config with the org it was reached through.
type TokenAuthConfig struct {
	TokenAuth *models.TokenAuth
	OrgID     string
}

func (s *TokenAuth) change(managed *ManagedIdentity, actor *auth.Identity, kind AuthMethodChangeKind) AuthMethodChange {
	return AuthMethodChange{Managed: managed, Actor: actor, AuthMethod: tokenAuthMethod, Kind: kind}
}

func (s *TokenAuth) Attach(ctx context.Context, actor *auth.Identity, in TokenAuthSettings) (*TokenAuthConfig, error) {
	managed, err := s.deps.Admin.AssertCanManage(ctx, actor, ManageCheck{
		IdentityID: in.IdentityID, Action: IdentityActionEditAuth,
		BoundaryMessage: "Failed to add token auth to identity with more privileged role",
	})
	if err != nil {
		return nil, err
	}
	if managed.Has(tokenAuthMethod) {
		return nil, errutil.BadRequest("Failed to add Token Auth to already configured identity")
	}
	policy, err := s.deps.Admin.ValidatePolicy(ctx, PolicyInput{
		OrgID: managed.OrgID, TTL: in.TTL, MaxTTL: in.MaxTTL, NumUsesLimit: in.NumUsesLimit,
		TrustedIPs: in.TrustedIPs, TrustedIPsSubject: models.TrustedIPsSubjectAccessToken,
	})
	if err != nil {
		return nil, err
	}
	tokenAuth := models.NewTokenAuth(in.IdentityID, policy, s.deps.Now())
	var stored *models.TokenAuth
	err = s.deps.Admin.RunChange(ctx, s.change(managed, actor, AuthMethodAdded), func(ctx context.Context, st Stores) (*ChangedCredential, error) {
		stored, err = st.TokenAuths.Insert(ctx, tokenAuth)
		return nil, err
	})
	if err != nil {
		return nil, err
	}
	return &TokenAuthConfig{TokenAuth: stored, OrgID: managed.OrgID}, nil
}

func (s *TokenAuth) Update(ctx context.Context, actor *auth.Identity, in TokenAuthSettings) (*TokenAuthConfig, error) {
	managed, err := s.deps.Admin.AssertCanManage(ctx, actor, ManageCheck{
		IdentityID: in.IdentityID, Action: IdentityActionEditAuth,
		BoundaryMessage: "Failed to update token auth of identity with more privileged role",
	})
	if err != nil {
		return nil, err
	}
	var tokenAuth *models.TokenAuth
	if managed.Has(tokenAuthMethod) {
		if tokenAuth, err = s.deps.TokenAuths.FindByIdentityIDOnPrimary(ctx, in.IdentityID); err != nil {
			return nil, err
		}
	}
	if tokenAuth == nil {
		return nil, errutil.BadRequest("The identity does not have token auth")
	}
	existing := tokenAuth.Policy()
	policy, err := s.deps.Admin.ValidatePolicy(ctx, PolicyInput{
		OrgID: managed.OrgID, TTL: in.TTL, MaxTTL: in.MaxTTL, NumUsesLimit: in.NumUsesLimit,
		TrustedIPs: in.TrustedIPs, TrustedIPsSubject: models.TrustedIPsSubjectAccessToken, Existing: &existing,
	})
	if err != nil {
		return nil, err
	}
	tokenAuth.ChangePolicy(policy)
	var stored *models.TokenAuth
	err = s.deps.Admin.RunChange(ctx, s.change(managed, actor, AuthMethodUpdated), func(ctx context.Context, st Stores) (*ChangedCredential, error) {
		stored, err = st.TokenAuths.Update(ctx, tokenAuth)
		return nil, err
	})
	if err != nil {
		return nil, err
	}
	return &TokenAuthConfig{TokenAuth: stored, OrgID: managed.OrgID}, nil
}

func (s *TokenAuth) Get(ctx context.Context, actor *auth.Identity, identityID string) (*TokenAuthConfig, error) {
	managed, err := s.deps.Admin.AssertCanAccess(ctx, actor, identityID, IdentityActionRead, false)
	if err != nil {
		return nil, err
	}
	tokenAuth, err := s.findConfig(ctx, managed)
	if err != nil {
		return nil, err
	}
	if tokenAuth == nil {
		return nil, errutil.NotFound("Token Auth configuration not found for identity")
	}
	return &TokenAuthConfig{TokenAuth: tokenAuth, OrgID: managed.OrgID}, nil
}

// Revoke removes Token Auth from the identity along with every token issued through it.
func (s *TokenAuth) Revoke(ctx context.Context, actor *auth.Identity, identityID string) (*TokenAuthConfig, error) {
	managed, err := s.deps.Admin.AssertCanManage(ctx, actor, ManageCheck{
		IdentityID: identityID, Action: IdentityActionRevokeAuth,
		BoundaryMessage: "Failed to revoke token auth of identity with more privileged role",
	})
	if err != nil {
		return nil, err
	}
	if !managed.Has(tokenAuthMethod) {
		return nil, errutil.BadRequest(tokenAuthNotAttached)
	}
	var deleted *models.TokenAuth
	err = s.deps.Admin.RunChange(ctx, s.change(managed, actor, AuthMethodRemoved), func(ctx context.Context, st Stores) (*ChangedCredential, error) {
		if deleted, err = st.TokenAuths.DeleteByIdentityID(ctx, identityID); err != nil {
			return nil, err
		}
		if deleted == nil {
			return nil, errutil.BadRequest(tokenAuthNotAttached)
		}
		return nil, nil //nolint:nilnil // no credential
	})
	if err != nil {
		return nil, err
	}
	return &TokenAuthConfig{TokenAuth: deleted, OrgID: managed.OrgID}, nil
}

type CreateTokenInput struct {
	IdentityID       string
	Name             *string
	OrganizationSlug string
}

type CreatedToken struct {
	AccessToken string
	Token       *models.AccessToken
	TokenAuth   *models.TokenAuth
	Identity    *models.Identity
}

func (s *TokenAuth) CreateToken(ctx context.Context, actor *auth.Identity, in CreateTokenInput) (*CreatedToken, error) {
	managed, err := s.deps.Admin.AssertCanManage(ctx, actor, ManageCheck{
		IdentityID: in.IdentityID, Action: IdentityActionCreateToken,
		BoundaryMessage: "Failed to create token for identity with more privileged role",
	})
	if err != nil {
		return nil, err
	}
	tokenAuth, err := s.findConfig(ctx, managed)
	if err != nil {
		return nil, err
	}
	if tokenAuth == nil {
		return nil, errutil.BadRequest(tokenAuthNotAttached)
	}
	identity := managed.Identity
	// A 400, not the 401 a disabled login gets: the caller here is the signed-in admin creating the token.
	if identity.IsDisabled() {
		return nil, errutil.BadRequest("Machine identity '%s' is disabled. Enable it before creating a token.", identity.Name())
	}
	scope, err := s.deps.Login.ResolveScope(ctx, identity, in.OrganizationSlug)
	if err != nil {
		return nil, err
	}
	limits := s.deps.Limits.ResourceLimits(ctx, managed.OrgID)

	var issued *IssuedToken
	err = s.deps.Admin.RunChange(ctx, s.change(managed, actor, AuthMethodCredentialAdded), func(ctx context.Context, st Stores) (*ChangedCredential, error) {
		if limits.Max(licensemodels.ResourceTokenAuthTokensPerIdentity) != nil {
			used, err := st.AccessTokens.CountLiveForAuthMethod(ctx, identity.ID(), tokenAuthMethod)
			if err != nil {
				return nil, err
			}
			err = limits.AssertWithin(licensemodels.ResourceTokenAuthTokensPerIdentity, used, 1, func(limitMax int) string {
				return fmt.Sprintf("Machine identity '%s' already has the maximum of %d tokens. Revoke tokens you no longer use before creating another.", identity.Name(), limitMax)
			})
			if err != nil {
				return nil, err
			}
		}
		issued, err = s.deps.AccessTokens.IssuePersisted(ctx, st, IssueInput{
			IdentityID: identity.ID(), IdentityName: identity.Name(), AuthMethod: tokenAuthMethod,
			OrgID: scope.OrgID, RootOrgID: scope.RootOrgID, ParentOrgID: scope.ParentOrgID, SubOrganizationID: scope.SubOrganizationID,
			Policy: tokenAuth.Policy(),
		}, in.Name)
		if err != nil {
			return nil, err
		}
		return &ChangedCredential{ID: issued.Token.ID(), Name: in.Name}, nil
	})
	if err != nil {
		return nil, err
	}
	s.deps.Login.RecordLogin(ctx, identity, tokenAuthMethod)
	return &CreatedToken{AccessToken: issued.AccessToken, Token: issued.Token, TokenAuth: tokenAuth, Identity: identity}, nil
}

type TokenAuthTokens struct {
	Tokens     []*models.AccessToken
	TotalCount int
	OrgID      string
}

func (s *TokenAuth) ListTokens(ctx context.Context, actor *auth.Identity, identityID string, offset, limit int) (*TokenAuthTokens, error) {
	managed, err := s.deps.Admin.AssertCanAccess(ctx, actor, identityID, IdentityActionRead, true)
	if err != nil {
		return nil, err
	}
	if !managed.Has(tokenAuthMethod) {
		return nil, errutil.BadRequest(tokenAuthNotAttached)
	}
	tokens, total, err := s.deps.Tokens.ListForAuthMethod(ctx, identityID, tokenAuthMethod, offset, limit)
	if err != nil {
		return nil, err
	}
	return &TokenAuthTokens{Tokens: tokens, TotalCount: total, OrgID: managed.OrgID}, nil
}

// TokenAuthToken is a token with the identity it belongs to.
type TokenAuthToken struct {
	Token    *models.AccessToken
	Identity *models.Identity
	OrgID    string
}

func (s *TokenAuth) GetToken(ctx context.Context, actor *auth.Identity, tokenID string) (*TokenAuthToken, error) {
	token, err := s.findToken(ctx, tokenID)
	if err != nil {
		return nil, err
	}
	managed, err := s.deps.Admin.AssertCanAccess(ctx, actor, token.IdentityID(), IdentityActionRead, false)
	if err != nil {
		return nil, err
	}
	if !managed.Has(tokenAuthMethod) {
		return nil, errutil.BadRequest(tokenAuthNotAttached)
	}
	return &TokenAuthToken{Token: token, Identity: managed.Identity, OrgID: managed.OrgID}, nil
}

// UpdateToken renames the token when name is not nil.
func (s *TokenAuth) UpdateToken(ctx context.Context, actor *auth.Identity, tokenID string, name *string) (*TokenAuthToken, error) {
	token, err := s.findToken(ctx, tokenID)
	if err != nil {
		return nil, err
	}
	managed, err := s.deps.Admin.AssertCanManage(ctx, actor, ManageCheck{
		IdentityID: token.IdentityID(), Action: IdentityActionCreateToken,
		BoundaryMessage: "Failed to update token for identity with more privileged role",
	})
	if err != nil {
		return nil, err
	}
	if !managed.Has(tokenAuthMethod) {
		return nil, errutil.BadRequest(tokenAuthNotAttached)
	}
	if name != nil {
		token.Rename(name, s.deps.Now())
	}
	var stored *models.AccessToken
	err = s.deps.Admin.RunChange(ctx, s.change(managed, actor, AuthMethodCredentialUpdated), func(ctx context.Context, st Stores) (*ChangedCredential, error) {
		if stored, err = st.AccessTokens.Update(ctx, token); err != nil {
			return nil, err
		}
		return &ChangedCredential{ID: token.ID(), Name: token.Name()}, nil
	})
	if err != nil {
		return nil, err
	}
	return &TokenAuthToken{Token: stored, Identity: managed.Identity, OrgID: managed.OrgID}, nil
}

func (s *TokenAuth) RevokeToken(ctx context.Context, actor *auth.Identity, tokenID string) (*TokenAuthToken, error) {
	token, err := s.deps.Tokens.FindForAuthMethod(ctx, tokenID, tokenAuthMethod, true)
	if err != nil {
		return nil, err
	}
	if token == nil {
		return nil, errutil.NotFound("Token with ID %s not found or already revoked", tokenID)
	}
	managed, err := s.deps.Admin.AssertCanAccess(ctx, actor, token.IdentityID(), IdentityActionEdit, true)
	if err != nil {
		return nil, err
	}
	expiresAt := token.RevocationMarkerExpiry(s.deps.MaxTokenAgeSeconds, s.deps.Now())
	var stored *models.AccessToken
	err = s.deps.Admin.RunChange(ctx, s.change(managed, actor, AuthMethodCredentialRevoked), func(ctx context.Context, st Stores) (*ChangedCredential, error) {
		if stored, err = st.AccessTokens.Revoke(ctx, token.ID()); err != nil {
			return nil, err
		}
		if stored == nil {
			return nil, errutil.NotFound("Token with ID %s not found", token.ID())
		}
		return &ChangedCredential{ID: token.ID(), Name: token.Name()}, nil
	})
	if err != nil {
		return nil, err
	}
	if err := s.deps.AccessTokens.RevokeToken(ctx, token.ID(), token.IdentityID(), expiresAt); err != nil {
		return nil, err
	}
	return &TokenAuthToken{Token: stored, Identity: managed.Identity, OrgID: managed.OrgID}, nil
}

func (s *TokenAuth) findConfig(ctx context.Context, managed *ManagedIdentity) (*models.TokenAuth, error) {
	if !managed.Has(tokenAuthMethod) {
		return nil, nil //nolint:nilnil // absent config
	}
	return s.deps.TokenAuths.FindByIdentityID(ctx, managed.Identity.ID())
}

func (s *TokenAuth) findToken(ctx context.Context, tokenID string) (*models.AccessToken, error) {
	token, err := s.deps.Tokens.FindForAuthMethod(ctx, tokenID, tokenAuthMethod, false)
	if err != nil {
		return nil, err
	}
	if token == nil {
		return nil, errutil.NotFound("Token with ID %s not found", tokenID)
	}
	return token, nil
}
