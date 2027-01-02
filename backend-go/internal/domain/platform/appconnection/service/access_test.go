package service_test

import (
	"context"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/service"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestConnectForProject(t *testing.T) {
	ctx := context.Background()
	deny := map[service.Action]bool{service.ActionConnect: true}

	t.Run("org connection without Connect permission", func(t *testing.T) {
		f := newFixture(t)
		created := f.create(t, service.CreateInput{Name: "org"})
		f.perms.org.denied = deny
		_, err := f.svc.ConnectForProject(ctx, f.actor, created.ID, projectA, plainProvider)
		assertError(t, err, http.StatusForbidden, "connect")
	})
	t.Run("project connection without Connect permission", func(t *testing.T) {
		f := newFixture(t)
		created := f.create(t, service.CreateInput{Name: "project", ProjectID: projectA})
		f.perms.projects[projectA].denied = deny
		_, err := f.svc.ConnectForProject(ctx, f.actor, created.ID, projectA, plainProvider)
		assertError(t, err, http.StatusForbidden, "connect")
	})
	t.Run("project connection from another project, even with Connect there", func(t *testing.T) {
		f := newFixture(t)
		created := f.create(t, service.CreateInput{Name: "project", ProjectID: projectA})
		_, err := f.svc.ConnectForProject(ctx, f.actor, created.ID, projectB, plainProvider)
		assertError(t, err, http.StatusBadRequest, `from project with ID "project-a" to project with ID "project-b"`)
	})
	t.Run("project connection in the same project with Connect passes", func(t *testing.T) {
		f := newFixture(t)
		created := f.create(t, service.CreateInput{Name: "project", ProjectID: projectA})
		connection, err := f.svc.ConnectForProject(ctx, f.actor, created.ID, projectA, plainProvider)
		if err != nil || connection.Credentials["apiKey"] != "sk-1" || connection.ProjectType != "secret-manager" {
			t.Fatalf("ConnectForProject: %+v, %v", connection, err)
		}
	})
	t.Run("org connection with Connect passes", func(t *testing.T) {
		f := newFixture(t)
		created := f.create(t, service.CreateInput{Name: "org"})
		if _, err := f.svc.ConnectForProject(ctx, f.actor, created.ID, projectA, otherProvider, plainProvider); err != nil {
			t.Fatalf("ConnectForProject: %v", err)
		}
	})
	t.Run("connection of the wrong type, even with Connect", func(t *testing.T) {
		f := newFixture(t)
		created := f.create(t, service.CreateInput{Name: "org"})
		_, err := f.svc.ConnectForProject(ctx, f.actor, created.ID, projectA, otherProvider, gatewayProvider)
		assertError(t, err, http.StatusBadRequest, "cannot be used to connect to SentinelOne or Kubernetes")
	})
	t.Run("enterprise provider off plan", func(t *testing.T) {
		f := newFixture(t)
		f.plan.features.EnterpriseAppConnections = true
		created := f.create(t, service.CreateInput{Name: "oci", App: paidProvider, Method: "api-key"})
		f.plan.features.EnterpriseAppConnections = false
		_, err := f.svc.Connect(ctx, f.actor, created.ID, paidProvider)
		assertError(t, err, http.StatusBadRequest, "Failed to connect app due to plan restriction.")
	})
}

func TestListAvailable(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t)
	f.create(t, service.CreateInput{Name: "zeta"})
	blocked := f.create(t, service.CreateInput{Name: "blocked"})
	f.create(t, service.CreateInput{Name: "alpha", ProjectID: projectA})
	f.create(t, service.CreateInput{Name: "elsewhere", ProjectID: projectB})
	f.perms.org.deniedIDs = map[string]bool{blocked.ID.String(): true}

	available, err := f.svc.ListAvailable(ctx, f.actor, plainProvider, projectA)
	if err != nil {
		t.Fatalf("ListAvailable: %v", err)
	}
	if len(available) != 2 || available[0].Name != "alpha" || available[1].Name != "zeta" {
		t.Fatalf("available: %+v", available)
	}
	if available[0].EncryptedCredentials != nil {
		t.Fatal("a summary carries sealed credentials")
	}

	_, err = f.svc.ListAvailable(ctx, f.actor, plainProvider, "missing")
	assertError(t, err, http.StatusNotFound, "Project with ID 'missing' not found")

	f.perms.projects[projectA].denied = map[service.Action]bool{service.ActionConnect: true}
	_, err = f.svc.ListAvailable(ctx, f.actor, plainProvider, projectA)
	assertError(t, err, http.StatusForbidden, "connect")
}

func TestSaveRefreshedCredentials(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t)
	created := f.create(t, service.CreateInput{Name: "openai"})

	if err := f.svc.SaveRefreshedCredentials(ctx, created.ID, models.Credentials{"apiKey": "stale"}, "not-the-current-hash"); err != nil {
		t.Fatalf("SaveRefreshedCredentials: %v", err)
	}
	revealed, _ := f.svc.Reveal(ctx, created.ID, pgtx.Primary)
	if revealed.Credentials["apiKey"] != "sk-1" {
		t.Fatalf("a refresh based on replaced credentials overwrote them: %v", revealed.Credentials)
	}

	if err := f.svc.SaveRefreshedCredentials(ctx, created.ID, models.Credentials{"apiKey": "fresh"}, created.CredentialsHash); err != nil {
		t.Fatalf("SaveRefreshedCredentials: %v", err)
	}
	revealed, _ = f.svc.Reveal(ctx, created.ID, pgtx.Primary)
	if revealed.Credentials["apiKey"] != "fresh" {
		t.Fatalf("credentials are %v, want the refreshed ones", revealed.Credentials)
	}

	if err := f.svc.SaveRefreshedCredentials(ctx, uuid.New(), models.Credentials{}, ""); err != nil {
		t.Fatalf("a missing connection is an error: %v", err)
	}
}

type jobSlots map[string]int64

func (s jobSlots) IncrementIfUnderLimit(_ context.Context, key string, limit int64, _ time.Duration) (bool, error) {
	if s[key] >= limit {
		return false, nil
	}
	s[key]++
	return true, nil
}

func (s jobSlots) DecrementOrDelete(_ context.Context, key string) error {
	if s[key] <= 1 {
		delete(s, key)
	} else {
		s[key]--
	}
	return nil
}

func TestJobSlots(t *testing.T) {
	ctx := context.Background()
	slots := jobSlots{}
	svc := service.New(ctx, discardLogger(), &service.Deps{JobSlots: slots})
	id := uuid.New()
	connectionKey := "app-connection-concurrency-" + id.String()

	for i := 0; i < 3; i++ {
		if claimed, _ := svc.TryClaimJobSlot(ctx, id, "DB.example.com"); !claimed {
			t.Fatalf("claim %d was refused", i+1)
		}
	}
	if claimed, _ := svc.TryClaimJobSlot(ctx, id, "db.example.com"); claimed {
		t.Fatal("a fourth job on one host was allowed")
	}
	if slots[connectionKey] != 3 || slots[connectionKey+"-db.example.com"] != 3 {
		t.Fatalf("a refused claim left its connection slot behind: %v", slots)
	}
	if claimed, _ := svc.TryClaimJobSlot(ctx, id, "other.example.com"); !claimed {
		t.Fatal("another host was refused")
	}
	for _, host := range []string{"db.example.com", "db.example.com", "db.example.com", "other.example.com"} {
		if err := svc.ReleaseJobSlot(ctx, id, host); err != nil {
			t.Fatal(err)
		}
	}
	if len(slots) != 0 {
		t.Fatalf("released slots remain: %v", slots)
	}
}
