// Package service records who read which secrets and keeps the secret_read_activity table.
//
// Recording never fails or slows the read that produced it: RecordRead and RecordBulkRead log and
// swallow every error, and cost at most one Redis round trip per reader, scope and UTC day. The
// Flush cron job turns the stream into rows; the partition job keeps monthly partitions ahead of
// the clock and drops the ones that left the window.
package service

import (
	"context"
	"encoding/json"
	"log/slog"
	"slices"
	"strconv"
	"time"

	"github.com/infisical/api/internal/domain/secretsmanager/secretreadactivity/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretreadactivity/store"
	"github.com/infisical/api/internal/platform/crypto/hashing"
	"github.com/infisical/api/internal/platform/keystore"
)

const (
	gateTTL = 25 * time.Hour
	// The stream normally holds about a minute of first-of-the-day reads. The cap is headroom for a
	// stalled flush: Redis drops the oldest unflushed reads only after this many have piled up.
	streamMaxLength      = 300_000
	flushBatchSize       = 1000
	flushMaxEntries      = 50_000
	consumerLockTTL      = 5 * time.Minute
	entryMaxSecrets      = 100
	partitionMonthsAhead = 3
)

// KeyStore is the Redis access recording and flushing need.
type KeyStore interface {
	SetItemWithExpiryNX(ctx context.Context, key string, expiry time.Duration, value string) (bool, error)
	DeleteItem(ctx context.Context, key string) (int64, error)
	StreamAddWithOptions(ctx context.Context, stream, id string, values map[string]string, opts keystore.StreamAddOptions) (string, error)
	StreamCollect(ctx context.Context, stream string, batchSize, maxEntries int64) ([]keystore.StreamEntry, string, error)
	StreamTrim(ctx context.Context, stream, minID string, inclusive bool) (int64, error)
	AcquireLock(ctx context.Context, resources []string, duration time.Duration, settings *keystore.LockSettings) (*keystore.Lock, error)
}

// Folders loads a project's folders with their environment slugs.
type Folders interface {
	ListProjectFolders(ctx context.Context, projectID string) ([]models.Folder, error)
}

// SecretRef is a secret's identity within its folder.
type SecretRef struct {
	ID       string
	FolderID string
	Key      string
}

// ImportSource is where a secret import reads from.
type ImportSource struct {
	ID          string
	Environment string
	Path        string
}

// Replicas finds the secrets a replication import copied from, so a read of a copy is credited to
// the secret it was copied from.
type Replicas interface {
	// FindSecretsInFolders returns the secrets in the folders, only shared ones when sharedOnly.
	FindSecretsInFolders(ctx context.Context, folderIDs []string, sharedOnly bool) ([]SecretRef, error)
	FindImportSources(ctx context.Context, importIDs []string) ([]ImportSource, error)
}

// Deps are the service's dependencies.
type Deps struct {
	Store    store.Store
	KeyStore KeyStore
	Folders  Folders
	Replicas Replicas
	// Now is the clock; nil is time.Now.
	Now func() time.Time
}

// Service records and stores secret reads.
type Service struct {
	logger *slog.Logger
	deps   *Deps
}

// New returns the service.
func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	return &Service{logger: logger, deps: deps}
}

// Reader is who read, in the actor type and ID of the auth layer.
type Reader struct {
	ActorType string
	ActorID   string
	ProjectID string
}

// RecordRead records a read of secretIDs, as unexpanded when references were not resolved.
func (s *Service) RecordRead(ctx context.Context, reader Reader, secretIDs []string, referencesExpanded bool) {
	readerType, ok := models.ParseReaderType(reader.ActorType)
	if !ok || len(secretIDs) == 0 {
		return
	}
	if err := s.recordSecrets(ctx, readerType, reader, secretIDs, referencesExpanded); err != nil {
		s.logFailure(err, reader)
	}
}

func (s *Service) recordSecrets(ctx context.Context, readerType models.ReaderType, reader Reader, secretIDs []string, referencesExpanded bool) error {
	unique := slices.Clone(secretIDs)
	slices.Sort(unique)
	unique = slices.Compact(unique)
	idsJSON, err := json.Marshal(unique)
	if err != nil {
		return err
	}
	var entries []models.StreamEntry
	for chunk := range slices.Chunk(unique, entryMaxSecrets) {
		entries = append(entries, models.StreamEntry{SecretIDs: chunk, ReferencesExpanded: &referencesExpanded})
	}
	scope := "secrets:" + strconv.FormatBool(referencesExpanded) + ":" + hashing.CacheKeyFromBytes(idsJSON)
	return s.record(ctx, readerType, reader, scope, entries)
}

