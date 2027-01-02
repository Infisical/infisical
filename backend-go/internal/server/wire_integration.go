package server

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	integrationhandler "github.com/infisical/api/internal/domain/secretsmanager/integration/handler"
	integrationmodels "github.com/infisical/api/internal/domain/secretsmanager/integration/models"
	integrationservice "github.com/infisical/api/internal/domain/secretsmanager/integration/service"
	integrationstore "github.com/infisical/api/internal/domain/secretsmanager/integration/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/queue"
	"github.com/infisical/api/internal/services/kms"
)

func init() {
	var handler *integrationhandler.Handler
	RegisterDomain(Domain{
		Name: "secretsmanager/integration",
		Build: func(ctx context.Context, w *Wiring) error {
			svc := integrationservice.New(ctx, w.Logger, &integrationservice.Deps{
				Store:       integrationstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Permission:  integrationPermission{w: w, db: w.Infra.DB},
				Folders:     integrationFolders{w.Infra.DB},
				Sync:        integrationSyncQueue{w.Infra.Queue},
				Credentials: integrationCredentials{db: w.Infra.DB, kms: w.Services.Platform.KMS},
			})
			handler = integrationhandler.New(svc, w.Services.Platform.AuditLog)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/integration", handler.Register)
		},
	})
}

// TODO(port): secrets-crud — the project permission service does not evaluate folder grants, so
// an actor holding one is refused rather than judged on the wrong rules.
type integrationPermission struct {
	w  *Wiring
	db pg.DB
}

func (p integrationPermission) SecretsAbility(ctx context.Context, actor *auth.Identity, projectID string) (integrationservice.Ability, error) {
	rules, err := p.secretsRules(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	return integrationAbility{rules}, nil
}

// secretsRules is secretsPermissionService.getSecretsPermission: the actor's Secret Manager
// permission in the project.
func (p integrationPermission) secretsRules(ctx context.Context, actor *auth.Identity, projectID string) (*casl.Ability, error) {
	result, err := p.w.Services.Platform.Permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ProjectID: projectID, ActionProjectType: permission.ActionProjectTypeSecretManager,
	})
	if err != nil {
		var denied *errutil.Error
		if errors.As(err, &denied) && strings.HasPrefix(denied.Message, "You are not a member of this project") {
			return nil, denied.WithName("ProjectMembershipNotFound")
		}
		return nil, err
	}
	builtInAdmin := false
	for _, membership := range result.Memberships {
		for _, role := range membership.Roles {
			builtInAdmin = builtInAdmin || role.Role == "admin"
		}
	}
	if !builtInAdmin {
		var hasFolderGrants bool
		err := p.db.Replica().QueryRow(ctx, `
			SELECT EXISTS(SELECT 1 FROM additional_privileges WHERE "projectId"=@project
			AND "folderId" IS NOT NULL AND
			(("actorUserId"=@actor AND @isUser) OR ("actorIdentityId"=@actor AND NOT @isUser)))`,
			pgx.NamedArgs{"project": projectID, "actor": actor.ActorID, "isUser": actor.Actor == auth.ActorTypeUser}).Scan(&hasFolderGrants)
		if err != nil {
			return nil, errutil.DatabaseErr("Failed to check secret folder grants").WithErr(err)
		}
		if hasFolderGrants {
			return nil, errutil.NotImplemented("Integration permissions with folder grants require Secrets")
		}
	}
	return result.Permission.Rules, nil
}

type integrationAbility struct{ rules *casl.Ability }

func (a integrationAbility) AssertIntegrations(action integrationservice.Action) error {
	return a.rules.Assert(string(action), project.SubIntegrations, nil)
}

func (a integrationAbility) AssertSecretReadValue(environment, secretPath string) error {
	fields := map[string]any{"environment": environment, "secretPath": secretPath}
	if a.rules.Can(project.SecretActionReadValue.Name(), project.SubSecrets, fields) ||
		a.rules.Can(project.SecretActionDescribeAndReadValue.Name(), project.SubSecrets, fields) {
		return nil
	}
	return a.rules.Assert(project.SecretActionReadValue.Name(), project.SubSecrets, fields)
}

// TODO(port): secret-folders-imports — use the folder service once it is on the new layout.
type integrationFolders struct{ db pg.DB }

func (f integrationFolders) FindBySecretPath(ctx context.Context, projectID, environment, secretPath string) (*integrationservice.Folder, error) {
	var env integrationmodels.Environment
	var folderID string
	err := f.db.Replica().QueryRow(ctx, `
		SELECT f.id::text, e.id::text, e.slug, e.name FROM secret_folders f
		JOIN project_environments e ON e.id = f."envId"
		WHERE e."projectId" = @projectId AND e.slug = @environment AND e."deleteAfter" IS NULL
		  AND f."parentId" IS NULL AND f."isReserved" = false`,
		pgx.NamedArgs{"projectId": projectID, "environment": environment}).Scan(&folderID, &env.ID, &env.Slug, &env.Name)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find folder").WithErrf("integrationFolders.FindBySecretPath: %w", err)
	}
	for _, segment := range strings.Split(strings.Trim(secretPath, "/"), "/") {
		if segment == "" {
			continue
		}
		err := f.db.Replica().QueryRow(ctx,
			`SELECT id::text FROM secret_folders WHERE "parentId" = @parentId AND name = @name AND "isReserved" = false`,
			pgx.NamedArgs{"parentId": folderID, "name": segment}).Scan(&folderID)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil
		}
		if err != nil {
			return nil, errutil.DatabaseErr("Failed to find folder").WithErrf("integrationFolders.FindBySecretPath: %w", err)
		}
	}
	return &integrationservice.Folder{Environment: env}, nil
}

type integrationSyncJob struct {
	ProjectID   string `json:"projectId"`
	Environment string `json:"environment"`
	SecretPath  string `json:"secretPath"`
	IsManual    bool   `json:"isManual,omitempty"`
	ActorID     string `json:"actorId,omitempty"`
}

type integrationSyncQueue struct{ q queue.Producer }

func (s integrationSyncQueue) EnqueueIntegrationSync(ctx context.Context, req integrationservice.SyncRequest) error {
	return s.q.Enqueue(ctx, queue.QueueIntegrationSync, queue.JobIntegrationSync,
		integrationSyncJob{ProjectID: req.ProjectID, Environment: req.Environment, SecretPath: req.SecretPath, IsManual: req.IsManual, ActorID: req.ActorID},
		queue.JobOptions{JobID: uuid.NewString(), Attempts: 5, Delay: time.Second,
			Backoff: &queue.Backoff{Type: queue.BackoffExponential, Delay: 3 * time.Second}})
}

type integrationCredentials struct {
	db  pg.DB
	kms *kms.Service
}

func (c integrationCredentials) AWSAssumeRoleARN(ctx context.Context, projectID, integrationAuthID string) (string, error) {
	var encrypted []byte
	err := c.db.Replica().QueryRow(ctx, `SELECT "encryptedAwsAssumeIamRoleArn" FROM integration_auths WHERE id::text = @id`,
		pgx.NamedArgs{"id": integrationAuthID}).Scan(&encrypted)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && len(encrypted) == 0) {
		return "", nil
	}
	if err != nil {
		return "", errutil.DatabaseErr("Failed to find integration auth").WithErrf("integrationCredentials.AWSAssumeRoleARN: %w", err)
	}
	cipher, err := c.kms.CreateCipherPairWithProjectDataKey(ctx, projectID)
	if err != nil {
		return "", err
	}
	arn, err := cipher.Decrypt(encrypted)
	if err != nil {
		return "", err
	}
	return string(arn), nil
}
