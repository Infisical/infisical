package service

import (
	"context"
	"encoding/json"
	"log/slog"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/pam/accessrequest/models"
	approvalmodels "github.com/infisical/api/internal/domain/platform/approvals/models"
	approvalservice "github.com/infisical/api/internal/domain/platform/approvals/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

const projectID = "project-1"

func ptr[T any](v T) *T { return &v }

type fakeAccounts struct{ byID map[string]*models.Account }

func (f *fakeAccounts) FindAccount(_ context.Context, id string) (*models.Account, error) {
	if a, ok := f.byID[id]; ok {
		return a, nil
	}
	return nil, errutil.NotFound("Account not found")
}

func (f *fakeAccounts) FindAccountByPath(_ context.Context, pid string, path models.AccountPath) (*models.Account, error) {
	for _, a := range f.byID {
		if a.ProjectID == pid && a.FolderName != nil && *a.FolderName == path.Folder && a.Name == path.Account {
			return a, nil
		}
	}
	return nil, errutil.NotFound("Account '%s' not found in folder '%s'", path.Account, path.Folder)
}

func (f *fakeAccounts) ListAccounts(_ context.Context, ids []string) ([]models.Account, error) {
	var out []models.Account
	for _, id := range ids {
		if a, ok := f.byID[id]; ok {
			out = append(out, *a)
		}
	}
	return out, nil
}

func (f *fakeAccounts) FolderNames(_ context.Context, ids []string) (map[string]string, error) {
	out := map[string]string{}
	for _, a := range f.byID {
		if a.FolderID != nil && a.FolderName != nil {
			out[*a.FolderID] = *a.FolderName
		}
	}
	return out, nil
}

type fakeAccess struct{ denyAccess, denyBreakGlass error }

func (f *fakeAccess) AssertAccountAccess(context.Context, *auth.Identity, string, *models.Account, models.AccessType) error {
	return f.denyAccess
}

func (f *fakeAccess) AssertBreakGlassEligible(context.Context, *auth.Identity, string, *models.Account, models.AccessType) error {
	return f.denyBreakGlass
}

type fakeDirectory struct{}

func (fakeDirectory) RequesterDisplay(context.Context, *auth.Identity) (string, string, error) {
	return "Ada Lovelace", "ada@example.com", nil
}

func (fakeDirectory) ApproverNames(_ context.Context, approvers []approvalmodels.Approver) (map[approvalmodels.Approver]ApproverName, error) {
	out := map[approvalmodels.Approver]ApproverName{}
	for _, a := range approvers {
		if a.IsGroup() {
			out[a] = ApproverName{Name: "admins", MemberCount: 3}
		}
	}
	return out, nil
}

type fakeApprovals struct {
	created    []*approvalservice.CreateRequestInput
	brokeGlass []string
	listed     []approvalservice.GrantedRequest
	roster     *approvalservice.ApproverRoster
}

func (f *fakeApprovals) CreateRequest(_ context.Context, _ *auth.Identity, _ string, in *approvalservice.CreateRequestInput) (*approvalmodels.Request, error) {
	f.created = append(f.created, in)
	return approvalmodels.RestoreRequest(&approvalmodels.RequestRecord{ID: "request-1", ProjectID: projectID, Payload: in.RequestData}), nil
}

func (f *fakeApprovals) BreakGlassRequest(_ context.Context, _ *auth.Identity, _, requestID, reason string) (approvalservice.DecisionResult, error) {
	f.brokeGlass = append(f.brokeGlass, reason)
	return approvalservice.DecisionResult{Request: approvalmodels.RestoreRequest(&approvalmodels.RequestRecord{ID: requestID})}, nil
}

func (f *fakeApprovals) ListScopeRequests(context.Context, *auth.Identity, string, approvalmodels.PolicyScope, string, *approvalmodels.RequestStatus, int, int) ([]approvalservice.GrantedRequest, int, error) {
	return f.listed, len(f.listed), nil
}

func (f *fakeApprovals) ListPendingForApprover(context.Context, *auth.Identity, string, approvalmodels.PolicyScope, string, *string) ([]approvalservice.GrantedRequest, error) {
	return f.listed, nil
}

func (f *fakeApprovals) CountPendingForApprover(context.Context, *auth.Identity, string, approvalmodels.PolicyScope, string) (int, bool, error) {
	return len(f.listed), true, nil
}

func (f *fakeApprovals) GetApproverRoster(context.Context, *auth.Identity, string, approvalmodels.PolicyScope, string, string, json.RawMessage) (*approvalservice.ApproverRoster, error) {
	return f.roster, nil
}

type allowMembership struct{ err error }

func (m allowMembership) VerifyProductMembership(context.Context, *auth.Identity, string) error {
	return m.err
}

type fixture struct {
	svc       *Service
	approvals *fakeApprovals
	access    *fakeAccess
	actor     *auth.Identity
}

func newFixture() *fixture {
	accounts := &fakeAccounts{byID: map[string]*models.Account{
		"acc-1":      {ID: "acc-1", ProjectID: projectID, Name: "db-admin", FolderID: ptr("folder-1"), FolderName: ptr("prod"), AccountType: ptr("postgres"), MaxAccessDurationSeconds: ptr(3600)},
		"unfoldered": {ID: "unfoldered", ProjectID: projectID, Name: "loose"},
		"elsewhere":  {ID: "elsewhere", ProjectID: "project-2", Name: "other", FolderID: ptr("folder-2")},
	}}
	f := &fixture{approvals: &fakeApprovals{}, access: &fakeAccess{}, actor: &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New()}}
	f.svc = New(context.Background(), slog.Default(), &Deps{
		Membership: allowMembership{}, Accounts: accounts, Access: f.access, Directory: fakeDirectory{}, Approvals: f.approvals,
	})
	return f
}