// ReturnedSecret is a secret a bulk read returned.
type ReturnedSecret struct {
	ID                string
	Personal          bool
	SecretValueHidden bool
}

// BulkRead describes a list read and what it returned.
type BulkRead struct {
	Environment               string
	SecretPath                string
	Recursive                 bool
	IsFiltered                bool
	IncludeImports            bool
	ExpandSecretReferences    bool
	IncludesPersonalOverrides bool
	NotModified               bool
	// ETag is the response's, which changes with what the read returned.
	ETag *string
	// Secrets holds the direct secrets and those of every import the read returned.
	Secrets []ReturnedSecret
	// ReferencedSecretIDs is set when references were expanded with the reader's personal overrides:
	// the secrets they resolved to, credited in place of matching references by key.
	ReferencedSecretIDs []string
}

// RecordBulkRead records a list read. One that returned whole folders (no filters, imports and
// references included) is recorded against them; a narrower one against the secrets it returned, so
// the secrets it left out are not credited.
func (s *Service) RecordBulkRead(ctx context.Context, reader Reader, read BulkRead) {
	readerType, ok := models.ParseReaderType(reader.ActorType)
	if !ok {
		return
	}
	if err := s.recordBulk(ctx, readerType, reader, read); err != nil {
		s.logFailure(err, reader)
	}
}

func (s *Service) recordBulk(ctx context.Context, readerType models.ReaderType, reader Reader, read BulkRead) error {
	// A personal override replaces the shared value, so a read that returns overrides only covers what it returned.
	if !read.IsFiltered && read.IncludeImports && read.ExpandSecretReferences && !read.IncludesPersonalOverrides {
		path := models.NormalizeSecretPath(read.SecretPath)
		etag := ""
		if read.ETag != nil {
			etag = *read.ETag
		}
		// Keyed on the ETag too, so a read that returns more (after the reader got access to another
		// secret) is recorded again the same day instead of being gated as a repeat.
		scope := "folder:" + reader.ProjectID + ":" + read.Environment + ":" + path + ":" + strconv.FormatBool(read.Recursive) + ":" + etag
		recursive := read.Recursive
		if err := s.record(ctx, readerType, reader, scope, []models.StreamEntry{{Environment: &read.Environment, SecretPath: &path, Recursive: &recursive}}); err != nil {
			return err
		}
		var personal []string
		for _, secret := range read.Secrets {
			if secret.Personal && !secret.SecretValueHidden {
				personal = append(personal, secret.ID)
			}
		}
		if len(personal) > 0 {
			return s.recordSecrets(ctx, readerType, reader, personal, true)
		}
		return nil
	}
	// A 304 carries no secrets. ETags are stored per UTC day, so each client's first read of the day
	// gets a full response, and that one is recorded.
	if read.NotModified {
		return nil
	}
	var ids []string
	for _, secret := range read.Secrets {
		if !secret.SecretValueHidden {
			ids = append(ids, secret.ID)
		}
	}
	ids = append(ids, read.ReferencedSecretIDs...)
	if len(ids) == 0 {
		return nil
	}
	return s.recordSecrets(ctx, readerType, reader, ids, read.ReferencedSecretIDs == nil && read.ExpandSecretReferences)
}

// record appends the entries once per reader, scope and UTC day.
func (s *Service) record(ctx context.Context, readerType models.ReaderType, reader Reader, scope string, entries []models.StreamEntry) error {
	readAt := s.deps.Now().UTC()
	gate := keystore.PrefixSecretReadActivityGate(readAt.Format("2006-01-02"), reader.ActorID, scope)
	first, err := s.deps.KeyStore.SetItemWithExpiryNX(ctx, gate, gateTTL, "1")
	if err != nil || !first {
		return err
	}
	for _, entry := range entries {
		entry.ActorType, entry.ActorID, entry.ProjectID = readerType, reader.ActorID, reader.ProjectID
		entry.ReadAt = readAt.Format("2006-01-02T15:04:05.000Z")
		data, err := json.Marshal(entry)
		if err == nil {
			_, err = s.deps.KeyStore.StreamAddWithOptions(ctx, keystore.PrefixSecretReadActivityStream, "*",
				map[string]string{"data": string(data)}, keystore.StreamAddOptions{MaxLen: streamMaxLength})
		}
		if err != nil {
			// Left in place, the gate would hide the rest of today's reads of this scope.
			_, _ = s.deps.KeyStore.DeleteItem(context.WithoutCancel(ctx), gate)
			return err
		}
	}
	return nil
}

func (s *Service) logFailure(err error, reader Reader) {
	s.logger.Warn("Failed to record secret read [projectId="+reader.ProjectID+"] [actorId="+reader.ActorID+"]", "error", err)
}
