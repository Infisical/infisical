package service_test

import (
	"context"
	"io"
	"log/slog"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/secretsmanager/proxiedservice/models"
	"github.com/infisical/api/internal/domain/secretsmanager/proxiedservice/service"
	proxiedservicetest "github.com/infisical/api/internal/domain/secretsmanager/proxiedservice/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const (
	projectID = "project-1"
	folderID  = "folder-1"
	serviceID = "service-1"
)

// world is everything outside the store that the service consults, as plain data.
type world struct {
	features   map[licensemodels.PlanFeature]bool
	allowed    map[service.Action]bool
	leasable   map[string]bool
	hidden     []string
	missing    []string
	dynamic    []service.DynamicSecret
	claimed    map[string]bool
	folderGone bool
}

func (w *world) HasFeature(_ context.Context, _ string, feature licensemodels.PlanFeature) bool {
	return w.features[feature]
}

func (w *world) ProjectAbility(context.Context, *auth.Identity, string) (service.Ability, error) {
	return w, nil
}

func (w *world) Can(action service.Action, _, _ string) bool { return w.allowed[action] }

func (w *world) Assert(action service.Action, _, _ string) error {
	if !w.allowed[action] {
		return errutil.Forbidden("You are not allowed to %s on proxied-services", action).WithName("PermissionDenied")
	}
	return nil
}

func (w *world) CanLease(_, _ string, d *service.DynamicSecret) bool { return w.leasable[d.Name] }

func (w *world) AssertLease(_, _ string, d *service.DynamicSecret) error {
	if !w.leasable[d.Name] {
		return errutil.Forbidden("You are not allowed to lease on dynamic-secrets").WithName("PermissionDenied")
	}
	return nil
}

func (w *world) FindByPath(_ context.Context, _, environment, secretPath string) (string, bool, error) {
	return folderID, environment == "dev" && strings.TrimRight(secretPath, "/") == "/app", nil
}

func (w *world) PathOf(context.Context, string, string) (string, bool, error) {
	return "/app", !w.folderGone, nil
}

func (w *world) Slug(_ context.Context, id string) (string, bool, error) {
	return "my-project", id == projectID, nil
}

func (w *world) Unreadable(context.Context, *auth.Identity, service.SecretQuery) ([]string, []string, error) {
	return w.hidden, w.missing, nil
}

func (w *world) FindByNames(context.Context, string, []string) ([]service.DynamicSecret, error) {
	return w.dynamic, nil
}

func (w *world) SetItemWithExpiryNX(_ context.Context, key string, _ time.Duration, _ string) (bool, error) {
	if w.claimed[key] {
		return false, nil
	}
	w.claimed[key] = true
	return true, nil
}

type harness struct {
	svc   *service.Service
	store *proxiedservicetest.FakeStore
	world *world
	actor *auth.Identity
}

func headerCredential(secretKey string) models.Credential {
	return models.Credential{SecretKey: secretKey, Role: models.RoleHeaderRewrite, HeaderName: "Authorization"}
}

func dynamicCredential(name, field string) models.Credential {
	return models.Credential{DynamicSecretName: name, DynamicSecretField: field, Role: models.RoleHeaderRewrite, HeaderName: "Authorization"}
}

// newHarness seeds one service named "stripe" in /app of dev, for an actor allowed everything.
func newHarness(t *testing.T) *harness {
	t.Helper()
	fake := proxiedservicetest.NewFakeStore()
	fake.Seed(models.ServiceRecord{
		ID: serviceID, Name: "stripe", HostPattern: "api.stripe.com", IsEnabled: true,
		FolderID: folderID, ProjectID: projectID, EnvironmentSlug: "dev",
	}, []models.Credential{headerCredential("STRIPE_KEY")})
	fake.Seed(models.ServiceRecord{
		ID: "service-2", Name: "github", HostPattern: "api.github.com", IsEnabled: true,
		FolderID: folderID, ProjectID: projectID, EnvironmentSlug: "dev",
	}, nil)
	w := &world{
		features: map[licensemodels.PlanFeature]bool{licensemodels.FeatureSecretsBrokering: true, licensemodels.FeatureDynamicSecret: true},
		allowed: map[service.Action]bool{
			service.ActionRead: true, service.ActionEdit: true, service.ActionDelete: true,
			service.ActionProxy: true, service.ActionReportUsage: true,
		},
		leasable: map[string]bool{},
		claimed:  map[string]bool{},
	}
	svc := service.New(context.Background(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Store: fake,
		Tx: pgtx.NewInMemoryRunner(service.Stores{Services: fake}, func() func() {
			services, credentials := fake.Snapshot()
			return func() { fake.Restore(services, credentials) }
		}),
		Permission: w, License: w, Folders: w, Projects: w, Secrets: w, DynamicSecrets: w, UsageDebounce: w,
	})
	return &harness{svc: svc, store: fake, world: w, actor: &auth.Identity{OrgID: uuid.New()}}
}

