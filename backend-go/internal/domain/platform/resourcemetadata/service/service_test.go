package service_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/resourcemetadata/models"
	"github.com/infisical/api/internal/domain/platform/resourcemetadata/service"
	"github.com/infisical/api/internal/domain/platform/resourcemetadata/store"
	resourcemetadatatest "github.com/infisical/api/internal/domain/platform/resourcemetadata/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const project = "project"

var (
	team = models.Pair{Key: "team", Value: "platform"}
	tier = models.Pair{Key: "tier", Value: "gold"}
)

// access allows describing and reading everything except the named secrets.
type access struct {
	denyProject    bool
	cannotDescribe map[string]bool
	cannotRead     map[string]bool
	asked          []service.SecretRef
}

func (a *access) SecretAccess(context.Context, *auth.Identity, string) (service.SecretAccess, error) {
	if a.denyProject {
		return nil, errutil.Forbidden("You are not a member of this project")
	}
	return a, nil
}

func (a *access) CanDescribe(ref service.SecretRef) bool {
	a.asked = append(a.asked, ref)
	return !a.cannotDescribe[ref.SecretName]
}
func (a *access) CanReadValue(ref service.SecretRef) bool { return !a.cannotRead[ref.SecretName] }

type folders struct {
	subtree      []uuid.UUID
	subtreeCalls [][]string
	locations    map[uuid.UUID]service.FolderLocation
}

func (f *folders) Subtree(_ context.Context, _ string, environments []string, path string) ([]uuid.UUID, error) {
	f.subtreeCalls = append(f.subtreeCalls, append([]string{path}, environments...))
	return f.subtree, nil
}

func (f *folders) Locations(_ context.Context, _ string, ids []uuid.UUID) (map[uuid.UUID]service.FolderLocation, error) {
	found := map[uuid.UUID]service.FolderLocation{}
	for _, id := range ids {
		if location, ok := f.locations[id]; ok {
			found[id] = location
		}
	}
	return found, nil
}

type environments struct{ calls int }

func (e *environments) Slugs(context.Context, string) ([]string, error) {
	e.calls++
	return []string{"dev", "prod"}, nil
}

// cipher "decrypts" by stripping an "enc:" prefix and fails on anything else.
type cipher struct{ calls int }

func (c *cipher) SecretManagerDecryptor(context.Context, string) (func([]byte) ([]byte, error), error) {
	c.calls++
	return func(ciphertext []byte) ([]byte, error) {
		if len(ciphertext) < 4 || string(ciphertext[:4]) != "enc:" {
			return nil, errors.New("bad ciphertext")
		}
		return ciphertext[4:], nil
	}, nil
}

type fixture struct {
	svc          *service.Service
	store        *resourcemetadatatest.FakeStore
	access       *access
	folders      *folders
	environments *environments
	cipher       *cipher
	actor        *auth.Identity
	devFolder    uuid.UUID
}

func newFixture() *fixture {
	f := &fixture{
		store: resourcemetadatatest.NewFakeStore(), access: &access{}, environments: &environments{}, cipher: &cipher{},
		actor: &auth.Identity{OrgID: uuid.New()}, devFolder: uuid.New(),
	}
	f.folders = &folders{locations: map[uuid.UUID]service.FolderLocation{f.devFolder: {Environment: "dev", Path: "/app"}}}
	f.svc = service.New(context.Background(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Stores:     pgtx.NewInMemoryRunner[store.Store](f.store, f.store.Snapshot),
		Permission: f.access, Folders: f.folders, Environments: f.environments, Cipher: f.cipher,
	})
	return f
}

func (f *fixture) secret(t *testing.T, key string, folderID uuid.UUID, tags []string, entries ...models.Entry) uuid.UUID {
	t.Helper()
	secret := resourcemetadatatest.Secret{
		ID: uuid.New(), Key: key, OrgID: f.actor.OrgID, ProjectID: project, Environment: "dev", FolderID: folderID,
	}
	for _, slug := range tags {
		secret.Tags = append(secret.Tags, store.SecretTag{ID: uuid.New(), Slug: slug})
	}
	f.store.AddSecret(secret)
	require.NoError(t, f.store.Add(t.Context(), f.actor.OrgID, models.Owner{Kind: models.OwnerSecret, ID: secret.ID}, entries))
	return secret.ID
}

func (f *fixture) search(t *testing.T, search service.SecretSearch) *service.SecretSearchResult {
	t.Helper()
	search.ProjectID = project
	if search.Filters == nil {
		search.Filters = []models.Pair{team}
	}
	if search.Combine == "" {
		search.Combine = models.MatchAll
	}
	result, err := f.svc.SearchSecrets(t.Context(), f.actor, search)
	require.NoError(t, err)
	return result
}

