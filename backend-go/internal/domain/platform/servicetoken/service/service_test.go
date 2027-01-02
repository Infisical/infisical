package service_test

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/platform/servicetoken/models"
	"github.com/infisical/api/internal/domain/platform/servicetoken/service"
	servicetokentest "github.com/infisical/api/internal/domain/platform/servicetoken/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/crypto/fips"
	"github.com/infisical/api/internal/platform/crypto/password"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
)

type fakePermissions struct{ rules []casl.Rule }

func (f fakePermissions) SecretsPermission(context.Context, *auth.Identity, string) (*casl.Ability, error) {
	return casl.NewAbility(f.rules)
}

type fakeEnvironments map[string]bool

func (f fakeEnvironments) CountBySlugs(_ context.Context, _ string, slugs []string) (int, error) {
	count := 0
	for _, slug := range slugs {
		if f[slug] {
			count++
		}
	}
	return count, nil
}

type fakeLimits struct{ limits licensemodels.ResourceLimits }

func (f fakeLimits) ResourceLimits(context.Context, string) licensemodels.ResourceLimits {
	return f.limits
}

type fakeUsers map[string]*service.Creator

func (f fakeUsers) FindCreator(_ context.Context, id string) (*service.Creator, error) {
	return f[id], nil
}

func rule(action, subject string) casl.Rule {
	return casl.Rule{Action: casl.StringList{action}, Subject: casl.StringList{subject}}
}

func adminRules() []casl.Rule {
	rules := []casl.Rule{rule("create", "service-tokens"), rule("delete", "service-tokens")}
	for _, subject := range []string{"secrets", "secret-imports", "secret-folders"} {
		for _, action := range []string{"read", "create", "edit", "delete"} {
			rules = append(rules, rule(action, subject))
		}
	}
	return rules
}

type harness struct {
	svc    *service.Service
	tokens *servicetokentest.FakeStore
	actor  *auth.Identity
	users  fakeUsers
}

func newHarness(rules []casl.Rule, limits licensemodels.ResourceLimits) *harness {
	h := &harness{
		tokens: servicetokentest.NewFakeStore(),
		actor:  &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()},
		users:  fakeUsers{},
	}
	h.svc = service.New(service.Deps{
		Tokens: h.tokens, Permissions: fakePermissions{rules}, Environments: fakeEnvironments{"dev": true, "prod": true},
		Limits: fakeLimits{limits}, Users: h.users, SaltRounds: 4,
		Now: func() time.Time { return time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC) },
	})
	return h
}

func input(project string) service.CreateInput {
	return service.CreateInput{
		Name: "ci", ProjectID: project, EncryptedKey: "key", IV: "iv", Tag: "tag",
		Scopes:      []models.Scope{{Environment: "dev", SecretPath: "/"}},
		Permissions: []models.Permission{models.PermissionRead, models.PermissionWrite},
	}
}

func (h *harness) count(t *testing.T, project string) int {
	t.Helper()
	count, err := h.tokens.CountByProjectOnPrimary(t.Context(), project)
	if err != nil {
		t.Fatal(err)
	}
	return count
}

func assertStatus(t *testing.T, err error, status int, message string) {
	t.Helper()
	var apiErr *errutil.Error
	if !errors.As(err, &apiErr) {
		t.Fatalf("err = %v, want status %d", err, status)
	}
	if apiErr.Status != status || !strings.Contains(apiErr.Message, message) {
		t.Fatalf("err = %d %q, want %d containing %q", apiErr.Status, apiErr.Message, status, message)
	}
}

func TestCreate_IssuesBearerThatMatchesTheStoredHash(t *testing.T) {
	fips.SetForTest(false)
	t.Cleanup(fips.ResetForTest)
	h := newHarness(adminRules(), licensemodels.NoResourceLimits())
	in := input("p1")
	in.ExpiresInSeconds = 3600
	created, err := h.svc.Create(t.Context(), h.actor, in)
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	parts := strings.Split(created.Bearer, ".")
	if len(parts) != 3 || parts[0] != "st" || parts[1] != created.Token.ID() || len(parts[2]) != 32 {
		t.Fatalf("bearer = %q", created.Bearer)
	}
	record := created.Token.Record()
	if ok, err := password.Compare(parts[2], record.SecretHash); err != nil || !ok {
		t.Errorf("stored hash does not match the secret: %v", err)
	}
	if record.CreatedBy != h.actor.ActorID.String() || record.ExpiresAt == nil ||
		!record.ExpiresAt.Equal(time.Date(2026, 1, 1, 1, 0, 0, 0, time.UTC)) {
		t.Errorf("record = %+v", record)
	}
}

func TestCreate_WithoutExpiryNeverExpires(t *testing.T) {
	fips.SetForTest(false)
	t.Cleanup(fips.ResetForTest)
	h := newHarness(adminRules(), licensemodels.NoResourceLimits())
	created, err := h.svc.Create(t.Context(), h.actor, input("p1"))
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	if created.Token.Record().ExpiresAt != nil {
		t.Errorf("expiresAt = %v, want none", created.Token.Record().ExpiresAt)
	}
}

