// Package service holds the project webhook business rules.
package service

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"time"

	"github.com/google/uuid"

	license "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/secretsmanager/webhook/models"
	"github.com/infisical/api/internal/domain/secretsmanager/webhook/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// Action is a project permission action on the Webhooks subject.
type Action string

const (
	ActionRead   Action = "read"
	ActionCreate Action = "create"
	ActionEdit   Action = "edit"
	ActionDelete Action = "delete"
)

// Permission is what this service needs from the permission engine.
type Permission interface {
	// AssertWebhooks returns a Forbidden error unless actor may perform action on the project's webhooks.
	AssertWebhooks(ctx context.Context, actor *auth.Identity, projectID string, action Action) error
}

// Limits reports the org's resource caps.
type Limits interface {
	GetResourceLimits(ctx context.Context, orgID string) license.ResourceLimits
}

// Cipher encrypts with the project's secret-manager data key.
type Cipher interface {
	Encrypt(ctx context.Context, projectID string, plain []byte) ([]byte, error)
	Decrypt(ctx context.Context, projectID string, cipherText []byte) ([]byte, error)
}

// Projects names a project for delivery bodies.
type Projects interface {
	ProjectName(ctx context.Context, projectID string) (string, error)
}

// Sender posts one delivery.
type Sender interface {
	Post(ctx context.Context, url string, body []byte, headers map[string]string) error
}

type Deps struct {
	Store      store.Store
	Permission Permission
	Limits     Limits
	Cipher     Cipher
	Projects   Projects
	Sender     Sender
	AuditLog   AuditLog
	Now        func() time.Time
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	return &Service{logger: logger.With(slog.String("service", "webhook")), deps: deps}
}

// WithURL is a webhook with its decrypted URL, for the reads that show it.
type WithURL struct {
	*models.Webhook
	URL string
}

func notFound(id string) error { return errutil.NotFound("Webhook with ID '%s' not found", id) }

func (s *Service) find(ctx context.Context, id string) (*models.Webhook, error) {
	parsed, err := uuid.Parse(id)
	if err != nil {
		return nil, notFound(id)
	}
	hook, err := s.deps.Store.FindByID(ctx, parsed)
	if err != nil {
		return nil, err
	}
	if hook == nil {
		return nil, notFound(id)
	}
	return hook, nil
}

type CreateInput struct {
	ProjectID   string
	Environment string
	URL         string
	SecretKey   string
	SecretPath  string
	Type        models.Type
	Events      []models.Event
}

func (s *Service) Create(ctx context.Context, actor *auth.Identity, in CreateInput) (*models.Webhook, error) {
	if err := s.deps.Permission.AssertWebhooks(ctx, actor, in.ProjectID, ActionCreate); err != nil {
		return nil, err
	}
	limits := s.deps.Limits.GetResourceLimits(ctx, actor.OrgID.String())
	if limits.Max(license.ResourceWebhooksPerProject) != nil {
		used, err := s.deps.Store.CountByProject(ctx, in.ProjectID)
		if err != nil {
			return nil, err
		}
		err = limits.AssertWithin(license.ResourceWebhooksPerProject, used, 1, func(limitMax int) string {
			return fmt.Sprintf("Project already has the maximum of %d webhooks. Delete webhooks you no longer use before creating another.", limitMax)
		})
		if err != nil {
			return nil, err
		}
	}
	env, err := s.deps.Store.FindEnvironment(ctx, in.ProjectID, in.Environment)
	if err != nil {
		return nil, err
	}
	if env == nil {
		return nil, errutil.NotFound("Environment with slug '%s' in project with ID '%s' not found", in.Environment, in.ProjectID)
	}
	encryptedURL, err := s.deps.Cipher.Encrypt(ctx, in.ProjectID, []byte(in.URL))
	if err != nil {
		return nil, err
	}
	var encryptedKey []byte
	if in.SecretKey != "" {
		if encryptedKey, err = s.deps.Cipher.Encrypt(ctx, in.ProjectID, []byte(in.SecretKey)); err != nil {
			return nil, err
		}
	}
	return s.deps.Store.Create(ctx, models.New(models.NewInput{
		ProjectID: in.ProjectID, Environment: *env, SecretPath: in.SecretPath, Type: in.Type,
		EncryptedURL: encryptedURL, EncryptedPassKey: encryptedKey, Events: in.Events,
	}))
}

// UpdateInput changes only the fields that are set.
type UpdateInput struct {
	IsDisabled *bool
	Events     *[]models.Event
}

func (s *Service) Update(ctx context.Context, actor *auth.Identity, id string, in UpdateInput) (*models.Webhook, error) {
	hook, err := s.find(ctx, id)
	if err != nil {
		return nil, err
	}
	if err := s.deps.Permission.AssertWebhooks(ctx, actor, hook.ProjectID(), ActionEdit); err != nil {
		return nil, err
	}
	if in.IsDisabled != nil {
		hook.SetDisabled(*in.IsDisabled)
	}
	if in.Events != nil {
		hook.FilterEvents(*in.Events)
	}
	return s.saved(ctx, hook)
}

