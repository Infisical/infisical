// Package service holds the code signing signer use cases. Every signer check resolves the actor's signer
// permission (models.ResolvePermission) from what the Permission dependency reads, after the signer lookup, so an
// unknown signer is a 404 before any permission error.
package service

import (
	"context"
	"log/slog"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/codesigning/models"
	"github.com/infisical/api/internal/domain/certificates/codesigning/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Permission reads what the actor holds on a signer and on the signer's project.
type Permission interface {
	// SignerAccess reads the actor's project access and signer memberships. It refuses an actor of another
	// organization, a project of another type, and an actor that is not in the organization.
	SignerAccess(ctx context.Context, actor *auth.Identity, projectID string, signerID uuid.UUID) (models.Access, error)
	// ProjectSigners asserts the actor can read code signers in the project and returns the signers it is a member
	// of, or nil when it is a project admin and sees them all.
	ProjectSigners(ctx context.Context, actor *auth.Identity, projectID string) ([]uuid.UUID, error)
}

// Locker takes the signer's certificate lock, which every change of the signer's certificate or status holds.
type Locker interface {
	// LockSigner returns ok false when another request holds the lock.
	LockSigner(ctx context.Context, signerID uuid.UUID) (unlock func(context.Context), ok bool, err error)
}

// Stores are the stores a use case writes in one transaction.
type Stores struct {
	Signers store.Store
}

type Deps struct {
	Store           store.Store
	Tx              pgtx.Runner[Stores]
	Permission      Permission
	Locker          Locker
	Approvers       Approvers
	Approvals       Approvals
	SigningRequests SigningRequests
	Keys            CertificateKeys
	Cache           ActivityCache
	Now             func() time.Time
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	return &Service{logger: logger.With(slog.String("service", "code-signing")), deps: deps}
}

func (s *Service) findSigner(ctx context.Context, actor *auth.Identity, signerID uuid.UUID) (*models.Signer, error) {
	signer, err := s.deps.Store.FindByID(ctx, signerID)
	if err != nil {
		return nil, err
	}
	if signer == nil || !signer.InOrg(actor.OrgID) {
		return nil, models.NotFoundError(signerID.String())
	}
	return signer, nil
}

func (s *Service) permission(ctx context.Context, actor *auth.Identity, signer *models.Signer) (*models.Permission, error) {
	access, err := s.deps.Permission.SignerAccess(ctx, actor, signer.ProjectID(), signer.ID())
	if err != nil {
		return nil, err
	}
	return models.ResolvePermission(access)
}

func (s *Service) authorize(ctx context.Context, actor *auth.Identity, signerID uuid.UUID, action models.Action) (*models.Signer, error) {
	signer, err := s.findSigner(ctx, actor, signerID)
	if err != nil {
		return nil, err
	}
	perm, err := s.permission(ctx, actor, signer)
	if err != nil {
		return nil, err
	}
	if err := perm.Assert(action); err != nil {
		return nil, err
	}
	return signer, nil
}

// ListInput pages a project's signers.
type ListInput struct {
	ProjectID string
	Query     store.ListQuery
}

// List returns the project's signers the actor can see, and how many there are.
func (s *Service) List(ctx context.Context, actor *auth.Identity, in *ListInput) ([]models.ListItem, int, error) {
	signerIDs, err := s.deps.Permission.ProjectSigners(ctx, actor, in.ProjectID)
	if err != nil {
		return nil, 0, err
	}
	q := in.Query
	if signerIDs != nil {
		if len(signerIDs) == 0 {
			return []models.ListItem{}, 0, nil
		}
		q.SignerIDs = signerIDs
	}
	items, err := s.deps.Store.List(ctx, in.ProjectID, &q)
	if err != nil {
		return nil, 0, err
	}
	count, err := s.deps.Store.Count(ctx, in.ProjectID, &store.ListQuery{Search: q.Search, SignerIDs: q.SignerIDs})
	if err != nil {
		return nil, 0, err
	}
	return items, count, nil
}

// Overview is a signer with its certificate, CA, latest certificate request and pending revocation.
type Overview struct {
	Detail          *models.Detail
	Status          models.Status
	ExternalOrder   *models.ExternalOrder
	Request         *models.IssuanceRequest
	Revocation      *models.Revocation
	CertificateFrom CertificateOrigin
}

// CertificateOrigin is where the certificate's key lives: the certificate's own values once issued, the latest
// request's while none is.
type CertificateOrigin struct {
	KeySource      *string
	KeyAlgorithm   *string
	HsmConnectorID *string
	HsmKeyLabel    *string
}

// Get returns the signer overview.
func (s *Service) Get(ctx context.Context, actor *auth.Identity, signerID uuid.UUID) (*Overview, error) {
	if _, err := s.authorize(ctx, actor, signerID, models.ActionRead); err != nil {
		return nil, err
	}
	detail, err := s.deps.Store.FindDetail(ctx, signerID)
	if err != nil {
		return nil, err
	}
	if detail == nil {
		return nil, models.NotFoundError(signerID.String())
	}
	request, err := s.deps.Store.LatestIssuanceRequest(ctx, signerID)
	if err != nil {
		return nil, err
	}
	overview := &Overview{Detail: detail, Status: detail.EffectiveStatus(s.deps.Now()), Request: request}
	cert := detail.Certificate
	overview.CertificateFrom = CertificateOrigin{
		KeySource: cert.KeySource, KeyAlgorithm: cert.KeyAlgorithm, HsmConnectorID: cert.HsmConnectorID, HsmKeyLabel: cert.HsmKeyLabel,
	}
	if detail.Signer.HasCertificate() {
		overview.ExternalOrder = cert.DigiCertOrder()
	} else if request != nil {
		overview.ExternalOrder = request.ExternalOrder()
		origin := &overview.CertificateFrom
		if origin.KeySource == nil {
			origin.KeySource = &request.KeySource
		}
		if origin.KeyAlgorithm == nil {
			origin.KeyAlgorithm = &request.KeyAlgorithm
		}
		if origin.HsmConnectorID == nil && request.HsmConnectorID != nil {
			id := request.HsmConnectorID.String()
			origin.HsmConnectorID = &id
		}
		if origin.HsmKeyLabel == nil {
			origin.HsmKeyLabel = request.HsmKeyLabel
		}
	}
	if detail.Signer.Status() == models.StatusRevocationPending {
		if overview.Revocation, err = s.deps.Store.UnsettledRevocation(ctx, signerID); err != nil {
			return nil, err
		}
	}
	return overview, nil
}

// Permissions returns the actor's effective permission on the signer.
func (s *Service) Permissions(ctx context.Context, actor *auth.Identity, signerID uuid.UUID) (*models.Permission, error) {
	signer, err := s.findSigner(ctx, actor, signerID)
	if err != nil {
		return nil, err
	}
	return s.permission(ctx, actor, signer)
}

// Update edits the signer's settings. A change that sets nothing returns the signer unchanged.
func (s *Service) Update(ctx context.Context, actor *auth.Identity, signerID uuid.UUID, change models.Change) (*models.Signer, error) {
	signer, err := s.authorize(ctx, actor, signerID, models.ActionEdit)
	if err != nil {
		return nil, err
	}
	if err := signer.Edit(change); err != nil {
		return nil, err
	}
	if !change.Changed() {
		return signer, nil
	}
	updated, err := s.deps.Store.UpdateSettings(ctx, signer)
	if err != nil {
		return nil, err
	}
	if updated == nil {
		return nil, models.NotFoundError(signerID.String())
	}
	return updated, nil
}

// withLockedSigner runs fn on a fresh read of the signer while holding its certificate lock.
func (s *Service) withLockedSigner(ctx context.Context, actor *auth.Identity, signerID uuid.UUID, action models.Action, fn func(*models.Detail) (*models.Signer, error)) (*models.Signer, error) {
	signer, err := s.authorize(ctx, actor, signerID, action)
	if err != nil {
		return nil, err
	}
	unlock, ok, err := s.deps.Locker.LockSigner(ctx, signerID)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, models.LockHeldError(signer.Name())
	}
	defer unlock(context.WithoutCancel(ctx))
	fresh, err := s.deps.Store.FindDetail(ctx, signerID)
	if err != nil {
		return nil, err
	}
	if fresh == nil {
		return nil, models.NotFoundError(signerID.String())
	}
	return fn(fresh)
}