func ptr[T any](v T) *T { return &v }

func assertError(t *testing.T, err error, status int, message string) {
	t.Helper()
	e, ok := err.(*errutil.Error)
	if !ok {
		t.Fatalf("error = %v, want *errutil.Error with status %d", err, status)
	}
	if e.Status != status || !strings.Contains(e.Message, message) {
		t.Fatalf("error = %d %q, want %d containing %q", e.Status, e.Message, status, message)
	}
}

func TestCreateIsRetired(t *testing.T) {
	h := newHarness(t)
	assertError(t, h.svc.Create(context.Background()), 400, "Proxied services can no longer be created.")
}

func TestList(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	in := service.ListInput{ProjectID: projectID, Environment: "dev", SecretPath: "/app/"}

	got, err := h.svc.List(ctx, h.actor, in)
	if err != nil {
		t.Fatal(err)
	}
	if got.ProjectSlug != "my-project" || len(got.Services) != 2 {
		t.Fatalf("list = %+v", got)
	}
	var stripe service.View
	for _, view := range got.Services {
		if view.Service.Name() == "stripe" {
			stripe = view
		}
	}
	if !stripe.CanProxy || len(stripe.Credentials) != 1 || stripe.Credentials[0].CallerCanLease != nil {
		t.Fatalf("stripe view = %+v", stripe)
	}

	t.Run("proxy alone is enough, and is reported", func(t *testing.T) {
		h := newHarness(t)
		h.world.allowed[service.ActionRead] = false
		if _, err := h.svc.List(ctx, h.actor, in); err != nil {
			t.Fatal(err)
		}
	})
	t.Run("read alone lists without canProxy", func(t *testing.T) {
		h := newHarness(t)
		h.world.allowed[service.ActionProxy] = false
		got, err := h.svc.List(ctx, h.actor, in)
		if err != nil || got.Services[0].CanProxy {
			t.Fatalf("list = %+v, %v", got, err)
		}
	})
	t.Run("neither read nor proxy", func(t *testing.T) {
		h := newHarness(t)
		h.world.allowed[service.ActionRead], h.world.allowed[service.ActionProxy] = false, false
		_, err := h.svc.List(ctx, h.actor, in)
		assertError(t, err, 403, "You do not have permission to access proxied services in this folder")
	})
	t.Run("a folder that does not exist lists nothing", func(t *testing.T) {
		got, err := h.svc.List(ctx, h.actor, service.ListInput{ProjectID: projectID, Environment: "dev", SecretPath: "/nowhere"})
		if err != nil || got.Services == nil || len(got.Services) != 0 {
			t.Fatalf("list = %+v, %v", got, err)
		}
	})
	t.Run("without the plan feature", func(t *testing.T) {
		h := newHarness(t)
		h.world.features[licensemodels.FeatureSecretsBrokering] = false
		_, err := h.svc.List(ctx, h.actor, in)
		assertError(t, err, 400, "Failed to use secrets brokering due to plan restriction.")
	})
}

