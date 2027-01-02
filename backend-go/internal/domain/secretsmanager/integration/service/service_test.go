package service_test

import (
	"context"
	"errors"
	"log/slog"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/integration/models"
	"github.com/infisical/api/internal/domain/secretsmanager/integration/service"
	integrationtest "github.com/infisical/api/internal/domain/secretsmanager/integration/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

var errDenied = errutil.Forbidden("denied")

type ability struct {
	allowed    map[service.Action]bool
	readSecret bool
}

func (a ability) AssertIntegrations(action service.Action) error {
	if a.allowed[action] {
		return nil
	}
	return errDenied
}
func (a ability) AssertSecretReadValue(string, string) error {
	if a.readSecret {
		return nil
	}
	return errDenied
}

type permission struct{ ability ability }

func (p permission) SecretsAbility(context.Context, *auth.Identity, string) (service.Ability, error) {
	return p.ability, nil
}

type folders map[string]models.Environment

func (f folders) FindBySecretPath(_ context.Context, _, environment, secretPath string) (*service.Folder, error) {
	env, ok := f[environment+":"+secretPath]
	if !ok {
		return nil, nil
	}
	return &service.Folder{Environment: env}, nil
}

type syncQueue struct{ requests []service.SyncRequest }

func (q *syncQueue) EnqueueIntegrationSync(_ context.Context, req service.SyncRequest) error {
	q.requests = append(q.requests, req)
	return nil
}

type credentials string

func (c credentials) AWSAssumeRoleARN(context.Context, string, string) (string, error) {
	return string(c), nil
}

var (
	dev  = models.Environment{ID: uuid.NewString(), Slug: "dev", Name: "Development"}
	prod = models.Environment{ID: uuid.NewString(), Slug: "prod", Name: "Production"}
)

type env struct {
	svc   *service.Service
	store *integrationtest.FakeStore
	queue *syncQueue
	in    *models.Integration
}

func setup(t *testing.T, a ability) env {
	t.Helper()
	store := integrationtest.NewFakeStore()
	in := &models.Integration{ID: uuid.NewString(), ProjectID: "p1", Kind: models.KindAWSSecretManager,
		IntegrationAuthID: uuid.NewString(), Environment: dev, SecretPath: "/", IsActive: true,
		Metadata: map[string]any{"secretPrefix": "A_"}}
	store.Seed(in)
	q := &syncQueue{}
	svc := service.New(context.Background(), slog.New(slog.DiscardHandler), &service.Deps{
		Store: store, Permission: permission{a}, Sync: q, Credentials: credentials("arn:aws:iam::1:role/deployer"),
		Folders: folders{"dev:/": dev, "prod:/app": prod},
	})
	return env{svc: svc, store: store, queue: q, in: in}
}

var all = ability{allowed: map[service.Action]bool{service.ActionRead: true, service.ActionEdit: true, service.ActionDelete: true}, readSecret: true}
var actor = &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New()}

func assertUnchanged(t *testing.T, e env) {
	t.Helper()
	got, _ := e.store.FindByID(context.Background(), e.in.ID)
	if got == nil || got.Environment != dev || got.SecretPath != "/" || got.Metadata["secretPrefix"] != "A_" || got.App != nil {
		t.Fatalf("integration changed: %+v", got)
	}
	if len(e.queue.requests) != 0 {
		t.Fatalf("sync enqueued: %+v", e.queue.requests)
	}
}

func TestMissingIntegrationIsNotFoundBeforePermission(t *testing.T) {
	e := setup(t, ability{})
	_, err := e.svc.Get(context.Background(), actor, "missing")
	var apiErr *errutil.Error
	if !errors.As(err, &apiErr) || apiErr.Message != "Integration with ID 'missing' not found" {
		t.Fatalf("err = %v", err)
	}
}