func (s *Service) updateStatus(ctx context.Context, signer *models.Signer) (*models.Signer, error) {
	updated, err := s.deps.Store.UpdateStatusUnlessRevoked(ctx, signer)
	if err != nil {
		return nil, err
	}
	if updated == nil {
		return nil, models.RevokedError(signer.Name())
	}
	return updated, nil
}

// Enable turns a disabled signer back on.
func (s *Service) Enable(ctx context.Context, actor *auth.Identity, signerID uuid.UUID) (*models.Signer, error) {
	return s.withLockedSigner(ctx, actor, signerID, models.ActionManageStatus, func(detail *models.Detail) (*models.Signer, error) {
		signer := detail.Signer
		if err := signer.AssertNotRevoked(detail.CertificateStatus()); err != nil {
			return nil, err
		}
		if err := signer.Enable(); err != nil {
			return nil, err
		}
		return s.updateStatus(ctx, signer)
	})
}

// Disable turns the signer off; a disabled signer is returned as it is.
func (s *Service) Disable(ctx context.Context, actor *auth.Identity, signerID uuid.UUID) (*models.Signer, error) {
	return s.withLockedSigner(ctx, actor, signerID, models.ActionManageStatus, func(detail *models.Detail) (*models.Signer, error) {
		signer := detail.Signer
		changed, err := signer.Disable(detail.CertificateStatus())
		if err != nil || !changed {
			return signer, err
		}
		return s.updateStatus(ctx, signer)
	})
}

// ListOperations returns a page of the signer's signing operations, newest first, and how many match.
func (s *Service) ListOperations(ctx context.Context, actor *auth.Identity, signerID uuid.UUID, q store.OperationQuery) (*models.Signer, []models.Operation, int, error) {
	signer, err := s.authorize(ctx, actor, signerID, models.ActionRead)
	if err != nil {
		return nil, nil, 0, err
	}
	ops, err := s.deps.Store.ListOperations(ctx, signerID, &q)
	if err != nil {
		return nil, nil, 0, err
	}
	count, err := s.deps.Store.CountOperations(ctx, signerID, q.Status)
	if err != nil {
		return nil, nil, 0, err
	}
	return signer, ops, count, nil
}

// GetOperation returns one of the signer's signing operations.
func (s *Service) GetOperation(ctx context.Context, actor *auth.Identity, signerID, operationID uuid.UUID) (*models.Signer, *models.Operation, error) {
	signer, err := s.authorize(ctx, actor, signerID, models.ActionRead)
	if err != nil {
		return nil, nil, err
	}
	op, err := s.deps.Store.FindOperation(ctx, operationID)
	if err != nil {
		return nil, nil, err
	}
	if op == nil || op.SignerID != signer.ID() {
		return nil, nil, errutil.NotFound("Signing operation '%s' not found on this signer.", operationID)
	}
	return signer, op, nil
}
