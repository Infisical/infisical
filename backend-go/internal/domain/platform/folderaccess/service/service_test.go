package service_test

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/folderaccess/models"
	"github.com/infisical/api/internal/domain/platform/folderaccess/service"
	folderaccesstest "github.com/infisical/api/internal/domain/platform/folderaccess/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/permission/project"
)

type permission struct {
	rules         *casl.Ability
	member, admin bool
}

func (p *permission) FolderRules(context.Context, *auth.Identity, string) (*casl.Ability, error) {
	return p.rules, nil
}
func (*permission) FolderRBAC(context.Context, uuid.UUID) bool { return true }
func (p *permission) FolderTarget(context.Context, uuid.UUID, string, access.Actor) (bool, bool, error) {
	return p.member, p.admin, nil
}

func TestGrantLifecycle(t *testing.T) {
	for _, kind := range []access.ActorKind{access.ActorUser, access.ActorIdentity} {
		t.Run(string(kind), func(t *testing.T) {
			const id = "project"
			folder := models.Folder{ID: uuid.New(), Environment: "dev", Path: "/nested"}
			f := folderaccesstest.NewFake(id, folder)
			p := &permission{member: true, rules: casl.MustAbility([]casl.Rule{
				{Action: casl.StringList{models.ManageAccess}, Subject: casl.StringList{project.SubSecretFolders}},
				{Action: casl.StringList{"read"}, Subject: casl.StringList{project.SubMember, project.SubIdentity}},
			})}
			svc := service.New(t.Context(), nil, &service.Deps{Store: f, Tx: f, Plan: p, Permission: p, Targets: p})
			actor := &auth.Identity{}
			holder := access.Actor{Kind: kind, ID: uuid.New()}
			loc := service.Location{ProjectID: id, Environment: folder.Environment, Path: folder.Path}
			grants, err := svc.List(t.Context(), actor, id, holder)
			require.NoError(t, err)
			require.Empty(t, grants)
			_, err = svc.Update(t.Context(), actor, loc, holder, models.Changes{})
			require.ErrorContains(t, err, "Create one first")
			require.Empty(t, f.Grants)
			p.admin = true
			_, err = svc.Create(t.Context(), actor, loc, holder, models.Read, nil, false)
			require.ErrorContains(t, err, "has the project admin role")
			require.Zero(t, f.Versions)
			p.admin = false
			created, err := svc.Create(t.Context(), actor, loc, holder, models.FullAccess, nil, true)
			require.NoError(t, err)
			_, err = svc.Create(t.Context(), actor, loc, holder, models.FullAccess, nil, true)
			require.ErrorContains(t, err, "already has folder access")
			window := &models.Window{Start: time.Now(), End: time.Now().Add(time.Hour), Range: "1h"}
			_, err = svc.Update(t.Context(), actor, loc, holder, models.Changes{ChangeWindow: true, Window: window})
			require.ErrorContains(t, err, "cannot be temporary")
			require.Equal(t, created, f.Grants[created.Record().ID])
			require.Equal(t, 1, f.Versions)
			role := models.Manage
			updated, err := svc.Update(t.Context(), actor, loc, holder, models.Changes{Role: &role, ChangeWindow: true, Window: window})
			require.NoError(t, err)
			require.Equal(t, role, updated.Record().Role)
			p.member = false
			deleted, err := svc.Delete(t.Context(), actor, loc, holder)
			require.NoError(t, err)
			require.Equal(t, updated.Record(), deleted.Record())
			require.Empty(t, f.Grants)
		})
	}
}