func plain(pair models.Pair) models.Entry { return models.Entry{Key: pair.Key, Value: pair.Value} }

func TestSearchSecrets_RequiresAFilterBeforeAnythingElse(t *testing.T) {
	f := newFixture()
	f.access.denyProject = true
	_, err := f.svc.SearchSecrets(t.Context(), f.actor, service.SecretSearch{ProjectID: project})
	var refused *errutil.Error
	require.ErrorAs(t, err, &refused)
	assert.Equal(t, 400, refused.Status)
	assert.Equal(t, "At least one metadata filter is required", refused.Message)

	_, err = f.svc.SearchSecrets(t.Context(), f.actor, service.SecretSearch{ProjectID: project, Filters: []models.Pair{team}})
	require.ErrorAs(t, err, &refused)
	assert.Equal(t, 403, refused.Status)
}

func TestSearchSecrets_NoMatchStillReportsTheLimit(t *testing.T) {
	f := newFixture()
	result := f.search(t, service.SecretSearch{})
	assert.Equal(t, &service.SecretSearchResult{Secrets: []service.FoundSecret{}, SearchLimit: 100}, result)
}

func TestSearchSecrets_RootSearchResolvesNoFolders(t *testing.T) {
	f := newFixture()
	id := f.secret(t, "API_KEY", f.devFolder, []string{"backend"}, plain(team), plain(tier))

	for _, path := range []string{"", "/"} {
		result := f.search(t, service.SecretSearch{SecretPath: path, Environments: []string{"dev"}})
		require.Len(t, result.Secrets, 1)
		found := result.Secrets[0]
		assert.Equal(t, id, found.SecretID)
		assert.Equal(t, "API_KEY", found.SecretKey)
		assert.Equal(t, "dev", found.Environment)
		assert.Equal(t, "/app", found.SecretPath)
		assert.False(t, found.ValueHidden)
		assert.Equal(t, []models.Pair{team}, found.Metadata)
		require.Len(t, found.Tags, 1)
		assert.Equal(t, "backend", found.Tags[0].Slug)
	}
	assert.Empty(t, f.folders.subtreeCalls)
	assert.Zero(t, f.environments.calls)
	assert.Zero(t, f.cipher.calls, "no data key is loaded without encrypted candidates")
	assert.Equal(t, service.SecretRef{Environment: "dev", SecretPath: "/app", SecretName: "API_KEY", SecretTags: []string{"backend"}}, f.access.asked[0])
}

func TestSearchSecrets_PathSearchIsLimitedToTheSubtree(t *testing.T) {
	f := newFixture()
	elsewhere := uuid.New()
	f.folders.locations[elsewhere] = service.FolderLocation{Environment: "dev", Path: "/other"}
	inside := f.secret(t, "INSIDE", f.devFolder, nil, plain(team))
	f.secret(t, "OUTSIDE", elsewhere, nil, plain(team))
	f.folders.subtree = []uuid.UUID{f.devFolder}

	result := f.search(t, service.SecretSearch{SecretPath: "/app", Environments: []string{"dev"}})
	require.Len(t, result.Secrets, 1)
	assert.Equal(t, inside, result.Secrets[0].SecretID)
	assert.Equal(t, [][]string{{"/app", "dev"}}, f.folders.subtreeCalls)
	assert.Zero(t, f.environments.calls)
}

func TestSearchSecrets_MissingPathSearchesAllEnvironmentsAndReturnsNothing(t *testing.T) {
	f := newFixture()
	f.secret(t, "API_KEY", f.devFolder, nil, plain(team))

	result := f.search(t, service.SecretSearch{SecretPath: "/missing"})
	assert.Equal(t, &service.SecretSearchResult{Secrets: []service.FoundSecret{}, SearchLimit: 100}, result)
	assert.Equal(t, [][]string{{"/missing", "dev", "prod"}}, f.folders.subtreeCalls)
	assert.Empty(t, f.access.asked)
}

func TestSearchSecrets_HidesWhatTheActorCannotDescribeAndFlagsUnreadableValues(t *testing.T) {
	f := newFixture()
	allowed := f.secret(t, "ALLOWED", f.devFolder, nil, plain(team))
	f.secret(t, "DENIED", f.devFolder, nil, plain(team))
	f.access.cannotDescribe = map[string]bool{"DENIED": true}
	f.access.cannotRead = map[string]bool{"ALLOWED": true}

	result := f.search(t, service.SecretSearch{})
	require.Len(t, result.Secrets, 1)
	assert.Equal(t, allowed, result.Secrets[0].SecretID)
	assert.True(t, result.Secrets[0].ValueHidden)
	assert.Equal(t, 100, result.SearchLimit)
}

