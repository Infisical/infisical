package integrationtest

import (
	"context"
	"testing"

	"github.com/infisical/api/internal/domain/secretsmanager/integration/models"
	"github.com/infisical/api/internal/domain/secretsmanager/integration/store"
)

// Fixture is an existing integration in one environment and a second environment of the same
// project to retarget it to.
type Fixture struct {
	Integration *models.Integration
	Other       models.Environment
}

// RunStoreContract checks s against the behavior the service relies on. newFixture must create
// a fresh integration each call.
func RunStoreContract(t *testing.T, s store.Store, newFixture func(t *testing.T) Fixture) {
	ctx := context.Background()

	t.Run("FindByID returns the integration with its environment", func(t *testing.T) {
		fx := newFixture(t)
		got, err := s.FindByID(ctx, fx.Integration.ID)
		if err != nil || got == nil {
			t.Fatalf("FindByID: %v, %v", got, err)
		}
		if got.Environment != fx.Integration.Environment || got.ProjectID != fx.Integration.ProjectID ||
			got.Kind != fx.Integration.Kind || got.SecretPath != fx.Integration.SecretPath {
			t.Fatalf("FindByID = %+v, want %+v", got, fx.Integration)
		}
	})

	t.Run("missing ids are nil, not errors", func(t *testing.T) {
		const missing = "00000000-0000-4000-8000-000000000000"
		if got, err := s.FindByID(ctx, missing); got != nil || err != nil {
			t.Fatalf("FindByID(missing) = %v, %v", got, err)
		}
		if got, err := s.FindByID(ctx, "not-a-uuid"); got != nil || err != nil {
			t.Fatalf("FindByID(not-a-uuid) = %v, %v", got, err)
		}
		if got, err := s.Delete(ctx, missing); got != nil || err != nil {
			t.Fatalf("Delete(missing) = %v, %v", got, err)
		}
	})

	t.Run("SaveTarget persists the new folder and settings", func(t *testing.T) {
		fx := newFixture(t)
		in, err := s.FindByID(ctx, fx.Integration.ID)
		if err != nil || in == nil {
			t.Fatalf("FindByID: %v, %v", in, err)
		}
		app, active := "new-app", false
		in.Retarget(&models.Retarget{SecretPath: "/nested", App: &app, IsActive: &active,
			Metadata: map[string]any{"secretPrefix": "P_"}}, fx.Other)
		if _, err := s.SaveTarget(ctx, in); err != nil {
			t.Fatalf("SaveTarget: %v", err)
		}
		got, err := s.FindByID(ctx, fx.Integration.ID)
		if err != nil || got == nil {
			t.Fatalf("FindByID: %v, %v", got, err)
		}
		if got.Environment != fx.Other || got.SecretPath != "/nested" || got.IsActive || got.App == nil || *got.App != "new-app" {
			t.Fatalf("after SaveTarget = %+v", got)
		}
		if got.Metadata["secretPrefix"] != "P_" {
			t.Fatalf("metadata = %v", got.Metadata)
		}
	})

	t.Run("Delete removes and returns the integration", func(t *testing.T) {
		fx := newFixture(t)
		deleted, err := s.Delete(ctx, fx.Integration.ID)
		if err != nil || deleted == nil || deleted.ID != fx.Integration.ID || deleted.Environment != fx.Integration.Environment {
			t.Fatalf("Delete = %+v, %v", deleted, err)
		}
		if got, err := s.FindByID(ctx, fx.Integration.ID); err != nil || got != nil {
			t.Fatalf("still present after Delete")
		}
	})
}
