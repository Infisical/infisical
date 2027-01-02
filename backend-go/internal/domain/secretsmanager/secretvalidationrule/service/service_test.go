package service_test

import (
	"context"
	"errors"
	"log/slog"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretvalidationrule/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretvalidationrule/service"
	secretvalidationruletest "github.com/infisical/api/internal/domain/secretsmanager/secretvalidationrule/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

func ptr[T any](v T) *T { return &v }

type fakePermissions struct {
	unreachable bool
	allowed     map[service.Action]bool
}

func (p *fakePermissions) Resolve(context.Context, *auth.Identity, string) (service.Checker, error) {
	if p.unreachable {
		return nil, errutil.Forbidden("not a member").WithName("PermissionDenied")
	}
	return p, nil
}

func (p *fakePermissions) Assert(action service.Action) error {
	if !p.allowed[action] {
		return errutil.Forbidden("You are not allowed to %s on secret-validation-rules", action).WithName("PermissionDenied")
	}
	return nil
}

type fakeEnvs map[string]uuid.UUID

func (e fakeEnvs) FindIDBySlug(_ context.Context, _ string, slug string) (*uuid.UUID, error) {
	if id, ok := e[slug]; ok {
		return &id, nil
	}
	return nil, nil
}

type fakeProjects struct{ blindIndex bool }

func (p fakeProjects) BlindIndexEnabled(context.Context, string) (bool, error) {
	return p.blindIndex, nil
}

type reverseCipher struct{}

func (reverseCipher) Encrypt(_ context.Context, _ string, b []byte) ([]byte, error) {
	return append([]byte("enc:"), b...), nil
}
func (reverseCipher) Decrypt(_ context.Context, _ string, b []byte) ([]byte, error) {
	return []byte(strings.TrimPrefix(string(b), "enc:")), nil
}

type fakeLimits struct{ max *int }

func (l fakeLimits) RulesPerEnvironmentCapped(context.Context, string) bool { return l.max != nil }
func (l fakeLimits) AssertRulesPerEnvironment(_ context.Context, _ string, used int, describe func(int) string) error {
	if used+1 > *l.max {
		return errutil.BadRequest("%s", describe(*l.max)).WithName("ResourceLimitExceeded")
	}
	return nil
}

type env struct {
	svc   *service.Service
	store *secretvalidationruletest.FakeStore
	perms *fakePermissions
	dev   uuid.UUID
	actor *auth.Identity
}

const projectID = "project-1"

func newEnv(t *testing.T, limit *int) *env {
	t.Helper()
	st := secretvalidationruletest.NewFakeStore()
	dev := uuid.New()
	st.AddEnvironment(models.Environment{ID: dev, Name: "Development", Slug: "dev"})
	perms := &fakePermissions{allowed: map[service.Action]bool{service.ActionRead: true, service.ActionCreate: true, service.ActionEdit: true, service.ActionDelete: true}}
	svc := service.New(context.Background(), slog.Default(), &service.Deps{Rules: st, Permissions: perms, Environments: fakeEnvs{"dev": dev},
		Projects: fakeProjects{}, Cipher: reverseCipher{}, Limits: fakeLimits{max: limit}})
	return &env{svc: svc, store: st, perms: perms, dev: dev, actor: &auth.Identity{OrgID: uuid.New()}}
}

func staticInput(name, path string, c models.Config) service.CreateInput {
	return service.CreateInput{Type: models.TypeStaticSecrets, Name: name, ProjectID: projectID, SecretPath: path, IsActive: true, Config: c}
}

func assertErr(t *testing.T, err error, status int, contains string) {
	t.Helper()
	var e *errutil.Error
	if !errors.As(err, &e) || e.Status != status || !strings.Contains(e.Message, contains) {
		t.Fatalf("want %d %q, got %v", status, contains, err)
	}
}

func TestCreate_StoresEncryptedConfigAndReturnsIt(t *testing.T) {
	e := newEnv(t, nil)
	in := staticInput("keys", "/", models.Config{KeyConstraints: &models.Constraints{MinLength: ptr(3)}})
	in.Environment = ptr("dev")
	rule, err := e.svc.Create(context.Background(), e.actor, in)
	if err != nil {
		t.Fatal(err)
	}
	if *rule.Config.KeyConstraints.MinLength != 3 || *rule.Rule.EnvID() != e.dev {
		t.Fatalf("unexpected rule %+v", rule)
	}
	got, err := e.svc.Get(context.Background(), e.actor, models.TypeStaticSecrets, rule.Rule.ID())
	if err != nil || *got.Config.KeyConstraints.MinLength != 3 || !strings.HasPrefix(string(got.Rule.Record().EncryptedInputs), "enc:") {
		t.Fatalf("get: %+v %v", got, err)
	}
}

func TestCreate_Rejections_LeaveStateUnchanged(t *testing.T) {
	cases := []struct {
		name   string
		setup  func(e *env)
		input  service.CreateInput
		status int
		msg    string
	}{
		{"no permission", func(e *env) { e.perms.allowed[service.ActionCreate] = false }, staticInput("a", "/", models.Config{KeyConstraints: &models.Constraints{MinLength: ptr(1)}}), 403, "not allowed"},
		{"unknown environment", nil, func() service.CreateInput {
			in := staticInput("a", "/", models.Config{KeyConstraints: &models.Constraints{MinLength: ptr(1)}})
			in.Environment = ptr("prod")
			return in
		}(), 404, "Environment 'prod' not found in project with ID 'project-1'"},
		{"no constraint", nil, staticInput("a", "/", models.Config{KeyConstraints: &models.Constraints{}}), 400, "A secret validation rule must set at least one constraint"},
		{"blind index off", nil, staticInput("a", "/", models.Config{ValueConstraints: &models.Constraints{UniqueWithinScope: ptr(true)}}), 400, "Enable secret blind indexing"},
		{"unsafe generator", nil, service.CreateInput{Type: models.TypeDynamicSecrets, Name: "a", ProjectID: projectID, SecretPath: "/",
			Config: models.Config{Providers: []models.Provider{"sql-database"}, PasswordConstraints: &models.Constraints{RequiredPrefix: ptr("$$")}}}, 400, "outside the allowed alphabet"},
		{"max below default min", nil, service.CreateInput{Type: models.TypeSecretRotations, Name: "a", ProjectID: projectID, SecretPath: "/",
			Config: models.Config{Providers: []models.Provider{"ldap-password"}, PasswordConstraints: &models.Constraints{MaxLength: ptr(8)}}}, 400, "below the 16 character minimum"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			e := newEnv(t, nil)
			if tc.setup != nil {
				tc.setup(e)
			}
			_, err := e.svc.Create(context.Background(), e.actor, tc.input)
			assertErr(t, err, tc.status, tc.msg)
			if e.store.Len() != 0 {
				t.Fatal("rejected create wrote a rule")
			}
		})
	}
}