func TestSearchSecrets_DropsSecretsWhoseFolderIsGone(t *testing.T) {
	f := newFixture()
	f.secret(t, "ORPHAN", uuid.New(), nil, plain(team))
	assert.Empty(t, f.search(t, service.SecretSearch{}).Secrets)
}

func TestSearchSecrets_MatchesEncryptedValuesAfterDecrypting(t *testing.T) {
	f := newFixture()
	encrypted := func(pair models.Pair) models.Entry {
		return models.Entry{Key: pair.Key, EncryptedValue: []byte("enc:" + pair.Value)}
	}
	match := f.secret(t, "MATCH", f.devFolder, nil, encrypted(team), plain(tier))
	f.secret(t, "OTHER_VALUE", f.devFolder, nil, encrypted(models.Pair{Key: "team", Value: "growth"}))
	f.secret(t, "CORRUPT", f.devFolder, nil, models.Entry{Key: "team", EncryptedValue: []byte("garbage")})

	result := f.search(t, service.SecretSearch{Filters: []models.Pair{team, tier}})
	require.Len(t, result.Secrets, 1)
	assert.Equal(t, match, result.Secrets[0].SecretID)
	assert.ElementsMatch(t, []models.Pair{team, tier}, result.Secrets[0].Metadata)
	assert.Equal(t, 1, f.cipher.calls)

	none := f.search(t, service.SecretSearch{Filters: []models.Pair{{Key: "team", Value: "nobody"}}})
	assert.Equal(t, &service.SecretSearchResult{Secrets: []service.FoundSecret{}, SearchLimit: 100}, none)
}

func TestSearchSecrets_MergesPlaintextAndEncryptedMatchesOfOneSecret(t *testing.T) {
	f := newFixture()
	id := f.secret(t, "BOTH", f.devFolder, nil, plain(team), models.Entry{Key: "tier", EncryptedValue: []byte("enc:gold")})

	result := f.search(t, service.SecretSearch{Filters: []models.Pair{team, tier}, Combine: models.MatchAny})
	require.Len(t, result.Secrets, 1)
	assert.Equal(t, id, result.Secrets[0].SecretID)
	assert.ElementsMatch(t, []models.Pair{team, tier}, result.Secrets[0].Metadata)
}

func TestInheritFromReplacedCertificate_AddsOnlyMissingKeys(t *testing.T) {
	ctx, s, orgID := t.Context(), resourcemetadatatest.NewFakeStore(), uuid.New()
	replaced, renewed := uuid.New(), uuid.New()
	require.NoError(t, s.Add(ctx, orgID, models.Certificate(replaced), []models.Entry{{Key: "team", Value: "old"}, {Key: "owner", Value: "sre"}}))
	require.NoError(t, s.Add(ctx, orgID, models.Certificate(renewed), []models.Entry{{Key: "team", Value: "new"}}))

	require.NoError(t, service.InheritFromReplacedCertificate(ctx, s, orgID, replaced, renewed))
	got, _ := s.ListByOwner(ctx, models.Certificate(renewed))
	assert.Equal(t, []models.Entry{{Key: "team", Value: "new"}, {Key: "owner", Value: "sre"}}, got)

	require.NoError(t, service.InheritFromReplacedCertificate(ctx, s, orgID, replaced, renewed))
	again, _ := s.ListByOwner(ctx, models.Certificate(renewed))
	assert.Equal(t, got, again, "nothing is written when every key is already there")
}

func TestCopy_CopiesToEveryTargetAndWritesNothingForAnEmptySource(t *testing.T) {
	ctx, s, orgID := t.Context(), resourcemetadatatest.NewFakeStore(), uuid.New()
	source := models.Certificate(uuid.New())
	certificate := models.Certificate(uuid.New())
	request := models.CertificateRequest(uuid.New(), time.Now())
	require.NoError(t, s.Add(ctx, orgID, source, []models.Entry{{Key: "team", Value: "platform"}, {Key: "empty"}}))

	require.NoError(t, service.Copy(ctx, s, orgID, source, certificate, request))
	for _, target := range []models.Owner{certificate, request} {
		got, _ := s.ListByOwner(ctx, target)
		assert.Equal(t, []models.Entry{{Key: "team", Value: "platform"}, {Key: "empty"}}, got)
	}

	empty := models.Certificate(uuid.New())
	require.NoError(t, service.Copy(ctx, s, orgID, models.Certificate(uuid.New()), empty))
	got, _ := s.ListByOwner(ctx, empty)
	assert.Empty(t, got)
}
