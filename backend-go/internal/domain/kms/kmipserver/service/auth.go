package service

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/kms/kmipserver/models"
	"github.com/infisical/api/internal/domain/platform/resourceauth/clients/awssts"
	ramodels "github.com/infisical/api/internal/domain/platform/resourceauth/models"
	raservice "github.com/infisical/api/internal/domain/platform/resourceauth/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const invalidCredentials = "Invalid kmip server credentials"

func (s *Service) loadInActorOrg(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*models.Server, error) {
	server, err := s.deps.Store.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if server == nil || server.OrgID != actor.OrgID {
		return nil, notFound(id)
	}
	return server, nil
}

func requireView(view *raservice.AuthMethodView, err error) (*raservice.AuthMethodView, error) {
	if err != nil {
		return nil, err
	}
	if view == nil {
		return nil, errutil.NotFound("KMIP server has no auth method configured")
	}
	return view, nil
}

// AuthMethodAfterCreate checks no permission: the caller just created the server. It reads the
// primary, where the bind just committed.
func (s *Service) AuthMethodAfterCreate(ctx context.Context, orgID, id uuid.UUID) (*raservice.AuthMethodView, error) {
	return requireView(s.deps.ResourceAuth.GetView(ctx, resourceOf(id), orgID.String(), "", pgtx.Primary))
}

func (s *Service) AuthMethod(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*raservice.AuthMethodView, error) {
	if err := s.deps.Permission.AssertKmipServer(ctx, actor, ActionList); err != nil {
		return nil, err
	}
	if _, err := s.loadInActorOrg(ctx, actor, id); err != nil {
		return nil, err
	}
	return requireView(s.deps.ResourceAuth.GetView(ctx, resourceOf(id), actor.OrgID.String(), "", pgtx.Replica))
}

func (s *Service) SetAuthMethod(ctx context.Context, actor *auth.Identity, id uuid.UUID, authMethod raservice.SetMethodInput) (*raservice.AuthMethodView, error) {
	if err := s.deps.Permission.AssertKmipServer(ctx, actor, ActionEdit); err != nil {
		return nil, err
	}
	if _, err := s.loadInActorOrg(ctx, actor, id); err != nil {
		return nil, err
	}
	return s.deps.ResourceAuth.SetMethod(ctx, &raservice.SetMethodParams{
		Resource: resourceOf(id), OrgID: actor.OrgID.String(), AuthMethod: authMethod,
	})
}

// CanRevoke checks no permission: the caller already loaded the server for the actor.
func (s *Service) CanRevoke(ctx context.Context, server *models.Server) (bool, error) {
	return s.deps.ResourceAuth.CanRevoke(ctx, resourceOf(server.ID), server.TokenVersion, "")
}

type MintedEnrollmentToken struct {
	*raservice.MintedEnrollmentToken
	ServerName string
}

// MintEnrollmentToken does not bump the token version: a running server keeps working until it
// logs in with the new token.
func (s *Service) MintEnrollmentToken(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*MintedEnrollmentToken, error) {
	if err := s.deps.Permission.AssertKmipServer(ctx, actor, ActionEdit); err != nil {
		return nil, err
	}
	server, err := s.loadInActorOrg(ctx, actor, id)
	if err != nil {
		return nil, err
	}
	minted, err := s.deps.ResourceAuth.MintEnrollmentToken(ctx, resourceOf(id), actor.OrgID.String())
	if err != nil {
		return nil, err
	}
	return &MintedEnrollmentToken{MintedEnrollmentToken: minted, ServerName: server.Name}, nil
}

type RevokedAccess struct {
	ServerName string
	Method     ramodels.MethodType
}

// RevokeAccess invalidates the server's access tokens and its unused enrollment tokens.
func (s *Service) RevokeAccess(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*RevokedAccess, error) {
	if err := s.deps.Permission.AssertKmipServer(ctx, actor, ActionRevokeAccess); err != nil {
		return nil, err
	}
	server, err := s.loadInActorOrg(ctx, actor, id)
	if err != nil {
		return nil, err
	}
	resource := resourceOf(id)
	method, err := s.deps.ResourceAuth.FindMethod(ctx, resource)
	if err != nil {
		return nil, err
	}
	if method == "" {
		return nil, errutil.NotFound("KMIP server has no auth method configured")
	}
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		if err := s.deps.ResourceAuth.DropPendingTokens(ctx, tx, resource); err != nil {
			return err
		}
		_, err := st.Servers.BumpTokenVersion(ctx, id)
		return err
	})
	if err != nil {
		return nil, err
	}
	return &RevokedAccess{ServerName: server.Name, Method: method}, nil
}

// Login is a server that proved who it is, with the access token issued to it.
type Login struct {
	AccessToken string
	Server      *models.Server
	// Aws is set for an AWS login, EnrollmentTokenID for a token login.
	Aws               *raservice.AwsLogin
	EnrollmentTokenID string
}

// LoginWithAws refuses with Resource Auth's *LoginRefusalError, whose details carry the reason,
// the server and the organization for the login-failed audit log.
func (s *Service) LoginWithAws(ctx context.Context, id uuid.UUID, request awssts.SignedRequest) (*Login, error) {
	server, err := s.deps.Store.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if server == nil {
		return nil, errutil.Unauthorized(invalidCredentials)
	}
	resource := resourceOf(id)
	verified, err := s.deps.ResourceAuth.VerifyAws(ctx, raservice.LoginTarget{
		Resource: resource, OrgID: server.OrgID.String(), ResourceName: server.Name,
	}, request)
	if err != nil {
		return nil, err
	}
	refreshed, err := s.deps.Store.BumpTokenVersion(ctx, id)
	if err != nil {
		return nil, err
	}
	if refreshed == nil {
		return nil, errutil.Unauthorized(invalidCredentials)
	}
	accessToken, err := s.deps.ResourceAuth.IssueAccessToken(resource, server.OrgID.String(), refreshed.TokenVersion)
	if err != nil {
		return nil, err
	}
	return &Login{AccessToken: accessToken, Server: refreshed, Aws: verified}, nil
}

// LoginWithToken consumes the enrollment token in the same transaction as the version bump, so a
// token is never spent without the bump that invalidates the access token it replaces.
func (s *Service) LoginWithToken(ctx context.Context, token string) (*Login, error) {
	verified, err := s.deps.ResourceAuth.VerifyEnrollmentToken(ctx, token, ramodels.ResourceKmip)
	if err != nil {
		return nil, err
	}
	id, err := uuid.Parse(verified.Resource.ID)
	if err != nil {
		return nil, errutil.NotFound("KMIP server %s not found", verified.Resource.ID)
	}
	var refreshed *models.Server
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		if err := s.deps.ResourceAuth.ConsumeEnrollmentToken(ctx, tx, verified.EnrollmentTokenID); err != nil {
			return err
		}
		var err error
		if refreshed, err = st.Servers.BumpTokenVersion(ctx, id); err != nil {
			return err
		}
		if refreshed == nil {
			return notFound(id)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	accessToken, err := s.deps.ResourceAuth.IssueAccessToken(verified.Resource, refreshed.OrgID.String(), refreshed.TokenVersion)
	if err != nil {
		return nil, err
	}
	return &Login{AccessToken: accessToken, Server: refreshed, EnrollmentTokenID: verified.EnrollmentTokenID}, nil
}
