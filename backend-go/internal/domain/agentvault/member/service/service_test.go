package service_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"testing"

	"github.com/google/uuid"

	avmodels "github.com/infisical/api/internal/domain/agentvault/agentvault/models"
	avservice "github.com/infisical/api/internal/domain/agentvault/agentvault/service"
	"github.com/infisical/api/internal/domain/agentvault/member/models"
	"github.com/infisical/api/internal/domain/agentvault/member/service"
	membertest "github.com/infisical/api/internal/domain/agentvault/member/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
)

type access struct{ admin bool }

func (a access) GetPermission(context.Context, *auth.Identity, string) (*avservice.Permission, error) {
	ability, err := casl.NewAbility(avmodels.RulesFor(a.admin))
	if err != nil {
		return nil, err
	}
	return &avservice.Permission{Rules: ability}, nil
}

func setup(t *testing.T, admin bool) (*service.Service, *auth.Identity, string) {
	fake := membertest.NewFakeStore()
	orgID := uuid.New()
	_, project := fake.Scope(t)
	alice := fake.OrgActor(t, orgID.String(), models.TypeUser, "alice")
	fake.AddToProject(t, orgID.String(), project, alice, "admin")
	fake.OrgActor(t, orgID.String(), models.TypeGroup, "devs")
	svc := service.New(context.Background(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{Members: fake, Access: access{admin: admin}})
	return svc, &auth.Identity{OrgID: orgID}, project
}

func TestAdminListsAndSeesAvailable(t *testing.T) {
	svc, actor, project := setup(t, true)
	members, total, err := svc.List(context.Background(), actor, service.ListInput{ProjectID: project, Limit: 20})
	if err != nil || total != 1 || members[0].Role != "admin" {
		t.Fatalf("%+v %d %v", members, total, err)
	}
	available, total, err := svc.ListAvailable(context.Background(), actor, service.ListInput{ProjectID: project, Limit: 20})
	if err != nil || total != 1 || available[0].Name != "devs" {
		t.Fatalf("%+v %d %v", available, total, err)
	}
}

func TestMemberCannotListAvailable(t *testing.T) {
	svc, actor, project := setup(t, false)
	_, _, err := svc.ListAvailable(context.Background(), actor, service.ListInput{ProjectID: project, Limit: 20})
	var appErr *errutil.Error
	if !errors.As(err, &appErr) || appErr.Status != 403 {
		t.Fatalf("err = %v", err)
	}
}
