package service_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/approvalconfig/models"
	"github.com/infisical/api/internal/domain/pam/approvalconfig/service"
	approvalconfigtest "github.com/infisical/api/internal/domain/pam/approvalconfig/testing"
	approvalmodels "github.com/infisical/api/internal/domain/platform/approvals/models"
	approvalservice "github.com/infisical/api/internal/domain/platform/approvals/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

const projectID = "project-1"

type fakeDeps struct {
	readiness     string
	slackUsers    map[string]bool
	slackRefusal  *service.SlackUserLookup
	lookups       int
	groupUsers    map[string][]string
	emails        map[string]string
	membershipErr error
	manageErr     error
	membersErr    error
	folder        *models.Folder
	folderUpdates int
	scope         approvalservice.ScopeConfiguration
	setCalls      []*approvalservice.SetScopeConfigurationInput
	integrations  []models.Integration
}

func (f *fakeDeps) VerifyProductMembership(context.Context, *auth.Identity, string) error {
	return f.membershipErr
}

func (f *fakeDeps) FindFolder(_ context.Context, id uuid.UUID) (*models.Folder, error) {
	if f.folder == nil || f.folder.ID != id {
		return nil, nil
	}
	copied := *f.folder
	return &copied, nil
}

func (f *fakeDeps) UpdateApproverSettings(_ context.Context, _ uuid.UUID, email *bool, slack *models.SlackApprovers) error {
	f.folderUpdates++
	if email != nil {
		f.folder.EmailApproversOnRequest = *email
	}
	if slack != nil {
		f.folder.SlackApproversWorkflowIntegrationID, f.folder.SlackApproversAllowDecisions = slack.WorkflowIntegrationID, slack.AllowDecisions
	}
	return nil
}

func (f *fakeDeps) AssertCanManagePolicies(context.Context, *auth.Identity, string, uuid.UUID) error {
	return f.manageErr
}

func (f *fakeDeps) AssertFolderMembers(context.Context, *auth.Identity, string, uuid.UUID, []approvalmodels.Approver, []approvalmodels.Approver) error {
	return f.membersErr
}

func (f *fakeDeps) GetScopeConfiguration(context.Context, *auth.Identity, string, approvalmodels.PolicyScope, string) (*approvalservice.ScopeConfiguration, error) {
	scope := f.scope
	return &scope, nil
}

func (f *fakeDeps) SetScopeConfiguration(_ context.Context, _ *auth.Identity, _ string, _ approvalmodels.PolicyScope, _ string, in *approvalservice.SetScopeConfigurationInput) (*string, error) {
	f.setCalls = append(f.setCalls, in)
	id := "policy-1"
	return &id, nil
}

func (f *fakeDeps) ListInOrg(_ context.Context, _ uuid.UUID, ids []uuid.UUID) ([]models.Integration, error) {
	var out []models.Integration
	for _, i := range f.integrations {
		for _, id := range ids {
			if i.ID == id {
				out = append(out, i)
			}
		}
	}
	return out, nil
}

func setup(t *testing.T) (*service.Service, *fakeDeps, *approvalconfigtest.FakeStore, *auth.Identity) {
	t.Helper()
	deps := &fakeDeps{folder: &models.Folder{ID: uuid.New(), ProjectID: projectID, Name: "prod"}}
	st := approvalconfigtest.NewFakeStore()
	svc := service.New(context.Background(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Store: st, Membership: deps, Folders: deps, Policies: deps, Approvals: deps, Integrations: deps, Slack: deps, Users: deps,
	})
	return svc, deps, st, &auth.Identity{ActorID: uuid.New(), OrgID: uuid.New()}
}

func assertError(t *testing.T, err error, status int, message string) {
	t.Helper()
	var e *errutil.Error
	if !errors.As(err, &e) || e.Status != status || e.Message != message {
		t.Fatalf("error = %v, want %d %q", err, status, message)
	}
}

func user(id string) approvalmodels.Approver { return approvalmodels.UserApprover(id) }

