// Package service reads and cancels certificate requests.
package service

import (
	"context"
	"log/slog"

	"github.com/google/uuid"

	certmodels "github.com/infisical/api/internal/domain/certificates/certificate/models"
	certservice "github.com/infisical/api/internal/domain/certificates/certificate/service"
	"github.com/infisical/api/internal/domain/certificates/certrequest/models"
	"github.com/infisical/api/internal/domain/certificates/certrequest/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// Certificates reads the material of the certificate a request produced.
type Certificates interface {
	GetBody(ctx context.Context, actor *auth.Identity, l certservice.Lookup) (*certservice.Material, error)
	GetPrivateKey(ctx context.Context, actor *auth.Identity, l certservice.Lookup) (*certservice.Material, error)
}

// CAs names the external CA type behind a CA, "" for an internal CA.
type CAs interface {
	ExternalType(ctx context.Context, caID uuid.UUID) (string, error)
}

// ActorLabels names the actor in the message a cancelled request keeps ("user Jane Doe", "identity ci").
type ActorLabels interface {
	Label(ctx context.Context, actor *auth.Identity) (string, error)
}

type Jobs interface {
	StopIssuance(ctx context.Context, requestID uuid.UUID) error
}

type Deps struct {
	Store        store.Store
	Permission   certservice.Permission
	Applications certservice.Applications
	Certificates Certificates
	CAs          CAs
	ActorLabels  ActorLabels
	Jobs         Jobs
}

type Service struct {
	deps   *Deps
	logger *slog.Logger
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{deps: deps, logger: logger}
}

func notFound() error { return errutil.NotFound("Certificate request not found") }

func (s *Service) find(ctx context.Context, id uuid.UUID) (*models.Request, error) {
	r, err := s.deps.Store.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if r == nil {
		return nil, notFound()
	}
	return r, nil
}

func (s *Service) subject(ctx context.Context, r *models.Request) (certservice.PermissionSubject, []models.MetadataEntry, error) {
	metadata, err := s.deps.Store.ListMetadata(ctx, r.ID)
	if err != nil {
		return certservice.PermissionSubject{}, nil, err
	}
	subject := certservice.PermissionSubject{AltNames: r.AltNameValues(), Metadata: make([]certmodels.MetadataEntry, len(metadata))}
	if r.CommonName != nil {
		subject.CommonName = *r.CommonName
	}
	for i, m := range metadata {
		subject.Metadata[i] = certmodels.MetadataEntry{Key: m.Key, Value: m.Value}
	}
	return subject, metadata, nil
}

// assert allows by the project role first and falls back to the request's Application role.
func (s *Service) assert(ctx context.Context, actor *auth.Identity, ability certservice.CertificateAbility, r *models.Request, subject certservice.PermissionSubject, action certservice.Action) error {
	if ability.Can(action, subject) {
		return nil
	}
	if r.ApplicationID != nil {
		ok, err := s.deps.Applications.CanActOnCertificate(ctx, actor, r.ProjectID, *r.ApplicationID, action)
		if err != nil {
			return err
		}
		if ok {
			return nil
		}
	}
	return ability.Assert(action, subject)
}

func (s *Service) applicationName(ctx context.Context, r *models.Request) (*string, error) {
	if r.ApplicationID == nil {
		return nil, nil
	}
	return s.deps.Applications.Name(ctx, *r.ApplicationID)
}

type View struct {
	Request          *models.Request
	Metadata         []models.MetadataEntry
	ApplicationName  *string
	CertificatePEM   *string
	CertificateChain *string
	PrivateKey       *string
}

func (s *Service) Get(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*View, error) {
	r, err := s.find(ctx, id)
	if err != nil {
		return nil, err
	}
	ability, err := s.deps.Permission.Certificates(ctx, actor, r.ProjectID)
	if err != nil {
		return nil, err
	}
	subject, metadata, err := s.subject(ctx, r)
	if err != nil {
		return nil, err
	}
	if err := s.assert(ctx, actor, ability, r, subject, certservice.ActionRead); err != nil {
		return nil, err
	}
	appName, err := s.applicationName(ctx, r)
	if err != nil {
		return nil, err
	}
	view := &View{Request: r, Metadata: metadata, ApplicationName: appName}
	issued := r.IssuedCertificate()
	if issued == nil {
		return view, nil
	}
	lookup := certservice.Lookup{ID: &issued.ID}
	body, err := s.deps.Certificates.GetBody(ctx, actor, lookup)
	if err != nil {
		return nil, err
	}
	view.CertificatePEM, view.CertificateChain = &body.CertificatePEM, body.CertificateChain

	var canReadKey bool
	if r.ApplicationID != nil {
		canReadKey, err = s.deps.Applications.CanActOnCertificate(ctx, actor, r.ProjectID, *r.ApplicationID, certservice.ActionReadPrivateKey)
		if err != nil {
			return nil, err
		}
	} else {
		canReadKey = ability.Can(certservice.ActionReadPrivateKey, subject)
	}
	if canReadKey {
		if key, err := s.deps.Certificates.GetPrivateKey(ctx, actor, lookup); err == nil {
			view.PrivateKey = key.PrivateKey
		}
	}
	return view, nil
}

type ListResult struct {
	Requests   []*models.Request
	TotalCount int
}

func (s *Service) List(ctx context.Context, actor *auth.Identity, q store.ListQuery) (*ListResult, error) {
	allowedByApplication := false
	if q.ApplicationID != nil && (actor.Actor == auth.ActorTypeUser || actor.Actor == auth.ActorTypeIdentity) {
		ok, err := s.deps.Applications.CanActOnCertificate(ctx, actor, q.ProjectID, *q.ApplicationID, certservice.ActionRead)
		if err != nil {
			return nil, err
		}
		allowedByApplication = ok
	}
	if !allowedByApplication {
		ability, err := s.deps.Permission.Certificates(ctx, actor, q.ProjectID)
		if err != nil {
			return nil, err
		}
		if err := ability.AssertAny(certservice.ActionRead); err != nil {
			return nil, err
		}
		q.Permission = ability.ReadFilters()
	}
	requests, err := s.deps.Store.List(ctx, q)
	if err != nil {
		return nil, err
	}
	count, err := s.deps.Store.Count(ctx, q)
	if err != nil {
		return nil, err
	}
	return &ListResult{Requests: requests, TotalCount: count}, nil
}

type CancelResult struct {
	ProjectID              string
	Request                *models.Request
	ApplicationName        *string
	Cancelled              bool
	PreviousStatus         models.Status
	PreviousPendingMessage *string
}

// upstreamCancellable CAs hold a submitted order that must be withdrawn before the request fails.
var upstreamCancellable = map[string]bool{"digicert": true, "zerossl": true}

func (s *Service) Cancel(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*CancelResult, error) {
	r, err := s.find(ctx, id)
	if err != nil {
		return nil, err
	}
	ability, err := s.deps.Permission.Certificates(ctx, actor, r.ProjectID)
	if err != nil {
		return nil, err
	}
	subject, _, err := s.subject(ctx, r)
	if err != nil {
		return nil, err
	}
	allowed := false
	if r.ApplicationID != nil {
		if allowed, err = s.deps.Applications.CanActOnCertificate(ctx, actor, r.ProjectID, *r.ApplicationID, certservice.ActionEdit); err != nil {
			return nil, err
		}
	}
	if !allowed {
		if err := ability.Assert(certservice.ActionEdit, subject); err != nil {
			return nil, err
		}
	}
	appName, err := s.applicationName(ctx, r)
	if err != nil {
		return nil, err
	}
	result := &CancelResult{ProjectID: r.ProjectID, Request: r, ApplicationName: appName, PreviousStatus: r.Status, PreviousPendingMessage: r.PendingMessage}
	if !r.Status.Cancellable() {
		return result, nil
	}
	label, err := s.deps.ActorLabels.Label(ctx, actor)
	if err != nil {
		return nil, err
	}
	upstream := ""
	if r.CaID != nil {
		caType, err := s.deps.CAs.ExternalType(ctx, *r.CaID)
		if err != nil {
			return nil, err
		}
		if upstreamCancellable[caType] {
			upstream = caType
		}
	}
	upstreamNotImplemented := errutil.NotImplemented("Cancelling a certificate request placed with a %s CA is not available in this server yet", upstream)
	from := []models.Status{models.StatusPending, models.StatusPendingValidation}
	if upstream != "" {
		if r.Status == models.StatusPendingValidation {
			return nil, upstreamNotImplemented
		}
		from = []models.Status{models.StatusPending}
	}
	updated, err := s.deps.Store.FailIfIn(ctx, id, from, models.CancelledMessage(label))
	if err != nil {
		return nil, err
	}
	if updated == nil {
		if result.Request, err = s.deps.Store.FindByID(ctx, id); err != nil {
			return nil, err
		}
		if upstream != "" && result.Request != nil && result.Request.Status == models.StatusPendingValidation && result.Request.CaID != nil {
			return nil, upstreamNotImplemented
		}
		return result, nil
	}
	if err := s.deps.Jobs.StopIssuance(ctx, id); err != nil {
		s.logger.WarnContext(ctx, "failed to stop issuance job during cancellation", "certificateRequestId", id, "error", err)
	}
	result.Request, result.Cancelled = updated, true
	return result, nil
}