func TestCreate_Rejections(t *testing.T) {
	withoutSecretDelete := []casl.Rule{rule("create", "service-tokens")}
	for _, action := range []string{"read", "create", "edit"} {
		withoutSecretDelete = append(withoutSecretDelete, rule(action, "secrets"))
	}
	plan, err := licensemodels.PlanFromJSON([]byte(`{"secretsServiceTokensPerProjectLimit": 1}`))
	if err != nil {
		t.Fatal(err)
	}
	capped := licensemodels.ResourceLimitsFromPlan(plan)
	cases := []struct {
		name    string
		rules   []casl.Rule
		limits  *licensemodels.ResourceLimits
		change  func(*service.CreateInput)
		status  int
		message string
	}{
		{name: "no service token permission", rules: []casl.Rule{rule("read", "secrets")}, status: 403, message: ""},
		{name: "write token from an actor who cannot delete secrets", rules: withoutSecretDelete, status: 403, message: ""},
		{
			name: "unknown environment", rules: adminRules(), status: 404, message: "One or more selected environments not found",
			change: func(in *service.CreateInput) {
				in.Scopes = append(in.Scopes, models.Scope{Environment: "nope", SecretPath: "/"})
			},
		},
		{
			name: "project at its limit", rules: adminRules(), status: 400, message: "Project already has the maximum of 1 service tokens",
			limits: &capped,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			limits := licensemodels.NoResourceLimits()
			if tc.limits != nil {
				limits = *tc.limits
			}
			h := newHarness(tc.rules, limits)
			before := 0
			if tc.limits != nil {
				if _, err := newHarnessSeed(h, "p1"); err != nil {
					t.Fatal(err)
				}
				before = 1
			}
			in := input("p1")
			if tc.change != nil {
				tc.change(&in)
			}
			_, err := h.svc.Create(t.Context(), h.actor, in)
			assertStatus(t, err, tc.status, tc.message)
			if got := h.count(t, "p1"); got != before {
				t.Errorf("tokens = %d, want %d", got, before)
			}
		})
	}
}

func newHarnessSeed(h *harness, project string) (*models.Token, error) {
	token, err := models.New(models.NewInput{
		Name: "seed", ProjectID: project, CreatedBy: h.actor.ActorID.String(), SecretHash: "hash",
		Scopes: []models.Scope{{Environment: "dev", SecretPath: "/"}}, Permissions: []models.Permission{models.PermissionRead},
	}, time.Now())
	if err != nil {
		return nil, err
	}
	return h.tokens.Insert(context.Background(), token)
}

func TestCreate_BoundaryNamesWhatTheActorLacks(t *testing.T) {
	// The actor holds every secret action, but imports only for reading: a write token would exceed that.
	rules := []casl.Rule{rule("create", "service-tokens")}
	for _, action := range []string{"read", "create", "edit", "delete"} {
		rules = append(rules, rule(action, "secrets"), rule(action, "secret-folders"))
	}
	rules = append(rules, rule("read", "secret-imports"))
	h := newHarness(rules, licensemodels.NoResourceLimits())
	_, err := h.svc.Create(t.Context(), h.actor, input("p1"))
	assertStatus(t, err, 403, "Cannot create service token whose permissions exceed the caller's permissions")
	if got := h.count(t, "p1"); got != 0 {
		t.Errorf("tokens = %d, want 0", got)
	}
}

func TestDelete(t *testing.T) {
	h := newHarness(adminRules(), licensemodels.NoResourceLimits())
	token, err := newHarnessSeed(h, "p1")
	if err != nil {
		t.Fatal(err)
	}

	_, err = h.svc.Delete(t.Context(), h.actor, "missing")
	assertStatus(t, err, 404, "Service token with ID 'missing' not found")

	cannotDelete := service.New(service.Deps{Tokens: h.tokens, Permissions: fakePermissions{[]casl.Rule{rule("create", "service-tokens")}}})
	_, err = cannotDelete.Delete(t.Context(), h.actor, token.ID())
	assertStatus(t, err, 403, "")
	if got := h.count(t, "p1"); got != 1 {
		t.Fatalf("tokens after refused delete = %d, want 1", got)
	}

	deleted, err := h.svc.Delete(t.Context(), h.actor, token.ID())
	if err != nil || deleted.ID() != token.ID() {
		t.Fatalf("Delete = %v, %v", deleted, err)
	}
	if got := h.count(t, "p1"); got != 0 {
		t.Errorf("tokens = %d, want 0", got)
	}
}

func TestGetOwn(t *testing.T) {
	h := newHarness(adminRules(), licensemodels.NoResourceLimits())
	token, err := newHarnessSeed(h, "p1")
	if err != nil {
		t.Fatal(err)
	}
	tokenActor := &auth.Identity{Actor: auth.ActorTypeService, ActorID: uuid.MustParse(token.ID())}

	_, err = h.svc.GetOwn(t.Context(), h.actor)
	assertStatus(t, err, 404, "not found")

	_, err = h.svc.GetOwn(t.Context(), tokenActor)
	assertStatus(t, err, 404, "has no associated creator")

	h.users[token.CreatedBy()] = &service.Creator{ID: token.CreatedBy()}
	own, err := h.svc.GetOwn(t.Context(), tokenActor)
	if err != nil || own.Token.ID() != token.ID() || own.Creator.ID != token.CreatedBy() {
		t.Fatalf("GetOwn = %+v, %v", own, err)
	}
}
