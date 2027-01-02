package mcpgatewaytest

import (
	"errors"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/agentvault/mcpgateway/models"
	"github.com/infisical/api/internal/domain/agentvault/mcpgateway/store"
	proxystore "github.com/infisical/api/internal/domain/agentvault/proxy/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Project is a live Agent Vault project the store can attach gateways to.
type Project struct {
	ID    string
	OrgID string
}

// RunStoreContract is the behaviour every store.Store must have. newProject returns a project in a new org, or in
// orgID when it is not "".
func RunStoreContract(t *testing.T, s store.Store, newProject func(t *testing.T, orgID string) Project) {
	t.Helper()
	ctx := t.Context()

	t.Run("create then find", func(t *testing.T) {
		p := newProject(t, "")
		created, err := s.Create(ctx, models.NewGateway(p.ID, "edge", nil, "https://mcp.example.com", 0))
		if err != nil {
			t.Fatal(err)
		}
		rec := created.Record()
		if rec.CreatedAt.IsZero() || rec.TokenVersion != 1 || rec.PollInterval != 60 || rec.OrgID != p.OrgID || created.IsManaged() || !rec.Enabled {
			t.Fatalf("unexpected created gateway: %+v", rec)
		}
		found, err := s.FindInProject(ctx, created.ID(), p.ID, pgtx.Primary)
		if err != nil || found == nil || *found.PublicURL() != "https://mcp.example.com" {
			t.Fatalf("find: %v %+v", err, found)
		}
		byName, err := s.FindByName(ctx, p.ID, "edge")
		if err != nil || byName == nil || byName.ID() != created.ID() {
			t.Fatalf("find by name: %v %+v", err, byName)
		}
	})

	t.Run("absent rows return nil", func(t *testing.T) {
		p, other := newProject(t, ""), newProject(t, "")
		created, err := s.Create(ctx, models.NewGateway(p.ID, "edge", nil, "https://a.example.com", 0))
		if err != nil {
			t.Fatal(err)
		}
		if g, err := s.FindInProject(ctx, created.ID(), other.ID, pgtx.Primary); g != nil || err != nil {
			t.Fatalf("other project: %v %v", g, err)
		}
		if g, err := s.FindByName(ctx, p.ID, "nope"); g != nil || err != nil {
			t.Fatalf("unknown name: %v %v", g, err)
		}
		if ok, err := s.LockForUpdate(ctx, uuid.New()); ok || err != nil {
			t.Fatalf("lock unknown: %v %v", ok, err)
		}
		if g, err := s.Save(ctx, models.RestoreGateway(models.Record{ID: uuid.New(), Name: "x", PollInterval: 60, Enabled: true})); g != nil || err != nil {
			t.Fatalf("save unknown: %v %v", g, err)
		}
	})

	t.Run("duplicate name is ErrNameTaken on create and rename", func(t *testing.T) {
		p := newProject(t, "")
		if _, err := s.Create(ctx, models.NewGateway(p.ID, "a", nil, "https://a.example.com", 0)); err != nil {
			t.Fatal(err)
		}
		if _, err := s.Create(ctx, models.NewGateway(p.ID, "a", nil, "https://b.example.com", 0)); !errors.Is(err, store.ErrNameTaken) {
			t.Fatalf("create: %v", err)
		}
		b, err := s.Create(ctx, models.NewGateway(p.ID, "b", nil, "https://b.example.com", 0))
		if err != nil {
			t.Fatal(err)
		}
		name := "a"
		b.Apply(models.Update{Name: &name})
		if _, err := s.Save(ctx, b); !errors.Is(err, store.ErrNameTaken) {
			t.Fatalf("rename: %v", err)
		}
	})

	t.Run("a public URL is found only in the same org, and never for the gateway itself", func(t *testing.T) {
		p := newProject(t, "")
		sibling := newProject(t, p.OrgID)
		stranger := newProject(t, "")
		created, err := s.Create(ctx, models.NewGateway(p.ID, "edge", nil, "https://shared.example.com", 0))
		if err != nil {
			t.Fatal(err)
		}
		if name, err := s.FindProjectUsingPublicURL(ctx, sibling.OrgID, "https://shared.example.com", nil); err != nil || name == "" {
			t.Fatalf("same org: %q %v", name, err)
		}
		if name, _ := s.FindProjectUsingPublicURL(ctx, stranger.OrgID, "https://shared.example.com", nil); name != "" {
			t.Fatalf("other org: %q", name)
		}
		id := created.ID()
		if name, _ := s.FindProjectUsingPublicURL(ctx, p.OrgID, "https://shared.example.com", &id); name != "" {
			t.Fatalf("excluded: %q", name)
		}
	})

	t.Run("the managed gateway is created once, listed first and can be excluded", func(t *testing.T) {
		p := newProject(t, "")
		if _, err := s.Create(ctx, models.NewGateway(p.ID, "a-first", nil, "https://one.example.com", 0)); err != nil {
			t.Fatal(err)
		}
		if created, err := s.EnsureManaged(ctx, p.ID); err != nil || !created {
			t.Fatalf("ensure: %v %v", created, err)
		}
		if created, err := s.EnsureManaged(ctx, p.ID); err != nil || created {
			t.Fatalf("ensure again: %v %v", created, err)
		}
		list, total, err := s.List(ctx, store.ListFilter{ProjectID: p.ID, OrderBy: proxystore.OrderByName, Limit: 10, From: pgtx.Primary})
		if err != nil || total != 2 || len(list) != 2 || !list[0].IsManaged() || list[0].TokenVersion() != 0 || list[0].Name() != models.ManagedName {
			t.Fatalf("list: %v %d %+v", err, total, list)
		}
		list, total, err = s.List(ctx, store.ListFilter{ProjectID: p.ID, Limit: 10, ExcludeManaged: true, From: pgtx.Primary})
		if err != nil || total != 1 || list[0].Name() != "a-first" {
			t.Fatalf("list without managed: %v %d %+v", err, total, list)
		}
		if n, err := s.CountByProject(ctx, p.ID); err != nil || n != 2 {
			t.Fatalf("count: %d %v", n, err)
		}
	})

	t.Run("search, order and paging", func(t *testing.T) {
		p := newProject(t, "")
		for _, name := range []string{"b-gw", "a-gw", "c-other"} {
			if _, err := s.Create(ctx, models.NewGateway(p.ID, name, nil, "https://"+name+".example.com", 0)); err != nil {
				t.Fatal(err)
			}
		}
		list, total, err := s.List(ctx, store.ListFilter{ProjectID: p.ID, Search: "gw", OrderBy: proxystore.OrderByName, Limit: 1, Offset: 1, From: pgtx.Primary})
		if err != nil || total != 2 || len(list) != 1 || list[0].Name() != "b-gw" {
			t.Fatalf("list: %v %d %+v", err, total, list)
		}
	})

	t.Run("save, lock and delete", func(t *testing.T) {
		p := newProject(t, "")
		created, err := s.Create(ctx, models.NewGateway(p.ID, "edge", nil, "https://old.example.com", 0))
		if err != nil {
			t.Fatal(err)
		}
		url, interval := "https://new.example.com", 30
		created.Apply(models.Update{PublicURL: &url, PollInterval: &interval})
		created.RotateToken()
		saved, err := s.Save(ctx, created)
		if err != nil || saved == nil || *saved.PublicURL() != url || saved.PollInterval() != 30 || saved.TokenVersion() != 2 || saved.OrgID() != p.OrgID {
			t.Fatalf("save: %v %+v", err, saved)
		}
		if ok, err := s.LockForUpdate(ctx, created.ID()); !ok || err != nil {
			t.Fatalf("lock: %v %v", ok, err)
		}
		if err := s.Delete(ctx, created.ID()); err != nil {
			t.Fatal(err)
		}
		if g, err := s.FindInProject(ctx, created.ID(), p.ID, pgtx.Primary); g != nil || err != nil {
			t.Fatalf("after delete: %v %v", g, err)
		}
	})
}
