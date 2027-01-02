package service

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certificate/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// Renewal describes the certificate that replaced this one and who asked for it.
type Renewal struct {
	RenewedAt  *time.Time
	ActorType  *string
	ActorID    *string
	ActorName  *string
	RenewedVia *string
}

// View is a certificate with everything Get certificate returns about it.
type View struct {
	Details                    *models.Details
	Subject                    *models.Subject
	Fingerprints               *models.Fingerprints
	BasicConstraints           *models.BasicConstraints
	Metadata                   []models.MetadataEntry
	DeletedByActorName         *string
	Renewal                    Renewal
	LatestRenewalCertificateID *uuid.UUID
}

type GetInput struct {
	Lookup
	IncludeDeleted bool
}

func (s *Service) Get(ctx context.Context, actor *auth.Identity, in GetInput) (*View, error) {
	if in.ID == nil && in.SerialNumber == "" {
		return nil, errutil.BadRequest("Either id or serialNumber must be provided")
	}
	var details *models.Details
	var err error
	if in.ID != nil {
		details, err = s.deps.Store.FindDetailsByID(ctx, *in.ID)
	} else {
		details, err = s.deps.Store.FindDetailsBySerialNumberInOrg(ctx, actor.OrgID, in.SerialNumber)
	}
	if err != nil {
		return nil, err
	}
	if details == nil {
		return nil, in.notFound()
	}
	cert := details.Certificate
	if err := s.assertInActorOrg(ctx, actor, cert, in.Lookup); err != nil {
		return nil, err
	}
	ability, err := s.deps.Permission.Certificates(ctx, actor, cert.ProjectID())
	if err != nil {
		return nil, err
	}
	subject, err := s.permissionSubject(ctx, cert, false)
	if err != nil {
		return nil, err
	}
	if err := s.assertCanRead(ctx, actor, ability, cert, subject); err != nil {
		return nil, err
	}
	if err := cert.AssertReadable(in.IncludeDeleted); err != nil {
		return nil, err
	}

	view := &View{Details: details, Metadata: subject.Metadata}
	if cert.HasParsedDetails() {
		view.Subject, view.Fingerprints, view.BasicConstraints = cert.StoredDetails()
	} else if err := s.parseStoredBody(ctx, cert, view); err != nil {
		return nil, err
	}
	if view.DeletedByActorName, err = s.deletedByActorName(ctx, cert); err != nil {
		return nil, err
	}
	if view.Renewal, err = s.renewal(ctx, cert); err != nil {
		return nil, err
	}
	if view.LatestRenewalCertificateID, err = s.readableLatestRenewal(ctx, actor, ability, cert); err != nil {
		return nil, err
	}
	return view, nil
}

func (s *Service) parseStoredBody(ctx context.Context, cert *models.Certificate, view *View) error {
	stored, err := s.deps.Store.FindBody(ctx, cert.ID())
	if err != nil || stored == nil || len(stored.EncryptedCertificate) == 0 {
		return err
	}
	raw, err := s.deps.Crypto.Decrypt(ctx, cert.ProjectID(), stored.EncryptedCertificate)
	if err != nil {
		return err
	}
	parsed, err := models.ParseCertificate(raw)
	if err != nil {
		return errutil.BadRequest("Failed to parse certificate: %s", err.Error())
	}
	view.Subject, view.Fingerprints, view.BasicConstraints = models.DetailsFromBody(parsed)
	return nil
}

// deletedByActorName reads the current name only for deletions recorded before the name was stored
// (no deletedVia); a newer deletion whose name could not be read stays unnamed rather than following
// a later rename.
func (s *Service) deletedByActorName(ctx context.Context, cert *models.Certificate) (*string, error) {
	rec := cert.Record()
	if rec.DeletedByActorName != nil || rec.DeletedVia != nil {
		return rec.DeletedByActorName, nil
	}
	if rec.DeletedByActorID == nil || rec.DeletedByActorType == nil {
		return nil, nil
	}
	return s.deps.ActorNames.Name(ctx, *rec.DeletedByActorType, rec.DeletedByActorID.String())
}

func (s *Service) renewal(ctx context.Context, cert *models.Certificate) (Renewal, error) {
	replacementID := cert.RenewedByCertificateID()
	if replacementID == nil {
		return Renewal{}, nil
	}
	replacement, err := s.deps.Store.FindByID(ctx, *replacementID)
	if err != nil {
		return Renewal{}, err
	}
	requester, err := s.deps.Store.FindRequester(ctx, *replacementID)
	if err != nil {
		return Renewal{}, err
	}
	var r Renewal
	if replacement != nil {
		createdAt := replacement.Record().CreatedAt
		r.RenewedAt = &createdAt
	}
	if requester != nil {
		r.ActorType, r.ActorID, r.ActorName, r.RenewedVia = requester.ActorType, requester.ActorID, requester.ActorName, requester.ChangeVia()
	}
	return r, nil
}

// readableLatestRenewal links the newest renewal only when the actor may read it too.
func (s *Service) readableLatestRenewal(ctx context.Context, actor *auth.Identity, ability CertificateAbility, cert *models.Certificate) (*uuid.UUID, error) {
	renewalID, err := s.deps.Store.FindLatestRenewalOf(ctx, cert)
	if err != nil || renewalID == nil {
		return nil, err
	}
	renewal, err := s.deps.Store.FindByID(ctx, *renewalID)
	if err != nil || renewal == nil {
		return nil, err
	}
	subject, err := s.permissionSubject(ctx, renewal, false)
	if err != nil {
		return nil, err
	}
	if ability.Can(ActionRead, subject) {
		return renewalID, nil
	}
	allowed, err := s.canViaApplication(ctx, actor, renewal, ActionRead)
	if err != nil || !allowed {
		return nil, err
	}
	return renewalID, nil
}