func TestCreateRequestByPath(t *testing.T) {
	f := newFixture()
	created, err := f.svc.CreateRequest(context.Background(), f.actor, projectID, &models.CreateInput{
		Path: ptr("prod/db-admin"), Reason: ptr("  deploy  "), Duration: "2h", AccessType: models.AccessCredential,
	})
	require.NoError(t, err)
	require.Equal(t, "acc-1", created.Account.ID)
	require.Nil(t, created.Bypass)
	require.Len(t, f.approvals.created, 1)
	in := f.approvals.created[0]
	require.Equal(t, approvalmodels.PolicyScopePamFolder, in.Scope)
	require.Equal(t, "folder-1", in.ScopeID)
	require.Equal(t, "deploy", *in.Justification)
	require.Equal(t, "Ada Lovelace", in.RequesterName)
	require.False(t, in.SkipAutoApproval)
	require.JSONEq(t, `{"accountId":"acc-1","folderId":"folder-1","reason":"deploy","duration":"2h","accessType":"credential"}`, string(in.RequestData))
}

func TestCreateRequestBreakGlass(t *testing.T) {
	f := newFixture()
	created, err := f.svc.CreateRequest(context.Background(), f.actor, projectID, &models.CreateInput{
		AccountID: ptr("acc-1"), Reason: ptr("production outage"), Duration: "30m", AccessType: models.AccessSession, BreakGlass: true,
	})
	require.NoError(t, err)
	require.NotNil(t, created.Bypass)
	require.True(t, f.approvals.created[0].SkipAutoApproval)
	require.True(t, f.approvals.created[0].SkipApproverNotification)
	require.Equal(t, []string{"production outage"}, f.approvals.brokeGlass)
}

func TestCreateRequestRejectionsCreateNothing(t *testing.T) {
	cases := map[string]struct {
		in      models.CreateInput
		setup   func(*fixture)
		message string
	}{
		"no account":           {in: models.CreateInput{Duration: "1h"}, message: "Either 'accountId' or 'path' is required"},
		"short break glass":    {in: models.CreateInput{AccountID: ptr("acc-1"), Duration: "1h", BreakGlass: true, Reason: ptr("short")}, message: "at least 10 characters"},
		"bad path":             {in: models.CreateInput{Path: ptr("prod"), Duration: "1h"}, message: "Path must be in the format"},
		"missing path account": {in: models.CreateInput{Path: ptr("prod/nope"), Duration: "1h"}, message: "Account 'nope' not found in folder 'prod'"},
		"other project":        {in: models.CreateInput{AccountID: ptr("elsewhere"), Duration: "1h"}, message: "Account not found"},
		"no folder":            {in: models.CreateInput{AccountID: ptr("unfoldered"), Duration: "1h"}, message: "Account must be in a folder to require approval"},
		"break glass refused": {
			in: models.CreateInput{AccountID: ptr("acc-1"), Duration: "1h", BreakGlass: true, Reason: ptr("production outage")},
			setup: func(f *fixture) {
				f.access.denyBreakGlass = errutil.Forbidden("You are not a break-glass user for this folder")
			},
			message: "You are not a break-glass user for this folder",
		},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			f := newFixture()
			if tc.setup != nil {
				tc.setup(f)
			}
			_, err := f.svc.CreateRequest(context.Background(), f.actor, projectID, &tc.in)
			require.ErrorContains(t, err, tc.message)
			require.Empty(t, f.approvals.created)
			require.Empty(t, f.approvals.brokeGlass)
		})
	}
}

