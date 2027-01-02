package server

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	license "github.com/infisical/api/internal/domain/platform/license/models"
	licenses "github.com/infisical/api/internal/domain/platform/license/service"
	telemetrymodels "github.com/infisical/api/internal/domain/platform/telemetry/models"
	telemetryservice "github.com/infisical/api/internal/domain/platform/telemetry/service"
	webhookhandler "github.com/infisical/api/internal/domain/secretsmanager/webhook/handler"
	webhookservice "github.com/infisical/api/internal/domain/secretsmanager/webhook/service"
	webhookstore "github.com/infisical/api/internal/domain/secretsmanager/webhook/store"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/services/kms"
	"github.com/infisical/gocasl"
)

const webhookServiceName = "secretsmanager/webhook"

func init() {
	var handler *webhookhandler.Handler
	RegisterDomain(Domain{
		Name: webhookServiceName,
		Build: func(ctx context.Context, w *Wiring) error {
			policy := URLEgressPolicy(w.Infra.Config, false)
			svc := webhookservice.New(ctx, w.Logger, &webhookservice.Deps{
				Store:      webhookstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Permission: webhookPermission{w.Services.Platform.Permission},
				Limits:     webhookLimits{w},
				Cipher:     projectDataKeyCipher{w.Services.Platform.KMS},
				Projects:   projectNames{w.Infra.DB},
				Sender:     webhookservice.HTTPSender{Client: policy.HTTPClient(webhookservice.DeliveryTimeout)},
				AuditLog:   webhookAuditLog{db: w.Infra.DB, audit: w.Services.Platform.AuditLog},
			})
			Provide(w, webhookServiceName, svc)
			handler = webhookhandler.New(svc, w.Services.Platform.AuditLog, webhookTelemetry{w})
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/webhooks", handler.Register)
		},
	})
}

type webhookPermission struct{ permission *permission.Service }

func (p webhookPermission) AssertWebhooks(ctx context.Context, actor *auth.Identity, projectID string, action webhookservice.Action) error {
	result, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeSecretManager,
	})
	if err != nil {
		return err
	}
	actions := map[webhookservice.Action]gocasl.ActionFor[project.WebhooksSubject]{
		webhookservice.ActionRead: project.WebhooksActionRead, webhookservice.ActionCreate: project.WebhooksActionCreate,
		webhookservice.ActionEdit: project.WebhooksActionEdit, webhookservice.ActionDelete: project.WebhooksActionDelete,
	}
	if !gocasl.Can(result.Permission.Ability, actions[action], project.WebhooksSubject{}) {
		return errutil.Forbidden("You are not allowed to %s on %s", action, project.SubWebhooks).WithName("PermissionDenied")
	}
	return nil
}

type webhookLimits struct{ w *Wiring }

func (l webhookLimits) GetResourceLimits(ctx context.Context, orgID string) license.ResourceLimits {
	return Resolve[*licenses.Service](l.w, licenseServiceName).GetResourceLimits(ctx, orgID)
}

// projectDataKeyCipher encrypts with the project's secret-manager data key (KmsDataKey.SecretManager).
type projectDataKeyCipher struct{ kms *kms.Service }

func (c projectDataKeyCipher) Encrypt(ctx context.Context, projectID string, plain []byte) ([]byte, error) {
	pair, err := c.kms.CreateCipherPairWithProjectDataKey(ctx, projectID)
	if err != nil {
		return nil, err
	}
	return pair.Encrypt(plain)
}

func (c projectDataKeyCipher) Decrypt(ctx context.Context, projectID string, cipherText []byte) ([]byte, error) {
	pair, err := c.kms.CreateCipherPairWithProjectDataKey(ctx, projectID)
	if err != nil {
		return nil, err
	}
	return pair.Decrypt(cipherText)
}

// projectNames reads the projects table directly.
// TODO(port): projects — use the project service once it exposes a lookup.
type projectNames struct{ db pg.DB }

func (p projectNames) ProjectName(ctx context.Context, projectID string) (string, error) {
	var name string
	err := p.db.Replica().QueryRow(ctx, `SELECT name FROM projects WHERE id = $1`, projectID).Scan(&name)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", errutil.NotFound("Project with ID '%s' not found", projectID)
	}
	if err != nil {
		return "", errutil.DatabaseErr("Failed to find project").WithErrf("projectNames(%s): %w", projectID, err)
	}
	return name, nil
}

type webhookTelemetry struct{ w *Wiring }

func (t webhookTelemetry) Record(ctx context.Context, actor *auth.Identity, event telemetrymodels.Event, properties map[string]any) {
	distinctID := telemetryservice.DistinctID(actor)
	if actor.Actor == auth.ActorTypeUser && actor.Username != "" {
		distinctID = actor.Username
	}
	Resolve[*telemetryservice.Service](t.w, telemetryServiceName).Record(ctx, telemetryservice.Event{
		Name: event, DistinctID: distinctID,
		OrganizationID: actor.OrgID.String(), OrganizationName: actor.OrgName, Properties: properties,
	})
}

type webhookAuditLog struct {
	db    pg.DB
	audit *audit.Service
}

// RecordWebhookTriggered records a platform-actor event in the organization that owns the project.
func (a webhookAuditLog) RecordWebhookTriggered(ctx context.Context, projectID string, metadata map[string]any) error {
	var orgID uuid.UUID
	err := a.db.Replica().QueryRow(ctx, `SELECT "orgId" FROM projects WHERE id = $1`, projectID).Scan(&orgID)
	if errors.Is(err, pgx.ErrNoRows) {
		return errutil.NotFound("Project with ID '%s' not found", projectID)
	}
	if err != nil {
		return errutil.DatabaseErr("Failed to find project").WithErrf("webhookAuditLog(%s): %w", projectID, err)
	}
	platform := audit.PlatformActor()
	return a.audit.RecordOrFail(ctx, &auth.Identity{OrgID: orgID}, &audit.RecordInput{
		ProjectID: projectID, Actor: &platform,
		Event: audit.Event{Type: audit.EventTypeWebhookTriggered, Metadata: metadata},
	})
}
