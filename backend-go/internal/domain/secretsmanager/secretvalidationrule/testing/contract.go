package secretvalidationruletest

import (
	"context"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretvalidationrule/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretvalidationrule/store"
)

// Fixtures are rows the contract needs: a live project and one of its environments.
type Fixtures struct {
	ProjectID string
	Env       models.Environment
}

func ptr[T any](v T) *T { return &v }

func RunStoreContract(t *testing.T, s store.Store, fx Fixtures) {
	t.Helper()
	ctx := context.Background()
	newRule := func(kind models.Type, envID *uuid.UUID) *models.Rule {
		t.Helper()
		rule, err := s.Create(ctx, store.NewRule{Name: "rule-" + uuid.NewString()[:8], ProjectID: fx.ProjectID, EnvID: envID,
			SecretPath: "/", Type: kind, IsActive: true, EncryptedInputs: []byte("cipher")})
		if err != nil || rule == nil {
			t.Fatalf("create: %v", err)
		}
		return rule
	}

	t.Run("create joins the environment", func(t *testing.T) {
		rule := newRule(models.TypeStaticSecrets, &fx.Env.ID)
		got, err := s.FindByID(ctx, rule.ID())
		if err != nil || got == nil || got.Record().Environment == nil || got.Record().Environment.Slug != fx.Env.Slug ||
			string(got.Record().EncryptedInputs) != "cipher" {
			t.Fatalf("find: %+v %v", got, err)
		}
	})

	t.Run("missing rule is nil", func(t *testing.T) {
		if got, err := s.FindByID(ctx, uuid.New()); got != nil || err != nil {
			t.Fatalf("want nil, got %v %v", got, err)
		}
	})

	t.Run("list filters by type and activity; count buckets by environment", func(t *testing.T) {
		before, _ := s.CountInEnv(ctx, fx.ProjectID, nil)
		rotation := newRule(models.TypeSecretRotations, nil)
		if _, err := s.Update(ctx, rotation.ID(), store.Patch{IsActive: ptr(false), EncryptedInputs: []byte("x")}); err != nil {
			t.Fatal(err)
		}
		kind := models.TypeSecretRotations
		all, _ := s.List(ctx, store.Filter{ProjectID: fx.ProjectID, Type: &kind})
		active, _ := s.List(ctx, store.Filter{ProjectID: fx.ProjectID, Type: &kind, ActiveOnly: true})
		if len(all) != 1 || len(active) != 0 {
			t.Fatalf("list: %d all, %d active", len(all), len(active))
		}
		if n, _ := s.CountInEnv(ctx, fx.ProjectID, nil); n != before+1 {
			t.Fatalf("count: %d", n)
		}
	})

	t.Run("update moves the rule and delete removes it", func(t *testing.T) {
		rule := newRule(models.TypeDynamicSecrets, &fx.Env.ID)
		desc := ptr("described")
		got, err := s.Update(ctx, rule.ID(), store.Patch{SetEnv: true, Description: &desc, SecretPath: ptr("/a/**"), EncryptedInputs: []byte("new")})
		if err != nil || got.Record().Environment != nil || *got.Record().Description != "described" || got.Record().SecretPath != "/a/**" ||
			string(got.Record().EncryptedInputs) != "new" || got.Name() != rule.Name() {
			t.Fatalf("update: %+v %v", got, err)
		}
		if err := s.Delete(ctx, rule.ID()); err != nil {
			t.Fatal(err)
		}
		if got, _ := s.FindByID(ctx, rule.ID()); got != nil {
			t.Fatal("deleted rule still found")
		}
	})
}