func TestListRequestsDecoratesAccounts(t *testing.T) {
	f := newFixture()
	f.approvals.listed = []approvalservice.GrantedRequest{
		{Request: approvalmodels.RestoreRequest(&approvalmodels.RequestRecord{ID: "r1", Payload: json.RawMessage(`{"accountId":"acc-1","folderId":"folder-1","accessType":"credential"}`)})},
		{Request: approvalmodels.RestoreRequest(&approvalmodels.RequestRecord{ID: "r2", Payload: json.RawMessage(`{"accountId":"gone","folderId":"gone"}`)})},
	}
	rows, total, err := f.svc.ListRequests(context.Background(), f.actor, projectID, "folder-1", nil, 0, 20)
	require.NoError(t, err)
	require.Equal(t, 2, total)
	require.Equal(t, "db-admin", *rows[0].AccountName)
	require.Equal(t, "postgres", *rows[0].AccountType)
	require.Equal(t, "prod", *rows[0].FolderName)
	require.Equal(t, 3600, *rows[0].MaxAccessDurationSeconds)
	require.Equal(t, models.AccessCredential, rows[0].AccessType)
	require.Nil(t, rows[1].AccountName)
	require.Equal(t, models.AccessSession, rows[1].AccessType)
}

func TestMembershipIsCheckedFirst(t *testing.T) {
	f := newFixture()
	f.svc.deps.Membership = allowMembership{err: errutil.Forbidden("You are not a member of this product")}
	_, _, err := f.svc.ListRequests(context.Background(), f.actor, projectID, "folder-1", nil, 0, 20)
	require.ErrorContains(t, err, "not a member")
	_, _, err = f.svc.CountPendingMyApproval(context.Background(), f.actor, projectID)
	require.ErrorContains(t, err, "not a member")
	_, err = f.svc.GetAccountApprovers(context.Background(), f.actor, projectID, "missing", models.AccessSession)
	require.ErrorContains(t, err, "not a member")
}

func TestGetAccountApprovers(t *testing.T) {
	f := newFixture()
	user := approvalmodels.Approver{Type: approvalmodels.ApproverTypeUser, ID: "u1"}
	group := approvalmodels.Approver{Type: approvalmodels.ApproverTypeGroup, ID: "g1"}
	f.approvals.roster = &approvalservice.ApproverRoster{Steps: []approvalservice.RosterStep{{RequiredApprovals: 1, Approvers: []approvalmodels.Approver{user, group}}}}

	roster, err := f.svc.GetAccountApprovers(context.Background(), f.actor, projectID, "acc-1", models.AccessSession)
	require.NoError(t, err)
	require.Len(t, roster.Steps, 1)
	require.Equal(t, "Unknown user", roster.Steps[0].Approvers[0].Name)
	require.Nil(t, roster.Steps[0].Approvers[0].MemberCount)
	require.Equal(t, "admins", roster.Steps[0].Approvers[1].Name)
	require.Equal(t, 3, *roster.Steps[0].Approvers[1].MemberCount)

	roster, err = f.svc.GetAccountApprovers(context.Background(), f.actor, projectID, "unfoldered", models.AccessSession)
	require.NoError(t, err)
	require.Empty(t, roster.Steps)

	_, err = f.svc.GetAccountApprovers(context.Background(), f.actor, projectID, "elsewhere", models.AccessSession)
	require.ErrorContains(t, err, "Account not found")

	f.access.denyAccess = errutil.Forbidden("denied")
	_, err = f.svc.GetAccountApprovers(context.Background(), f.actor, projectID, "acc-1", models.AccessSession)
	require.ErrorContains(t, err, "denied")
}
