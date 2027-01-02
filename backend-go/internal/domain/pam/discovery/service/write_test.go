package service_test

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/discovery/models"
	"github.com/infisical/api/internal/domain/pam/discovery/service"
	discoverytest "github.com/infisical/api/internal/domain/pam/discovery/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type fakeAccounts map[uuid.UUID]*service.CredentialAccount

func (f fakeAccounts) FindCredentialAccount(_ context.Context, _ string, id uuid.UUID) (*service.CredentialAccount, error) {
	return f[id], nil
}

type fakeAccess struct {
	denied map[service.AccountAction]bool
	calls  []service.AccountAction
}

func (f *fakeAccess) AssertAccountAction(_ context.Context, _ *auth.Identity, _ string, _ *service.CredentialAccount, action service.AccountAction) error {
	f.calls = append(f.calls, action)
	if f.denied[action] {
		return errutil.PermissionDenied(string(action), "pam-resource", []any{})
	}
	return nil
}

type fakeGateways struct {
	err   error
	calls int
}

func (f *fakeGateways) ValidateAttachment(context.Context, *auth.Identity, *uuid.UUID, *uuid.UUID, *uuid.UUID) error {
	f.calls++
	return f.err
}

type fakeLimits struct{ err error }

func (f fakeLimits) AssertDiscoverySourcesWithin(context.Context, *auth.Identity) error { return f.err }

type writeEnv struct {
	svc      *service.Service
	store    *discoverytest.FakeStore
	accounts fakeAccounts
	access   *fakeAccess
	gateways *fakeGateways
	limits   *fakeLimits
}

func newWriteEnv(admin bool) *writeEnv {
	e := &writeEnv{
		store: discoverytest.NewFakeStore(), accounts: fakeAccounts{}, access: &fakeAccess{denied: map[service.AccountAction]bool{}},
		gateways: &fakeGateways{}, limits: &fakeLimits{},
	}
	e.svc = service.New(context.Background(), nil, &service.Deps{
		Store: e.store, Permission: fakePermission{admin: admin}, Accounts: e.accounts, Access: e.access,
		Gateways: e.gateways, Limits: limitsRef{e.limits},
	})
	return e
}

type limitsRef struct{ l *fakeLimits }

func (r limitsRef) AssertDiscoverySourcesWithin(ctx context.Context, a *auth.Identity) error {
	return r.l.AssertDiscoverySourcesWithin(ctx, a)
}

func (e *writeEnv) account(accountType, authMethod string) uuid.UUID {
	id := uuid.New()
	e.accounts[id] = &service.CredentialAccount{ID: id, Name: "acct", AccountType: accountType, AuthMethod: authMethod}
	return id
}

func postgresInput(primary uuid.UUID, extra ...uuid.UUID) *service.CreateInput {
	ids := append([]uuid.UUID{primary}, extra...)
	raw, _ := json.Marshal(map[string]any{"hosts": []string{"db.internal"}, "credentialAccountIds": ids})
	gw := uuid.New()
	return &service.CreateInput{
		DiscoveryType: models.TypePostgres, Name: "pg", CredentialAccountID: primary, GatewayID: &gw,
		Schedule: models.ScheduleManual, Configuration: raw,
	}
}

func (e *writeEnv) sourceCount(t *testing.T) int {
	t.Helper()
	sources, err := e.store.ListSources(t.Context(), project, "")
	if err != nil {
		t.Fatal(err)
	}
	return len(sources)
}

func TestCreateStoresAValidatedSource(t *testing.T) {
	e := newWriteEnv(true)
	primary := e.account("postgres", "password")
	created, err := e.svc.Create(t.Context(), actor, project, postgresInput(primary))
	if err != nil {
		t.Fatal(err)
	}
	if created.Name() != "pg" || created.CredentialAccountID() != primary || e.sourceCount(t) != 1 {
		t.Fatalf("got %+v", created.Record())
	}
	want := []service.AccountAction{service.ActionLaunchSessions, service.ActionViewCredentials}
	if len(e.access.calls) != 2 || e.access.calls[0] != want[0] || e.access.calls[1] != want[1] {
		t.Fatalf("access checks %v", e.access.calls)
	}
}