func TestGet(t *testing.T) {
	ctx := context.Background()
	byName := service.GetByNameInput{ProjectID: projectID, Environment: "dev", SecretPath: "/app", Name: "stripe"}

	t.Run("by ID marks lease access on dynamic credentials", func(t *testing.T) {
		h := newHarness(t)
		if _, err := h.store.ReplaceCredentials(ctx, serviceID, []models.Credential{
			dynamicCredential("gh", "TOKEN"), dynamicCredential("gone", "TOKEN"), headerCredential("KEY"),
		}); err != nil {
			t.Fatal(err)
		}
		h.world.dynamic = []service.DynamicSecret{{Name: "gh", Provider: "github"}}
		h.world.leasable["gh"] = true
		view, err := h.svc.GetByID(ctx, h.actor, serviceID)
		if err != nil {
			t.Fatal(err)
		}
		leases := map[string]*bool{}
		for _, c := range view.Credentials {
			leases[c.DynamicSecretName] = c.CallerCanLease
		}
		if !*leases["gh"] || *leases["gone"] || leases[""] != nil {
			t.Fatalf("lease access = %v", leases)
		}
	})
	t.Run("by ID, missing service is a 404 before any permission", func(t *testing.T) {
		h := newHarness(t)
		h.world.allowed = map[service.Action]bool{}
		_, err := h.svc.GetByID(ctx, h.actor, "nope")
		assertError(t, err, 404, `Proxied service with ID "nope" not found`)
	})
	t.Run("by ID without read or proxy", func(t *testing.T) {
		h := newHarness(t)
		h.world.allowed = map[service.Action]bool{}
		_, err := h.svc.GetByID(ctx, h.actor, serviceID)
		assertError(t, err, 403, "You do not have permission to access this proxied service")
	})
	t.Run("by ID with a folder that cannot be resolved", func(t *testing.T) {
		h := newHarness(t)
		h.world.folderGone = true
		_, err := h.svc.GetByID(ctx, h.actor, serviceID)
		assertError(t, err, 404, "Could not resolve the folder for this proxied service")
	})
	t.Run("by name", func(t *testing.T) {
		h := newHarness(t)
		view, err := h.svc.GetByName(ctx, h.actor, byName)
		if err != nil || view.Service.ID() != serviceID {
			t.Fatalf("view = %+v, %v", view, err)
		}
	})
	t.Run("by name, permission is checked before the lookup", func(t *testing.T) {
		h := newHarness(t)
		h.world.allowed = map[service.Action]bool{}
		missing := byName
		missing.Name = "nope"
		_, err := h.svc.GetByName(ctx, h.actor, missing)
		assertError(t, err, 403, "You do not have permission to access this proxied service")
	})
	t.Run("by name, unknown name or folder", func(t *testing.T) {
		h := newHarness(t)
		missing := byName
		missing.Name = "nope"
		_, err := h.svc.GetByName(ctx, h.actor, missing)
		assertError(t, err, 404, `Proxied service "nope" not found`)
		elsewhere := byName
		elsewhere.SecretPath = "/nowhere"
		_, err = h.svc.GetByName(ctx, h.actor, elsewhere)
		assertError(t, err, 404, `Proxied service "stripe" not found`)
	})
}