func (s *Service) saved(ctx context.Context, hook *models.Webhook) (*models.Webhook, error) {
	saved, err := s.deps.Store.Save(ctx, hook)
	if err != nil {
		return nil, err
	}
	if saved == nil {
		return nil, notFound(hook.ID().String())
	}
	return saved, nil
}

func (s *Service) Delete(ctx context.Context, actor *auth.Identity, id string) (*models.Webhook, error) {
	hook, err := s.find(ctx, id)
	if err != nil {
		return nil, err
	}
	if err := s.deps.Permission.AssertWebhooks(ctx, actor, hook.ProjectID(), ActionDelete); err != nil {
		return nil, err
	}
	deleted, err := s.deps.Store.Delete(ctx, hook.ID())
	if err != nil {
		return nil, err
	}
	if deleted == nil {
		return nil, notFound(id)
	}
	return deleted, nil
}

// Test sends a test event and records its outcome on the webhook. A failed delivery is not an error
// of the call: the outcome is read from the returned webhook.
func (s *Service) Test(ctx context.Context, actor *auth.Identity, id string) (*models.Webhook, error) {
	hook, err := s.find(ctx, id)
	if err != nil {
		return nil, err
	}
	if err := s.deps.Permission.AssertWebhooks(ctx, actor, hook.ProjectID(), ActionRead); err != nil {
		return nil, err
	}
	projectName, err := s.deps.Projects.ProjectName(ctx, hook.ProjectID())
	if err != nil {
		return nil, err
	}
	env := hook.Environment()
	body := hook.TestEventBody(models.TestEventFields{
		ProjectID: hook.ProjectID(), ProjectName: projectName, Environment: env.Slug,
		EnvironmentName: env.Name, SecretPath: hook.SecretPath(),
	})
	deliveryErr := s.deliver(ctx, hook, body)
	if deliveryErr != nil {
		s.logger.WarnContext(ctx, "Webhook test delivery failed", slog.String("webhookId", hook.ID().String()),
			slog.String("projectId", hook.ProjectID()), slog.String("environment", env.Slug), slog.Any("err", deliveryErr))
	}
	hook.RecordDelivery(deliveryErr)
	return s.saved(ctx, hook)
}

// deliver decrypts the webhook's URL and key, then posts the signed body. Decryption failures are
// delivery failures, as in the TS backend where they throw inside the same try.
func (s *Service) deliver(ctx context.Context, hook *models.Webhook, body any) error {
	rec := hook.Record()
	url, err := s.deps.Cipher.Decrypt(ctx, rec.ProjectID, rec.EncryptedURL)
	if err != nil {
		return err
	}
	var secretKey []byte
	if len(rec.EncryptedPassKey) > 0 {
		if secretKey, err = s.deps.Cipher.Decrypt(ctx, rec.ProjectID, rec.EncryptedPassKey); err != nil {
			return err
		}
	}
	payload, headers, err := signedPayload(body, string(secretKey), s.deps.Now())
	if err != nil {
		return err
	}
	deliveryCtx, cancel := context.WithTimeout(ctx, DeliveryTimeout)
	defer cancel()
	return s.deps.Sender.Post(deliveryCtx, string(url), payload, headers)
}

// Get hides a webhook the actor may not read behind the same 404 as a missing one, so the endpoint
// cannot be used to enumerate webhook IDs.
func (s *Service) Get(ctx context.Context, actor *auth.Identity, id string) (*WithURL, error) {
	hook, err := s.find(ctx, id)
	if err != nil {
		return nil, err
	}
	if err := s.deps.Permission.AssertWebhooks(ctx, actor, hook.ProjectID(), ActionRead); err != nil {
		var apiErr *errutil.Error
		if errors.As(err, &apiErr) && apiErr.Status == http.StatusForbidden {
			return nil, notFound(id)
		}
		return nil, err
	}
	url, err := s.deps.Cipher.Decrypt(ctx, hook.ProjectID(), hook.Record().EncryptedURL)
	if err != nil {
		return nil, err
	}
	return &WithURL{Webhook: hook, URL: string(url)}, nil
}

type ListInput struct {
	ProjectID   string
	Environment string
	SecretPath  string
}

func (s *Service) List(ctx context.Context, actor *auth.Identity, in ListInput) ([]WithURL, error) {
	if err := s.deps.Permission.AssertWebhooks(ctx, actor, in.ProjectID, ActionRead); err != nil {
		return nil, err
	}
	hooks, err := s.deps.Store.List(ctx, in.ProjectID, in.Environment, in.SecretPath)
	if err != nil {
		return nil, err
	}
	out := make([]WithURL, len(hooks))
	for i, hook := range hooks {
		url, err := s.deps.Cipher.Decrypt(ctx, in.ProjectID, hook.Record().EncryptedURL)
		if err != nil {
			return nil, err
		}
		out[i] = WithURL{Webhook: hook, URL: string(url)}
	}
	return out, nil
}
