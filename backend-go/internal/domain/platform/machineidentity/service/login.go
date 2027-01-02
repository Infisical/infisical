package service

import (
	"context"
	"log/slog"

	"github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/domain/platform/machineidentity/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// LoginRecorder writes an identity's last login on its membership (Access Control).
type LoginRecorder interface {
	RecordIdentityLogin(ctx context.Context, identityID, orgID string, projectID *string, method auth.IdentityAuthMethod) error
}

// IdentityFinder reads one identity.
type IdentityFinder interface {
	FindByID(ctx context.Context, identityID string) (*models.Identity, error)
}

// LoginDeps are the dependencies of Login.
type LoginDeps struct {
	Identities    IdentityFinder
	Organizations Organizations
	Memberships   Memberships
	LoginRecorder LoginRecorder
	LastLogin     *store.DebounceCache
	AccessTokens  *AccessTokens
}

// Login is the pipeline every auth method logs an identity in through. The
// method verifies the credential; Login loads the identity and its org, resolves
// the sub-organization the token is scoped to, refuses a disabled identity,
// records the last login and issues the token.
type Login struct {
	logger *slog.Logger
	deps   LoginDeps
}

func NewLogin(logger *slog.Logger, deps LoginDeps) *Login { return &Login{logger: logger, deps: deps} }

// VerifiedLogin is what a method's verification hands to the token.
type VerifiedLogin struct {
	IdentityAuth models.IdentityAuthDetails
	// Cnf binds the token to the client certificate the identity presented.
	Cnf map[string]string
	// ClientSecretID is the Universal Auth client secret that matched.
	ClientSecretID *string
	// OnAuthorized runs once the login can no longer be refused, before the token is issued.
	OnAuthorized func(ctx context.Context) error
}

// LoginInput is one login attempt.
type LoginInput struct {
	IdentityID string
	AuthMethod auth.IdentityAuthMethod
	// OrganizationSlug asks for a token scoped to a sub-organization of the identity's org.
	OrganizationSlug string
	// SubOrganizationNoun is how the method's API names OrganizationSlug in the not-found message: "slug" (default) or "name".
	SubOrganizationNoun string
	// Policy is the access token policy of the method's config row.
	Policy models.AccessTokenPolicy
	// Verify checks the credential. It refuses with identity.LoginRefusal so the
	// failed-login audit log can name the identity.
	Verify func(ctx context.Context, identity *models.Identity, org *Org) (*VerifiedLogin, error)
}

// TokenScope is the organization a token is issued for.
type TokenScope struct {
	OrgID             string
	RootOrgID         string
	ParentOrgID       string
	SubOrganizationID *string
}

// Login runs one login attempt and returns the issued token and the identity.
func (s *Login) Login(ctx context.Context, in LoginInput) (*IssuedToken, *models.Identity, error) {
	identity, err := s.deps.Identities.FindByID(ctx, in.IdentityID)
	if err != nil {
		return nil, nil, err
	}
	var org *Org
	if identity != nil {
		if org, err = s.deps.Organizations.FindAnyOrganization(ctx, identity.OrgID()); err != nil {
			return nil, nil, err
		}
	}
	if identity == nil || org == nil {
		return nil, nil, errutil.Unauthorized("Identity not found")
	}

	verified, err := in.Verify(ctx, identity, org)
	if err != nil {
		return nil, nil, err
	}
	scope, err := s.resolveLoginScope(ctx, identity, org, in.OrganizationSlug, in.SubOrganizationNoun)
	if err != nil {
		return nil, nil, err
	}
	if err := identity.AssertNotDisabled(); err != nil {
		return nil, nil, err
	}
	if verified.OnAuthorized != nil {
		if err := verified.OnAuthorized(ctx); err != nil {
			return nil, nil, err
		}
	}
	s.RecordLogin(ctx, identity, in.AuthMethod)
	issued, err := s.deps.AccessTokens.Issue(ctx, IssueInput{
		IdentityID: identity.ID(), IdentityName: identity.Name(), AuthMethod: in.AuthMethod,
		OrgID: scope.OrgID, RootOrgID: scope.RootOrgID, ParentOrgID: scope.ParentOrgID, SubOrganizationID: scope.SubOrganizationID,
		Policy: in.Policy, IdentityAuth: verified.IdentityAuth, Cnf: verified.Cnf, ClientSecretID: verified.ClientSecretID,
	})
	if err != nil {
		return nil, nil, err
	}
	return issued, identity, nil
}

// ResolveScope is the scope of a token issued to the identity without a login (Token Auth).
func (s *Login) ResolveScope(ctx context.Context, identity *models.Identity, organizationSlug string) (*TokenScope, error) {
	org, err := s.deps.Organizations.FindAnyOrganization(ctx, identity.OrgID())
	if err != nil {
		return nil, err
	}
	if org == nil {
		return nil, errutil.NotFound("Organization with ID '%s' not found", identity.OrgID())
	}
	return s.resolveLoginScope(ctx, identity, org, organizationSlug, "")
}

// RecordLogin writes the identity's last login at most once every ten seconds. A failure never fails the login.
func (s *Login) RecordLogin(ctx context.Context, identity *models.Identity, method auth.IdentityAuthMethod) {
	claimed, err := s.deps.LastLogin.Claim(ctx, identity.ID())
	if err == nil && claimed {
		err = s.deps.LoginRecorder.RecordIdentityLogin(ctx, identity.ID(), identity.OrgID(), identity.ProjectID(), method)
	}
	if err != nil {
		s.logger.WarnContext(ctx, "Failed to record identity last login", "identityId", identity.ID(), "authMethod", string(method), "error", err)
	}
}

func (s *Login) resolveLoginScope(ctx context.Context, identity *models.Identity, org *Org, organizationSlug, noun string) (*TokenScope, error) {
	if noun == "" {
		noun = "slug"
	}
	isSubOrgIdentity := org.RootOrgID != ""
	scope := org
	if organizationSlug != "" && org.Slug != organizationSlug && !isSubOrgIdentity {
		subOrg, err := s.deps.Organizations.FindSubOrganizationInRootBySlug(ctx, org.ID, organizationSlug)
		if err != nil {
			return nil, err
		}
		if subOrg == nil {
			return nil, errutil.NotFound("Sub organization with %s %s not found", noun, organizationSlug)
		}
		membership, err := s.deps.Memberships.FindEffectiveOrgMembership(ctx, identity.ID(), subOrg.ID)
		if err != nil {
			return nil, err
		}
		if membership == nil {
			return nil, identity.LoginRefusal("Identity not authorized to access sub organization "+organizationSlug, "sub_org_unauthorized", "")
		}
		scope = subOrg
	}
	rootOrgID := scope.RootOrgID
	if rootOrgID == "" {
		rootOrgID = scope.ID
	}
	parentOrgID := scope.ParentOrgID
	if parentOrgID == "" {
		parentOrgID = rootOrgID
	}
	out := &TokenScope{OrgID: scope.ID, RootOrgID: rootOrgID, ParentOrgID: parentOrgID}
	if isSubOrgIdentity || scope.ID != org.ID {
		out.SubOrganizationID = &scope.ID
	}
	return out, nil
}
