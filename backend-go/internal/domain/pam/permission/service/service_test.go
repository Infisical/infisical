package service_test

import (
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/permission/models"
	"github.com/infisical/api/internal/domain/pam/permission/service"
	pampermissiontest "github.com/infisical/api/internal/domain/pam/permission/testing"
	"github.com/infisical/api/internal/platform/errutil"
)

var now = time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC)

type env struct {
	fake      *pampermissiontest.FakeStore
	svc       *service.Service
	orgID     uuid.UUID
	projectID string
	folder    models.Resource
	account   models.Resource
}

func newEnv() *env {
	fake := pampermissiontest.NewFakeStore()
	orgID, projectID := fake.NewProject()
	return &env{
		fake: fake, svc: service.New(&service.Deps{Store: fake, Now: func() time.Time { return now }}),
		orgID: orgID, projectID: projectID,
		folder:  models.Resource{Type: models.ResourceFolder, ID: uuid.NewString()},
		account: models.Resource{Type: models.ResourceAccount, ID: uuid.NewString()},
	}
}

func (e *env) member(roles ...string) service.Caller {
	actor := e.fake.NewActor(e.orgID, models.ActorUser)
	for _, r := range roles {
		e.fake.GrantProject(e.orgID, e.projectID, actor, models.RoleGrant{Slug: r})
	}
	return service.Caller{Actor: actor, OrgID: e.orgID}
}

func role(slug string) models.RoleGrant { return models.RoleGrant{Slug: slug} }

func assertErr(t *testing.T, err error, status int, name, message string) {
	t.Helper()
	var e *errutil.Error
	if !errors.As(err, &e) || e.Status != status || e.Name != name || e.Message != message {
		t.Fatalf("err = %#v, want %d %s %q", err, status, name, message)
	}
}

func TestGetPermission_RefusesNonOrgMember(t *testing.T) {
	e := newEnv()
	caller := service.Caller{Actor: models.Actor{Kind: models.ActorIdentity, ID: uuid.New()}, OrgID: e.orgID}
	_, err := e.svc.GetPermission(t.Context(), caller, e.projectID, e.folder.ID, "")
	assertErr(t, err, 403, "PermissionDenied", "You are not a member of this organization with ID "+e.orgID.String()+
		". Please assign this identity to the organization with the appropriate permissions, then try again.")
}

func TestGetPermission_RefusesNonMemberOfResource(t *testing.T) {
	e := newEnv()
	caller := e.member("member")
	_, err := e.svc.GetPermission(t.Context(), caller, e.projectID, e.folder.ID, "")
	assertErr(t, err, 403, "PermissionDenied", "You are not a member of this pam-folder.")
	_, err = e.svc.GetPermission(t.Context(), caller, e.projectID, e.folder.ID, e.account.ID)
	assertErr(t, err, 403, "PermissionDenied", "You are not a member of this pam-account.")
}

func TestGetPermission_ProductAdminHoldsNothingWithoutRole(t *testing.T) {
	e := newEnv()
	p, err := e.svc.GetPermission(t.Context(), e.member("admin"), e.projectID, e.folder.ID, "")
	if err != nil || !p.IsProjectAdmin() || p.Can(models.ActionReadFolder) || len(p.Pack()) != 0 {
		t.Fatalf("permission = %+v, err = %v", p, err)
	}
}

func TestGetPermission_RoleThroughGroup(t *testing.T) {
	e := newEnv()
	caller := e.member("member")
	e.fake.GrantResource(e.orgID, e.projectID, e.fake.NewGroup(e.orgID, caller.Actor), e.folder, true, role("operator"))
	p, err := e.svc.GetPermission(t.Context(), caller, e.projectID, e.folder.ID, "")
	if err != nil || !p.Can(models.ActionViewCredentials) || p.Can(models.ActionManageMembers) {
		t.Fatalf("permission = %+v, err = %v", p, err)
	}
	if got := p.Pack(); len(got) != 1 || got[0][0] != "read-folder,read-accounts,launch-sessions,view-credentials" || got[0][1] != "pam-resource" {
		t.Fatalf("packed = %v", got)
	}
}

func TestGetPermission_ExpiredTemporaryRoleGrantsNothing(t *testing.T) {
	e := newEnv()
	caller := e.member("member")
	ended := now.Add(-time.Minute)
	e.fake.GrantResource(e.orgID, e.projectID, caller.Actor, e.folder, true, models.RoleGrant{Slug: "admin", IsTemporary: true, EndsAt: &ended})
	p, err := e.svc.GetPermission(t.Context(), caller, e.projectID, e.folder.ID, "")
	if err != nil || p.Can(models.ActionReadFolder) {
		t.Fatalf("permission = %+v, err = %v", p, err)
	}
	assertErr(t, p.Assert(models.ActionReadFolder), 403, "PermissionDenied", "You are not allowed to read-folder on pam-resource")
}

func TestGetPermission_UnknownRoleIsInvalid(t *testing.T) {
	e := newEnv()
	caller := e.member("member")
	e.fake.GrantResource(e.orgID, e.projectID, caller.Actor, e.folder, true, role("custom"))
	_, err := e.svc.GetPermission(t.Context(), caller, e.projectID, e.folder.ID, "")
	assertErr(t, err, 404, "PamRoleInvalid", "PAM role 'custom' not found")
}

