// Package service manages an organization's KMIP servers and their Resource Auth credentials.
// Spec: backend/src/ee/services/kmip-server.
package service

import (
	"context"
	"errors"
	"log/slog"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/kms/kmipserver/models"
	"github.com/infisical/api/internal/domain/kms/kmipserver/store"
	"github.com/infisical/api/internal/domain/platform/resourceauth/clients/awssts"
	ramodels "github.com/infisical/api/internal/domain/platform/resourceauth/models"
	raservice "github.com/infisical/api/internal/domain/platform/resourceauth/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Action is an organization permission action on the "kmip-server" subject.
type Action string

const (
	ActionCreate       Action = "create-kmip-servers"
	ActionList         Action = "list-kmip-servers"
	ActionEdit         Action = "edit-kmip-servers"
	ActionDelete       Action = "delete-kmip-servers"
	ActionRevokeAccess Action = "revoke-kmip-server-access"
)

// Permission checks the actor's organization permission on KMIP servers.
type Permission interface {
	AssertKmipServer(ctx context.Context, actor *auth.Identity, action Action) error
}

// ResourceAuth is the part of Resource Auth a KMIP server's credentials go through. The methods
// taking a transaction join it, so they commit or roll back with the server row.
type ResourceAuth interface {
	Bind(ctx context.Context, tx *pgtx.Tx, resource ramodels.ResourceRef, authMethod *raservice.BindInput) error
	ConsumeEnrollmentToken(ctx context.Context, tx *pgtx.Tx, enrollmentTokenID string) error
	DropPendingTokens(ctx context.Context, tx *pgtx.Tx, resource ramodels.ResourceRef) error

	GetView(ctx context.Context, resource ramodels.ResourceRef, orgID, legacyIdentityID string, from pgtx.ReadFrom) (*raservice.AuthMethodView, error)
	FindMethod(ctx context.Context, resource ramodels.ResourceRef) (ramodels.MethodType, error)
	SetMethod(ctx context.Context, in *raservice.SetMethodParams) (*raservice.AuthMethodView, error)
	CanRevoke(ctx context.Context, resource ramodels.ResourceRef, tokenVersion int, legacyIdentityID string) (bool, error)
	MintEnrollmentToken(ctx context.Context, resource ramodels.ResourceRef, orgID string) (*raservice.MintedEnrollmentToken, error)
	IssueAccessToken(resource ramodels.ResourceRef, orgID string, tokenVersion int) (string, error)
	VerifyAws(ctx context.Context, target raservice.LoginTarget, request awssts.SignedRequest) (*raservice.AwsLogin, error)
	VerifyEnrollmentToken(ctx context.Context, token string, expected ramodels.ResourceType) (*raservice.VerifiedEnrollmentToken, error)
}

// Stores are the stores bound to one transaction.
type Stores struct {
	Servers store.Store
}

type Deps struct {
	Store        store.Store
	Tx           pgtx.Runner[Stores]
	Permission   Permission
	ResourceAuth ResourceAuth
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger, deps: deps}
}

func resourceOf(id uuid.UUID) ramodels.ResourceRef {
	return ramodels.ResourceRef{Type: ramodels.ResourceKmip, ID: id.String()}
}

func notFound(id uuid.UUID) error { return errutil.NotFound("KMIP server %s not found", id) }

type CreateInput struct {
	Name           string
	HostnamesOrIPs string
	TTL            string
	KeyAlgorithm   string
	AuthMethod     raservice.SetMethodInput
}

// Create adds a server together with its auth method.
func (s *Service) Create(ctx context.Context, actor *auth.Identity, in CreateInput) (*models.Server, error) {
	if err := s.deps.Permission.AssertKmipServer(ctx, actor, ActionCreate); err != nil {
		return nil, err
	}
	var created *models.Server
	err := s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		var err error
		created, err = st.Servers.Create(ctx, &models.Server{
			OrgID: actor.OrgID, Name: in.Name, HostnamesOrIPs: &in.HostnamesOrIPs, TTL: &in.TTL, KeyAlgorithm: &in.KeyAlgorithm,
		})
		if err != nil {
			return err
		}
		return s.deps.ResourceAuth.Bind(ctx, tx, resourceOf(created.ID), &raservice.BindInput{SetMethodInput: in.AuthMethod})
	})
	if errors.Is(err, store.ErrNameTaken) {
		return nil, errutil.BadRequest("A KMIP server named \"%s\" already exists", in.Name)
	}
	if err != nil {
		return nil, err
	}
	return created, nil
}

// Update changes the certificate settings of a server.
func (s *Service) Update(ctx context.Context, actor *auth.Identity, id uuid.UUID, changes models.Changes) (*models.Server, error) {
	if err := s.deps.Permission.AssertKmipServer(ctx, actor, ActionEdit); err != nil {
		return nil, err
	}
	if _, err := s.GetInOrg(ctx, actor.OrgID, id); err != nil {
		return nil, err
	}
	updated, err := s.deps.Store.Update(ctx, id, changes)
	if err != nil {
		return nil, err
	}
	if updated == nil {
		return nil, notFound(id)
	}
	return updated, nil
}

// GetInOrg loads a server of the organization. It checks no permission: the routes pair it with
// a call that does.
func (s *Service) GetInOrg(ctx context.Context, orgID, id uuid.UUID) (*models.Server, error) {
	server, err := s.deps.Store.FindInOrg(ctx, orgID, id)
	if err != nil {
		return nil, err
	}
	if server == nil {
		return nil, notFound(id)
	}
	return server, nil
}

func (s *Service) List(ctx context.Context, actor *auth.Identity) ([]*models.Server, error) {
	if err := s.deps.Permission.AssertKmipServer(ctx, actor, ActionList); err != nil {
		return nil, err
	}
	return s.deps.Store.ListByOrg(ctx, actor.OrgID)
}

func (s *Service) Delete(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*models.Server, error) {
	if err := s.deps.Permission.AssertKmipServer(ctx, actor, ActionDelete); err != nil {
		return nil, err
	}
	if _, err := s.GetInOrg(ctx, actor.OrgID, id); err != nil {
		return nil, err
	}
	deleted, err := s.deps.Store.Delete(ctx, id)
	if err != nil {
		return nil, err
	}
	if deleted == nil {
		return nil, notFound(id)
	}
	return deleted, nil
}
