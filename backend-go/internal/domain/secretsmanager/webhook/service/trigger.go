package service

import (
	"context"
	"log/slog"

	"golang.org/x/sync/errgroup"

	"github.com/infisical/api/internal/domain/secretsmanager/webhook/models"
	"github.com/infisical/api/internal/platform/errutil"
)

// AuditLog records the webhook-triggered events Infisical itself causes.
type AuditLog interface {
	RecordWebhookTriggered(ctx context.Context, projectID string, metadata map[string]any) error
}

const maxParallelDeliveries = 10

// Trigger delivers a notification to every enabled webhook of the project's environment subscribed to
// its event and path, stores each webhook's outcome and records one webhook-triggered audit event per
// delivery. A failed delivery is not an error of Trigger.
func (s *Service) Trigger(ctx context.Context, n models.Notification) error {
	scope := n.Where()
	secretPath := ""
	if scope.SecretPath != nil {
		secretPath = *scope.SecretPath
	}
	hooks, err := s.deps.Store.List(ctx, scope.ProjectID, scope.Environment, "")
	if err != nil {
		return err
	}
	var targets []*models.Webhook
	for _, hook := range hooks {
		if hook.Wants(n.Event(), secretPath) {
			targets = append(targets, hook)
		}
	}
	if len(targets) == 0 {
		return nil
	}
	logAttrs := []any{slog.String("projectId", scope.ProjectID), slog.String("environment", scope.Environment), slog.String("secretPath", secretPath)}
	s.logger.InfoContext(ctx, "Secret webhook job started", logAttrs...)
	if scope.ProjectName == "" {
		name, err := s.deps.Projects.ProjectName(ctx, scope.ProjectID)
		if err != nil {
			return err
		}
		n = n.WithProjectName(name)
	}

	failures := make([]error, len(targets))
	group := errgroup.Group{}
	group.SetLimit(maxParallelDeliveries)
	for i, hook := range targets {
		group.Go(func() error {
			failures[i] = s.deliver(ctx, hook, n.Body(hook.Type()))
			return nil
		})
	}
	_ = group.Wait()

	env, err := s.deps.Store.FindEnvironment(ctx, scope.ProjectID, scope.Environment)
	if err != nil {
		return err
	}
	if env == nil {
		return errutil.NotFound("Environment with slug '%s' in project with ID '%s' not found", scope.Environment, scope.ProjectID)
	}
	for i, hook := range targets {
		if failures[i] != nil {
			s.logger.WarnContext(ctx, "Webhook delivery failed", append(logAttrs, slog.String("webhookId", hook.ID().String()), slog.Any("err", failures[i]))...)
		}
		hook.RecordDelivery(failures[i])
		if _, err := s.deps.Store.Save(ctx, hook); err != nil {
			return err
		}
	}
	for i, hook := range targets {
		status := models.StatusSuccess
		if failures[i] != nil {
			status = models.StatusFailed
		}
		metadata := map[string]any{
			"webhookId": hook.ID().String(), "type": string(n.Event()),
			"payload": n.AuditPayload(hook.Type()), "status": string(status),
		}
		if err := s.deps.AuditLog.RecordWebhookTriggered(ctx, scope.ProjectID, metadata); err != nil {
			return err
		}
	}
	s.logger.InfoContext(ctx, "Secret webhook job ended", logAttrs...)
	return nil
}