func TestGetPermission_DelegatedTokenHoldsNothing(t *testing.T) {
	e := newEnv()
	caller := e.member("admin")
	e.fake.GrantResource(e.orgID, e.projectID, caller.Actor, e.folder, true, role("admin"))
	caller.Delegated = true
	p, err := e.svc.GetPermission(t.Context(), caller, e.projectID, e.folder.ID, "")
	if err != nil || p.IsProjectAdmin() || p.Can(models.ActionReadFolder) {
		t.Fatalf("permission = %+v, err = %v", p, err)
	}
}

func TestAssertAccountAccess(t *testing.T) {
	e := newEnv()
	caller := e.member("member")
	e.fake.GrantResource(e.orgID, e.projectID, caller.Actor, e.folder, true, role("connector"))

	if err := e.svc.AssertAccountAccess(t.Context(), caller, e.projectID, e.account.ID, e.folder.ID, models.ActionLaunchSessions); err != nil {
		t.Fatalf("folder connector launch: %v", err)
	}
	err := e.svc.AssertAccountAccess(t.Context(), caller, e.projectID, e.account.ID, e.folder.ID, models.ActionViewCredentials)
	assertErr(t, err, 403, "PermissionDenied", "You are not a member of this pam-account.")

	e.fake.GrantResource(e.orgID, e.projectID, caller.Actor, e.account, true, role("auditor"))
	err = e.svc.AssertAccountAccess(t.Context(), caller, e.projectID, e.account.ID, e.folder.ID, models.ActionViewCredentials)
	assertErr(t, err, 403, "PermissionDenied", "You are not allowed to view-credentials on pam-resource")

	ok, err := e.svc.CanAccessAccount(t.Context(), caller, e.projectID, e.account.ID, e.folder.ID, models.ActionViewSessions)
	if err != nil || !ok {
		t.Fatalf("CanAccessAccount = %v, %v", ok, err)
	}
}

func TestResourceIDsWithActions(t *testing.T) {
	e := newEnv()
	caller := e.member("admin")
	inactive := models.Resource{Type: models.ResourceFolder, ID: uuid.NewString()}
	e.fake.GrantResource(e.orgID, e.projectID, caller.Actor, e.folder, true, role("auditor"))
	e.fake.GrantResource(e.orgID, e.projectID, e.fake.NewGroup(e.orgID, caller.Actor), e.account, true, role("admin"))
	e.fake.GrantResource(e.orgID, e.projectID, caller.Actor, inactive, false, role("admin"))

	ids, err := e.svc.ResourceIDsWithActions(t.Context(), caller, e.projectID, models.ActionFilter{AllOf: []models.Action{models.ActionViewSessions}})
	if err != nil || len(ids.FolderIDs) != 1 || ids.FolderIDs[0] != e.folder.ID || len(ids.AccountIDs) != 1 {
		t.Fatalf("ids = %+v, err = %v", ids, err)
	}
	ids, _ = e.svc.ResourceIDsWithActions(t.Context(), caller, e.projectID, models.ActionFilter{AllOf: []models.Action{models.ActionManageMembers}})
	if len(ids.FolderIDs) != 0 || len(ids.AccountIDs) != 1 {
		t.Fatalf("manage-members ids = %+v", ids)
	}
	ids, _ = e.svc.ResourceIDsWithActions(t.Context(), caller, e.projectID, models.ActionFilter{AnyOf: []models.Action{models.ActionManageRotation, models.ActionViewAuditLogs}})
	if len(ids.FolderIDs) != 1 || len(ids.AccountIDs) != 1 {
		t.Fatalf("anyOf ids = %+v", ids)
	}
}

func TestLaunchAccessRemaining(t *testing.T) {
	e := newEnv()
	caller := e.member("member")
	account := service.AccountRef{ID: e.account.ID, FolderID: e.folder.ID}

	left, err := e.svc.LaunchAccessRemaining(t.Context(), caller.Actor, e.projectID, account)
	if err != nil || left == nil || *left != 0 {
		t.Fatalf("no role: %v, %v", left, err)
	}
	end := now.Add(time.Hour)
	e.fake.GrantResource(e.orgID, e.projectID, caller.Actor, e.folder, true, models.RoleGrant{Slug: "connector", IsTemporary: true, EndsAt: &end})
	e.fake.GrantResource(e.orgID, e.projectID, caller.Actor, e.account, true, role("auditor"))
	left, _ = e.svc.LaunchAccessRemaining(t.Context(), caller.Actor, e.projectID, account)
	if left == nil || *left != time.Hour {
		t.Fatalf("temporary: %v", left)
	}
	e.fake.GrantResource(e.orgID, e.projectID, caller.Actor, e.account, true, role("operator"))
	if left, _ = e.svc.LaunchAccessRemaining(t.Context(), caller.Actor, e.projectID, account); left != nil {
		t.Fatalf("permanent: %v", *left)
	}
}

func TestAccountPermissionRules(t *testing.T) {
	e := newEnv()
	caller := e.member("member")
	e.fake.GrantResource(e.orgID, e.projectID, caller.Actor, e.folder, true, role("connector"))
	e.fake.GrantResource(e.orgID, e.projectID, caller.Actor, e.account, true, role("auditor"))
	other := uuid.NewString()
	rules, err := e.svc.AccountPermissionRules(t.Context(), caller, e.projectID,
		[]service.AccountRef{{ID: e.account.ID, FolderID: e.folder.ID}, {ID: other}})
	if err != nil || len(rules[e.account.ID]) != 2 || rules[e.account.ID][0][0] != "read-folder,read-accounts,launch-sessions" || len(rules[other]) != 0 {
		t.Fatalf("rules = %v, err = %v", rules, err)
	}
}