func TestCreateRefusals(t *testing.T) {
	cases := []struct {
		name    string
		setup   func(e *writeEnv) *service.CreateInput
		status  int
		message string
	}{
		{"non-admin", func(e *writeEnv) *service.CreateInput {
			return postgresInput(e.account("postgres", "password"))
		}, 403, "Discovery requires the PAM product Admin role"},
		{"resource limit", func(e *writeEnv) *service.CreateInput {
			e.limits.err = errutil.BadRequest("limit reached")
			return postgresInput(e.account("postgres", "password"))
		}, 400, "limit reached"},
		{"no gateway", func(e *writeEnv) *service.CreateInput {
			in := postgresInput(e.account("postgres", "password"))
			in.GatewayID = nil
			return in
		}, 400, "A gateway or gateway pool is required"},
		{"gateway refused", func(e *writeEnv) *service.CreateInput {
			e.gateways.err = errutil.NotFound("Gateway not found in your organization")
			return postgresInput(e.account("postgres", "password"))
		}, 404, "Gateway not found in your organization"},
		{"missing account", func(e *writeEnv) *service.CreateInput {
			return postgresInput(uuid.MustParse("7b7f3b1e-0000-4000-8000-000000000001"))
		}, 404, "Credential account with ID '7b7f3b1e-0000-4000-8000-000000000001' not found"},
		{"launch denied", func(e *writeEnv) *service.CreateInput {
			e.access.denied[service.ActionLaunchSessions] = true
			return postgresInput(e.account("postgres", "password"))
		}, 403, ""},
		{"wrong type", func(e *writeEnv) *service.CreateInput {
			return postgresInput(e.account("mssql", "sql-login"))
		}, 400, "Credential account must be of type 'postgres'"},
		{"aws iam", func(e *writeEnv) *service.CreateInput {
			return postgresInput(e.account("postgres", "aws-iam"))
		}, 400, ""},
		{"view credentials denied", func(e *writeEnv) *service.CreateInput {
			e.access.denied[service.ActionViewCredentials] = true
			return postgresInput(e.account("postgres", "password"))
		}, 403, ""},
		{"second account refused", func(e *writeEnv) *service.CreateInput {
			return postgresInput(e.account("postgres", "password"), e.account("ssh", "password"))
		}, 400, "Credential account must be of type 'postgres'"},
		{"duplicate name", func(e *writeEnv) *service.CreateInput {
			e.store.AddSource(project, "pg", models.TypePostgres)
			return postgresInput(e.account("postgres", "password"))
		}, 400, `A discovery source named "pg" already exists`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			e := newWriteEnv(tc.name != "non-admin")
			in := tc.setup(e)
			before := e.sourceCount(t)
			_, err := e.svc.Create(t.Context(), actor, project, in)
			wantStatus(t, err, tc.status, tc.message)
			if e.sourceCount(t) != before {
				t.Fatal("refused create stored a source")
			}
		})
	}
}

func TestCreateRejectsWindowsAuthSQLServerAccounts(t *testing.T) {
	e := newWriteEnv(true)
	id := e.account("mssql", "windows")
	in := postgresInput(id)
	in.DiscoveryType = models.TypeMsSQL
	_, err := e.svc.Create(t.Context(), actor, project, in)
	wantStatus(t, err, 400, "SQL Server account 'acct' uses Windows authentication, which cannot scan. Select an account that uses SQL Server authentication.")
}

func TestCreateWithSSHKeyAccountSkipsViewCredentials(t *testing.T) {
	e := newWriteEnv(true)
	id := e.account("ssh", "public-key")
	gw := uuid.New()
	raw := []byte(`{"cidrRanges":["10.0.0.0/30"],"credentialAccountIds":["` + id.String() + `"]}`)
	if _, err := e.svc.Create(t.Context(), actor, project, &service.CreateInput{
		DiscoveryType: models.TypeUnix, Name: "unix", CredentialAccountID: id, GatewayID: &gw, Configuration: raw,
	}); err != nil {
		t.Fatal(err)
	}
	if len(e.access.calls) != 1 || e.access.calls[0] != service.ActionLaunchSessions {
		t.Fatalf("access checks %v", e.access.calls)
	}
}

func TestUpdateRevalidatesOnlyWhatChanges(t *testing.T) {
	e := newWriteEnv(true)
	src := e.store.AddSource(project, "src", models.TypePostgres)
	e.accounts[src.CredentialAccountID()] = &service.CredentialAccount{ID: src.CredentialAccountID(), AccountType: "postgres", AuthMethod: "password"}

	name := "renamed"
	updated, err := e.svc.Update(t.Context(), actor, project, models.TypePostgres, src.ID(), &service.UpdateInput{Name: &name})
	if err != nil || updated.Name() != "renamed" || e.gateways.calls != 0 || len(e.access.calls) != 0 {
		t.Fatalf("got %+v, %v, gateways %d, access %v", updated, err, e.gateways.calls, e.access.calls)
	}

	other := e.account("ssh", "password")
	_, err = e.svc.Update(t.Context(), actor, project, models.TypePostgres, src.ID(), &service.UpdateInput{CredentialAccountID: &other})
	wantStatus(t, err, 400, "Credential account must be of type 'postgres'")
	if got, _ := e.store.FindSource(t.Context(), src.ID()); got.CredentialAccountID() != src.CredentialAccountID() {
		t.Fatal("refused update changed the credential account")
	}

	e.gateways.err = errutil.Forbidden("no gateway")
	_, err = e.svc.Update(t.Context(), actor, project, models.TypePostgres, src.ID(), &service.UpdateInput{Gateway: &models.GatewayChange{}})
	wantStatus(t, err, 403, "no gateway")

	_, err = e.svc.Update(t.Context(), actor, project, models.TypeUnix, src.ID(), &service.UpdateInput{Name: &name})
	wantStatus(t, err, 404, "Discovery source with ID '"+src.ID().String()+"' not found")
}
