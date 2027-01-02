package server

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/gocasl"

	assumehandler "github.com/infisical/api/internal/domain/platform/assumeprivilege/handler"
	assumeservice "github.com/infisical/api/internal/domain/platform/assumeprivilege/service"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg"
)

func init() {
	var handler *assumehandler.Handler
	RegisterDomain(Domain{
		Name: "platform/assumeprivilege",
		Build: func(ctx context.Context, w *Wiring) error {
			svc := assumeservice.New(ctx, w.Logger, &assumeservice.Deps{
				AuthSecret: w.Infra.Config.AuthSecret,
				Permission: assumePermission{w.Services.Platform.Permission},
				Actors:     assumeActors{w.Infra.DB},
			})
			Provide(w, "platform/assumeprivilege", svc)
			w.Services.Platform.ApiAuthenticator.SetAssumePrivilegeVerifier(svc)
			handler = assumehandler.New(svc, w.Services.Platform.AuditLog, w.Infra.Config.HTTPSEnabled)
			return nil
		},
		Mount: func(w *Wiring) { w.Router.Route("/api/v1/projects", handler.Register) },
	})
}

type assumePermission struct{ permission *permission.Service }

func (p assumePermission) ProjectAbility(ctx context.Context, actor assumeservice.ProjectActor, projectID string) (assumeservice.Ability, error) {
	result, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Type, ActorID: actor.ID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeAny,
	})
	if err != nil {
		return nil, err
	}
	return assumeAbility{result.Permission.Ability}, nil
}

type assumeAbility struct{ ability *gocasl.Ability }

func (a assumeAbility) CanAssumeMember(userEmail string) bool {
	return gocasl.Can(a.ability, project.MemberActionAssumePrivileges, project.MemberSubject{UserEmail: userEmail})
}

func (a assumeAbility) CanAssumeIdentity(identityID string) bool {
	return gocasl.Can(a.ability, project.IdentityActionAssumePrivileges, project.IdentitySubject{IdentityID: identityID})
}

// TODO(port): user-accounts, machine-identities — reads the owners' tables
// directly until their domains expose these lookups.
type assumeActors struct{ db pg.DB }

func (a assumeActors) FindUser(ctx context.Context, id uuid.UUID) (email, username string, found bool, err error) {
	var nullableEmail *string
	err = a.db.Replica().QueryRow(ctx, `SELECT email, username FROM users WHERE id = @id`, pgx.NamedArgs{"id": id}).Scan(&nullableEmail, &username)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", "", false, nil
	}
	if err != nil {
		return "", "", false, errutil.DatabaseErr("Failed to find user").WithErrf("assumeActors.FindUser(id=%s): %w", id, err)
	}
	if nullableEmail != nil {
		email = *nullableEmail
	}
	return email, username, true, nil
}

func (a assumeActors) FindIdentityName(ctx context.Context, id uuid.UUID) (name string, found bool, err error) {
	err = a.db.Replica().QueryRow(ctx, `SELECT name FROM identities WHERE id = @id`, pgx.NamedArgs{"id": id}).Scan(&name)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, errutil.DatabaseErr("Failed to find identity").WithErrf("assumeActors.FindIdentityName(id=%s): %w", id, err)
	}
	return name, true, nil
}
