package service_test

import (
	"context"
	"errors"
	"log/slog"
	"reflect"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/integrationauth/models"
	"github.com/infisical/api/internal/domain/secretsmanager/integrationauth/service"
	integrationauthtest "github.com/infisical/api/internal/domain/secretsmanager/integrationauth/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/limits"
)

var errDenied = errutil.Forbidden("denied")

// permission grants actions per project.
type permission map[string]map[service.Action]bool

func (p permission) AssertIntegrations(_ context.Context, _ *auth.Identity, projectID string, action service.Action) error {
	if p[projectID][action] {
		return nil
	}
	return errDenied
}

type sealer struct{ legacy bool }

func (s sealer) Seal(plaintext string) (models.Sealed, error) {
	if s.legacy {
		return models.Sealed{Legacy: &models.LegacyCiphertext{Ciphertext: "enc:" + plaintext, IV: "iv", Tag: "tag"}}, nil
	}
	return models.Sealed{KMS: []byte("kms:" + plaintext)}, nil
}

type keys struct {
	sealer sealer
	err    error
}

func (k keys) ProjectSealer(context.Context, string) (service.Sealer, error) { return k.sealer, k.err }

type plan map[string]int

func (p plan) ResourceLimit(limit string) (int, bool) {
	n, ok := p[limit]
	return n, ok
}

type orgLimits struct{ plan plan }

func (l orgLimits) ForOrg(context.Context, uuid.UUID) (limits.Limits, error) {
	return limits.ForPlan(true, l.plan), nil
}

type urls struct{ refused string }

func (u urls) AssertURLAllowed(_ context.Context, raw string) error {
	if raw == u.refused {
		return errutil.BadRequest("Local IPs not allowed as URL")
	}
	return nil
}

var all = map[service.Action]bool{service.ActionRead: true, service.ActionCreate: true, service.ActionEdit: true, service.ActionDelete: true}

type env struct {
	svc   *service.Service
	store *integrationauthtest.FakeStore
	deps  *service.Deps
	actor *auth.Identity
}

const projectA, projectB = "project-a", "project-b"

func setup(t *testing.T, perm permission) env {
	t.Helper()
	store := integrationauthtest.NewFakeStore()
	deps := &service.Deps{
		Store: store, Permission: perm, Keys: keys{}, Limits: orgLimits{plan{}}, URLs: urls{refused: "http://10.0.0.1"},
		Clients: service.OAuthClients{HerokuID: "heroku-client", GitHubAppSlug: "infisical-app"},
	}
	return env{svc: service.New(context.Background(), slog.New(slog.DiscardHandler), deps), store: store, deps: deps,
		actor: &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()}}
}

func (e env) seed(projectID, integration string) *models.IntegrationAuth {
	a := models.NewIntegrationAuth(projectID, models.Target{Kind: models.Kind(integration)})
	a.ID = uuid.NewString()
	a.SetAccessToken(models.Sealed{KMS: []byte("kms:old")})
	e.store.Seed(a)
	return a
}

func assertUnchanged(t *testing.T, e env, before []models.IntegrationAuth) {
	t.Helper()
	if after := e.store.All(); !reflect.DeepEqual(before, after) {
		t.Fatalf("store changed:\nbefore %+v\nafter  %+v", before, after)
	}
}

