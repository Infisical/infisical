// Package service searches secrets by their metadata.
//
// Plaintext values are matched in SQL. Encrypted values cannot be, so the store returns candidate
// secrets that have an encrypted entry under a searched key and the service decrypts and matches
// them here. Both lookups consider at most store.MaxSearchSecrets secrets each; the limit is
// reported back so a client can tell the result may be incomplete.
package service

import (
	"context"
	"log/slog"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/resourcemetadata/models"
	"github.com/infisical/api/internal/domain/platform/resourcemetadata/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// SecretRef is what a secret permission rule can condition on.
type SecretRef struct {
	Environment string
	SecretPath  string
	SecretName  string
	SecretTags  []string
}

// SecretAccess answers permission questions for one actor in one project.
type SecretAccess interface {
	CanDescribe(secret SecretRef) bool
	CanReadValue(secret SecretRef) bool
}

// Permission loads the actor's secret permissions; it fails when the actor has no access to the project.
type Permission interface {
	SecretAccess(ctx context.Context, actor *auth.Identity, projectID string) (SecretAccess, error)
}

// FolderLocation is where a folder sits.
type FolderLocation struct {
	Environment string
	Path        string
}

// Folders resolves secret paths and folder IDs.
type Folders interface {
	// Subtree returns the folders at path in each environment and everything below them; empty
	// when the path exists in none.
	Subtree(ctx context.Context, projectID string, environments []string, path string) ([]uuid.UUID, error)
	// Locations returns where each folder is; folders that no longer exist are left out.
	Locations(ctx context.Context, projectID string, folderIDs []uuid.UUID) (map[uuid.UUID]FolderLocation, error)
}

// Environments lists a project's environment slugs.
type Environments interface {
	Slugs(ctx context.Context, projectID string) ([]string, error)
}

// Cipher decrypts values encrypted with a project's secret manager data key.
type Cipher interface {
	SecretManagerDecryptor(ctx context.Context, projectID string) (func(ciphertext []byte) ([]byte, error), error)
}

type Deps struct {
	Stores       pgtx.Runner[store.Store]
	Permission   Permission
	Folders      Folders
	Environments Environments
	Cipher       Cipher
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger.With(slog.String("service", "resource-metadata")), deps: deps}
}

// SecretSearch asks for the secrets of a project whose metadata matches Filters.
type SecretSearch struct {
	ProjectID string
	Filters   []models.Pair
	Combine   models.Combine
	TagSlugs  []string
	// Environments nil means every environment.
	Environments []string
	// SecretPath "" or "/" means the whole project; otherwise that folder and everything below.
	SecretPath string
}

// FoundSecret is a secret the actor may describe, with the metadata that matched.
type FoundSecret struct {
	SecretID    uuid.UUID
	SecretKey   string
	Environment string
	SecretPath  string
	Tags        []store.SecretTag
	// ValueHidden is true when the actor may see that the secret exists but not read its value.
	ValueHidden bool
	Metadata    []models.Pair
}

// SecretSearchResult carries SearchLimit even when Secrets is empty: hitting the limit and having
// every candidate filtered out looks the same as no match otherwise.
type SecretSearchResult struct {
	Secrets     []FoundSecret
	SearchLimit int
}

