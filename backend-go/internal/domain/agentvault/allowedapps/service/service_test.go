package service_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"reflect"
	"testing"

	"github.com/google/uuid"

	avmodels "github.com/infisical/api/internal/domain/agentvault/agentvault/models"
	avservice "github.com/infisical/api/internal/domain/agentvault/agentvault/service"
	"github.com/infisical/api/internal/domain/agentvault/allowedapps/models"
	"github.com/infisical/api/internal/domain/agentvault/allowedapps/service"
	allowedappstest "github.com/infisical/api/internal/domain/agentvault/allowedapps/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const (
	claude  = "https://claude.ai/oauth/mcp-oauth-client-metadata"
	chatgpt = "https://chatgpt.com/oauth/abc/client.json"
	codex   = "https://chatgpt.com/oauth/codex/client.json"
	unknown = "https://mybot.dev/client.json"
)

type access struct{ admin bool }

func (a access) GetPermission(context.Context, *auth.Identity, string) (*avservice.Permission, error) {
	ability, err := casl.NewAbility(avmodels.RulesFor(a.admin))
	if err != nil {
		return nil, err
	}
	return &avservice.Permission{Rules: ability}, nil
}

type revocations struct{ marked []string }

func (r *revocations) MarkRevoked(_ context.Context, ids []string) {
	r.marked = append(r.marked, ids...)
}

type harness struct {
	svc     *service.Service
	store   *allowedappstest.FakeStore
	marked  *revocations
	project string
	actor   *auth.Identity
}

func newHarness(admin bool) *harness {
	fake := allowedappstest.NewFakeStore()
	org := uuid.New()
	h := &harness{store: fake, marked: &revocations{}, project: uuid.NewString(), actor: &auth.Identity{OrgID: org, RootOrgID: org}}
	h.svc = service.New(context.Background(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Tx: pgtx.NewInMemoryRunner(service.Stores{Apps: fake}, fake.Snapshot), Apps: fake, Access: access{admin: admin}, Revocations: h.marked,
	})
	return h
}

func off(app models.KnownApp) models.Patch {
	return models.Patch{Apps: map[models.KnownApp]bool{app: false}}
}

func boolPtr(b bool) *bool { return &b }

func TestGet(t *testing.T) {
	h := newHarness(true)
	resolved, err := h.svc.Get(context.Background(), h.actor, h.project)
	if err != nil || !resolved.AllowOtherApps || len(resolved.Apps) != 5 {
		t.Fatalf("%+v, %v", resolved, err)
	}
	member := newHarness(false)
	_, err = member.svc.Get(context.Background(), member.actor, member.project)
	var appErr *errutil.Error
	if !errors.As(err, &appErr) || appErr.Status != 403 {
		t.Fatalf("member read settings: %v", err)
	}
}

func TestUpdate(t *testing.T) {
	ctx := context.Background()
	t.Run("locks the project, then its gateways, then saves", func(t *testing.T) {
		h := newHarness(true)
		res, err := h.svc.Update(ctx, h.actor, h.project, off(models.AppChatGPT))
		if err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(h.store.Calls, []string{"lock project", "lock gateways", "upsert"}) {
			t.Fatalf("calls = %v", h.store.Calls)
		}
		if !reflect.DeepEqual(res.Changes, off(models.AppChatGPT)) || res.Allowed.Apps[2].Allowed {
			t.Fatalf("result = %+v", res)
		}
	})
	t.Run("revokes every connected app blocked under the new config, and marks them", func(t *testing.T) {
		h := newHarness(true)
		if _, err := h.svc.Update(ctx, h.actor, h.project, off(models.AppCodex)); err != nil {
			t.Fatal(err)
		}
		keep := h.store.AppSession(t, h.project, claude)
		h.store.AppSession(t, h.project, chatgpt)
		blockedCodex := h.store.AppSession(t, h.project, codex)
		blockedOther := h.store.AppSession(t, h.project, unknown)
		res, err := h.svc.Update(ctx, h.actor, h.project, models.Patch{AllowOtherApps: boolPtr(false)})
		if err != nil || res.Disconnected != 2 || len(h.marked.marked) != 2 {
			t.Fatalf("result = %+v, %v, marked %v", res, err, h.marked.marked)
		}
		if !h.store.Revoked(blockedCodex) || !h.store.Revoked(blockedOther) || h.store.Revoked(keep) {
			t.Fatal("wrong sessions revoked")
		}
	})
	t.Run("needs settings edit and revoking any session, and changes nothing", func(t *testing.T) {
		h := newHarness(false)
		session := h.store.AppSession(t, h.project, unknown)
		_, err := h.svc.Update(ctx, h.actor, h.project, models.Patch{AllowOtherApps: boolPtr(false)})
		var appErr *errutil.Error
		if !errors.As(err, &appErr) || appErr.Status != 403 {
			t.Fatalf("err = %v", err)
		}
		if config, _ := h.store.FindByProjectID(ctx, h.project); config != nil || h.store.Revoked(session) {
			t.Fatal("state changed")
		}
	})
	t.Run("is refused in a sub-organization's project before anything is locked", func(t *testing.T) {
		h := newHarness(true)
		h.actor.RootOrgID = uuid.New()
		_, err := h.svc.Update(ctx, h.actor, h.project, models.Patch{AllowOtherApps: boolPtr(false)})
		var appErr *errutil.Error
		if !errors.As(err, &appErr) || appErr.Status != 400 || len(h.store.Calls) != 0 {
			t.Fatalf("err = %v, calls = %v", err, h.store.Calls)
		}
	})
}
