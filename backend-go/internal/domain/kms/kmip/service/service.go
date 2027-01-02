// Package service holds the KMIP use cases: managing a project's KMIP clients, issuing client and
// server certificates from the organization's KMIP certificate authorities, and checking that a
// relayed KMIP session presents certificates this organization issued.
package service

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/kms/kmip/models"
	"github.com/infisical/api/internal/domain/kms/kmip/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Action is a permission action on the project subject "kmip".
type Action string

const (
	ActionCreateClients              Action = "create-clients"
	ActionUpdateClients              Action = "update-clients"
	ActionDeleteClients              Action = "delete-clients"
	ActionReadClients                Action = "read-clients"
	ActionGenerateClientCertificates Action = "generate-client-certificates"
)

// ProjectPermission asserts an action on the KMIP subject of a KMS project. It refuses a project of
// another type, another organization's project and a non-member.
type ProjectPermission interface {
	AssertKmip(ctx context.Context, actor *auth.Identity, projectID string, action Action) error
}

// OrgPermission asserts the organization-level "proxy" action on KMIP, which the legacy
// machine-identity KMIP servers need.
type OrgPermission interface {
	AssertKmipProxy(ctx context.Context, actor *auth.Identity) error
}

// License reports whether the organization's plan includes KMIP.
type License interface {
	HasKmip(ctx context.Context, orgID uuid.UUID) bool
}

// Cipher encrypts with an organization's data key.
type Cipher interface {
	Encrypt(plainText []byte) ([]byte, error)
	Decrypt(cipherText []byte) ([]byte, error)
}

// OrgCiphers opens an organization's data key.
type OrgCiphers interface {
	OrganizationCipher(ctx context.Context, orgID uuid.UUID) (Cipher, error)
}

// Stores are the stores bound to one transaction.
type Stores struct {
	Kmip store.Store
}

type Deps struct {
	Store             store.Store
	Tx                pgtx.Runner[Stores]
	ProjectPermission ProjectPermission
	OrgPermission     OrgPermission
	License           License
	OrgCiphers        OrgCiphers
	Keys              Keys
	// Metrics is optional.
	Metrics Metrics
	// FIPS reports whether the instance runs in FIPS mode, where KMIP is not offered.
	FIPS func() bool
	Now  func() time.Time
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	return &Service{logger: logger, deps: deps}
}

func clientNotFound(id uuid.UUID) error {
	return errutil.NotFound("KMIP client with ID %s does not exist", id)
}

type CreateClientInput struct {
	ProjectID   string
	Name        string
	Description *string
	Permissions []models.Permission
}

func (s *Service) CreateClient(ctx context.Context, actor *auth.Identity, in CreateClientInput) (*models.Client, error) {
	if s.deps.FIPS != nil && s.deps.FIPS() {
		return nil, errutil.BadRequest("KMIP is currently not supported in FIPS mode of operation.")
	}
	if err := s.deps.ProjectPermission.AssertKmip(ctx, actor, in.ProjectID, ActionCreateClients); err != nil {
		return nil, err
	}
	if !s.deps.License.HasKmip(ctx, actor.OrgID) {
		return nil, errutil.BadRequest("Failed to create KMIP client. Upgrade your plan to enterprise.")
	}
	return s.deps.Store.CreateClient(ctx, &models.Client{
		ProjectID: in.ProjectID, Name: in.Name, Description: in.Description, Permissions: in.Permissions,
	})
}

type UpdateClientInput struct {
	ID          uuid.UUID
	Name        string
	Description *string
	Permissions []models.Permission
}

func (s *Service) UpdateClient(ctx context.Context, actor *auth.Identity, in UpdateClientInput) (*models.Client, error) {
	client, err := s.deps.Store.FindClient(ctx, in.ID)
	if err != nil {
		return nil, err
	}
	if client == nil {
		return nil, clientNotFound(in.ID)
	}
	if !s.deps.License.HasKmip(ctx, actor.OrgID) {
		return nil, errutil.BadRequest("Failed to update KMIP client. Upgrade your plan to enterprise.")
	}
	if err := s.deps.ProjectPermission.AssertKmip(ctx, actor, client.ProjectID, ActionUpdateClients); err != nil {
		return nil, err
	}
	updated, err := s.deps.Store.UpdateClient(ctx, in.ID, store.ClientChanges{Name: in.Name, Description: in.Description, Permissions: in.Permissions})
	if err != nil {
		return nil, err
	}
	if updated == nil {
		return nil, clientNotFound(in.ID)
	}
	return updated, nil
}

// authorizedClient loads a client and asserts the action on its project, in that order.
func (s *Service) authorizedClient(ctx context.Context, actor *auth.Identity, id uuid.UUID, action Action) (*models.Client, error) {
	client, err := s.deps.Store.FindClient(ctx, id)
	if err != nil {
		return nil, err
	}
	if client == nil {
		return nil, clientNotFound(id)
	}
	if err := s.deps.ProjectPermission.AssertKmip(ctx, actor, client.ProjectID, action); err != nil {
		return nil, err
	}
	return client, nil
}

func (s *Service) DeleteClient(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*models.Client, error) {
	if _, err := s.authorizedClient(ctx, actor, id, ActionDeleteClients); err != nil {
		return nil, err
	}
	deleted, err := s.deps.Store.DeleteClient(ctx, id)
	if err != nil {
		return nil, err
	}
	if deleted == nil {
		return nil, clientNotFound(id)
	}
	return deleted, nil
}

func (s *Service) GetClient(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*models.Client, error) {
	return s.authorizedClient(ctx, actor, id, ActionReadClients)
}

func (s *Service) ListClients(ctx context.Context, actor *auth.Identity, query models.ClientListQuery) ([]*models.Client, int, error) {
	if err := s.deps.ProjectPermission.AssertKmip(ctx, actor, query.ProjectID, ActionReadClients); err != nil {
		return nil, 0, err
	}
	return s.deps.Store.ListClients(ctx, query)
}

// FindClientForSession resolves the client a relayed KMIP request names in its headers.
func (s *Service) FindClientForSession(ctx context.Context, projectID string, clientID uuid.UUID) (*models.ClientInOrg, error) {
	return s.deps.Store.FindClientInProject(ctx, projectID, clientID)
}

// issuanceError maps the model's refusals to the API errors of the TS service.
func issuanceError(err error) error {
	var unissuable *models.UnissuableAltNameError
	var refusedCSR *models.CSRRefusedError
	switch {
	case errors.Is(err, models.ErrNotBeforeBeforeCA), errors.Is(err, models.ErrNotBeforeAfterEnd),
		errors.Is(err, models.ErrNotAfterAfterCA), errors.Is(err, models.ErrInvalidCSR):
		return errutil.BadRequest("%s", err.Error())
	case errors.As(err, &unissuable):
		return errutil.BadRequest("%s", unissuable.Error())
	case errors.As(err, &refusedCSR):
		return errutil.BadRequest("%s", refusedCSR.Message)
	case errors.Is(err, models.ErrUnsupportedKeyAlgorithm):
		return errutil.NotImplemented("KMIP certificates with ML-DSA or SLH-DSA keys are not supported yet. Use an RSA or ECDSA key.").WithShownMessage()
	default:
		return errutil.InternalServer("Failed to issue KMIP certificate").WithErrf("kmip: issue certificate: %w", err)
	}
}
