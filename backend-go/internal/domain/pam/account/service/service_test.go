package service_test

import (
	"context"
	"errors"
	"net/http"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/account/models"
	"github.com/infisical/api/internal/domain/pam/account/service"
	accounttest "github.com/infisical/api/internal/domain/pam/account/testing"
	"github.com/infisical/api/internal/domain/pam/accounttype"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const (
	projectID   = "pam-project"
	secretField = "pass" + "word"
)

type fakeProjects struct{}

func (fakeProjects) PamProjectID(context.Context, *auth.Identity) (string, error) {
	return projectID, nil
}

type fakePermissions struct {
	denied  map[uuid.UUID]bool
	allowed map[service.Action]bool
	checked []service.Action
}

func (p *fakePermissions) AssertAccountAccess(_ context.Context, _ *auth.Identity, _ string, id uuid.UUID, _ *uuid.UUID, a service.Action) error {
	p.checked = append(p.checked, a)
	if !p.allowed[a] || p.denied[id] {
		return errutil.Forbidden("You are not allowed to %s on this account", a).WithName("PermissionDenied")
	}
	return nil
}

func (p *fakePermissions) AccountPermission(_ context.Context, _ *auth.Identity, _ string, _ uuid.UUID, _ *uuid.UUID) (*service.AccountPermission, error) {
	perm := &service.AccountPermission{Rules: [][]string{}}
	for a, ok := range p.allowed {
		if ok {
			perm.Grant([]service.Action{a})
		}
	}
	perm.Memberships = []service.ResourceMembership{{ID: uuid.New(), ResourceID: "folder"}}
	return perm, nil
}

type fakeMembership struct{ admin bool }

func (m fakeMembership) IsProductAdmin(context.Context, *auth.Identity, string) (bool, error) {
	return m.admin, nil
}

// plainSecrets stores secrets unencrypted so tests can write readable blobs.
type plainSecrets struct{}

func (plainSecrets) Encrypt(_ context.Context, _ string, plain []byte) ([]byte, error) {
	return plain, nil
}

func (plainSecrets) Decrypt(_ context.Context, _ string, blob []byte) ([]byte, error) {
	return blob, nil
}

type env struct {
	svc   *service.Service
	store *accounttest.FakeStore
	perms *fakePermissions
	actor *auth.Identity
}

func newEnv(t *testing.T) *env {
	t.Helper()
	e := &env{store: accounttest.NewFakeStore(), perms: &fakePermissions{allowed: map[service.Action]bool{service.ActionReadAccounts: true}},
		actor: &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()}}
	e.svc = service.New(t.Context(), nil, &service.Deps{Store: e.store, Projects: fakeProjects{}, Permissions: e.perms,
		Tx:         pgtx.NewInMemoryRunner(service.Stores{Accounts: e.store}, e.store.Snapshot),
		Membership: fakeMembership{}, Secrets: plainSecrets{}})
	return e
}

func (e *env) add(t *testing.T, project string, typ accounttype.Type, conn, creds string, configured bool) *models.Account {
	t.Helper()
	tplID := uuid.New()
	e.store.AddTemplate(tplID, &models.Template{Type: typ, Name: "tpl"})
	a, err := models.New(&models.NewInput{ProjectID: project, TemplateID: tplID, Name: "acct",
		EncryptedConnectionDetails: []byte(conn), EncryptedCredentials: []byte(creds), CredentialConfigured: configured})
	if err != nil {
		t.Fatal(err)
	}
	created, err := e.store.Create(t.Context(), a)
	if err != nil {
		t.Fatal(err)
	}
	return created
}

func assertStatus(t *testing.T, err error, status int, message string) {
	t.Helper()
	var e *errutil.Error
	if !errors.As(err, &e) || e.Status != status || (message != "" && e.Message != message) {
		t.Fatalf("got %v, want %d %q", err, status, message)
	}
}

func TestGet_SanitizesCredentials(t *testing.T) {
	e := newEnv(t)
	a := e.add(t, projectID, accounttype.Postgres, `{"host":"db","port":5432}`, `{"username":"app","`+secretField+`":"x"}`, true)
	v, err := e.svc.Get(t.Context(), e.actor, a.ID())
	if err != nil {
		t.Fatal(err)
	}
	if _, leaked := v.Credentials[secretField]; leaked {
		t.Fatal("password returned")
	}
	if v.Credentials["username"] != "app" || v.Credentials["authMethod"] != "password" {
		t.Fatalf("credentials = %v", v.Credentials)
	}
	if v.ConnectionDetails["host"] != "db" {
		t.Fatalf("connection details = %v", v.ConnectionDetails)
	}
	if len(v.AccessibilityIssues) != 1 || v.AccessibilityIssues[0] != models.IssueNoGateway {
		t.Fatalf("issues = %v", v.AccessibilityIssues)
	}
}

func TestGet_AccessibilityByType(t *testing.T) {
	e := newEnv(t)
	aws := e.add(t, projectID, accounttype.AwsIam, `{}`, `{}`, false)
	v, err := e.svc.Get(t.Context(), e.actor, aws.ID())
	if err != nil || len(v.AccessibilityIssues) != 1 || v.AccessibilityIssues[0] != models.IssueNoCredential {
		t.Fatalf("aws-iam issues = %+v %v", v, err)
	}
	if len(v.Credentials) != 0 {
		t.Fatalf("aws-iam credentials = %v", v.Credentials)
	}
	redis := e.add(t, projectID, accounttype.Redis, `{}`, `{"username":"default"}`, false)
	v, err = e.svc.Get(t.Context(), e.actor, redis.ID())
	if err != nil || len(v.AccessibilityIssues) != 1 || v.AccessibilityIssues[0] != models.IssueNoGateway {
		t.Fatalf("redis issues = %+v %v", v, err)
	}
}

