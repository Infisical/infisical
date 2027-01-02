// Package service holds the PKI alert (v2) use cases: reading, listing and deleting alerts, matching
// certificates against their filters, and testing a webhook channel.
package service

import (
	"context"
	"errors"
	"log/slog"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkialert/models"
	"github.com/infisical/api/internal/domain/certificates/pkialert/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type Action string

const (
	ActionRead   Action = "read"
	ActionCreate Action = "create"
	ActionEdit   Action = "edit"
	ActionDelete Action = "delete"
)

// Permission checks the PkiAlerts subject: on the Certificate Manager project, or on the application for
// an application-scoped alert.
type Permission interface {
	AssertProject(ctx context.Context, actor *auth.Identity, projectID string, action Action) error
	AssertApplication(ctx context.Context, actor *auth.Identity, projectID string, applicationID uuid.UUID, action Action) error
}

// ChannelVault opens channel configurations sealed with the project's data key.
type ChannelVault interface {
	Open(ctx context.Context, projectID string, sealed []byte) ([]byte, error)
}

// Projects reads what the alert needs from other domains. Absent rows return nil.
type Projects interface {
	OrgID(ctx context.Context, projectID string) (*uuid.UUID, error)
	ApplicationName(ctx context.Context, applicationID uuid.UUID) (*string, error)
}

// Webhooks delivers a test event to a webhook channel.
type Webhooks interface {
	Send(ctx context.Context, delivery WebhookDelivery) error
}

type Deps struct {
	Store      store.Store
	Permission Permission
	Vault      ChannelVault
	Projects   Projects
	Webhooks   Webhooks
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger.With(slog.String("service", "pki-alert")), deps: deps}
}

// ErrLegacyWritesBlocked is returned by every create and update: these alerts are read-only now.
var ErrLegacyWritesBlocked = errutil.BadRequest("Legacy PKI alerts can no longer be created or edited. Use the alerts API (/api/v1/alerts) or the Alerting section of an application instead. Existing legacy alerts can still be viewed and deleted.")

// View is an alert with its channel configurations opened.
type View struct {
	Alert    *models.Alert
	Channels []ChannelView
}

type ChannelView struct {
	Channel models.Channel
	// Config is the decrypted JSON configuration; nil when the row has none.
	Config []byte
}

func notFound(id uuid.UUID) error { return errutil.NotFound("Alert with ID '%s' not found", id) }

func (s *Service) assert(ctx context.Context, actor *auth.Identity, projectID string, applicationID *uuid.UUID, action Action) error {
	if applicationID != nil {
		return s.deps.Permission.AssertApplication(ctx, actor, projectID, *applicationID, action)
	}
	return s.deps.Permission.AssertProject(ctx, actor, projectID, action)
}

// load finds the alert, checks it belongs to the application the caller scoped the request to, then
// checks action on it.
func (s *Service) load(ctx context.Context, actor *auth.Identity, id uuid.UUID, scope *uuid.UUID, action Action) (*models.Alert, error) {
	alert, err := s.deps.Store.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if alert == nil {
		return nil, notFound(id)
	}
	if scope != nil && !alert.BelongsTo(*scope) {
		return nil, errutil.NotFound("Alert with ID '%s' is not scoped to application '%s'.", id, *scope)
	}
	if err := s.assert(ctx, actor, alert.ProjectID(), alert.ApplicationID(), action); err != nil {
		return nil, err
	}
	return alert, nil
}

func (s *Service) view(ctx context.Context, alert *models.Alert) (*View, error) {
	v := &View{Alert: alert, Channels: make([]ChannelView, 0, len(alert.Channels()))}
	for _, ch := range alert.Channels() {
		cfg := ch.PlainConfig
		if len(ch.SealedConfig) > 0 {
			opened, err := s.deps.Vault.Open(ctx, alert.ProjectID(), ch.SealedConfig)
			if err != nil {
				return nil, errutil.InternalServer("Failed to decrypt alert channel configuration").WithErrf("pkialert.view(alert=%s): %w", alert.ID(), err)
			}
			cfg = opened
		}
		v.Channels = append(v.Channels, ChannelView{Channel: ch, Config: cfg})
	}
	return v, nil
}

func (s *Service) Get(ctx context.Context, actor *auth.Identity, id uuid.UUID, scope *uuid.UUID) (*View, error) {
	alert, err := s.load(ctx, actor, id, scope, ActionRead)
	if err != nil {
		return nil, err
	}
	return s.view(ctx, alert)
}

type ListInput struct {
	ProjectID     string
	ApplicationID *uuid.UUID
	Search        *string
	EventType     *models.EventType
	Enabled       *bool
	Limit         int
	Offset        int
}

