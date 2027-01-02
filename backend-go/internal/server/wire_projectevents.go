package server

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/projectevents/handler"
	"github.com/infisical/api/internal/domain/platform/projectevents/models"
	projecteventsservice "github.com/infisical/api/internal/domain/platform/projectevents/service"
	"github.com/infisical/api/internal/ee/services/license"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/eventbus"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/services/secretmanager/environment"
	"github.com/infisical/gocasl"
)

// ProvidedProjectEvents is the *projecteventsservice.Service; domains that
// change secrets call its Publish.
const ProvidedProjectEvents = "platform/project-events"

// newProjectEvents builds the project-events stream on the queue-cron domain's
// event bus. It is called from that domain's Build because the bus is made there.
func newProjectEvents(ctx context.Context, w *Wiring, bus *eventbus.Bus) *projecteventsservice.Service {
	svc := projecteventsservice.New(ctx, w.Logger, &projecteventsservice.Deps{
		Permissions:  projectEventPermissions{w.Services.Platform.Permission},
		Plans:        projectEventPlans{w.Infra.License},
		Environments: projectEventEnvironments{w.Services.SecretManager.Environment},
		Slots:        projecteventsservice.NewKeyStoreSlots(w.Infra.KeyStore),
		Bus:          bus,
	})
	Provide(w, ProvidedProjectEvents, svc)
	return svc
}

// projectEventStreams adapts the service's concrete stream to the handler's interface.
type projectEventStreams struct{ service *projecteventsservice.Service }

func (s projectEventStreams) Subscribe(ctx context.Context, actor *auth.Identity, projectID string, register []models.Registration) (handler.Stream, error) {
	stream, err := s.service.Subscribe(ctx, actor, projectID, register)
	if err != nil {
		return nil, err
	}
	return stream, nil
}

type projectEventPermissions struct{ permission *permission.Service }

// TODO(port): secrets — the TS service also applies folder grants (getProjectPermissionWithFolderGrants).
func (p projectEventPermissions) ProjectPermission(ctx context.Context, actor *auth.Identity, projectID string) (projecteventsservice.Permission, error) {
	result, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeAny,
	})
	if err != nil {
		return nil, err
	}
	return projectEventAbility{result.Permission.Ability}, nil
}

type projectEventAbility struct{ ability *gocasl.Ability }

func (a projectEventAbility) CanSubscribe(event models.Event, environmentSlug, secretPath string) bool {
	subject := project.SecretEventSubject{Environment: environmentSlug, SecretPath: secretPath}
	switch event {
	case models.SecretCreate:
		return gocasl.Can(a.ability, project.SecretEventActionSubscribeCreation, subject)
	case models.SecretUpdate:
		return gocasl.Can(a.ability, project.SecretEventActionSubscribeUpdate, subject)
	case models.SecretDelete:
		return gocasl.Can(a.ability, project.SecretEventActionSubscribeDelete, subject)
	case models.SecretImportMutation:
		return gocasl.Can(a.ability, project.SecretEventActionSubscribeImportMutation, subject)
	default:
		return false
	}
}

type projectEventPlans struct{ license *license.Service }

func (p projectEventPlans) HasEventSubscriptions(ctx context.Context, orgID string) (bool, error) {
	plan, err := p.license.GetPlan(ctx, orgID)
	if err != nil {
		return false, err
	}
	return plan.EventSubscriptions, nil
}

// TODO(port): projects — read environments through the project-env domain once it is ported.
type projectEventEnvironments struct{ environments *environment.Service }

func (e projectEventEnvironments) ProjectEnvironmentSlugs(ctx context.Context, projectID string) ([]string, error) {
	environments, err := e.environments.GetAllByProjectID(ctx, projectID)
	if err != nil {
		return nil, err
	}
	slugs := make([]string, 0, len(environments))
	for _, env := range environments {
		slugs = append(slugs, env.Slug)
	}
	return slugs, nil
}