func TestCreate_RefusesOverlappingRule(t *testing.T) {
	e := newEnv(t, nil)
	ctx := context.Background()
	if _, err := e.svc.Create(ctx, e.actor, staticInput("first", "/app/**", models.Config{KeyConstraints: &models.Constraints{MinLength: ptr(2)}})); err != nil {
		t.Fatal(err)
	}
	_, err := e.svc.Create(ctx, e.actor, staticInput("second", "/app/api", models.Config{KeyConstraints: &models.Constraints{MinLength: ptr(4), MaxLength: ptr(9)}}))
	assertErr(t, err, 400, `Rule "first" already constrains key.minLength over the same secrets.`)
	if _, err := e.svc.Create(ctx, e.actor, staticInput("third", "/other", models.Config{KeyConstraints: &models.Constraints{MinLength: ptr(4)}})); err != nil {
		t.Fatalf("disjoint path refused: %v", err)
	}
	if _, err := e.svc.Create(ctx, e.actor, staticInput("fourth", "/app/api", models.Config{KeyConstraints: &models.Constraints{MaxLength: ptr(9)}})); err != nil {
		t.Fatalf("different field refused: %v", err)
	}
	if e.store.Len() != 3 {
		t.Fatalf("want 3 rules, got %d", e.store.Len())
	}
}

func TestCreate_EnforcesPerEnvironmentCap(t *testing.T) {
	e := newEnv(t, ptr(1))
	ctx := context.Background()
	if _, err := e.svc.Create(ctx, e.actor, staticInput("a", "/a", models.Config{KeyConstraints: &models.Constraints{MinLength: ptr(1)}})); err != nil {
		t.Fatal(err)
	}
	_, err := e.svc.Create(ctx, e.actor, staticInput("b", "/b", models.Config{KeyConstraints: &models.Constraints{MinLength: ptr(1)}}))
	assertErr(t, err, 400, "Project already has the maximum of 1 secret validation rules that apply to all environments. Delete rules you no longer use before creating another.")
	in := staticInput("c", "/c", models.Config{KeyConstraints: &models.Constraints{MinLength: ptr(1)}})
	in.Environment = ptr("dev")
	if _, err := e.svc.Create(ctx, e.actor, in); err != nil {
		t.Fatalf("environment bucket is separate: %v", err)
	}
}