func TestSetRejectsMoreThanOneStepWithoutWriting(t *testing.T) {
	svc, deps, _, actor := setup(t)
	email := true
	_, err := svc.Set(context.Background(), actor, projectID, deps.folder.ID, &service.SetInput{
		Steps: [][]approvalmodels.Approver{{user("a")}, {user("b")}}, EmailApproversOnRequest: &email,
	})
	assertError(t, err, 400, "Phase 1 only supports a single approval step")
	if len(deps.setCalls) != 0 || deps.folderUpdates != 0 {
		t.Fatalf("state changed: %d policy writes, %d folder writes", len(deps.setCalls), deps.folderUpdates)
	}
}

func TestSetRefusesFolderOfAnotherProject(t *testing.T) {
	svc, deps, _, actor := setup(t)
	deps.folder.ProjectID = "other"
	_, err := svc.Set(context.Background(), actor, projectID, deps.folder.ID, &service.SetInput{})
	assertError(t, err, 404, "Folder not found")
}

func TestSetChecksPermissionBeforeFolderLookup(t *testing.T) {
	svc, deps, _, actor := setup(t)
	deps.manageErr = errutil.Forbidden("You are not authorized to manage this folder's approval configuration")
	_, err := svc.Set(context.Background(), actor, projectID, uuid.New(), &service.SetInput{})
	assertError(t, err, 403, "You are not authorized to manage this folder's approval configuration")
}

func TestSetRejectsBreakGlassWithoutApproversOrRules(t *testing.T) {
	svc, deps, _, actor := setup(t)
	users := []approvalmodels.Approver{user("a")}
	_, err := svc.Set(context.Background(), actor, projectID, deps.folder.ID, &service.SetInput{BreakGlassUsers: &users})
	assertError(t, err, 400, "Break-glass users can only be configured on a folder that has approvers or auto-approval rules")
	if len(deps.setCalls) != 0 {
		t.Fatal("policy written")
	}
}

func TestSetAllowsBreakGlassWithStoredAutoApprovalRules(t *testing.T) {
	svc, deps, _, actor := setup(t)
	deps.scope.AutoApproval = &approvalmodels.AutoApprovalConfig{Rules: []approvalmodels.AutoApprovalRule{{Name: "r"}}}
	users := []approvalmodels.Approver{user("a"), user("a")}
	result, err := svc.Set(context.Background(), actor, projectID, deps.folder.ID, &service.SetInput{BreakGlassUsers: &users})
	if err != nil {
		t.Fatal(err)
	}
	if *result.BreakGlassUserCount != 1 || len(*deps.setCalls[0].Bypassers) != 1 {
		t.Fatalf("break-glass users not deduplicated: %+v", result)
	}
}

func TestSetRejectsUnknownSlackIntegration(t *testing.T) {
	svc, deps, _, actor := setup(t)
	id := uuid.New()
	deps.integrations = []models.Integration{{ID: id, Provider: models.ProviderSlack, Installed: false}}
	_, err := svc.Set(context.Background(), actor, projectID, deps.folder.ID, &service.SetInput{SlackApprovers: &models.SlackApprovers{WorkflowIntegrationID: &id}})
	assertError(t, err, 400, "Slack integration not found in your organization")
	if deps.folderUpdates != 0 || len(deps.setCalls) != 0 {
		t.Fatal("state changed")
	}
}

