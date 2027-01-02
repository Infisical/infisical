package service_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"strings"
	"testing"

	"github.com/google/uuid"

	avmodels "github.com/infisical/api/internal/domain/agentvault/agentvault/models"
	avservice "github.com/infisical/api/internal/domain/agentvault/agentvault/service"
	"github.com/infisical/api/internal/domain/agentvault/hook/models"
	"github.com/infisical/api/internal/domain/agentvault/hook/service"
	hooktest "github.com/infisical/api/internal/domain/agentvault/hook/testing"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type access struct {
	admin bool
	reach avmodels.Reach
}

func (a *access) GetPermission(context.Context, *auth.Identity, string) (*avservice.Permission, error) {
	ability, err := casl.NewAbility(avmodels.RulesFor(a.admin))
	if err != nil {
		return nil, err
	}
	return &avservice.Permission{Rules: ability, ReachesEveryBundle: a.admin}, nil
}

func (a *access) GetReachability(ctx context.Context, actor *auth.Identity, projectID string) (*avservice.Reachability, error) {
	permission, err := a.GetPermission(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	return &avservice.Reachability{Permission: permission, Reach: a.reach}, nil
}

type plainCipher struct{}

func (plainCipher) Encrypt(plain []byte) ([]byte, error) {
	return append([]byte("sealed:"), plain...), nil
}

type ciphers struct{}

func (ciphers) ProjectCipher(context.Context, string) (service.Cipher, error) {
	return plainCipher{}, nil
}

type license struct{ hooks bool }

func (l *license) HasFeature(_ context.Context, _ string, feature licensemodels.PlanFeature) bool {
	return feature == licensemodels.FeatureAgentVaultHooks && l.hooks
}

type harness struct {
	svc     *service.Service
	store   *hooktest.FakeStore
	access  *access
	license *license
	project string
	actor   *auth.Identity
}

func newHarness() *harness {
	fake := hooktest.NewFakeStore()
	h := &harness{store: fake, access: &access{admin: true, reach: avmodels.EverythingReach()}, license: &license{hooks: true}, project: uuid.NewString(),
		actor: &auth.Identity{OrgID: uuid.New(), ActorID: uuid.New()}}
	h.svc = service.New(context.Background(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Tx:    pgtx.NewInMemoryRunner(service.Stores{Hooks: fake}, fake.Snapshot),
		Hooks: fake, Access: h.access, Ciphers: ciphers{}, License: h.license,
	})
	return h
}

const secret = "s3cret-value-that-is-long-enough-123"

func (h *harness) create(t *testing.T, name string) *service.View {
	t.Helper()
	view, err := h.svc.Create(context.Background(), h.actor, h.project, models.Fields{Name: name, URL: "https://hooks.example.com/" + name, Secret: secret})
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	return view
}

func assertErr(t *testing.T, err error, status int, message string) {
	t.Helper()
	var appErr *errutil.Error
	if !errors.As(err, &appErr) || appErr.Status != status || (message != "" && appErr.Message != message) {
		t.Fatalf("err = %v, want %d %q", err, status, message)
	}
}

func ptr(s string) *string { return &s }

func TestCreate(t *testing.T) {
	ctx := context.Background()
	t.Run("seals the secret as {value} with the project key", func(t *testing.T) {
		h := newHarness()
		view := h.create(t, "audit")
		sealed := strings.TrimPrefix(string(view.Hook.EncryptedSecret()), "sealed:")
		var body struct{ Value string }
		if err := json.Unmarshal([]byte(sealed), &body); err != nil || body.Value != secret {
			t.Fatalf("sealed = %q", view.Hook.EncryptedSecret())
		}
		if len(view.UsedBy) != 0 || view.UsedBy == nil {
			t.Fatalf("usedBy = %v", view.UsedBy)
		}
	})
	t.Run("a member may not create, and nothing is stored", func(t *testing.T) {
		h := newHarness()
		h.access.admin = false
		_, err := h.svc.Create(ctx, h.actor, h.project, models.Fields{Name: "x", URL: "https://a.example.com", Secret: secret})
		assertErr(t, err, 403, "")
		if h.store.Count() != 0 {
			t.Fatal("stored")
		}
	})
	t.Run("off the plan is refused before the name check", func(t *testing.T) {
		h := newHarness()
		h.create(t, "taken")
		h.license.hooks = false
		_, err := h.svc.Create(ctx, h.actor, h.project, models.Fields{Name: "taken", URL: "https://a.example.com", Secret: secret})
		assertErr(t, err, 400, models.NotOnPlanMessage)
		if h.store.Count() != 1 {
			t.Fatal("stored")
		}
	})
	t.Run("a name taken in any case is a conflict", func(t *testing.T) {
		h := newHarness()
		h.create(t, "taken")
		_, err := h.svc.Create(ctx, h.actor, h.project, models.Fields{Name: "TAKEN", URL: "https://a.example.com", Secret: secret})
		assertErr(t, err, 409, "A hook named 'TAKEN' already exists.")
		if h.store.Count() != 1 {
			t.Fatal("stored")
		}
	})
}

func TestReadsShowOnlyReachedServices(t *testing.T) {
	ctx := context.Background()
	h := newHarness()
	view := h.create(t, "audit")
	id := view.Hook.ID()
	bundle := uuid.NewString()
	reached := h.store.Service(t, hooktest.ServiceSeed{ProjectID: h.project, Name: "reached", HookID: &id, BundleID: bundle})
	h.store.Service(t, hooktest.ServiceSeed{ProjectID: h.project, Name: "hidden", HookID: &id})
	h.store.Service(t, hooktest.ServiceSeed{ProjectID: h.project, Name: "inline", HookID: &id, Inline: true})

	h.access.admin = false
	h.access.reach = avmodels.Reach{AccessBundles: avmodels.IDs{IDs: []string{bundle}}}
	got, err := h.svc.Get(ctx, h.actor, h.project, id)
	if err != nil || len(got.UsedBy) != 1 || got.UsedBy[0].ID != reached {
		t.Fatalf("Get = %+v, %v", got, err)
	}
	list, total, err := h.svc.List(ctx, h.actor, h.project, service.ListInput{Limit: 20})
	if err != nil || total != 1 || len(list[0].UsedBy) != 1 {
		t.Fatalf("List = %+v, %d, %v", list, total, err)
	}
	_, err = h.svc.Get(ctx, h.actor, h.project, uuid.Nil)
	assertErr(t, err, 404, "Hook with ID '00000000-0000-0000-0000-000000000000' not found")
}

func TestUpdate(t *testing.T) {
	ctx := context.Background()
	t.Run("a rename stays allowed off the plan", func(t *testing.T) {
		h := newHarness()
		view := h.create(t, "before")
		h.license.hooks = false
		url := view.Hook.URL()
		updated, replaced, err := h.svc.Update(ctx, h.actor, h.project, view.Hook.ID(), service.UpdateInput{Name: ptr("after"), URL: &url})
		if err != nil || replaced || updated.Hook.Name() != "after" {
			t.Fatalf("Update = %+v, %v, %v", updated, replaced, err)
		}
	})
	t.Run("a new URL or secret off the plan is refused and nothing changes", func(t *testing.T) {
		h := newHarness()
		view := h.create(t, "hook")
		h.license.hooks = false
		_, _, err := h.svc.Update(ctx, h.actor, h.project, view.Hook.ID(), service.UpdateInput{URL: ptr("https://other.example.com")})
		assertErr(t, err, 400, models.NotOnPlanMessage)
		_, _, err = h.svc.Update(ctx, h.actor, h.project, view.Hook.ID(), service.UpdateInput{Secret: ptr(secret)})
		assertErr(t, err, 400, models.NotOnPlanMessage)
		got, _ := h.store.FindByID(ctx, h.project, view.Hook.ID())
		if got.URL() != view.Hook.URL() || string(got.EncryptedSecret()) != string(view.Hook.EncryptedSecret()) {
			t.Fatal("hook changed")
		}
	})
	t.Run("replacing the secret is reported and a description can be cleared", func(t *testing.T) {
		h := newHarness()
		view := h.create(t, "hook")
		updated, replaced, err := h.svc.Update(ctx, h.actor, h.project, view.Hook.ID(), service.UpdateInput{Secret: ptr(secret + "x"), ClearDescription: true})
		if err != nil || !replaced || updated.Hook.Description() != nil || !strings.Contains(string(updated.Hook.EncryptedSecret()), secret+"x") {
			t.Fatalf("Update = %+v, %v, %v", updated, replaced, err)
		}
	})
	t.Run("renaming onto another hook's name is a conflict", func(t *testing.T) {
		h := newHarness()
		h.create(t, "taken")
		view := h.create(t, "mine")
		_, _, err := h.svc.Update(ctx, h.actor, h.project, view.Hook.ID(), service.UpdateInput{Name: ptr("Taken")})
		assertErr(t, err, 409, "A hook named 'Taken' already exists.")
		got, _ := h.store.FindByID(ctx, h.project, view.Hook.ID())
		if got.Name() != "mine" {
			t.Fatal("renamed")
		}
	})
	t.Run("a member may not edit", func(t *testing.T) {
		h := newHarness()
		view := h.create(t, "hook")
		h.access.admin = false
		_, _, err := h.svc.Update(ctx, h.actor, h.project, view.Hook.ID(), service.UpdateInput{Name: ptr("x")})
		assertErr(t, err, 403, "")
	})
	t.Run("a missing hook is a 404", func(t *testing.T) {
		h := newHarness()
		id := uuid.New()
		_, _, err := h.svc.Update(ctx, h.actor, h.project, id, service.UpdateInput{Name: ptr("x")})
		assertErr(t, err, 404, "Hook with ID '"+id.String()+"' not found")
	})
}

func TestDelete(t *testing.T) {
	ctx := context.Background()
	t.Run("detaches every service and names them all, sorted", func(t *testing.T) {
		h := newHarness()
		view := h.create(t, "hook")
		id := view.Hook.ID()
		zeta := h.store.Service(t, hooktest.ServiceSeed{ProjectID: h.project, Name: "zeta", HookID: &id})
		alpha := h.store.Service(t, hooktest.ServiceSeed{ProjectID: h.project, Name: "alpha", HookID: &id})
		h.access.reach = avmodels.Reach{}
		deleted, err := h.svc.Delete(ctx, h.actor, h.project, id)
		if err != nil || len(deleted.UsedBy) != 2 || deleted.UsedBy[0].ID != alpha || deleted.UsedBy[1].ID != zeta {
			t.Fatalf("Delete = %+v, %v", deleted, err)
		}
		if h.store.Count() != 0 || h.store.ServiceHook(zeta) != nil {
			t.Fatal("not deleted or still attached")
		}
	})
	t.Run("a member may not delete and the hook stays attached", func(t *testing.T) {
		h := newHarness()
		view := h.create(t, "hook")
		id := view.Hook.ID()
		service := h.store.Service(t, hooktest.ServiceSeed{ProjectID: h.project, Name: "svc", HookID: &id})
		h.access.admin = false
		_, err := h.svc.Delete(ctx, h.actor, h.project, id)
		assertErr(t, err, 403, "")
		if h.store.Count() != 1 || h.store.ServiceHook(service) == nil {
			t.Fatal("state changed")
		}
	})
}
