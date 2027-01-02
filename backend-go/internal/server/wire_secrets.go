package server

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/infisical/gocasl"
	"github.com/jackc/pgx/v5"

	secretshandler "github.com/infisical/api/internal/domain/secretsmanager/secrets/handler"
	secretsservice "github.com/infisical/api/internal/domain/secretsmanager/secrets/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/pg"
)

func init() {
	var handler *secretshandler.Handler
	RegisterDomain(Domain{
		Name: "secretsmanager/secrets",
		Build: func(ctx context.Context, w *Wiring) error {
			svc := secretsservice.NewService(ctx, w.Logger, &secretsservice.Deps{
				DB:         w.Infra.DB,
				Permission: secretPermission{w.Services.Platform.Permission},
				// TODO(port): secret-folders-imports
				SecretFolderService: w.Services.SecretManager.SecretFolder,
				SecretImportService: w.Services.SecretManager.SecretImport,
				KMSService:          w.Services.Platform.KMS,
				Writes:              secretWriteDeps(w),
			})
			Provide(w, "secretsmanager/secrets", svc)
			handler = secretshandler.New(svc, secretProjects{db: w.Infra.DB}, secretsRecorder{w}, w.Infra.Config.MaxSecretsPerBatchRequest)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v4/secrets", handler.RegisterV4)
			w.Router.Route("/api/v3/secrets", handler.RegisterV3)
		},
	})
}

type secretPermission struct{ permission *permission.Service }

func (p secretPermission) SecretAbility(ctx context.Context, actor *auth.Identity, projectID string) (*gocasl.Ability, error) {
	result, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeSecretManager,
	})
	if err != nil {
		return nil, err
	}
	return result.Permission.Ability, nil
}

// secretProjects mirrors projectService.extractProjectIdFromSlug for the deprecated v3 routes.
// TODO(port): projects
type secretProjects struct{ db pg.DB }

func (p secretProjects) ResolveProjectID(ctx context.Context, orgID uuid.UUID, workspaceID, workspaceSlug *string) (string, error) {
	if workspaceID != nil && *workspaceID != "" {
		return *workspaceID, nil
	}
	if workspaceSlug == nil || *workspaceSlug == "" {
		return "", errutil.BadRequest("You must provide projectSlug or workspaceId")
	}
	var id string
	err := p.db.Replica().QueryRow(ctx, `SELECT id FROM projects WHERE "orgId" = $1 AND slug = $2`, orgID, *workspaceSlug).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", errutil.NotFound("No project found with slug %s", *workspaceSlug)
	}
	if err != nil {
		return "", errutil.DatabaseErr("Failed to find project").WithErrf("secretProjects.ResolveProjectID: %w", err)
	}
	return id, nil
}

type secretsRecorder struct{ w *Wiring }

func (r secretsRecorder) Audit(ctx context.Context, actor *auth.Identity, projectID string, kind audit.EventType, metadata map[string]any) {
	r.w.Services.Platform.AuditLog.Record(ctx, actor, &audit.RecordInput{ProjectID: projectID, Event: audit.Event{Type: kind, Metadata: metadata}})
}