func TestSetOnlyRemovesLegacyNotificationConfigs(t *testing.T) {
	svc, deps, st, actor := setup(t)
	slack := models.Integration{ID: uuid.New(), Provider: models.ProviderSlack, Slug: "slack", Installed: true}
	deps.integrations = []models.Integration{slack}
	channels := []models.NotificationChannel{{ID: "C1", Name: "alerts"}}
	events := []models.NotificationEvent{models.EventAccessRequested, models.EventAccessRequestDenied}
	st.Add(deps.folder.ID, slack.ID, channels, events)
	st.Add(deps.folder.ID, slack.ID, []models.NotificationChannel{{ID: "C2", Name: "other"}}, events)

	edited := []service.NotificationConfigInput{{WorkflowIntegrationID: slack.ID, Channels: []models.NotificationChannel{{ID: "C9", Name: "new"}}, Events: events}}
	_, err := svc.Set(context.Background(), actor, projectID, deps.folder.ID, &service.SetInput{NotificationConfigs: &edited})
	assertError(t, err, 400, "Slack notifications on PAM folders can no longer be added or edited, only removed. Create an alert on the folder instead.")
	if stored, _ := st.ListByFolder(context.Background(), deps.folder.ID); len(stored) != 2 {
		t.Fatalf("rejected edit changed configs: %d", len(stored))
	}

	kept := []service.NotificationConfigInput{{WorkflowIntegrationID: slack.ID, Channels: channels, Events: []models.NotificationEvent{events[1], events[0]}}}
	result, err := svc.Set(context.Background(), actor, projectID, deps.folder.ID, &service.SetInput{NotificationConfigs: &kept})
	if err != nil {
		t.Fatal(err)
	}
	stored, _ := st.ListByFolder(context.Background(), deps.folder.ID)
	if len(stored) != 1 || stored[0].Channels[0].ID != "C1" || *result.NotificationConfigCount != 1 {
		t.Fatalf("after removal: %+v", stored)
	}
}

func TestSetWritesPolicyAndFolderSettings(t *testing.T) {
	svc, deps, _, actor := setup(t)
	slack := models.Integration{ID: uuid.New(), Provider: models.ProviderSlack, Slug: "team-slack", Installed: true}
	deps.integrations = []models.Integration{slack}
	email := true
	result, err := svc.Set(context.Background(), actor, projectID, deps.folder.ID, &service.SetInput{
		Steps: [][]approvalmodels.Approver{{user("a")}}, EmailApproversOnRequest: &email,
		SlackApprovers: &models.SlackApprovers{WorkflowIntegrationID: &slack.ID, AllowDecisions: true},
	})
	if err != nil {
		t.Fatal(err)
	}
	in := deps.setCalls[0]
	if in.Name != "PAM Folder Approval - prod" || len(in.Steps) != 1 || in.Steps[0].RequiredApprovals != 1 || in.Bypassers != nil {
		t.Fatalf("policy input: %+v", in)
	}
	if !deps.folder.EmailApproversOnRequest || !deps.folder.SlackApproversAllowDecisions || *result.SlackIntegrationSlug != "team-slack" {
		t.Fatalf("folder: %+v result: %+v", deps.folder, result)
	}
}