func TestUpdateRetargetsMergesMetadataAndSyncs(t *testing.T) {
	e := setup(t, all)
	envSlug, app := "prod", "my-app"
	got, err := e.svc.Update(context.Background(), actor, e.in.ID, &models.Retarget{
		Environment: &envSlug, SecretPath: "/app", App: &app, Metadata: map[string]any{"secretSuffix": "_B"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if got.Environment != prod || got.SecretPath != "/app" || *got.App != "my-app" ||
		got.Metadata["secretPrefix"] != "A_" || got.Metadata["secretSuffix"] != "_B" {
		t.Fatalf("updated = %+v", got)
	}
	if len(e.queue.requests) != 1 || e.queue.requests[0] != (service.SyncRequest{ProjectID: "p1", Environment: "prod", SecretPath: "/app"}) {
		t.Fatalf("sync = %+v", e.queue.requests)
	}
}

func TestUpdateRejectionsLeaveStateUnchanged(t *testing.T) {
	envSlug := "prod"
	cases := map[string]struct {
		a      ability
		change *models.Retarget
	}{
		"no edit permission":     {ability{allowed: map[service.Action]bool{service.ActionRead: true}, readSecret: true}, &models.Retarget{SecretPath: "/"}},
		"cannot read new folder": {ability{allowed: all.allowed}, &models.Retarget{Environment: &envSlug, SecretPath: "/app"}},
		"folder does not exist":  {all, &models.Retarget{Environment: &envSlug, SecretPath: "/missing"}},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			e := setup(t, tc.a)
			if _, err := e.svc.Update(context.Background(), actor, e.in.ID, tc.change); err == nil {
				t.Fatal("expected an error")
			}
			assertUnchanged(t, e)
		})
	}
}

func TestUpdateMissingFolderMessage(t *testing.T) {
	e := setup(t, all)
	envSlug := "prod"
	_, err := e.svc.Update(context.Background(), actor, e.in.ID, &models.Retarget{Environment: &envSlug, SecretPath: "/missing"})
	var apiErr *errutil.Error
	if !errors.As(err, &apiErr) || apiErr.Message != "Folder with path '/missing' not found in environment with slug 'prod'" {
		t.Fatalf("err = %v", err)
	}
}

func TestSyncEnqueuesManualSync(t *testing.T) {
	e := setup(t, all)
	if _, err := e.svc.Sync(context.Background(), actor, e.in.ID); err != nil {
		t.Fatal(err)
	}
	want := service.SyncRequest{ProjectID: "p1", Environment: "dev", SecretPath: "/", IsManual: true, ActorID: actor.ActorID.String()}
	if len(e.queue.requests) != 1 || e.queue.requests[0] != want {
		t.Fatalf("sync = %+v", e.queue.requests)
	}
}

func TestSyncWithoutReadPermissionEnqueuesNothing(t *testing.T) {
	e := setup(t, ability{})
	if _, err := e.svc.Sync(context.Background(), actor, e.in.ID); !errors.Is(err, errDenied) {
		t.Fatalf("err = %v", err)
	}
	assertUnchanged(t, e)
}

func TestDelete(t *testing.T) {
	e := setup(t, ability{allowed: map[service.Action]bool{service.ActionRead: true}})
	if _, err := e.svc.Delete(context.Background(), actor, e.in.ID, false); !errors.Is(err, errDenied) {
		t.Fatalf("err = %v", err)
	}
	assertUnchanged(t, e)

	e = setup(t, all)
	if _, err := e.svc.Delete(context.Background(), actor, e.in.ID, true); err == nil {
		t.Fatal("deleting provider secrets should be refused until ported")
	}
	assertUnchanged(t, e)

	deleted, err := e.svc.Delete(context.Background(), actor, e.in.ID, false)
	if err != nil || deleted.ID != e.in.ID {
		t.Fatalf("Delete = %v, %v", deleted, err)
	}
	if got, _ := e.store.FindByID(context.Background(), e.in.ID); got != nil {
		t.Fatal("integration still present")
	}
}

func TestAWSIAMRoleIsTheRoleName(t *testing.T) {
	e := setup(t, all)
	role, err := e.svc.AWSIAMRole(context.Background(), actor, e.in.ID)
	if err != nil || role == nil || *role != "deployer" {
		t.Fatalf("role = %v, %v", role, err)
	}
}
