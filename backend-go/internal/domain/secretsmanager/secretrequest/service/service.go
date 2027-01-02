// Package service implements secret requests.
// Spec: backend/src/services/secret-sharing/secret-sharing-service.ts (the request half).
package service

import (
	"context"
	"fmt"
	"log/slog"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretrequest/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretrequest/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/mail"
)

// OrgAccess is the org permission lookup; it fails when the actor has no access to the organization.
type OrgAccess interface {
	AssertMember(ctx context.Context, actor *auth.Identity, orgID uuid.UUID) error
}

// RootKey encrypts request values with the instance root key.
type RootKey interface {
	Encrypt(plaintext []byte) ([]byte, error)
	Decrypt(ciphertext []byte) ([]byte, error)
}

// Users resolves a user's username; ok is false when the user does not exist.
type Users interface {
	Username(ctx context.Context, userID uuid.UUID) (username string, ok bool, err error)
}

// Branding reads an organization's secret-share branding. Both return nil when the plan has no branding
// or nothing is configured.
type Branding interface {
	Branding(ctx context.Context, orgID uuid.UUID) (*models.Branding, error)
	BrandAsset(ctx context.Context, orgID uuid.UUID, assetType models.AssetType) (*models.Asset, error)
}

// Mailer sends the completion mail to the requester.
type Mailer interface {
	SendMail(ctx context.Context, message mail.Message) (mail.Result, error)
}

type Deps struct {
	Store     store.Store
	OrgAccess OrgAccess
	RootKey   RootKey
	Users     Users
	Branding  Branding
	Mailer    Mailer
	SiteURL   string
	Now       func() time.Time
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	return &Service{logger: logger.With(slog.String("service", "secret-request")), deps: deps}
}

func notFound(id string) error {
	return errutil.NotFound("Secret request with ID '%s' not found", id)
}

type CreateInput struct {
	Name       *string
	AccessType models.AccessType
	Lifetime   time.Duration
}

func (s *Service) Create(ctx context.Context, actor *auth.Identity, in CreateInput) (*models.Request, error) {
	if err := s.deps.OrgAccess.AssertMember(ctx, actor, actor.OrgID); err != nil {
		return nil, err
	}
	req, err := models.New(models.NewInput{
		UserID: actor.ActorID, OrgID: actor.OrgID, Name: in.Name, AccessType: in.AccessType, Lifetime: in.Lifetime,
	}, s.deps.Now())
	if err != nil {
		return nil, err
	}
	return s.deps.Store.Create(ctx, req)
}

// Revealed is a request with its decrypted value.
type Revealed struct {
	Request *models.Request
	Value   string
}

func (s *Service) Reveal(ctx context.Context, actor *auth.Identity, id string) (*Revealed, error) {
	req, err := s.deps.Store.FindRequest(ctx, id)
	if err != nil {
		return nil, err
	}
	if req == nil {
		return nil, notFound(id)
	}
	if err := s.deps.OrgAccess.AssertMember(ctx, actor, actor.OrgID); err != nil {
		return nil, err
	}
	if err := req.CheckReveal(actor.ActorID, actor.OrgID); err != nil {
		return nil, err
	}
	value, err := s.deps.RootKey.Decrypt(req.EncryptedSecret())
	if err != nil {
		return nil, fmt.Errorf("decrypt secret request %s: %w", id, err)
	}
	return &Revealed{Request: req, Value: string(value)}, nil
}

// View is what the public request page shows. Request is nil once the request expired.
type View struct {
	Request        *models.Request
	Expired        bool
	IsValueSet     bool
	BrandingConfig *models.Branding
}

// authorizeRespondent lets anyone open a request shared with anyone, and only members of the owning
// organization open an organization request. actor is nil for an anonymous caller.
func (s *Service) authorizeRespondent(ctx context.Context, actor *auth.Identity, req *models.Request) (bool, error) {
	orgOnly, err := req.RequiresOrgMember()
	if err != nil || !orgOnly {
		return false, err
	}
	if actor == nil {
		return false, models.ErrUnauthenticated()
	}
	return true, s.deps.OrgAccess.AssertMember(ctx, actor, *req.OrgID())
}

// Get returns the request for the respondent's page. actor is nil when the caller is anonymous or has no
// organization selected.
func (s *Service) Get(ctx context.Context, actor *auth.Identity, id string) (*View, error) {
	req, err := s.deps.Store.FindRequest(ctx, id)
	if err != nil {
		return nil, err
	}
	if req == nil {
		return nil, notFound(id)
	}
	if _, err := s.authorizeRespondent(ctx, actor, req); err != nil {
		return nil, err
	}
	view := &View{Request: req, IsValueSet: req.HasValue()}
	if req.Expired(s.deps.Now()) {
		view = &View{Expired: true}
	}
	if orgID := req.OrgID(); orgID != nil {
		if view.BrandingConfig, err = s.deps.Branding.Branding(ctx, *orgID); err != nil {
			return nil, err
		}
	}
	return view, nil
}