func TestGet_HidesRulesInUnreachableProjectsAndChecksType(t *testing.T) {
	e := newEnv(t, nil)
	ctx := context.Background()
	rule, err := e.svc.Create(ctx, e.actor, staticInput("a", "/", models.Config{KeyConstraints: &models.Constraints{MinLength: ptr(1)}}))
	if err != nil {
		t.Fatal(err)
	}
	_, err = e.svc.Get(ctx, e.actor, models.TypeDynamicSecrets, rule.Rule.ID())
	assertErr(t, err, 400, "is a Static Secrets rule, not a Dynamic Secrets rule")
	e.perms.allowed[service.ActionRead] = false
	_, err = e.svc.Get(ctx, e.actor, models.TypeStaticSecrets, rule.Rule.ID())
	assertErr(t, err, 403, "not allowed")
	e.perms.unreachable = true
	_, err = e.svc.Get(ctx, e.actor, models.TypeStaticSecrets, rule.Rule.ID())
	assertErr(t, err, 404, "Static Secrets validation rule with ID '"+rule.Rule.ID().String()+"' not found")
	_, err = e.svc.Get(ctx, e.actor, models.TypeStaticSecrets, uuid.New())
	assertErr(t, err, 404, "validation rule with ID")
}

func TestUpdate_MergesConfigAndClearsTargets(t *testing.T) {
	e := newEnv(t, nil)
	ctx := context.Background()
	rule, err := e.svc.Create(ctx, e.actor, staticInput("a", "/", models.Config{
		KeyConstraints: &models.Constraints{MinLength: ptr(1)}, ValueConstraints: &models.Constraints{MaxLength: ptr(10)}}))
	if err != nil {
		t.Fatal(err)
	}
	updated, err := e.svc.Update(ctx, e.actor, service.UpdateInput{RuleID: rule.Rule.ID(), Type: models.TypeStaticSecrets,
		Name: ptr("renamed"), Key: service.ConstraintsPatch{Set: true}, Value: service.ConstraintsPatch{Set: true, Value: &models.Constraints{MaxLength: ptr(20)}}})
	if err != nil {
		t.Fatal(err)
	}
	if updated.Rule.Name() != "renamed" || updated.Config.KeyConstraints != nil || *updated.Config.ValueConstraints.MaxLength != 20 {
		t.Fatalf("unexpected update %+v", updated)
	}
	_, err = e.svc.Update(ctx, e.actor, service.UpdateInput{RuleID: rule.Rule.ID(), Type: models.TypeStaticSecrets, Value: service.ConstraintsPatch{Set: true}})
	assertErr(t, err, 400, "must set at least one constraint")
	got, _ := e.svc.Get(ctx, e.actor, models.TypeStaticSecrets, rule.Rule.ID())
	if got.Config.ValueConstraints == nil || *got.Config.ValueConstraints.MaxLength != 20 {
		t.Fatal("rejected update changed the rule")
	}
}

func TestDelete_RequiresPermissionAndRemovesRule(t *testing.T) {
	e := newEnv(t, nil)
	ctx := context.Background()
	rule, err := e.svc.Create(ctx, e.actor, staticInput("a", "/", models.Config{KeyConstraints: &models.Constraints{MinLength: ptr(1)}}))
	if err != nil {
		t.Fatal(err)
	}
	e.perms.allowed[service.ActionDelete] = false
	_, err = e.svc.Delete(ctx, e.actor, models.TypeStaticSecrets, rule.Rule.ID())
	assertErr(t, err, 403, "not allowed")
	if e.store.Len() != 1 {
		t.Fatal("refused delete removed the rule")
	}
	e.perms.allowed[service.ActionDelete] = true
	deleted, err := e.svc.Delete(ctx, e.actor, models.TypeStaticSecrets, rule.Rule.ID())
	if err != nil || deleted.Rule.ID() != rule.Rule.ID() || e.store.Len() != 0 {
		t.Fatalf("delete: %v", err)
	}
}

func TestFindConstraintsForGeneratedSecret_MergesCoveringRules(t *testing.T) {
	e := newEnv(t, nil)
	ctx := context.Background()
	create := func(name, path string, providers []models.Provider, c models.Constraints) {
		t.Helper()
		if _, err := e.svc.Create(ctx, e.actor, service.CreateInput{Type: models.TypeDynamicSecrets, Name: name, ProjectID: projectID,
			SecretPath: path, IsActive: true, Config: models.Config{Providers: providers, PasswordConstraints: &c}}); err != nil {
			t.Fatal(err)
		}
	}
	create("min", "/db/**", []models.Provider{"sql-database"}, models.Constraints{MinLength: ptr(20)})
	create("max", "/db", []models.Provider{"sql-database"}, models.Constraints{MaxLength: ptr(30)})
	create("other provider", "/db", []models.Provider{"milvus"}, models.Constraints{MinLength: ptr(40)})
	c, names, err := e.svc.FindConstraintsForGeneratedSecret(ctx, projectID, e.dev, "/db", models.TypeDynamicSecrets, "sql-database")
	if err != nil || *c.MinLength != 20 || *c.MaxLength != 30 || len(names) != 2 {
		t.Fatalf("got %+v %v %v", c, names, err)
	}
}
