// Package service holds the PKI sync read use cases and the permission rules they share: a sync scoped to an
// application is authorized by the application's permissions, any other sync by the Certificate Manager project's.
package service

import (
	"context"
	"log/slog"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkisync/models"
	"github.com/infisical/api/internal/domain/certificates/pkisync/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/queue"
)

type Action string

const (
	ActionRead               Action = "read"
	ActionCreate             Action = "create"
	ActionEdit               Action = "edit"
	ActionDelete             Action = "delete"
	ActionSyncCertificates   Action = "sync-certificates"
	ActionImportCertificates Action = "import-certificates"
	ActionRemoveCertificates Action = "remove-certificates"
)

const permissionSubject = "pki-syncs"

// Subject is the sync a project permission condition is matched against.
type Subject struct {
	Name           string
	SubscriberName *string
}

// ProjectPermission answers for one actor on one Certificate Manager project. A nil subject asks about the
// subject type alone, which a conditional allow satisfies.
type ProjectPermission interface {
	Can(action Action, subject *Subject) bool
}

type Permission interface {
	Project(ctx context.Context, actor *auth.Identity, projectID string) (ProjectPermission, error)
	AllowedOnApplication(ctx context.Context, actor *auth.Identity, projectID string, applicationID uuid.UUID, action Action) (bool, error)
	CertificateRead(ctx context.Context, actor *auth.Identity, projectID string, applicationID uuid.UUID) (CertificateRead, error)
}

// Stores are the stores a write use case uses inside its transaction.
type Stores struct {
	Syncs store.Store
}

type Deps struct {
	Store      store.Store
	Tx         pgtx.Runner[Stores]
	Permission Permission
	Alerts     Alerts
	Audit      Audit
	Queue      queue.Producer
	FilterLock FilterLock
}

type Service struct {
	deps   *Deps
	logger *slog.Logger
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{deps: deps, logger: logger}
}

func errInsufficientPrivileges() error { return errutil.Forbidden("User has insufficient privileges") }

func errProjectDenied(action Action) error {
	return errutil.Forbidden("You are not allowed to %s on %s", action, permissionSubject).WithName("PermissionDenied")
}

func subjectOf(s *models.Sync) *Subject {
	return &Subject{Name: s.Name, SubscriberName: s.SubscriberName}
}

func (s *Service) assertApplication(ctx context.Context, actor *auth.Identity, projectID string, applicationID uuid.UUID, action Action) error {
	allowed, err := s.deps.Permission.AllowedOnApplication(ctx, actor, projectID, applicationID, action)
	if err != nil {
		return err
	}
	if !allowed {
		return errInsufficientPrivileges()
	}
	return nil
}

func (s *Service) assertSync(ctx context.Context, actor *auth.Identity, sync *models.Sync, action Action) error {
	if sync.ApplicationID != nil {
		return s.assertApplication(ctx, actor, sync.ProjectID, *sync.ApplicationID, action)
	}
	perm, err := s.deps.Permission.Project(ctx, actor, sync.ProjectID)
	if err != nil {
		return err
	}
	if !perm.Can(action, subjectOf(sync)) {
		return errProjectDenied(action)
	}
	return nil
}

type ListInput struct {
	ProjectID     string
	ApplicationID *uuid.UUID
	Destination   *models.Destination
}

// List returns the project's syncs the actor may read. Without an application the project permission's
// conditions narrow the rows, as the TS query does.
func (s *Service) List(ctx context.Context, actor *auth.Identity, in ListInput) ([]*models.Sync, error) {
	var perm ProjectPermission
	if in.ApplicationID != nil {
		if err := s.assertApplication(ctx, actor, in.ProjectID, *in.ApplicationID, ActionRead); err != nil {
			return nil, err
		}
	} else {
		var err error
		if perm, err = s.deps.Permission.Project(ctx, actor, in.ProjectID); err != nil {
			return nil, err
		}
		if !perm.Can(ActionRead, nil) {
			return nil, errProjectDenied(ActionRead)
		}
	}
	syncs, err := s.deps.Store.List(ctx, store.ListFilter{ProjectID: in.ProjectID, ApplicationID: in.ApplicationID, Destination: in.Destination})
	if err != nil {
		return nil, err
	}
	if perm == nil {
		return syncs, nil
	}
	readable := make([]*models.Sync, 0, len(syncs))
	for _, sync := range syncs {
		if perm.Can(ActionRead, subjectOf(sync)) {
			readable = append(readable, sync)
		}
	}
	return readable, nil
}

// Get loads a sync; an unknown sync is a 404 before any permission check.
func (s *Service) Get(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*models.Sync, error) {
	sync, err := s.deps.Store.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if sync == nil {
		return nil, errutil.NotFound("Could not find PKI Sync with ID %q", id.String())
	}
	if err := s.assertSync(ctx, actor, sync, ActionRead); err != nil {
		return nil, err
	}
	return sync, nil
}

type CertificatePage struct {
	Sync         *models.Sync
	Certificates []models.SyncedCertificate
	TotalCount   int
}

func (s *Service) ListCertificates(ctx context.Context, actor *auth.Identity, id uuid.UUID, offset, limit int) (*CertificatePage, error) {
	sync, err := s.deps.Store.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if sync == nil {
		return nil, errutil.NotFound("PKI sync not found")
	}
	if err := s.assertSync(ctx, actor, sync, ActionRead); err != nil {
		return nil, err
	}
	certs, total, err := s.deps.Store.ListCertificates(ctx, id, offset, limit)
	if err != nil {
		return nil, err
	}
	return &CertificatePage{Sync: sync, Certificates: certs, TotalCount: total}, nil
}