// BrandAsset returns a branding image of the organization that owns the request.
func (s *Service) BrandAsset(ctx context.Context, id string, assetType models.AssetType) (*models.Asset, error) {
	req, err := s.deps.Store.FindRequest(ctx, id)
	if err != nil {
		return nil, err
	}
	if req == nil || req.OrgID() == nil {
		return nil, errutil.NotFound("Secret request not found or has no organization")
	}
	asset, err := s.deps.Branding.BrandAsset(ctx, *req.OrgID(), assetType)
	if err != nil {
		return nil, err
	}
	if asset == nil {
		return nil, errutil.NotFound("No %s configured for this organization", assetType)
	}
	return asset, nil
}

// SetValue stores the respondent's value and mails the requester. actor is nil when anonymous.
func (s *Service) SetValue(ctx context.Context, actor *auth.Identity, id, value string) (*models.Request, error) {
	req, err := s.deps.Store.FindRequest(ctx, id)
	if err != nil {
		return nil, err
	}
	if req == nil {
		return nil, notFound(id)
	}
	orgOnly, err := s.authorizeRespondent(ctx, actor, req)
	if err != nil {
		return nil, err
	}
	var respondentUsername string
	if orgOnly {
		username, ok, err := s.deps.Users.Username(ctx, actor.ActorID)
		if err != nil {
			return nil, err
		}
		if !ok {
			return nil, errutil.NotFound("User with ID '%s' not found", actor.ActorID)
		}
		respondentUsername = username
	}
	if err := req.CheckValue(value, s.deps.Now()); err != nil {
		return nil, err
	}
	encrypted, err := s.deps.RootKey.Encrypt([]byte(value))
	if err != nil {
		return nil, fmt.Errorf("encrypt secret request %s: %w", id, err)
	}
	updated, err := s.deps.Store.SetValue(ctx, id, encrypted)
	if err != nil {
		return nil, err
	}
	if updated == nil {
		return nil, errutil.BadRequest("Secret request already has a value set")
	}
	if err := s.mailRequester(ctx, req, respondentUsername); err != nil {
		// The TS service stores the value and sends the mail in one transaction, so a failed mail
		// leaves the request open for another attempt.
		if clearErr := s.deps.Store.ClearValue(ctx, id, encrypted); clearErr != nil {
			s.logger.ErrorContext(ctx, "failed to clear secret request value after mail failure", slog.Any("error", clearErr))
		}
		return nil, err
	}
	return updated, nil
}

func (s *Service) mailRequester(ctx context.Context, req *models.Request, respondentUsername string) error {
	orgID := ""
	if req.OrgID() != nil {
		orgID = req.OrgID().String()
	}
	substitutions := map[string]any{
		"name":             req.Name(),
		"secretRequestUrl": s.deps.SiteURL + "/organizations/" + orgID + "/projects/secret-management/secret-sharing?selectedTab=request-secret",
	}
	if respondentUsername != "" {
		substitutions["respondentUsername"] = respondentUsername
	}
	_, err := s.deps.Mailer.SendMail(ctx, mail.Message{
		Template: mail.TemplateSecretRequestCompleted, SubjectLine: "Secret Request Completed",
		Recipients: []string{req.RequesterUsername()}, Substitutions: substitutions,
	})
	return err
}

func ownerOf(actor *auth.Identity) (models.Owner, bool) {
	switch actor.Actor {
	case auth.ActorTypeUser:
		return models.Owner{ID: actor.ActorID}, true
	case auth.ActorTypeIdentity:
		return models.Owner{IsIdentity: true, ID: actor.ActorID}, true
	default:
		return models.Owner{}, false
	}
}

// Deleted is a deleted row and the ID the response reports for it.
type Deleted struct {
	Request  *models.Request
	PublicID string
}

func (s *Service) Delete(ctx context.Context, actor *auth.Identity, id string) (*Deleted, error) {
	if err := s.deps.OrgAccess.AssertMember(ctx, actor, actor.OrgID); err != nil {
		return nil, err
	}
	req, err := s.deps.Store.FindAny(ctx, id)
	if err != nil {
		return nil, err
	}
	if req == nil {
		return nil, errutil.NotFound("Shared secret with ID '%s' not found", id)
	}
	owner, ok := ownerOf(actor)
	if !ok {
		return nil, errutil.Forbidden("User does not have permission to delete shared secret")
	}
	if err := req.CheckDelete(owner, actor.OrgID); err != nil {
		return nil, err
	}
	deleted, err := s.deps.Store.Delete(ctx, id)
	if err != nil {
		return nil, err
	}
	if deleted == nil {
		return nil, errutil.NotFound("Shared secret with ID '%s' not found", id)
	}
	publicID, err := deleted.PublicID()
	if err != nil {
		return nil, err
	}
	return &Deleted{Request: deleted, PublicID: publicID}, nil
}

// List returns the actor's requests in its organization, newest first, and their total count.
func (s *Service) List(ctx context.Context, actor *auth.Identity, offset, limit int) ([]*models.Request, int, error) {
	if err := s.deps.OrgAccess.AssertMember(ctx, actor, actor.OrgID); err != nil {
		return nil, 0, err
	}
	owner, _ := ownerOf(actor)
	orgID := actor.OrgID.String()
	requests, err := s.deps.Store.ListByOwner(ctx, orgID, owner, offset, limit)
	if err != nil {
		return nil, 0, err
	}
	count, err := s.deps.Store.CountByOwner(ctx, orgID, owner)
	if err != nil {
		return nil, 0, err
	}
	return requests, count, nil
}
