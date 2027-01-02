package service_test

import (
	"context"
	"errors"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/workflowintegration/models"
	"github.com/infisical/api/internal/domain/platform/workflowintegration/service"
	workflowintegrationtest "github.com/infisical/api/internal/domain/platform/workflowintegration/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type permission struct {
	denied bool
	checks []service.SettingsAction
}

func (p *permission) AssertSettings(_ context.Context, _ *auth.Identity, action service.SettingsAction, _ string) error {
	p.checks = append(p.checks, action)
	if p.denied {
		return errutil.PermissionDenied(string(action), "settings", nil)
	}
	return nil
}

func TestService(t *testing.T) {
	ctx := context.Background()
	orgID, otherOrgID := uuid.New(), uuid.New()
	fake := workflowintegrationtest.NewFake()
	slack := models.NewSlack(orgID.String(), "slack", nil, workflowintegrationtest.SlackInstall("T1"))
	teams := models.NewMicrosoftTeams(orgID.String(), "teams", nil, "tenant")
	foreign := models.NewSlack(otherOrgID.String(), "slack", nil, workflowintegrationtest.SlackInstall("T1"))
	for _, integration := range []*models.WorkflowIntegration{slack, teams, foreign} {
		if err := fake.Create(ctx, integration); err != nil {
			t.Fatal(err)
		}
	}
	perm := &permission{}
	svc := service.New(&service.Deps{Store: fake, Permission: perm})
	actor := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: orgID}

	t.Run("lists the actor's org after a Settings Read check", func(t *testing.T) {
		listed, err := svc.ListByOrg(ctx, actor)
		if err != nil || len(listed) != 2 || listed[0].ID() != slack.ID() || listed[1].ID() != teams.ID() {
			t.Fatalf("listed = %v, err = %v", listed, err)
		}
		if len(perm.checks) != 1 || perm.checks[0] != service.SettingsRead {
			t.Fatalf("checks = %v", perm.checks)
		}
	})

	t.Run("refuses an actor without Settings Read", func(t *testing.T) {
		denied := service.New(&service.Deps{Store: fake, Permission: &permission{denied: true}})
		listed, err := denied.ListByOrg(ctx, actor)
		var apiErr *errutil.Error
		if listed != nil || !errors.As(err, &apiErr) || apiErr.Status != 403 {
			t.Fatalf("listed = %v, err = %v", listed, err)
		}
	})

	t.Run("another org's or another provider's integration reads as missing in FindInOrg", func(t *testing.T) {
		found, _ := svc.FindInOrg(ctx, orgID.String(), slack.ID(), "", pgtx.Replica)
		asSlack, _ := svc.FindInOrg(ctx, orgID.String(), slack.ID(), models.ProviderSlack, pgtx.Replica)
		asTeams, _ := svc.FindInOrg(ctx, orgID.String(), slack.ID(), models.ProviderMicrosoftTeams, pgtx.Replica)
		fromOther, _ := svc.FindInOrg(ctx, orgID.String(), foreign.ID(), "", pgtx.Replica)
		unknown, err := svc.FindInOrg(ctx, orgID.String(), uuid.NewString(), "", pgtx.Replica)
		if found == nil || asSlack == nil || asTeams != nil || fromOther != nil || unknown != nil || err != nil {
			t.Fatalf("%v %v %v %v %v %v", found, asSlack, asTeams, fromOther, unknown, err)
		}
	})

	t.Run("ListInOrg leaves out other orgs' ids", func(t *testing.T) {
		listed, err := svc.ListInOrg(ctx, orgID.String(), []string{foreign.ID(), teams.ID(), uuid.NewString()})
		if err != nil || len(listed) != 1 || listed[0].ID() != teams.ID() {
			t.Fatalf("listed = %v, err = %v", listed, err)
		}
		if none, _ := svc.ListInOrg(ctx, orgID.String(), nil); len(none) != 0 {
			t.Fatalf("none = %v", none)
		}
	})

	t.Run("FindByID crosses orgs but not providers", func(t *testing.T) {
		crossOrg, _ := svc.FindByID(ctx, foreign.ID(), models.ProviderSlack)
		wrongProvider, err := svc.FindByID(ctx, foreign.ID(), models.ProviderMicrosoftTeams)
		if crossOrg == nil || wrongProvider != nil || err != nil {
			t.Fatalf("%v %v %v", crossOrg, wrongProvider, err)
		}
	})
}
