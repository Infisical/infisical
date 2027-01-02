package hsmconnectortest

import (
	"errors"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/hsmconnector/models"
	"github.com/infisical/api/internal/domain/certificates/hsmconnector/store"
)

// Fixture is a project and a gateway pool a connector can point at (real rows for Postgres, any IDs for the fake).
type Fixture struct {
	ProjectID     string
	GatewayPoolID uuid.UUID
}

func newConnector(t *testing.T, fx Fixture, name string) *models.Connector {
	t.Helper()
	connector, err := models.New(models.NewInput{
		Name: name, ProjectID: fx.ProjectID, GatewayPoolID: &fx.GatewayPoolID, EncryptedCredentials: []byte("sealed"),
	})
	if err != nil {
		t.Fatal(err)
	}
	return connector
}

// RunStoreContract is the behaviour every store.Store must have.
func RunStoreContract(t *testing.T, s store.Store, newFixture func(t *testing.T) Fixture) {
	t.Helper()
	ctx := t.Context()

	t.Run("create then find and list newest first", func(t *testing.T) {
		fx := newFixture(t)
		first, err := s.Create(ctx, newConnector(t, fx, "first"))
		if err != nil {
			t.Fatal(err)
		}
		rec := first.Record()
		if rec.CreatedAt.IsZero() || rec.Name != "first" || rec.Description != nil || rec.GatewayID != nil ||
			rec.GatewayPoolID == nil || *rec.GatewayPoolID != fx.GatewayPoolID || string(rec.EncryptedCredentials) != "sealed" {
			t.Fatalf("unexpected created connector: %+v", rec)
		}
		second, err := s.Create(ctx, newConnector(t, fx, "second"))
		if err != nil {
			t.Fatal(err)
		}
		found, err := s.FindByID(ctx, rec.ID)
		if err != nil || found == nil || found.ID() != rec.ID {
			t.Fatalf("FindByID: %+v %v", found, err)
		}
		listed, err := s.ListByProject(ctx, fx.ProjectID)
		if err != nil || len(listed) != 2 || listed[0].ID() != second.ID() || listed[1].ID() != first.ID() {
			t.Fatalf("ListByProject: %+v %v", listed, err)
		}
	})

	t.Run("a name is unique within a project", func(t *testing.T) {
		fx, other := newFixture(t), newFixture(t)
		if _, err := s.Create(ctx, newConnector(t, fx, "hsm")); err != nil {
			t.Fatal(err)
		}
		if _, err := s.Create(ctx, newConnector(t, fx, "hsm")); !errors.Is(err, store.ErrNameTaken) {
			t.Fatalf("duplicate name: got %v", err)
		}
		if _, err := s.Create(ctx, newConnector(t, other, "hsm")); err != nil {
			t.Fatalf("same name in another project: %v", err)
		}
		if listed, _ := s.ListByProject(ctx, fx.ProjectID); len(listed) != 1 {
			t.Fatalf("rejected create left %d connectors", len(listed))
		}
	})

	t.Run("missing rows are nil without error", func(t *testing.T) {
		fx := newFixture(t)
		if got, err := s.FindByID(ctx, uuid.New()); got != nil || err != nil {
			t.Fatalf("FindByID: %+v %v", got, err)
		}
		if got, err := s.Save(ctx, newConnector(t, fx, "never-stored")); got != nil || err != nil {
			t.Fatalf("Save: %+v %v", got, err)
		}
		if err := s.Delete(ctx, uuid.New()); err != nil {
			t.Fatalf("Delete: %v", err)
		}
	})

	t.Run("save writes the mutable fields", func(t *testing.T) {
		fx := newFixture(t)
		created, err := s.Create(ctx, newConnector(t, fx, "before"))
		if err != nil {
			t.Fatal(err)
		}
		created.Rename("after")
		created.Describe("primary slot")
		created.ReplaceCredentials([]byte("resealed"))
		saved, err := s.Save(ctx, created)
		if err != nil || saved == nil {
			t.Fatalf("Save: %+v %v", saved, err)
		}
		rec := saved.Record()
		if rec.Name != "after" || rec.Description == nil || *rec.Description != "primary slot" ||
			string(rec.EncryptedCredentials) != "resealed" || rec.ProjectID != fx.ProjectID {
			t.Fatalf("unexpected saved connector: %+v", rec)
		}
	})

	t.Run("an unreferenced connector has no linked resources and can be deleted", func(t *testing.T) {
		fx := newFixture(t)
		created, err := s.Create(ctx, newConnector(t, fx, "unused"))
		if err != nil {
			t.Fatal(err)
		}
		certs, err := s.CountCertificates(ctx, created.ID())
		if err != nil || certs != 0 {
			t.Fatalf("CountCertificates: %d %v", certs, err)
		}
		cas, err := s.CountCertificateAuthorities(ctx, created.ID())
		if err != nil || cas != 0 {
			t.Fatalf("CountCertificateAuthorities: %d %v", cas, err)
		}
		linked, err := s.ListLinkedResources(ctx, created.ID(), store.LinkedResourcesFilter{Limit: 20, IncludeCertificateAuthorities: true})
		if err != nil || linked.TotalCount != 0 || linked.Certificates == nil || len(linked.Certificates) != 0 ||
			linked.CertificateAuthorities == nil || len(linked.CertificateAuthorities) != 0 {
			t.Fatalf("ListLinkedResources: %+v %v", linked, err)
		}
		if err := s.DetachDeletedCertificates(ctx, created.ID()); err != nil {
			t.Fatal(err)
		}
		if err := s.Delete(ctx, created.ID()); err != nil {
			t.Fatal(err)
		}
		if got, err := s.FindByID(ctx, created.ID()); got != nil || err != nil {
			t.Fatalf("FindByID after delete: %+v %v", got, err)
		}
	})
}
