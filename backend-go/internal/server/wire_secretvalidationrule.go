package server

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	license "github.com/infisical/api/internal/domain/platform/license/models"
	licenses "github.com/infisical/api/internal/domain/platform/license/service"
	envstore "github.com/infisical/api/internal/domain/platform/projectenv/store"
	telemetrymodels "github.com/infisical/api/internal/domain/platform/telemetry/models"
	rulehandler "github.com/infisical/api/internal/domain/secretsmanager/secretvalidationrule/handler"
	ruleservice "github.com/infisical/api/internal/domain/secretsmanager/secretvalidationrule/service"
	rulestore "github.com/infisical/api/internal/domain/secretsmanager/secretvalidationrule/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/gocasl"
)

const secretValidationRuleServiceName = "secretValidationRule"

func init() {
	var handler *rulehandler.Handler
	RegisterDomain(Domain{
		Name: secretValidationRuleServiceName,
		Build: func(ctx context.Context, w *Wiring) error {
			conn := pgtx.PoolConn(w.Infra.DB)
			svc := ruleservice.New(ctx, w.Logger, &ruleservice.Deps{
				Rules:        rulestore.NewPostgres(conn),
				Permissions:  ruleProjectPermissions{w.Services.Platform.Permission},
				Environments: ruleEnvironments{envstore.NewPostgres(conn)},
				Projects:     ruleProjects{w.Infra.DB},
				Cipher:       projectDataKeyCipher{w.Services.Platform.KMS},
				Limits:       ruleLimits{w},
			})
			Provide(w, secretValidationRuleServiceName, svc)
			handler = rulehandler.New(svc, w.Services.Platform.AuditLog, ruleTelemetry{w})
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/secret-validation-rules", handler.Register)
		},
	})
}

type ruleProjectPermissions struct{ permission *permission.Service }

func (p ruleProjectPermissions) Resolve(ctx context.Context, actor *auth.Identity, projectID string) (ruleservice.Checker, error) {
	result, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeSecretManager,
	})
	if err != nil {
		return nil, err
	}
	return ruleChecker{ability: result.Permission.Ability}, nil
}

type ruleChecker struct{ ability *gocasl.Ability }

func (c ruleChecker) Assert(action ruleservice.Action) error {
	actions := map[ruleservice.Action]gocasl.ActionFor[project.SecretValidationRulesSubject]{
		ruleservice.ActionRead: project.SecretValidationRulesActionRead, ruleservice.ActionCreate: project.SecretValidationRulesActionCreate,
		ruleservice.ActionEdit: project.SecretValidationRulesActionEdit, ruleservice.ActionDelete: project.SecretValidationRulesActionDelete,
	}
	if !gocasl.Can(c.ability, actions[action], project.SecretValidationRulesSubject{}) {
		return errutil.Forbidden("You are not allowed to %s on %s", action, project.SubSecretValidationRules).WithName("PermissionDenied")
	}
	return nil
}

type ruleEnvironments struct{ store *envstore.Postgres }

func (e ruleEnvironments) FindIDBySlug(ctx context.Context, projectID, slug string) (*uuid.UUID, error) {
	env, err := e.store.FindBySlug(ctx, projectID, slug)
	if err != nil || env == nil {
		return nil, err
	}
	id := env.ID()
	return &id, nil
}

// ruleProjects reads the projects table directly.
// TODO(port): projects — use the project service once it exposes the blind index setting.
type ruleProjects struct{ db pg.DB }

func (p ruleProjects) BlindIndexEnabled(ctx context.Context, projectID string) (bool, error) {
	var enabled bool
	err := p.db.Replica().QueryRow(ctx, `SELECT "secretBlindIndexEnabled" FROM projects WHERE id = $1`, projectID).Scan(&enabled)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, errutil.NotFound("Project with ID '%s' not found", projectID)
	}
	if err != nil {
		return false, errutil.DatabaseErr("Failed to find project").WithErrf("ruleProjects.BlindIndexEnabled(%s): %w", projectID, err)
	}
	return enabled, nil
}

type ruleLimits struct{ w *Wiring }

func (l ruleLimits) limits(ctx context.Context, orgID string) license.ResourceLimits {
	return Resolve[*licenses.Service](l.w, licenseServiceName).GetResourceLimits(ctx, orgID)
}

func (l ruleLimits) RulesPerEnvironmentCapped(ctx context.Context, orgID string) bool {
	return l.limits(ctx, orgID).Max(license.ResourceSecretValidationRulesPerEnvironment) != nil
}

func (l ruleLimits) AssertRulesPerEnvironment(ctx context.Context, orgID string, used int, describe func(int) string) error {
	return l.limits(ctx, orgID).AssertWithin(license.ResourceSecretValidationRulesPerEnvironment, used, 1, describe)
}

type ruleTelemetry struct{ w *Wiring }

func (t ruleTelemetry) Record(ctx context.Context, actor *auth.Identity, event telemetrymodels.Event, properties map[string]any) {
	webhookTelemetry(t).Record(ctx, actor, event, properties)
}

