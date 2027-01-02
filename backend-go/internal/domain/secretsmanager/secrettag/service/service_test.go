package service_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secrettag/service"
	secrettagtest "github.com/infisical/api/internal/domain/secretsmanager/secrettag/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type fakeDeps struct {
	denied      map[service.Action]bool
	maxTags     *int
	invalidated []string
}

func (f *fakeDeps) AssertTags(_ context.Context, _ *auth.Identity, _ string, action service.Action) error {
	if f.denied[action] {
		return errutil.Forbidden("You are not allowed to %s on secret-tags", action)
	}
	return nil
}

func (f *fakeDeps) MaxTagsPerProject(context.Context, uuid.UUID) (*int, error) { return f.maxTags, nil }

func (f *fakeDeps) InvalidateProject(_ context.Context, projectID string) error {
	f.invalidated = append(f.invalidated, projectID)
	return nil
}

func newService(t *testing.T) (*service.Service, *fakeDeps) {
	t.Helper()
	deps := &fakeDeps{denied: map[service.Action]bool{}}
	svc := service.New(t.Context(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Store: secrettagtest.NewFakeStore(), Permission: deps, Limits: deps, SecretCache: deps,
	})
	return svc, deps
}

var actor = &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()}

func status(err error) int {
	var e *errutil.Error
	if errors.As(err, &e) {
		return e.Status
	}
	var v *errutil.ValidationError
	if errors.As(err, &v) {
		return 422
	}
	return 0
}

func TestCreate_RejectsDuplicateSlugInvalidSlugAndLimit(t *testing.T) {
	svc, deps := newService(t)
	ctx := t.Context()
	created, err := svc.Create(ctx, actor, service.CreateInput{ProjectID: "p1", Slug: "prod", Color: "#000"})
	if err != nil || created.Record().CreatedBy == nil || *created.Record().CreatedBy != actor.ActorID {
		t.Fatalf("create: %+v %v", created, err)
	}
	if _, err := svc.Create(ctx, actor, service.CreateInput{ProjectID: "p1", Slug: "prod"}); status(err) != 400 {
		t.Fatalf("duplicate slug: %v", err)
	}
	if _, err := svc.Create(ctx, actor, service.CreateInput{ProjectID: "p2", Slug: "prod"}); err != nil {
		t.Fatalf("same slug in another project must be allowed: %v", err)
	}
	if _, err := svc.Create(ctx, actor, service.CreateInput{ProjectID: "p1", Slug: "not a slug"}); status(err) != 422 {
		t.Fatalf("invalid slug: %v", err)
	}
	limit := 1
	deps.maxTags = &limit
	if _, err := svc.Create(ctx, actor, service.CreateInput{ProjectID: "p1", Slug: "second"}); status(err) != 400 {
		t.Fatalf("over limit: %v", err)
	}
	if tags, _ := svc.List(ctx, actor, "p1"); len(tags) != 1 {
		t.Fatalf("rejected creates must not write: %d tags", len(tags))
	}
}

func TestUpdateDelete_CheckPermissionAndInvalidateCache(t *testing.T) {
	svc, deps := newService(t)
	ctx := t.Context()
	tag, _ := svc.Create(ctx, actor, service.CreateInput{ProjectID: "p1", Slug: "prod"})
	other, _ := svc.Create(ctx, actor, service.CreateInput{ProjectID: "p1", Slug: "dev"})
	taken, renamed := "dev", "staging"

	if _, err := svc.Update(ctx, actor, service.UpdateInput{ID: tag.ID(), Slug: &taken}); status(err) != 400 {
		t.Fatalf("rename onto existing slug: %v", err)
	}
	deps.denied[service.ActionEdit], deps.denied[service.ActionDelete] = true, true
	if _, err := svc.Update(ctx, actor, service.UpdateInput{ID: tag.ID(), Slug: &renamed}); status(err) != 403 {
		t.Fatalf("update without permission: %v", err)
	}
	if _, err := svc.Delete(ctx, actor, other.ID()); status(err) != 403 {
		t.Fatalf("delete without permission: %v", err)
	}
	if got, _ := svc.GetByID(ctx, actor, tag.ID()); got.Slug() != "prod" || len(deps.invalidated) != 0 {
		t.Fatalf("denied writes must change nothing: %+v %v", got, deps.invalidated)
	}

	deps.denied = map[service.Action]bool{}
	if got, err := svc.Update(ctx, actor, service.UpdateInput{ID: tag.ID(), Slug: &renamed}); err != nil || got.Slug() != "staging" {
		t.Fatalf("update: %+v %v", got, err)
	}
	if _, err := svc.Delete(ctx, actor, other.ID()); err != nil {
		t.Fatal(err)
	}
	if len(deps.invalidated) != 2 {
		t.Fatalf("each write must invalidate the project's secret cache: %v", deps.invalidated)
	}
	if _, err := svc.GetByID(ctx, actor, other.ID()); status(err) != 404 {
		t.Fatalf("deleted tag: %v", err)
	}
	if _, err := svc.GetBySlug(ctx, actor, "p1", "dev"); status(err) != 404 {
		t.Fatalf("deleted tag by slug: %v", err)
	}
}