// SearchSecrets returns the secrets matching the search that the actor may describe.
func (s *Service) SearchSecrets(ctx context.Context, actor *auth.Identity, search SecretSearch) (*SecretSearchResult, error) {
	result := &SecretSearchResult{Secrets: []FoundSecret{}, SearchLimit: store.MaxSearchSecrets}
	if len(search.Filters) == 0 {
		return nil, errutil.BadRequest("At least one metadata filter is required")
	}
	access, err := s.deps.Permission.SecretAccess(ctx, actor, search.ProjectID)
	if err != nil {
		return nil, err
	}

	scope := store.SecretScope{
		OrgID: actor.OrgID, ProjectID: search.ProjectID, TagSlugs: search.TagSlugs, Environments: search.Environments,
	}
	if search.SecretPath != "" && search.SecretPath != "/" {
		environments := search.Environments
		if environments == nil {
			if environments, err = s.deps.Environments.Slugs(ctx, search.ProjectID); err != nil {
				return nil, err
			}
		}
		scope.FolderIDs, err = s.deps.Folders.Subtree(ctx, search.ProjectID, environments, search.SecretPath)
		if err != nil {
			return nil, err
		}
		if len(scope.FolderIDs) == 0 {
			return result, nil
		}
	}

	var plaintextMatches, encryptedCandidates []store.SecretMatch
	err = s.deps.Stores.Run(ctx, func(ctx context.Context, metadata store.Store, _ *pgtx.Tx) error {
		var err error
		if plaintextMatches, err = metadata.SearchSecrets(ctx, scope, search.Combine, search.Filters); err != nil {
			return err
		}
		encryptedCandidates, err = metadata.SearchSecretsWithEncryptedValues(ctx, scope, search.Filters)
		return err
	})
	if err != nil {
		return nil, err
	}

	var matches []*secretMatch
	byID := map[uuid.UUID]*secretMatch{}
	addMatch := func(secret store.SecretMatch, matched []models.Pair) {
		if existing, ok := byID[secret.SecretID]; ok {
			existing.matched = append(existing.matched, matched...)
			return
		}
		match := &secretMatch{secret: secret, matched: matched}
		byID[secret.SecretID] = match
		matches = append(matches, match)
	}
	for _, secret := range plaintextMatches {
		pairs := make([]models.Pair, len(secret.Metadata))
		for i, entry := range secret.Metadata {
			pairs[i] = models.Pair{Key: entry.Key, Value: entry.Value}
		}
		addMatch(secret, pairs)
	}
	if len(encryptedCandidates) > 0 {
		decrypt, err := s.deps.Cipher.SecretManagerDecryptor(ctx, search.ProjectID)
		if err != nil {
			return nil, err
		}
		for _, secret := range encryptedCandidates {
			resolved := s.resolve(ctx, search.ProjectID, secret, decrypt)
			if matched, ok := models.Match(search.Combine, search.Filters, resolved); ok {
				addMatch(secret, matched)
			}
		}
	}
	if len(matches) == 0 {
		return result, nil
	}

	var folderIDs []uuid.UUID
	seenFolder := map[uuid.UUID]bool{}
	for _, match := range matches {
		if !seenFolder[match.secret.FolderID] {
			seenFolder[match.secret.FolderID] = true
			folderIDs = append(folderIDs, match.secret.FolderID)
		}
	}
	locations, err := s.deps.Folders.Locations(ctx, search.ProjectID, folderIDs)
	if err != nil {
		return nil, err
	}

	for _, match := range matches {
		location, ok := locations[match.secret.FolderID]
		if !ok {
			continue
		}
		tags := match.secret.Tags
		if tags == nil {
			tags = []store.SecretTag{}
		}
		ref := SecretRef{Environment: location.Environment, SecretPath: location.Path, SecretName: match.secret.SecretKey}
		for _, tag := range tags {
			ref.SecretTags = append(ref.SecretTags, tag.Slug)
		}
		if !access.CanDescribe(ref) {
			continue
		}
		result.Secrets = append(result.Secrets, FoundSecret{
			SecretID: match.secret.SecretID, SecretKey: match.secret.SecretKey,
			Environment: location.Environment, SecretPath: location.Path, Tags: tags,
			ValueHidden: !access.CanReadValue(ref), Metadata: models.Dedupe(match.matched),
		})
	}
	return result, nil
}

type secretMatch struct {
	secret  store.SecretMatch
	matched []models.Pair
}

// resolve decrypts a candidate's entries. An entry that fails to decrypt is logged and left out,
// so one corrupt value does not fail the whole search.
func (s *Service) resolve(ctx context.Context, projectID string, secret store.SecretMatch, decrypt func([]byte) ([]byte, error)) []models.Pair {
	resolved := make([]models.Pair, 0, len(secret.Metadata))
	for _, entry := range secret.Metadata {
		if len(entry.EncryptedValue) == 0 {
			resolved = append(resolved, models.Pair{Key: entry.Key, Value: entry.Value})
			continue
		}
		value, err := decrypt(entry.EncryptedValue)
		if err != nil {
			s.logger.ErrorContext(ctx, "Failed to decrypt secret metadata",
				slog.String("projectId", projectID), slog.String("secretId", secret.SecretID.String()),
				slog.String("key", entry.Key), slog.Any("error", err))
			continue
		}
		resolved = append(resolved, models.Pair{Key: entry.Key, Value: string(value)})
	}
	return resolved
}