func TestGetReturnsConfigurationWithSlackSlug(t *testing.T) {
	svc, deps, st, actor := setup(t)
	slack := models.Integration{ID: uuid.New(), Provider: models.ProviderSlack, Slug: "team-slack", Installed: true}
	deps.integrations = []models.Integration{slack}
	deps.folder.SlackApproversWorkflowIntegrationID = &slack.ID
	st.Add(deps.folder.ID, slack.ID, []models.NotificationChannel{{ID: "C1", Name: "a"}}, []models.NotificationEvent{models.EventAccessRequested})
	st.Add(deps.folder.ID, uuid.New(), []models.NotificationChannel{{ID: "C2", Name: "b"}}, []models.NotificationEvent{models.EventAccessRequested})

	config, err := svc.Get(context.Background(), actor, projectID, deps.folder.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(config.NotificationConfigs) != 1 || config.NotificationConfigs[0].Slug != "team-slack" || *config.SlackIntegrationSlug != "team-slack" {
		t.Fatalf("config: %+v", config)
	}
}

func TestGetRequiresProductMembership(t *testing.T) {
	svc, deps, _, actor := setup(t)
	deps.membershipErr = errutil.Forbidden("not a member")
	_, err := svc.Get(context.Background(), actor, projectID, deps.folder.ID)
	assertError(t, err, 403, "not a member")
}

func (f *fakeDeps) DirectMessageReadiness(context.Context, uuid.UUID, uuid.UUID) (string, error) {
	return f.readiness, nil
}

func (f *fakeDeps) FindUserByEmail(_ context.Context, _, _ uuid.UUID, email string) (service.SlackUserLookup, error) {
	f.lookups++
	if f.slackRefusal != nil {
		return *f.slackRefusal, nil
	}
	return service.SlackUserLookup{Found: f.slackUsers[email]}, nil
}

func (f *fakeDeps) GroupUserIDs(_ context.Context, groupID string) ([]string, error) {
	return f.groupUsers[groupID], nil
}

func (f *fakeDeps) UserEmails(_ context.Context, ids []string) (map[string]string, error) {
	out := map[string]string{}
	for _, id := range ids {
		if email, ok := f.emails[id]; ok {
			out[id] = email
		}
	}
	return out, nil
}

func slackSetup(t *testing.T) (*service.Service, *fakeDeps, *auth.Identity, uuid.UUID) {
	svc, deps, _, actor := setup(t)
	slack := models.Integration{ID: uuid.New(), Provider: models.ProviderSlack, Installed: true}
	deps.integrations = []models.Integration{slack}
	deps.readiness = "ready"
	deps.emails = map[string]string{"ada": "ada@example.com", "bob": "bob@example.com", "eve": ""}
	deps.slackUsers = map[string]bool{"ada@example.com": true}
	deps.groupUsers = map[string][]string{"admins": {"ada", "bob", "eve"}}
	return svc, deps, actor, slack.ID
}

func TestSlackApproverMatchesRequiresInstalledSlack(t *testing.T) {
	svc, deps, _, actor := setup(t)
	_, err := svc.SlackApproverMatches(context.Background(), actor, projectID, deps.folder.ID, uuid.New(), nil)
	assertError(t, err, 400, "Slack integration not found in your organization")
	if deps.lookups != 0 {
		t.Fatalf("looked up %d users", deps.lookups)
	}
}

func TestSlackApproverMatchesCountsApprovers(t *testing.T) {
	svc, deps, actor, integrationID := slackSetup(t)
	approvers := []approvalmodels.Approver{
		{Type: approvalmodels.ApproverTypeUser, ID: "ada"},
		{Type: approvalmodels.ApproverTypeGroup, ID: "admins"},
	}
	matches, err := svc.SlackApproverMatches(context.Background(), actor, projectID, deps.folder.ID, integrationID, approvers)
	if err != nil {
		t.Fatal(err)
	}
	if matches.Readiness != "ready" {
		t.Fatalf("readiness %q", matches.Readiness)
	}
	user, group := matches.Approvers[0], matches.Approvers[1]
	if user.Matched != 1 || user.Total != 1 || !user.Checked {
		t.Fatalf("user: %+v", user)
	}
	if group.Matched != 1 || group.Total != 3 || !group.Checked {
		t.Fatalf("group: %+v", group)
	}
	if deps.lookups != 2 {
		t.Fatalf("lookups = %d, want 2 (ada once, bob; eve has no email)", deps.lookups)
	}
}

func TestSlackApproverMatchesReportsReadiness(t *testing.T) {
	svc, deps, actor, integrationID := slackSetup(t)
	deps.readiness = "instance-not-configured"
	approvers := []approvalmodels.Approver{{Type: approvalmodels.ApproverTypeUser, ID: "ada"}}
	matches, err := svc.SlackApproverMatches(context.Background(), actor, projectID, deps.folder.ID, integrationID, approvers)
	if err != nil || matches.Readiness != "instance-not-configured" || matches.Approvers[0].Checked || deps.lookups != 0 {
		t.Fatalf("matches %+v err %v lookups %d", matches, err, deps.lookups)
	}

	deps.readiness = "ready"
	deps.slackRefusal = &service.SlackUserLookup{Refused: true, AuthRejected: true}
	matches, err = svc.SlackApproverMatches(context.Background(), actor, projectID, deps.folder.ID, integrationID, approvers)
	if err != nil || matches.Readiness != "needs-reconnect" {
		t.Fatalf("matches %+v err %v", matches, err)
	}

	deps.slackRefusal = &service.SlackUserLookup{Refused: true}
	matches, err = svc.SlackApproverMatches(context.Background(), actor, projectID, deps.folder.ID, integrationID, approvers)
	if err != nil || matches.Readiness != "ready" || matches.Approvers[0].Checked {
		t.Fatalf("a rate-limited lookup leaves the approver unchecked: %+v err %v", matches, err)
	}
}