func (s *Service) List(ctx context.Context, actor *auth.Identity, in ListInput) ([]*View, int, error) {
	if err := s.assert(ctx, actor, in.ProjectID, in.ApplicationID, ActionRead); err != nil {
		return nil, 0, err
	}
	alerts, total, err := s.deps.Store.List(ctx, store.ListFilter{
		ProjectID: in.ProjectID, ApplicationID: in.ApplicationID, Search: in.Search, EventType: in.EventType,
		Enabled: in.Enabled, Limit: in.Limit, Offset: in.Offset,
	})
	if err != nil {
		return nil, 0, err
	}
	views := make([]*View, 0, len(alerts))
	for _, a := range alerts {
		v, err := s.view(ctx, a)
		if err != nil {
			return nil, 0, err
		}
		views = append(views, v)
	}
	return views, total, nil
}

func (s *Service) Delete(ctx context.Context, actor *auth.Identity, id uuid.UUID, scope *uuid.UUID) (*View, error) {
	alert, err := s.load(ctx, actor, id, scope, ActionDelete)
	if err != nil {
		return nil, err
	}
	v, err := s.view(ctx, alert)
	if err != nil {
		return nil, err
	}
	if err := s.deps.Store.Delete(ctx, id); err != nil {
		return nil, err
	}
	return v, nil
}

// ListCertificates lists the certificates the alert currently matches.
func (s *Service) ListCertificates(ctx context.Context, actor *auth.Identity, id uuid.UUID, limit, offset int) ([]models.MatchedCertificate, int, error) {
	alert, err := s.load(ctx, actor, id, nil, ActionRead)
	if err != nil {
		return nil, 0, err
	}
	q := models.MatchQuery{
		ProjectID: alert.ProjectID(), Filters: alert.Filters(), ApplicationID: alert.ApplicationID(),
		LiveOnly: true, Limit: limit, Offset: offset,
	}
	if alert.ExcludesAlertedCertificates() {
		alertID := alert.ID()
		q.ExcludeAlertedBy = &alertID
	}
	return s.deps.Store.MatchCertificates(ctx, q)
}

type PreviewInput struct {
	ProjectID   string
	Filters     []models.FilterRule
	AlertBefore *string
	Limit       int
	Offset      int
}

// Preview lists the certificates a prospective alert would match.
func (s *Service) Preview(ctx context.Context, actor *auth.Identity, in PreviewInput) ([]models.MatchedCertificate, int, error) {
	if err := s.deps.Permission.AssertProject(ctx, actor, in.ProjectID, ActionRead); err != nil {
		return nil, 0, err
	}
	q := models.MatchQuery{ProjectID: in.ProjectID, Filters: in.Filters, LiveOnly: true, Limit: in.Limit, Offset: in.Offset}
	if in.AlertBefore != nil && *in.AlertBefore != "" {
		interval, err := models.PostgresInterval(*in.AlertBefore)
		if err != nil {
			return nil, 0, errutil.BadRequest("Invalid alertBefore format. Use format like '30d', '1w', '3m', '1y'")
		}
		q.Interval = &interval
	}
	return s.deps.Store.MatchCertificates(ctx, q)
}

type TestWebhookInput struct {
	ProjectID     string
	ApplicationID *uuid.UUID
	URL           string
	SigningSecret *string
}

// TestWebhook sends a sample event to a webhook. A delivery failure is reported in the error string, not
// as an error: the caller is testing the destination.
func (s *Service) TestWebhook(ctx context.Context, actor *auth.Identity, in TestWebhookInput) (*string, error) {
	if err := s.assert(ctx, actor, in.ProjectID, in.ApplicationID, ActionEdit); err != nil {
		return nil, err
	}
	orgID, err := s.deps.Projects.OrgID(ctx, in.ProjectID)
	if err != nil {
		return nil, err
	}
	if orgID == nil {
		return nil, errutil.NotFound("Project '%s' not found", in.ProjectID)
	}
	var appName *string
	if in.ApplicationID != nil {
		if appName, err = s.deps.Projects.ApplicationName(ctx, *in.ApplicationID); err != nil {
			return nil, err
		}
	}
	delivery := testDelivery(in, *orgID, appName)
	if err := s.deps.Webhooks.Send(ctx, delivery); err != nil {
		var failed *DeliveryError
		if !errors.As(err, &failed) {
			s.logger.ErrorContext(ctx, "failed to test webhook config", slog.String("projectId", in.ProjectID), slog.Any("error", err))
		}
		msg := err.Error()
		return &msg, nil
	}
	return nil, nil
}
