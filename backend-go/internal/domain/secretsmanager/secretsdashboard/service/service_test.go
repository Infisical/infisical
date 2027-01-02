package service_test

import (
	"context"
	"io"
	"log/slog"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsdashboard/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type secrets struct{ err error }

func (s secrets) SecretValue(_ context.Context, _ *auth.Identity, q service.SecretQuery) (*service.Secret, error) {
	if s.err != nil {
		return nil, s.err
	}
	value := "shared"
	if q.Personal {
		value = "personal"
	}
	return &service.Secret{ID: "secret-1", Value: value}, nil
}

type recorder struct {
	reads  [][]string
	events []audit.Event
}

func (r *recorder) RecordRead(_ context.Context, _ *auth.Identity, _ string, ids []string) {
	r.reads = append(r.reads, ids)
}

func (r *recorder) Record(_ context.Context, _ *auth.Identity, in *audit.RecordInput) {
	r.events = append(r.events, in.Event)
}

func newService(s service.Secrets, r *recorder) *service.Service {
	return service.New(context.Background(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{Secrets: s, Reads: r, Audit: r})
}

func TestSecretValue(t *testing.T) {
	actor := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New()}
	q := service.SecretQuery{ProjectID: "p", Environment: "dev", SecretPath: "/", SecretKey: "DB"}

	t.Run("shared value is recorded and audited", func(t *testing.T) {
		r := &recorder{}
		secret, err := newService(secrets{}, r).SecretValue(t.Context(), actor, q)
		if err != nil || secret.Value != "shared" {
			t.Fatal(secret, err)
		}
		if len(r.reads) != 1 || r.reads[0][0] != "secret-1" || len(r.events) != 1 ||
			r.events[0].Type != audit.EventTypeDashboardGetSecretValue || r.events[0].Metadata.(map[string]any)["secretId"] != "secret-1" {
			t.Fatalf("reads %v events %v", r.reads, r.events)
		}
	})
	t.Run("personal override is neither recorded nor audited", func(t *testing.T) {
		r := &recorder{}
		personal := q
		personal.Personal = true
		secret, err := newService(secrets{}, r).SecretValue(t.Context(), actor, personal)
		if err != nil || secret.Value != "personal" || len(r.reads) != 0 || len(r.events) != 0 {
			t.Fatal(secret, err, r)
		}
	})
	t.Run("a refused read records nothing", func(t *testing.T) {
		r := &recorder{}
		_, err := newService(secrets{err: errutil.Forbidden("Read value denied")}, r).SecretValue(t.Context(), actor, q)
		if err == nil || len(r.reads) != 0 || len(r.events) != 0 {
			t.Fatal(err, r)
		}
	})
}

type keys struct {
	found []string
	got   *service.KeyQuery
}

func (k *keys) SharedKeyEnvironments(_ context.Context, _ *auth.Identity, q service.KeyQuery) ([]string, error) {
	k.got = &q
	return k.found, nil
}

func TestSecretKeyEnvironments(t *testing.T) {
	actor := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New()}
	k := &keys{found: []string{"prod", "dev"}}
	svc := service.New(context.Background(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{Keys: k})

	got, err := svc.SecretKeyEnvironments(t.Context(), actor, service.KeyQuery{
		ProjectID: "p", Environments: []string{"dev", "staging", "prod"}, SecretPath: "//app//api", SecretKey: "DB",
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 || got[0] != "dev" || got[1] != "prod" {
		t.Fatalf("want request order [dev prod], got %v", got)
	}
	if k.got.SecretPath != "/app/api" {
		t.Fatalf("path not canonicalized: %q", k.got.SecretPath)
	}

	k.found = nil
	got, err = svc.SecretKeyEnvironments(t.Context(), actor, service.KeyQuery{ProjectID: "p", Environments: []string{"dev"}, SecretPath: "/", SecretKey: "DB"})
	if err != nil || got == nil || len(got) != 0 {
		t.Fatalf("want empty non-nil list, got %#v %v", got, err)
	}
}