func TestGet_OtherProjectIsNotFoundBeforePermission(t *testing.T) {
	e := newEnv(t)
	a := e.add(t, "other-project", accounttype.SSH, `{}`, `{}`, true)
	_, err := e.svc.Get(t.Context(), e.actor, a.ID())
	assertStatus(t, err, http.StatusNotFound, "Account with ID '"+a.ID().String()+"' not found")
	if len(e.perms.checked) != 0 {
		t.Fatal("permission checked before the project match")
	}
	missing := uuid.New()
	_, err = e.svc.Get(t.Context(), e.actor, missing)
	assertStatus(t, err, http.StatusNotFound, "Account with ID '"+missing.String()+"' not found")
}

func TestGet_RequiresReadAccounts(t *testing.T) {
	e := newEnv(t)
	a := e.add(t, projectID, accounttype.SSH, `{}`, `{}`, true)
	e.perms.allowed = map[service.Action]bool{}
	_, err := e.svc.Get(t.Context(), e.actor, a.ID())
	assertStatus(t, err, http.StatusForbidden, "")
	if len(e.perms.checked) != 1 || e.perms.checked[0] != service.ActionReadAccounts {
		t.Fatalf("checked %v", e.perms.checked)
	}
}

func TestPermissions_RosterOnlyForMemberManagers(t *testing.T) {
	e := newEnv(t)
	a := e.add(t, projectID, accounttype.SSH, `{}`, `{}`, true)
	p, err := e.svc.Permissions(t.Context(), e.actor, a.ID())
	if err != nil {
		t.Fatal(err)
	}
	if len(p.Rules) != 1 || len(p.Memberships) != 0 {
		t.Fatalf("rules %v memberships %v", p.Rules, p.Memberships)
	}
	e.perms.allowed[service.ActionManageMembers] = true
	p, err = e.svc.Permissions(t.Context(), e.actor, a.ID())
	if err != nil {
		t.Fatal(err)
	}
	if len(p.Memberships) != 1 {
		t.Fatalf("memberships %v", p.Memberships)
	}
}

func TestPermissions_RejectsWithoutReadAccountsAndOtherProject(t *testing.T) {
	e := newEnv(t)
	a := e.add(t, projectID, accounttype.SSH, `{}`, `{}`, true)
	e.perms.allowed = map[service.Action]bool{}
	_, err := e.svc.Permissions(t.Context(), e.actor, a.ID())
	assertStatus(t, err, http.StatusForbidden, "")
	other := e.add(t, "other-project", accounttype.SSH, `{}`, `{}`, true)
	_, err = e.svc.Permissions(t.Context(), e.actor, other.ID())
	assertStatus(t, err, http.StatusNotFound, "Account with ID '"+other.ID().String()+"' not found")
}

func TestDelete_RemovesAccount(t *testing.T) {
	e := newEnv(t)
	a := e.add(t, projectID, accounttype.Snowflake, `{}`, `{}`, true)
	e.perms.allowed[service.ActionDeleteAccounts] = true
	d, err := e.svc.Delete(t.Context(), e.actor, a.ID())
	if err != nil {
		t.Fatal(err)
	}
	if d.Account.ID() != a.ID() || d.Type != accounttype.Snowflake || e.store.Count() != 0 {
		t.Fatalf("deleted %+v, %d left", d, e.store.Count())
	}
}

func TestDelete_Rejections(t *testing.T) {
	e := newEnv(t)
	a := e.add(t, projectID, accounttype.SSH, `{}`, `{}`, true)
	_, err := e.svc.Delete(t.Context(), e.actor, a.ID())
	assertStatus(t, err, http.StatusForbidden, "")
	other := e.add(t, "other-project", accounttype.SSH, `{}`, `{}`, true)
	_, err = e.svc.Delete(t.Context(), e.actor, other.ID())
	assertStatus(t, err, http.StatusNotFound, "Account with ID '"+other.ID().String()+"' not found")

	e.perms.allowed[service.ActionDeleteAccounts] = true
	dep := e.add(t, projectID, accounttype.Postgres, `{}`, `{}`, true)
	e.store.SetRotationAccount(dep.ID(), a.ID())
	_, err = e.svc.Delete(t.Context(), e.actor, a.ID())
	assertStatus(t, err, http.StatusBadRequest,
		"This account is the rotation account for: acct. Reassign or clear their rotation account before deleting this one.")
	e.perms.allowed[service.ActionReadAccounts] = false
	_, err = e.svc.Delete(t.Context(), e.actor, a.ID())
	assertStatus(t, err, http.StatusBadRequest,
		"This account is the rotation account for: 1 other account. Reassign or clear their rotation account before deleting this one.")

	e.perms.allowed[service.ActionReadAccounts] = true
	src := e.add(t, projectID, accounttype.SSH, `{}`, `{}`, true)
	e.store.AddDiscoverySource(src.ID(), "ldap")
	_, err = e.svc.Delete(t.Context(), e.actor, src.ID())
	assertStatus(t, err, http.StatusBadRequest,
		"This account is the credential for 1 discovery source. Point it at another account, or delete it, before deleting this account.")

	liveAcct := e.add(t, projectID, accounttype.SSH, `{}`, `{}`, true)
	e.store.MarkLive(liveAcct.ID())
	_, err = e.svc.Delete(t.Context(), e.actor, liveAcct.ID())
	assertStatus(t, err, http.StatusNotImplemented, "")
	if e.store.Count() != 5 {
		t.Fatalf("rejected deletes changed state: %d accounts", e.store.Count())
	}
}
