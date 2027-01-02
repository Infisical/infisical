package service_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/secretsmanager/pit/models"
	"github.com/infisical/api/internal/domain/secretsmanager/pit/service"
	pittest "github.com/infisical/api/internal/domain/secretsmanager/pit/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type permission struct {
	allowed    bool
	hiddenKeys map[string]bool
	calls      []string
}

type access struct {
	p         *permission
	projectID string
}

func (p *permission) ProjectAccess(_ context.Context, _ *auth.Identity, projectID string) (service.Access, error) {
	return access{p: p, projectID: projectID}, nil
}

func (a access) CanReadCommits(env, path string) bool {
	a.p.calls = append(a.p.calls, a.projectID+":"+env+":"+path)
	return a.p.allowed
}

func (a access) CanReadSecretValue(_, _, key string, _ []string) bool {
	return !a.p.hiddenKeys[key]
}

func (a access) CanEditSecret(_, _, _ string, _ []string) bool { return a.p.allowed }

type folders struct {
	byPath map[string]uuid.UUID
	locs   map[uuid.UUID]service.Location
	looked int
}

func (f *folders) Locate(_ context.Context, _ string, folderID uuid.UUID) (*service.Location, error) {
	loc, ok := f.locs[folderID]
	if !ok {
		return nil, nil
	}
	return &loc, nil
}

func (f *folders) FindBySecretPath(_ context.Context, projectID, env, path string) (*uuid.UUID, error) {
	f.looked++
	id, ok := f.byPath[projectID+":"+env+":"+path]
	if !ok {
		return nil, nil
	}
	return &id, nil
}

type fixture struct {
	svc      *service.Service
	perm     *permission
	folders  *folders
	commits  *pittest.FakeStore
	folderID uuid.UUID
	ref      service.FolderRef
}

func setup(t *testing.T, allowed bool) *fixture {
	t.Helper()
	fx := &fixture{perm: &permission{allowed: allowed}, commits: pittest.NewFakeStore(), folderID: uuid.New(),
		ref: service.FolderRef{ProjectID: "proj", Environment: "dev", Path: "/app"}}
	fx.folders = &folders{byPath: map[string]uuid.UUID{"proj:dev:/app": fx.folderID}}
	fx.svc = service.New(context.Background(), nil, &service.Deps{Commits: fx.commits, Permission: fx.perm, Folders: fx.folders})
	at := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	fx.commits.Seed(fx.folderID, pittest.CommitSpec{ActorType: "user", ActorID: "u1", ActorName: "alice", CreatedAt: at,
		Changes: []pittest.ChangeSpec{{Secret: true, Name: "A", ChangeType: models.ChangeAdd}}})
	fx.commits.Seed(fx.folderID, pittest.CommitSpec{ActorType: "identity", ActorID: "i1", ActorName: "bot", CreatedAt: at.Add(time.Minute),
		Changes: []pittest.ChangeSpec{{Secret: true, Name: "A", ChangeType: models.ChangeDelete}}})
	return fx
}

func requireStatus(t *testing.T, err error, status int, message string) {
	t.Helper()
	var e *errutil.Error
	require.True(t, errors.As(err, &e), "got %v", err)
	require.Equal(t, status, e.Status)
	require.Equal(t, message, e.Message)
}

var actor = &auth.Identity{}

func TestCount(t *testing.T) {
	fx := setup(t, true)
	got, err := fx.svc.Count(context.Background(), actor, fx.ref)
	require.NoError(t, err)
	require.Equal(t, &service.Count{Count: 2, FolderID: fx.folderID}, got)
	require.Equal(t, []string{"proj:dev:/app"}, fx.perm.calls)

	_, err = fx.svc.Count(context.Background(), actor, service.FolderRef{ProjectID: "proj", Environment: "dev", Path: "/missing"})
	requireStatus(t, err, 404, "Folder not found for project ID proj, environment dev, path /missing")
}

func TestList(t *testing.T) {
	fx := setup(t, true)
	page, err := fx.svc.List(context.Background(), actor, fx.ref, models.ListOptions{Limit: 20, Sort: models.SortDesc, ActorType: "identity"})
	require.NoError(t, err)
	require.Equal(t, 1, page.Total)
	require.Equal(t, models.Summary{SecretCount: 1, DeletedCount: 1}, models.Summarize(page.Commits[0].ChangeCounts))

	_, err = fx.svc.List(context.Background(), actor, service.FolderRef{ProjectID: "proj", Environment: "prod", Path: "/app"}, models.ListOptions{Limit: 20})
	requireStatus(t, err, 404, "Folder not found for path '/app' in environment 'prod'")
}

func TestAuthors(t *testing.T) {
	fx := setup(t, true)
	authors, err := fx.svc.Authors(context.Background(), actor, fx.ref)
	require.NoError(t, err)
	require.Len(t, authors, 2)

	_, err = fx.svc.Authors(context.Background(), actor, service.FolderRef{ProjectID: "proj", Environment: "dev", Path: "/x"})
	requireStatus(t, err, 404, "Folder not found for path '/x' in environment 'dev'")
}

func TestPermissionDeniedBeforeFolderLookup(t *testing.T) {
	fx := setup(t, false)
	calls := []func() error{
		func() error { _, err := fx.svc.Count(context.Background(), actor, fx.ref); return err },
		func() error {
			_, err := fx.svc.List(context.Background(), actor, fx.ref, models.ListOptions{Limit: 20})
			return err
		},
		func() error { _, err := fx.svc.Authors(context.Background(), actor, fx.ref); return err },
	}
	for _, call := range calls {
		requireStatus(t, call(), 403, "You are not allowed to read on commits")
	}
	require.Zero(t, fx.folders.looked)
}