func TestCreateFromToken_SealsEachCredential(t *testing.T) {
	e := setup(t, permission{projectA: all})
	url := "https://vault.example.com"
	a, err := e.svc.CreateFromToken(context.Background(), e.actor, service.CreateInput{
		ProjectID: projectA, Integration: "aws-secret-manager", URL: &url,
		Credentials: service.Credentials{AccessID: "AKIA", AccessToken: "secret"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if string(a.Access.KMS) != "kms:secret" || string(a.AccessID.KMS) != "kms:AKIA" || !a.AWSRoleARN.IsEmpty() ||
		*a.URL != url || a.Algorithm != "aes-256-gcm" || a.KeyEncoding != "utf8" || a.Metadata != nil {
		t.Fatalf("created = %+v", a)
	}
}

func TestCreateFromToken_LegacyProjectUsesBotKey(t *testing.T) {
	e := setup(t, permission{projectA: all})
	e.deps.Keys = keys{sealer: sealer{legacy: true}}
	a, err := e.svc.CreateFromToken(context.Background(), e.actor, service.CreateInput{
		ProjectID: projectA, Integration: "gcp-secret-manager", Credentials: service.Credentials{AccessToken: "key-json"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if a.Access.KMS != nil || a.Access.Legacy == nil || a.Access.Legacy.Ciphertext != "enc:key-json" ||
		a.Metadata["authMethod"] != "serviceAccount" {
		t.Fatalf("created = %+v", a)
	}
}

func TestCreateFromToken_Rejections(t *testing.T) {
	refused := "http://10.0.0.1"
	cases := []struct {
		name  string
		perm  permission
		in    service.CreateInput
		limit plan
		keys  keys
		want  string
	}{
		{"unknown integration", permission{projectA: all}, service.CreateInput{ProjectID: projectA, Integration: "nope"}, nil, keys{}, "Invalid integration"},
		{"no create permission", permission{projectA: {service.ActionRead: true}}, service.CreateInput{ProjectID: projectA, Integration: "github"}, nil, keys{}, "denied"},
		{"internal URL", permission{projectA: all}, service.CreateInput{ProjectID: projectA, Integration: "hashicorp-vault", URL: &refused}, nil, keys{}, "Local IPs not allowed as URL"},
		{"at the project cap", permission{projectA: all}, service.CreateInput{ProjectID: projectA, Integration: "github"}, plan{"integrationAuthsPerProject": 1}, keys{}, "Project already has the maximum of 1 integration authorizations. Delete integrations you no longer use before connecting another."},
		{"missing bot key", permission{projectA: all}, service.CreateInput{ProjectID: projectA, Integration: "github"}, nil, keys{err: errutil.NotFound("Project bot key for project with ID 'project-a' not found")}, "Project bot key for project with ID 'project-a' not found"},
		{"refresh token exchange", permission{projectA: all}, service.CreateInput{ProjectID: projectA, Integration: "gitlab", Credentials: service.Credentials{RefreshToken: "r"}}, nil, keys{}, "Exchanging an integration refresh token is not yet supported by this server"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			e := setup(t, tc.perm)
			e.seed(projectA, "heroku")
			e.deps.Limits, e.deps.Keys = orgLimits{tc.limit}, tc.keys
			before := e.store.All()
			_, err := e.svc.CreateFromToken(context.Background(), e.actor, tc.in)
			var apiErr *errutil.Error
			if !errors.As(err, &apiErr) || apiErr.Message != tc.want {
				t.Fatalf("err = %v, want %q", err, tc.want)
			}
			assertUnchanged(t, e, before)
		})
	}
}

func TestUpdate_AssumedRoleReplacesAccessKeys(t *testing.T) {
	e := setup(t, permission{projectA: all})
	a := e.seed(projectA, "aws-secret-manager")
	ns := "ns"
	got, err := e.svc.Update(context.Background(), e.actor, service.UpdateInput{
		ID: a.ID, Namespace: &ns, Credentials: service.Credentials{AWSRoleARN: "arn:aws:iam::1:role/x"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if got.Access.KMS != nil || string(got.AWSRoleARN.KMS) != "kms:arn:aws:iam::1:role/x" || *got.Namespace != "ns" ||
		got.Integration != "aws-secret-manager" {
		t.Fatalf("updated = %+v", got)
	}
}

func TestUpdate_NewTokenKeepsStoredURL(t *testing.T) {
	e := setup(t, permission{projectA: all})
	url := "https://gitlab.example.com"
	a := models.NewIntegrationAuth(projectA, models.Target{Kind: models.KindGitLab, URL: &url})
	a.ID = uuid.NewString()
	a.SetAWSRoleARN(models.Sealed{KMS: []byte("kms:arn")})
	e.store.Seed(a)
	got, err := e.svc.Update(context.Background(), e.actor, service.UpdateInput{
		ID: a.ID, Integration: models.KindGitLab, Credentials: service.Credentials{AccessToken: "pat"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if *got.URL != url || string(got.Access.KMS) != "kms:pat" || got.AWSRoleARN.KMS != nil {
		t.Fatalf("updated = %+v", got)
	}
}

func TestUpdate_Rejections(t *testing.T) {
	e := setup(t, permission{projectA: {service.ActionRead: true}})
	a := e.seed(projectA, "github")
	before := e.store.All()
	if _, err := e.svc.Update(context.Background(), e.actor, service.UpdateInput{ID: "missing"}); err == nil ||
		err.Error() != "Integration auth with id missing not found." {
		t.Fatalf("missing: %v", err)
	}
	if _, err := e.svc.Update(context.Background(), e.actor, service.UpdateInput{ID: a.ID, Credentials: service.Credentials{AccessToken: "x"}}); !errors.Is(err, errDenied) {
		t.Fatalf("no edit permission: %v", err)
	}
	assertUnchanged(t, e, before)
}

func TestGet_NotFoundBeforePermission(t *testing.T) {
	e := setup(t, permission{})
	_, err := e.svc.Get(context.Background(), e.actor, "missing")
	if err == nil || err.Error() != "Integration auth with ID 'missing' not found" {
		t.Fatalf("err = %v", err)
	}
	a := e.seed(projectA, "github")
	if _, err := e.svc.Get(context.Background(), e.actor, a.ID); !errors.Is(err, errDenied) {
		t.Fatalf("err = %v", err)
	}
}

func TestDuplicate_ChecksBothProjects(t *testing.T) {
	e := setup(t, permission{projectA: all})
	a := e.seed(projectA, "github")
	before := e.store.All()
	if _, err := e.svc.Duplicate(context.Background(), e.actor, a.ID, projectB); !errors.Is(err, errDenied) {
		t.Fatalf("target denied: %v", err)
	}
	assertUnchanged(t, e, before)

	e.deps.Permission = permission{projectA: all, projectB: all}
	copied, err := e.svc.Duplicate(context.Background(), e.actor, a.ID, projectB)
	if err != nil {
		t.Fatal(err)
	}
	if copied.ID == a.ID || copied.ProjectID != projectB || string(copied.Access.KMS) != "kms:old" || len(e.store.All()) != 2 {
		t.Fatalf("copied = %+v", copied)
	}
}

func TestDelete(t *testing.T) {
	e := setup(t, permission{projectA: {service.ActionRead: true}})
	a := e.seed(projectA, "github")
	before := e.store.All()
	if _, err := e.svc.Delete(context.Background(), e.actor, a.ID); !errors.Is(err, errDenied) {
		t.Fatalf("no delete permission: %v", err)
	}
	if _, err := e.svc.DeleteByIntegration(context.Background(), e.actor, projectA, "github"); !errors.Is(err, errDenied) {
		t.Fatalf("no delete permission: %v", err)
	}
	assertUnchanged(t, e, before)

	e.deps.Permission = permission{projectA: all}
	e.seed(projectA, "github")
	e.seed(projectA, "heroku")
	if got, err := e.svc.Delete(context.Background(), e.actor, a.ID); err != nil || got.ID != a.ID {
		t.Fatalf("Delete = %v, %v", got, err)
	}
	deleted, err := e.svc.DeleteByIntegration(context.Background(), e.actor, projectA, "github")
	if err != nil || len(deleted) != 1 || len(e.store.All()) != 1 {
		t.Fatalf("DeleteByIntegration = %d, %v", len(deleted), err)
	}
}

func TestOptions_ClientSettings(t *testing.T) {
	e := setup(t, permission{})
	options := e.svc.Options()
	if len(options) != 35 {
		t.Fatalf("len = %d", len(options))
	}
	bySlug := map[string]service.Option{}
	for _, o := range options {
		bySlug[o.Slug] = o
	}
	if *bySlug["heroku"].ClientID != "heroku-client" || bySlug["netlify"].ClientID != nil ||
		*bySlug["github"].ClientSlug != "infisical-app" || bySlug["vercel"].ClientSlug != nil ||
		*bySlug["render"].ClientID != "" || bySlug["terraform-cloud"].ClientID != nil || bySlug["codefresh"].IsAvailable {
		t.Fatalf("options = %+v", bySlug)
	}
}
