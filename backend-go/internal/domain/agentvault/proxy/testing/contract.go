package proxytest

import (
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/agentvault/proxy/models"
	"github.com/infisical/api/internal/domain/agentvault/proxy/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// NewProxy builds a proxy with a real generated CA.
func NewProxy(t *testing.T, projectID, name string) *models.Proxy {
	t.Helper()
	ca, err := models.GenerateRootCa(time.Now())
	if err != nil {
		t.Fatal(err)
	}
	p, err := models.NewProxy(projectID, name, nil, models.Settings{}, models.RootCa{
		Certificate: ca.Certificate, EncryptedPrivateKey: []byte("sealed"), Fingerprint: ca.Fingerprint, ExpiresAt: ca.ExpiresAt,
	})
	if err != nil {
		t.Fatal(err)
	}
	return p
}

// RunStoreContract is the behaviour every store.Store must have. newProject returns the ID of a project the
// store can attach proxies to.
func RunStoreContract(t *testing.T, s store.Store, newProject func(t *testing.T) string) {
	t.Helper()
	ctx := t.Context()

	t.Run("create then find", func(t *testing.T) {
		project := newProject(t)
		created, err := s.Create(ctx, NewProxy(t, project, "edge"))
		if err != nil {
			t.Fatal(err)
		}
		rec := created.Record()
		if rec.CreatedAt.IsZero() || rec.TokenVersion != 1 || rec.TrafficPolicy != models.TrafficPolicyAnyHost || rec.PollInterval != 60 {
			t.Fatalf("unexpected created proxy: %+v", rec)
		}
		found, err := s.FindInProject(ctx, created.ID(), project, pgtx.Primary)
		if err != nil || found == nil || found.Name() != "edge" || string(found.Record().EncryptedRootCaPrivateKey) != "sealed" {
			t.Fatalf("find: %v %+v", err, found)
		}
		byName, err := s.FindByName(ctx, project, "edge")
		if err != nil || byName == nil || byName.ID() != created.ID() {
			t.Fatalf("find by name: %v %+v", err, byName)
		}
	})

	t.Run("absent rows return nil", func(t *testing.T) {
		project := newProject(t)
		other := newProject(t)
		created, err := s.Create(ctx, NewProxy(t, project, "edge"))
		if err != nil {
			t.Fatal(err)
		}
		if p, err := s.FindInProject(ctx, created.ID(), other, pgtx.Primary); p != nil || err != nil {
			t.Fatalf("other project: %v %v", p, err)
		}
		if p, err := s.FindInProject(ctx, uuid.New(), project, pgtx.Primary); p != nil || err != nil {
			t.Fatalf("unknown id: %v %v", p, err)
		}
		if p, err := s.FindByName(ctx, project, "nope"); p != nil || err != nil {
			t.Fatalf("unknown name: %v %v", p, err)
		}
	})

	t.Run("duplicate name is ErrNameTaken on create and rename", func(t *testing.T) {
		project := newProject(t)
		if _, err := s.Create(ctx, NewProxy(t, project, "a")); err != nil {
			t.Fatal(err)
		}
		if _, err := s.Create(ctx, NewProxy(t, project, "a")); !errors.Is(err, store.ErrNameTaken) {
			t.Fatalf("create: %v", err)
		}
		b, err := s.Create(ctx, NewProxy(t, project, "b"))
		if err != nil {
			t.Fatal(err)
		}
		name := "a"
		if err := b.Apply(models.Update{Name: &name}); err != nil {
			t.Fatal(err)
		}
		if _, err := s.Save(ctx, b); !errors.Is(err, store.ErrNameTaken) {
			t.Fatalf("save: %v", err)
		}
		if n, _ := s.CountByProject(ctx, project); n != 2 {
			t.Fatalf("count = %d", n)
		}
	})

	t.Run("save persists settings and token state", func(t *testing.T) {
		project := newProject(t)
		p, err := s.Create(ctx, NewProxy(t, project, "edge"))
		if err != nil {
			t.Fatal(err)
		}
		policy, hosts, poll := models.TrafficPolicyServiceHosts, "api.example.com", 120
		hostsPtr := &hosts
		if err := p.Apply(models.Update{TrafficPolicy: &policy, AllowedHosts: &hostsPtr, PollInterval: &poll}); err != nil {
			t.Fatal(err)
		}
		p.RevokeAccess()
		saved, err := s.Save(ctx, p)
		if err != nil {
			t.Fatal(err)
		}
		rec := saved.Record()
		if rec.TrafficPolicy != models.TrafficPolicyBundleHosts || *rec.AllowedHosts != hosts || rec.PollInterval != 120 || rec.TokenVersion != 2 {
			t.Fatalf("unexpected saved proxy: %+v", rec)
		}
		if saved.TrafficPolicyView() != models.TrafficPolicyServiceHosts {
			t.Fatalf("view = %s", saved.TrafficPolicyView())
		}
	})

	t.Run("list filters, orders and pages", func(t *testing.T) {
		project := newProject(t)
		for _, name := range []string{"charlie", "alpha", "bravo"} {
			if _, err := s.Create(ctx, NewProxy(t, project, name)); err != nil {
				t.Fatal(err)
			}
		}
		got, total, err := s.List(ctx, store.ListFilter{ProjectID: project, OrderBy: store.OrderByName, Limit: 2})
		if err != nil || total != 3 || len(got) != 2 || got[0].Name() != "alpha" || got[1].Name() != "bravo" {
			t.Fatalf("list: %v %d %+v", err, total, got)
		}
		got, total, err = s.List(ctx, store.ListFilter{ProjectID: project, OrderBy: store.OrderByName, Descending: true, Limit: 10, Offset: 1})
		if err != nil || total != 3 || len(got) != 2 || got[0].Name() != "bravo" {
			t.Fatalf("list desc: %v %d %+v", err, total, got)
		}
		got, total, err = s.List(ctx, store.ListFilter{ProjectID: project, Search: "RAV", Limit: 10})
		if err != nil || total != 1 || got[0].Name() != "bravo" {
			t.Fatalf("search: %v %d %+v", err, total, got)
		}
	})

	t.Run("delete removes the row", func(t *testing.T) {
		project := newProject(t)
		p, err := s.Create(ctx, NewProxy(t, project, "edge"))
		if err != nil {
			t.Fatal(err)
		}
		if err := s.Delete(ctx, p.ID()); err != nil {
			t.Fatal(err)
		}
		if found, _ := s.FindInProject(ctx, p.ID(), project, pgtx.Primary); found != nil {
			t.Fatal("still there")
		}
	})
}