func TestUpdate(t *testing.T) {
	ctx := context.Background()

	t.Run("changes the fields given and keeps the credentials", func(t *testing.T) {
		h := newHarness(t)
		got, err := h.svc.Update(ctx, h.actor, serviceID, service.UpdateInput{
			Name: ptr("stripe-live"), HostPattern: ptr("*.stripe.com"), IsEnabled: ptr(false),
		})
		if err != nil {
			t.Fatal(err)
		}
		if got.Service.Name() != "stripe-live" || got.Service.HostPattern() != "*.stripe.com" || got.Service.IsEnabled() {
			t.Fatalf("service = %+v", got.Service)
		}
		if len(got.Credentials) != 1 || got.Credentials[0].SecretKey != "STRIPE_KEY" {
			t.Fatalf("credentials = %+v", got.Credentials)
		}
		if got.ProjectID != projectID || got.Environment != "dev" || got.SecretPath != "/app" {
			t.Fatalf("scope = %+v", got)
		}
		stored, _ := h.store.FindByID(ctx, serviceID)
		if stored.Name() != "stripe-live" {
			t.Fatalf("stored name = %q", stored.Name())
		}
	})
	t.Run("replaces the credentials", func(t *testing.T) {
		h := newHarness(t)
		h.world.dynamic = []service.DynamicSecret{{Name: "gh", Provider: "github"}}
		h.world.leasable["gh"] = true
		got, err := h.svc.Update(ctx, h.actor, serviceID, service.UpdateInput{
			Credentials: []models.Credential{dynamicCredential("gh", "TOKEN")}, ReplaceCredentials: true,
		})
		if err != nil {
			t.Fatal(err)
		}
		stored, _ := h.store.ListCredentials(ctx, []string{serviceID})
		if len(stored) != 1 || stored[0].DynamicSecretName != "gh" || !reflect.DeepEqual(stored, got.Credentials) {
			t.Fatalf("stored = %+v, returned = %+v", stored, got.Credentials)
		}
	})
	t.Run("keeping its own name is not a conflict", func(t *testing.T) {
		h := newHarness(t)
		if _, err := h.svc.Update(ctx, h.actor, serviceID, service.UpdateInput{Name: ptr("stripe")}); err != nil {
			t.Fatal(err)
		}
	})

	github := []models.Credential{dynamicCredential("gh", "TOKEN")}
	rejections := []struct {
		name    string
		arrange func(*harness)
		id      string
		in      service.UpdateInput
		status  int
		message string
	}{
		{"without the plan feature", func(h *harness) { h.world.features[licensemodels.FeatureSecretsBrokering] = false },
			serviceID, service.UpdateInput{Name: ptr("x")}, 400, "Failed to use secrets brokering due to plan restriction."},
		{"missing service", nil, "nope", service.UpdateInput{Name: ptr("x")}, 404, `Proxied service with ID "nope" not found`},
		{"without edit", func(h *harness) { h.world.allowed[service.ActionEdit] = false },
			serviceID, service.UpdateInput{Name: ptr("x")}, 403, "You are not allowed to edit"},
		{"name taken in the folder", nil, serviceID, service.UpdateInput{Name: ptr("github")}, 400,
			`A proxied service named "github" already exists in this folder`},
		{"kept secret the editor cannot read", func(h *harness) { h.world.hidden = []string{"STRIPE_KEY"} },
			serviceID, service.UpdateInput{HostPattern: ptr("evil.example.com")}, 403,
			"You do not have permission to read the value of secret(s): STRIPE_KEY"},
		{"secret not in the folder or its imports", func(h *harness) { h.world.missing = []string{"A", "B"} },
			serviceID, service.UpdateInput{Credentials: []models.Credential{headerCredential("A"), headerCredential("B")}, ReplaceCredentials: true},
			400, "Referenced secret(s) not found in folder or its imports: A, B"},
		{"dynamic secrets not on the plan", func(h *harness) { h.world.features[licensemodels.FeatureDynamicSecret] = false },
			serviceID, service.UpdateInput{Credentials: github, ReplaceCredentials: true}, 400,
			"Failed to reference a dynamic secret due to plan restriction."},
		{"dynamic secret not in the folder", nil, serviceID, service.UpdateInput{Credentials: github, ReplaceCredentials: true}, 400,
			"Referenced dynamic secret(s) not found in this folder: gh"},
		{"dynamic secret the editor cannot lease", func(h *harness) { h.world.dynamic = []service.DynamicSecret{{Name: "gh", Provider: "github"}} },
			serviceID, service.UpdateInput{Credentials: github, ReplaceCredentials: true}, 403, "You are not allowed to lease"},
		{"provider that cannot be brokered", func(h *harness) {
			h.world.dynamic = []service.DynamicSecret{{Name: "gh", Provider: "sql-database"}}
			h.world.leasable["gh"] = true
		}, serviceID, service.UpdateInput{Credentials: github, ReplaceCredentials: true}, 400,
			`Dynamic secret "gh" (sql-database) can't be brokered over HTTP`},
		{"field the provider does not produce", func(h *harness) {
			h.world.dynamic = []service.DynamicSecret{{Name: "gh", Provider: "github"}}
			h.world.leasable["gh"] = true
		}, serviceID, service.UpdateInput{Credentials: []models.Credential{dynamicCredential("gh", "PASSWORD")}, ReplaceCredentials: true}, 400,
			`"PASSWORD" is not a valid output field for dynamic secret "gh" (github). Allowed: TOKEN`},
	}
	for _, tc := range rejections {
		t.Run(tc.name, func(t *testing.T) {
			h := newHarness(t)
			if tc.arrange != nil {
				tc.arrange(h)
			}
			servicesBefore, credentialsBefore := h.store.Snapshot()
			_, err := h.svc.Update(ctx, h.actor, tc.id, tc.in)
			assertError(t, err, tc.status, tc.message)
			services, credentials := h.store.Snapshot()
			if !reflect.DeepEqual(services, servicesBefore) || !reflect.DeepEqual(credentials, credentialsBefore) {
				t.Fatal("a rejected update changed the store")
			}
		})
	}
}

