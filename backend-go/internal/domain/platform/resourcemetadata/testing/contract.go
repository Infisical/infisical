package resourcemetadatatest

import (
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/resourcemetadata/models"
	"github.com/infisical/api/internal/domain/platform/resourcemetadata/store"
)

// SecretSeed asks Fixtures for a secret. Zero fields mean: environment "dev", a normal folder,
// a shared secret, no tags.
type SecretSeed struct {
	OrgID       uuid.UUID
	ProjectID   string
	Key         string
	Environment string
	Reserved    bool
	Personal    bool
	TagSlugs    []string
}

// Fixtures creates the rows metadata hangs off, in whatever backs the store under test.
type Fixtures interface {
	NewProject(t *testing.T) (orgID uuid.UUID, projectID string)
	// NewSecret returns the new secret's ID and its folder's ID. Secrets of the same project,
	// environment and Reserved flag share a folder.
	NewSecret(t *testing.T, seed SecretSeed) (secretID, folderID uuid.UUID)
}

func secretIDs(matches []store.SecretMatch) []uuid.UUID {
	ids := make([]uuid.UUID, len(matches))
	for i, match := range matches {
		ids[i] = match.SecretID
	}
	return ids
}

// RunStoreContract checks the behavior every Store must have.
func RunStoreContract(t *testing.T, s store.Store, fx Fixtures) {
	t.Helper()
	team := models.Pair{Key: "team", Value: "platform"}
	tier := models.Pair{Key: "tier", Value: "gold"}
	plain := func(pair models.Pair) models.Entry { return models.Entry{Key: pair.Key, Value: pair.Value} }

	t.Run("Add appends, ListByOwner reads them back, DeleteByOwner clears only that owner", func(t *testing.T) {
		ctx := t.Context()
		orgID, projectID := fx.NewProject(t)
		first, _ := fx.NewSecret(t, SecretSeed{OrgID: orgID, ProjectID: projectID, Key: "A"})
		second, _ := fx.NewSecret(t, SecretSeed{OrgID: orgID, ProjectID: projectID, Key: "B"})
		owner := models.Owner{Kind: models.OwnerSecret, ID: first}
		other := models.Owner{Kind: models.OwnerSecret, ID: second}

		entries := []models.Entry{plain(team), {Key: "token", EncryptedValue: []byte{1, 2, 3}}, {Key: "empty"}}
		require.NoError(t, s.Add(ctx, orgID, owner, entries))
		require.NoError(t, s.Add(ctx, orgID, owner, nil))
		require.NoError(t, s.Add(ctx, orgID, other, []models.Entry{plain(tier)}))

		got, err := s.ListByOwner(ctx, owner)
		require.NoError(t, err)
		assert.ElementsMatch(t, entries, got)

		require.NoError(t, s.DeleteByOwner(ctx, owner))
		got, err = s.ListByOwner(ctx, owner)
		require.NoError(t, err)
		assert.Empty(t, got)
		got, err = s.ListByOwner(ctx, other)
		require.NoError(t, err)
		assert.Equal(t, []models.Entry{plain(tier)}, got)
	})

	t.Run("SearchSecrets combines filters with all or any and returns only matching entries", func(t *testing.T) {
		ctx := t.Context()
		orgID, projectID := fx.NewProject(t)
		scope := store.SecretScope{OrgID: orgID, ProjectID: projectID}
		add := func(key string, entries ...models.Entry) uuid.UUID {
			id, _ := fx.NewSecret(t, SecretSeed{OrgID: orgID, ProjectID: projectID, Key: key, TagSlugs: []string{"backend"}})
			require.NoError(t, s.Add(ctx, orgID, models.Owner{Kind: models.OwnerSecret, ID: id}, entries))
			return id
		}
		both := add("BOTH", plain(team), plain(tier), models.Entry{Key: "owner", Value: "sre"})
		teamOnly := add("TEAM", plain(team))
		add("NEITHER", models.Entry{Key: "team", Value: "growth"})

		all, err := s.SearchSecrets(ctx, scope, models.MatchAll, []models.Pair{team, tier})
		require.NoError(t, err)
		require.Equal(t, []uuid.UUID{both}, secretIDs(all))
		assert.Equal(t, "BOTH", all[0].SecretKey)
		assert.ElementsMatch(t, []models.Entry{plain(team), plain(tier)}, all[0].Metadata)
		require.Len(t, all[0].Tags, 1)
		assert.Equal(t, "backend", all[0].Tags[0].Slug)

		anyOf, err := s.SearchSecrets(ctx, scope, models.MatchAny, []models.Pair{team, tier})
		require.NoError(t, err)
		assert.ElementsMatch(t, []uuid.UUID{both, teamOnly}, secretIDs(anyOf))
		for i := 1; i < len(anyOf); i++ {
			assert.Less(t, anyOf[i-1].SecretID.String(), anyOf[i].SecretID.String(), "results are in secret ID order")
		}

		none, err := s.SearchSecrets(ctx, scope, models.MatchAll, []models.Pair{{Key: "team", Value: "nobody"}})
		require.NoError(t, err)
		assert.Empty(t, none)
	})

	t.Run("searches stay inside the org, project, environments, folders and tags asked for", func(t *testing.T) {
		ctx := t.Context()
		orgID, projectID := fx.NewProject(t)
		otherOrg, otherProject := fx.NewProject(t)
		add := func(seed SecretSeed) (uuid.UUID, uuid.UUID) {
			id, folderID := fx.NewSecret(t, seed)
			require.NoError(t, s.Add(ctx, seed.OrgID, models.Owner{Kind: models.OwnerSecret, ID: id}, []models.Entry{plain(team)}))
			return id, folderID
		}
		dev, devFolder := add(SecretSeed{OrgID: orgID, ProjectID: projectID, Key: "DEV", TagSlugs: []string{"backend"}})
		prod, _ := add(SecretSeed{OrgID: orgID, ProjectID: projectID, Key: "PROD", Environment: "prod"})
		reserved, reservedFolder := add(SecretSeed{OrgID: orgID, ProjectID: projectID, Key: "RESERVED", Reserved: true})
		add(SecretSeed{OrgID: orgID, ProjectID: projectID, Key: "PERSONAL", Personal: true})
		add(SecretSeed{OrgID: otherOrg, ProjectID: otherProject, Key: "ELSEWHERE"})

		search := func(scope store.SecretScope) []uuid.UUID {
			scope.OrgID, scope.ProjectID = orgID, projectID
			found, err := s.SearchSecrets(ctx, scope, models.MatchAll, []models.Pair{team})
			require.NoError(t, err)
			return secretIDs(found)
		}
		assert.ElementsMatch(t, []uuid.UUID{dev, prod}, search(store.SecretScope{}), "reserved folders and personal secrets are skipped")
		assert.Equal(t, []uuid.UUID{prod}, search(store.SecretScope{Environments: []string{"prod"}}))
		assert.Equal(t, []uuid.UUID{dev}, search(store.SecretScope{TagSlugs: []string{"backend", "other"}}))
		assert.Empty(t, search(store.SecretScope{TagSlugs: []string{"other"}}))
		assert.Equal(t, []uuid.UUID{dev}, search(store.SecretScope{FolderIDs: []uuid.UUID{devFolder}}))
		assert.Equal(t, []uuid.UUID{reserved}, search(store.SecretScope{FolderIDs: []uuid.UUID{reservedFolder}}),
			"an explicit folder list is taken as given")
		assert.Empty(t, search(store.SecretScope{FolderIDs: []uuid.UUID{}}))
		assert.Empty(t, search(store.SecretScope{FolderIDs: []uuid.UUID{devFolder}, Environments: []string{"prod"}}))

		wrongOrg, err := s.SearchSecrets(ctx, store.SecretScope{OrgID: otherOrg, ProjectID: projectID}, models.MatchAll, []models.Pair{team})
		require.NoError(t, err)
		assert.Empty(t, wrongOrg)
	})

	t.Run("SearchSecretsWithEncryptedValues returns every entry under the filter keys", func(t *testing.T) {
		ctx := t.Context()
		orgID, projectID := fx.NewProject(t)
		scope := store.SecretScope{OrgID: orgID, ProjectID: projectID}
		add := func(key string, entries ...models.Entry) uuid.UUID {
			id, _ := fx.NewSecret(t, SecretSeed{OrgID: orgID, ProjectID: projectID, Key: key})
			require.NoError(t, s.Add(ctx, orgID, models.Owner{Kind: models.OwnerSecret, ID: id}, entries))
			return id
		}
		encrypted := models.Entry{Key: "team", EncryptedValue: []byte("ciphertext")}
		candidate := add("ENCRYPTED", encrypted, models.Entry{Key: "team", Value: "growth"}, models.Entry{Key: "owner", Value: "sre"})
		add("PLAINTEXT", plain(team))
		add("OTHER_KEY", models.Entry{Key: "owner", EncryptedValue: []byte("ciphertext")})

		found, err := s.SearchSecretsWithEncryptedValues(ctx, scope, []models.Pair{team})
		require.NoError(t, err)
		require.Equal(t, []uuid.UUID{candidate}, secretIDs(found))
		assert.ElementsMatch(t, []models.Entry{encrypted, {Key: "team", Value: "growth"}}, found[0].Metadata)

		plaintext, err := s.SearchSecrets(ctx, scope, models.MatchAny, []models.Pair{team})
		require.NoError(t, err)
		assert.Len(t, plaintext, 1, "an encrypted entry never matches a plaintext filter")
	})
}
