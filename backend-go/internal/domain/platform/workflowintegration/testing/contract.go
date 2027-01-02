package workflowintegrationtest

import (
	"errors"
	"reflect"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/workflowintegration/models"
	"github.com/infisical/api/internal/domain/platform/workflowintegration/store"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// SlackInstall is a Slack install into teamID holding every scope.
func SlackInstall(teamID string) models.SlackInstallation {
	scopes := append(append(append([]string{}, models.SlackChannelBotScopes...), models.SlackDirectMessageBotScopes...), models.SlackCommandBotScopes...)
	return models.SlackInstallation{
		TeamID: teamID, TeamName: "Acme", SlackUserID: "U1", SlackAppID: "A1", SlackBotID: "B1", SlackBotUserID: "UB1",
		BotScopes: scopes, EncryptedBotAccessToken: []byte("encrypted-token"),
	}
}

func ids(integrations []*models.WorkflowIntegration) []string {
	out := make([]string, 0, len(integrations))
	for _, integration := range integrations {
		out = append(out, integration.ID())
	}
	return out
}

// Orgs makes organizations the store can attach integrations to: NewOrg a root organization,
// NewSubOrg a sub-organization of rootOrgID.
type Orgs struct {
	NewOrg    func(t *testing.T) string
	NewSubOrg func(t *testing.T, rootOrgID string) string
}

// RunStoreContract is the behaviour every store.Store must have.
func RunStoreContract(t *testing.T, s store.Store, orgs Orgs) {
	t.Helper()
	ctx := t.Context()
	create := func(t *testing.T, integration *models.WorkflowIntegration) *models.WorkflowIntegration {
		t.Helper()
		if err := s.Create(ctx, integration); err != nil {
			t.Fatal(err)
		}
		return integration
	}

	t.Run("a Slack integration round-trips", func(t *testing.T) {
		description := "alerts"
		created := create(t, models.NewSlack(orgs.NewOrg(t), "slack-main", &description, SlackInstall("T1")))
		found, err := s.FindByID(ctx, created.ID(), pgtx.Primary)
		if err != nil || found == nil || !reflect.DeepEqual(found.Record(), created.Record()) {
			t.Fatalf("found = %+v, err = %v", found, err)
		}
		locked, err := s.FindByIDForUpdate(ctx, created.ID())
		if err != nil || locked == nil || locked.ID() != created.ID() {
			t.Fatalf("locked = %+v, err = %v", locked, err)
		}
	})

	t.Run("a Microsoft Teams integration round-trips with its tokens", func(t *testing.T) {
		created := create(t, models.NewMicrosoftTeams(orgs.NewOrg(t), "teams-main", nil, "tenant-"+uuid.NewString()))
		expiresAt := time.Now().Add(time.Hour).UTC().Truncate(time.Millisecond)
		if err := created.ChangeMicrosoftTeamsInstallation(func(m models.MicrosoftTeamsInstallation) models.MicrosoftTeamsInstallation {
			return m.WithInternalAppID("app-1").WithToken(models.MicrosoftTeamsTokenGraph, []byte("graph"), expiresAt)
		}); err != nil {
			t.Fatal(err)
		}
		created.MarkInstalled()
		if err := s.Save(ctx, created); err != nil {
			t.Fatal(err)
		}
		found, _ := s.FindByID(ctx, created.ID(), pgtx.Primary)
		teams, err := found.MicrosoftTeamsInstallation()
		if err != nil || !found.IsInstalled() || *teams.InternalTeamsAppID != "app-1" || string(teams.EncryptedAccessToken) != "graph" ||
			!teams.AccessTokenExpiresAt.Equal(expiresAt) || teams.EncryptedBotAccessToken != nil || found.Description() != nil {
			t.Fatalf("teams = %+v, err = %v", teams, err)
		}
	})

	t.Run("an unknown or malformed id finds nothing", func(t *testing.T) {
		for _, id := range []string{uuid.NewString(), "not-a-uuid"} {
			found, err := s.FindByID(ctx, id, pgtx.Replica)
			locked, lockErr := s.FindByIDForUpdate(ctx, id)
			if found != nil || err != nil || locked != nil || lockErr != nil {
				t.Fatalf("%s: %v %v %v %v", id, found, err, locked, lockErr)
			}
		}
	})

	t.Run("lists by org oldest first, filtered by provider and status", func(t *testing.T) {
		org, other := orgs.NewOrg(t), orgs.NewOrg(t)
		slack := create(t, models.NewSlack(org, "a-slack", nil, SlackInstall("T1")))
		teams := create(t, models.NewMicrosoftTeams(org, "b-teams", nil, "tenant"))
		create(t, models.NewSlack(other, "a-slack", nil, SlackInstall("T1")))

		all, err := s.ListByOrg(ctx, org, store.Filter{})
		if err != nil || !reflect.DeepEqual(ids(all), []string{slack.ID(), teams.ID()}) {
			t.Fatalf("all = %v, err = %v", ids(all), err)
		}
		onlySlack, _ := s.ListByOrg(ctx, org, store.Filter{Provider: models.ProviderSlack})
		pending, _ := s.ListByOrg(ctx, org, store.Filter{Status: models.StatusPending})
		none, _ := s.ListByOrg(ctx, org, store.Filter{Provider: models.ProviderSlack, Status: models.StatusPending})
		if !reflect.DeepEqual(ids(onlySlack), []string{slack.ID()}) || !reflect.DeepEqual(ids(pending), []string{teams.ID()}) || len(none) != 0 {
			t.Fatalf("filters: %v %v %v", ids(onlySlack), ids(pending), ids(none))
		}

		byIDs, err := s.ListByIDs(ctx, []string{teams.ID(), uuid.NewString(), slack.ID(), "junk"})
		if err != nil || !reflect.DeepEqual(ids(byIDs), []string{slack.ID(), teams.ID()}) {
			t.Fatalf("byIDs = %v, err = %v", ids(byIDs), err)
		}
		if empty, err := s.ListByIDs(ctx, nil); err != nil || len(empty) != 0 {
			t.Fatalf("empty = %v, err = %v", empty, err)
		}
	})

	t.Run("a slug is unique per org, and a refused write changes nothing", func(t *testing.T) {
		org := orgs.NewOrg(t)
		first := create(t, models.NewSlack(org, "taken", nil, SlackInstall("T1")))
		second := create(t, models.NewSlack(org, "free", nil, SlackInstall("T1")))

		assertConflict := func(err error) {
			t.Helper()
			var apiErr *errutil.Error
			if !errors.As(err, &apiErr) || apiErr.Status != 409 ||
				apiErr.Message != "A workflow integration with the slug 'taken' already exists in this organization." {
				t.Fatalf("err = %v", err)
			}
		}
		assertConflict(s.Create(ctx, models.NewSlack(org, "taken", nil, SlackInstall("T2"))))
		taken := "taken"
		second.Rename(&taken, nil)
		assertConflict(s.Save(ctx, second))

		listed, _ := s.ListByOrg(ctx, org, store.Filter{})
		if !reflect.DeepEqual(ids(listed), []string{first.ID(), second.ID()}) || listed[1].Slug() != "free" {
			t.Fatalf("listed = %v, second slug = %s", ids(listed), listed[1].Slug())
		}
		// Another org may use the same slug.
		create(t, models.NewSlack(orgs.NewOrg(t), "taken", nil, SlackInstall("T1")))
	})

	t.Run("save writes a rename and a reinstall", func(t *testing.T) {
		integration := create(t, models.NewSlack(orgs.NewOrg(t), "before", nil, SlackInstall("T1")))
		slug, description := "after", "renamed"
		integration.Rename(&slug, &description)
		reinstall := SlackInstall("T9")
		reinstall.BotScopes = nil
		reinstall.EncryptedBotAccessToken = []byte("new-token")
		if err := integration.ReinstallSlack(reinstall); err != nil {
			t.Fatal(err)
		}
		if err := s.Save(ctx, integration); err != nil {
			t.Fatal(err)
		}
		found, _ := s.FindByID(ctx, integration.ID(), pgtx.Primary)
		slack, _ := found.SlackInstallation()
		if found.Slug() != "after" || *found.Description() != "renamed" || slack.TeamID != "T9" ||
			string(slack.EncryptedBotAccessToken) != "new-token" || len(slack.BotScopes) != 0 || slack.CanSendDirectMessages() {
			t.Fatalf("found = %+v", found.Record())
		}
	})

	t.Run("counts across the org tree", func(t *testing.T) {
		root, unrelated := orgs.NewOrg(t), orgs.NewOrg(t)
		sub := orgs.NewSubOrg(t, root)
		create(t, models.NewSlack(root, "one", nil, SlackInstall("T1")))
		create(t, models.NewMicrosoftTeams(sub, "two", nil, "tenant"))
		create(t, models.NewSlack(unrelated, "three", nil, SlackInstall("T1")))
		for _, org := range []string{root, sub} {
			if count, err := s.CountInOrgTreeOf(ctx, org, pgtx.Primary); err != nil || count != 2 {
				t.Fatalf("count from %s = %d, err = %v", org, count, err)
			}
		}
	})

	t.Run("lists Teams integrations by tenant and Slack ones answering commands by team", func(t *testing.T) {
		tenant, team := "tenant-"+uuid.NewString(), "T-"+uuid.NewString()
		teamsA := create(t, models.NewMicrosoftTeams(orgs.NewOrg(t), "teams", nil, tenant))
		teamsB := create(t, models.NewMicrosoftTeams(orgs.NewOrg(t), "teams", nil, tenant))
		create(t, models.NewMicrosoftTeams(orgs.NewOrg(t), "teams", nil, "another-tenant"))
		byTenant, err := s.ListMicrosoftTeamsByTenantID(ctx, tenant, pgtx.Primary)
		if err != nil || !reflect.DeepEqual(ids(byTenant), []string{teamsA.ID(), teamsB.ID()}) {
			t.Fatalf("byTenant = %v, err = %v", ids(byTenant), err)
		}

		on := SlackInstall(team)
		on.SlashCommandsEnabled = true
		answering := create(t, models.NewSlack(orgs.NewOrg(t), "slack", nil, on))
		create(t, models.NewSlack(orgs.NewOrg(t), "slack", nil, SlackInstall(team)))
		byTeam, err := s.ListSlackWithSlashCommandsByTeamID(ctx, team)
		if err != nil || !reflect.DeepEqual(ids(byTeam), []string{answering.ID()}) {
			t.Fatalf("byTeam = %v, err = %v", ids(byTeam), err)
		}
	})

	t.Run("delete removes the integration and its provider row", func(t *testing.T) {
		org := orgs.NewOrg(t)
		integration := create(t, models.NewSlack(org, "gone", nil, SlackInstall("T1")))
		if err := s.Delete(ctx, integration.ID()); err != nil {
			t.Fatal(err)
		}
		found, err := s.FindByID(ctx, integration.ID(), pgtx.Primary)
		if found != nil || err != nil {
			t.Fatalf("found = %v, err = %v", found, err)
		}
		// The slug is free again, which it would not be with the parent row left behind.
		create(t, models.NewSlack(org, "gone", nil, SlackInstall("T1")))
		if err := s.Delete(ctx, uuid.NewString()); err != nil {
			t.Fatalf("deleting nothing: %v", err)
		}
	})
}
