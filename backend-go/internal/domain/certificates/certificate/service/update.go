package service

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certificate/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Changed names the certificate a change applied to, for the audit log.
type Changed struct {
	Certificate     *models.Certificate
	ApplicationName *string
}

func applicationDenied(action Action) error {
	return errutil.Forbidden("You are not allowed to %s on %s", action, project.SubCertificates).WithName("PermissionDenied")
}

// assertCanChange allows a change on a certificate in an Application by the Application's permissions and on
// any other by the project role. The project ability is returned for a further check on the result.
func (s *Service) assertCanChange(ctx context.Context, actor *auth.Identity, cert *models.Certificate, action Action) (CertificateAbility, PermissionSubject, error) {
	if appID := cert.ApplicationID(); appID != nil {
		allowed, err := s.deps.Applications.CanActOnCertificate(ctx, actor, cert.ProjectID(), *appID, action)
		if err != nil {
			return nil, PermissionSubject{}, err
		}
		if !allowed {
			return nil, PermissionSubject{}, applicationDenied(action)
		}
		return nil, PermissionSubject{}, nil
	}
	subject, err := s.permissionSubject(ctx, cert, false)
	if err != nil {
		return nil, PermissionSubject{}, err
	}
	ability, err := s.deps.Permission.Certificates(ctx, actor, cert.ProjectID())
	if err != nil {
		return nil, PermissionSubject{}, err
	}
	if err := ability.Assert(action, subject); err != nil {
		return nil, PermissionSubject{}, err
	}
	return ability, subject, nil
}

func (s *Service) byID(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*models.Certificate, error) {
	return s.find(ctx, actor, Lookup{ID: &id})
}

// UpdateMetadata replaces a certificate's metadata. A nil list changes nothing; the project role must
// allow the edit both before and after the change.
func (s *Service) UpdateMetadata(ctx context.Context, actor *auth.Identity, id uuid.UUID, metadata []models.MetadataEntry) (*Changed, []models.MetadataEntry, error) {
	cert, err := s.byID(ctx, actor, id)
	if err != nil {
		return nil, nil, err
	}
	ability, subject, err := s.assertCanChange(ctx, actor, cert, ActionEdit)
	if err != nil {
		return nil, nil, err
	}
	if err := cert.AssertChangeable(); err != nil {
		return nil, nil, err
	}
	if metadata == nil {
		changed, err := s.changed(ctx, cert)
		return changed, []models.MetadataEntry{}, err
	}
	if ability != nil {
		subject.Metadata = metadata
		if err := ability.Assert(ActionEdit, subject); err != nil {
			return nil, nil, err
		}
	}
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		locked, err := st.Certificates.FindByIDForShare(ctx, id)
		if err != nil {
			return err
		}
		if locked == nil {
			return Lookup{ID: &id}.notFound()
		}
		if err := locked.AssertChangeable(); err != nil {
			return err
		}
		if appID := cert.ApplicationID(); appID != nil {
			tx.AfterCommit(func(ctx context.Context) { s.reconcileSyncFilters(ctx, id, *appID) })
		}
		return st.Certificates.ReplaceMetadata(ctx, id, actor.OrgID, metadata)
	})
	if err != nil {
		return nil, nil, err
	}
	changed, err := s.changed(ctx, cert)
	return changed, metadata, err
}

// reconcileSyncFilters is best effort: a failure is logged and the change stands.
func (s *Service) reconcileSyncFilters(ctx context.Context, certID, applicationID uuid.UUID) {
	if err := s.deps.Syncs.ReconcileFilters(ctx, certID, applicationID); err != nil {
		s.logger.ErrorContext(ctx, "Failed to queue a filter reconcile", "certificateId", certID, "applicationId", applicationID, "error", err)
	}
}

func (s *Service) changed(ctx context.Context, cert *models.Certificate) (*Changed, error) {
	name, err := s.applicationName(ctx, cert)
	if err != nil {
		return nil, err
	}
	return &Changed{Certificate: cert, ApplicationName: name}, nil
}

func (s *Service) loadForRenewalConfig(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*models.Certificate, error) {
	cert, err := s.byID(ctx, actor, id)
	if err != nil {
		return nil, err
	}
	if _, _, err := s.assertCanChange(ctx, actor, cert, ActionEdit); err != nil {
		return nil, err
	}
	if err := cert.AssertChangeable(); err != nil {
		return nil, err
	}
	if err := cert.AssertIssuedFromProfile(); err != nil {
		return nil, err
	}
	return cert, nil
}

// EnableAutoRenewal renews the certificate the given number of days before it expires.
func (s *Service) EnableAutoRenewal(ctx context.Context, actor *auth.Identity, id uuid.UUID, renewBeforeDays int) (*Changed, error) {
	cert, err := s.loadForRenewalConfig(ctx, actor, id)
	if err != nil {
		return nil, err
	}
	enrollmentType, err := s.deps.Store.FindOriginatingEnrollmentType(ctx, id)
	if err != nil {
		return nil, err
	}
	if err := models.AssertEnrollmentRenewable(enrollmentType); err != nil {
		return nil, err
	}
	key, err := s.deps.Store.FindEncryptedPrivateKey(ctx, id)
	if err != nil {
		return nil, err
	}
	canRenewFromCsr := false
	if key == nil {
		if canRenewFromCsr, err = s.deps.Store.CanRenewFromCsr(ctx, id); err != nil {
			return nil, err
		}
	}
	if err := models.AssertRenewableKeyMaterial(key != nil, canRenewFromCsr); err != nil {
		return nil, err
	}
	if err := cert.AssertRenewBeforeDays(renewBeforeDays, time.Now()); err != nil {
		return nil, err
	}
	if err := s.deps.Store.SetRenewBeforeDays(ctx, id, &renewBeforeDays); err != nil {
		return nil, err
	}
	return s.changed(ctx, cert)
}

func (s *Service) DisableAutoRenewal(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*Changed, error) {
	cert, err := s.loadForRenewalConfig(ctx, actor, id)
	if err != nil {
		return nil, err
	}
	if err := s.deps.Store.SetRenewBeforeDays(ctx, id, nil); err != nil {
		return nil, err
	}
	return s.changed(ctx, cert)
}