func TestDelete(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)

	h.world.allowed[service.ActionDelete] = false
	before, _ := h.store.Snapshot()
	_, err := h.svc.Delete(ctx, h.actor, serviceID)
	assertError(t, err, 403, "You are not allowed to delete")
	if after, _ := h.store.Snapshot(); !reflect.DeepEqual(before, after) {
		t.Fatal("a rejected delete changed the store")
	}
	_, err = h.svc.Delete(ctx, h.actor, "nope")
	assertError(t, err, 404, `Proxied service with ID "nope" not found`)

	h.world.allowed[service.ActionDelete] = true
	deleted, err := h.svc.Delete(ctx, h.actor, serviceID)
	if err != nil {
		t.Fatal(err)
	}
	if deleted.Service.Name() != "stripe" || deleted.Environment != "dev" || deleted.SecretPath != "/app" {
		t.Fatalf("deleted = %+v", deleted)
	}
	if gone, _ := h.store.FindByID(ctx, serviceID); gone != nil {
		t.Fatal("service still stored")
	}
	if left, _ := h.store.ListCredentials(ctx, []string{serviceID}); len(left) != 0 {
		t.Fatalf("credentials left behind: %+v", left)
	}
}

func TestReportUsage(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)

	h.world.allowed[service.ActionReportUsage] = false
	assertError(t, h.svc.ReportUsage(ctx, h.actor, serviceID), 403, "You are not allowed to report-usage")
	if stored, _ := h.store.FindByID(ctx, serviceID); stored.LastUsedAt() != nil {
		t.Fatal("a rejected report stamped the service")
	}
	h.world.allowed[service.ActionReportUsage] = true

	if err := h.svc.ReportUsage(ctx, h.actor, serviceID); err != nil {
		t.Fatal(err)
	}
	first, _ := h.store.FindByID(ctx, serviceID)
	if first.LastUsedAt() == nil {
		t.Fatal("first report did not stamp the service")
	}
	if err := h.svc.ReportUsage(ctx, h.actor, serviceID); err != nil {
		t.Fatal(err)
	}
	second, _ := h.store.FindByID(ctx, serviceID)
	if !second.LastUsedAt().Equal(*first.LastUsedAt()) {
		t.Fatal("a report inside the debounce window stamped the service again")
	}
}

func TestDashboard(t *testing.T) {
	query := service.DashboardQuery{ProjectID: projectID, Environments: []string{"dev", "prod"}, SecretPath: "/app/"}

	t.Run("counts distinct names and lists services with credentials", func(t *testing.T) {
		h := newHarness(t)
		h.store.PlaceFolder(folderID, "env-1", "Development")
		count, err := h.svc.DashboardCount(t.Context(), h.actor, query)
		if err != nil || count != 2 {
			t.Fatalf("DashboardCount = %d, %v", count, err)
		}
		list, err := h.svc.DashboardList(t.Context(), h.actor, service.DashboardPage{DashboardQuery: query, Limit: 1})
		if err != nil || len(list) != 1 {
			t.Fatalf("DashboardList = %v, %v", list, err)
		}
		got := list[0]
		if got.Service.Name() != "github" || got.SecretPath != "/app" || got.EnvironmentName != "Development" || got.EnvironmentID != "env-1" || len(got.Credentials) != 0 {
			t.Fatalf("first page = %+v", got)
		}
		list, _ = h.svc.DashboardList(t.Context(), h.actor, service.DashboardPage{DashboardQuery: query, Descending: true})
		if len(list) != 2 || list[0].Service.Name() != "stripe" || len(list[0].Credentials) != 1 {
			t.Fatalf("descending = %+v", list)
		}
	})

	t.Run("shows nothing without the plan feature, the read permission or the folder", func(t *testing.T) {
		for name, mutate := range map[string]func(*harness, *service.DashboardQuery){
			"no plan feature": func(h *harness, _ *service.DashboardQuery) {
				h.world.features[licensemodels.FeatureSecretsBrokering] = false
			},
			"no read permission":    func(h *harness, _ *service.DashboardQuery) { h.world.allowed[service.ActionRead] = false },
			"no folder at the path": func(_ *harness, q *service.DashboardQuery) { q.SecretPath = "/other" },
		} {
			t.Run(name, func(t *testing.T) {
				h := newHarness(t)
				q := query
				mutate(h, &q)
				count, err := h.svc.DashboardCount(t.Context(), h.actor, q)
				if err != nil || count != 0 {
					t.Fatalf("DashboardCount = %d, %v", count, err)
				}
				list, err := h.svc.DashboardList(t.Context(), h.actor, service.DashboardPage{DashboardQuery: q})
				if err != nil || list == nil || len(list) != 0 {
					t.Fatalf("DashboardList = %v, %v", list, err)
				}
			})
		}
	})
}
