package service

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certificate/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Assigned is a certificate bound to an Application.
type Assigned struct {
	Certificate *models.Certificate
	Application *Application
}

// AssignToApplication binds a certificate that is in no Application to one in its project. Only project admins may.
func (s *Service) AssignToApplication(ctx context.Context, actor *auth.Identity, certID, applicationID uuid.UUID) (*Assigned, error) {
	cert, err := s.byID(ctx, actor, certID)
	if err != nil {
		return nil, err
	}
	if err := cert.AssertAssignableToApplication(); err != nil {
		return nil, err
	}
	app, err := s.deps.Applications.Find(ctx, applicationID)
	if err != nil {
		return nil, err
	}
	if app == nil || app.ProjectID != cert.ProjectID() {
		return nil, errutil.NotFound("Application with ID '%s' not found in this organization.", applicationID)
	}
	ability, err := s.deps.Permission.Certificates(ctx, actor, cert.ProjectID())
	if err != nil {
		return nil, err
	}
	if !ability.IsAdmin() {
		return nil, errutil.Forbidden("Only project admins can assign certificates to an Application.")
	}
	if cert.IsLive(time.Now()) {
		err := s.deps.Limits.AssertCertificatesPerApplication(ctx, actor.OrgID, func(ctx context.Context) (int, error) {
			return s.deps.Store.CountLiveInApplication(ctx, cert.ProjectID(), applicationID)
		})
		if err != nil {
			return nil, err
		}
	}

	var assigned *models.Certificate
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		locked, err := st.Certificates.FindByIDForUpdate(ctx, certID)
		if err != nil {
			return err
		}
		if locked == nil {
			return errutil.NotFound("Certificate with id '%s' not found.", certID)
		}
		if err := locked.AssertChangeable(); err != nil {
			return err
		}
		if err := locked.AssertAssignableToApplication(); err != nil {
			return err
		}
		if assigned, err = st.Certificates.AssignApplication(ctx, certID, applicationID); err != nil {
			return err
		}
		tx.AfterCommit(func(ctx context.Context) { s.reconcileSyncFilters(ctx, certID, applicationID) })
		return nil
	})
	if err != nil {
		return nil, err
	}
	return &Assigned{Certificate: assigned, Application: app}, nil
}
