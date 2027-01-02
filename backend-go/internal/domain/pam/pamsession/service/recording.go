package service

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/pamsession/models"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// RecordingConfig is where an account stores its session recordings.
type RecordingConfig struct {
	Backend   models.StorageBackend
	KeyPrefix string
	// Storage is nil for the Postgres backend.
	Storage ObjectStorage
}

// RecordingConfigs resolves an account's recording storage; nil when the account has none usable.
type RecordingConfigs interface {
	Resolve(ctx context.Context, accountID uuid.UUID) (*RecordingConfig, error)
}

type PresignedPut struct {
	URL     string
	Headers map[string]string
}

// ObjectStorage is one external bucket or container recordings are written to.
type ObjectStorage interface {
	PresignPut(ctx context.Context, objectKey string, ciphertextBytes int64) (*PresignedPut, error)
	PresignGet(ctx context.Context, objectKey string) (string, error)
	VerifyUploaded(ctx context.Context, objectKey string, ciphertextBytes int64) error
	// Read returns at most maxBytes of the object.
	Read(ctx context.Context, objectKey string, maxBytes int64) ([]byte, error)
}

// ByteCounter keeps a running count with an expiry (Redis), so the per-session recording
// backstop never re-sums every chunk row on each upload.
type ByteCounter interface {
	LookupItem(ctx context.Context, key string) (string, bool, error)
	SetItemWithExpiryNX(ctx context.Context, key string, expiry time.Duration, value string) (bool, error)
	IncrementByWithExpiry(ctx context.Context, key string, value int64, expiry time.Duration) (int64, error)
	DeleteItem(ctx context.Context, key string) (int64, error)
}

// Auditor records events the service itself causes, outside any request's audit.
type Auditor interface {
	Record(ctx context.Context, actor *auth.Identity, in *audit.RecordInput)
}

const postgresBytesCounterTTL = 172_800 * time.Second

func postgresBytesCounterKey(sessionID uuid.UUID) string {
	return "pam-postgres-recording-bytes-session:" + sessionID.String()
}

var base64Pattern = regexp.MustCompile(`^[A-Za-z0-9+/]*={0,2}$`)

// IsBase64 reports whether s is in the alphabet the recording routes accept.
func IsBase64(s string) bool { return base64Pattern.MatchString(s) }

// InvalidUploadTokenMessage is the prefix the routes watch for to audit a rejected upload token.
const InvalidUploadTokenMessage = "Invalid upload token"

// authorizeUpload runs the checks every gateway upload shares, in the TS order.
func (s *Service) authorizeUpload(ctx context.Context, actor *auth.Identity, sessionID uuid.UUID) (*models.Listed, error) {
	listed, err := s.deps.Store.FindByID(ctx, sessionID)
	if err != nil {
		return nil, err
	}
	if listed == nil {
		return nil, errutil.NotFound("Session %s not found", sessionID)
	}
	session := listed.Session
	if actor.Actor == auth.ActorTypeGateway && session.GatewayID() != nil && *session.GatewayID() != actor.ActorID {
		return nil, errutil.Forbidden("Gateway not authorized for this session")
	}
	if actor.Actor == auth.ActorTypeIdentity && listed.GatewayIdentityID != nil && *listed.GatewayIdentityID != actor.ActorID {
		return nil, errutil.Forbidden("Identity not authorized for this session")
	}
	return listed, nil
}

func assertGatewayActor(actor *auth.Identity) error {
	if actor.Actor != auth.ActorTypeIdentity && actor.Actor != auth.ActorTypeGateway {
		return errutil.Forbidden("Only gateways can perform this action")
	}
	return nil
}

func (s *Service) recordingConfig(ctx context.Context, session *models.Session) (*RecordingConfig, error) {
	if session.AccountID() == nil {
		return nil, nil
	}
	return s.deps.RecordingConfigs.Resolve(ctx, *session.AccountID())
}

type PresignPutInput struct {
	SessionID       uuid.UUID
	ChunkIndex      int
	CiphertextBytes int64
	IsKeyframe      bool
	UploadToken     string
}

type PresignedChunkPut struct {
	URL       string
	ObjectKey string
	Headers   map[string]string
}

func (s *Service) PresignChunkPut(ctx context.Context, actor *auth.Identity, in PresignPutInput) (*PresignedChunkPut, error) {
	if err := assertGatewayActor(actor); err != nil {
		return nil, err
	}
	if err := models.CheckChunkSize(in.CiphertextBytes); err != nil {
		return nil, err
	}
	listed, err := s.authorizeUpload(ctx, actor, in.SessionID)
	if err != nil {
		return nil, err
	}
	session := listed.Session
	if err := models.VerifyUploadToken(in.UploadToken, session.UploadTokenHash()); err != nil {
		return nil, err
	}
	config, err := s.recordingConfig(ctx, session)
	if err != nil {
		return nil, err
	}
	if config == nil || !config.Backend.IsExternal() {
		return nil, errutil.BadRequest("Account is not configured for object-storage recordings. Gateway should POST ciphertext to /chunks instead.")
	}
	key := models.ExternalChunkObjectKey(config.KeyPrefix, session.ProjectID(), session.ID(), in.ChunkIndex, in.IsKeyframe)
	put, err := config.Storage.PresignPut(ctx, key, in.CiphertextBytes)
	if err != nil {
		return nil, err
	}
	return &PresignedChunkPut{URL: put.URL, ObjectKey: key, Headers: put.Headers}, nil
}

type RecordChunkInput struct {
	SessionID         uuid.UUID
	ChunkIndex        int
	StartElapsedMs    int64
	EndElapsedMs      int64
	CiphertextSHA256  string
	CiphertextBytes   int64
	IV                string
	KeyframeObjectKey *string
	KeyframeSizeBytes *int64
	Ciphertext        []byte
	UploadToken       string
}

type RecordedChunk struct {
	ProjectID      string
	AccountID      *uuid.UUID
	StorageBackend models.StorageBackend
}

func (s *Service) RecordChunk(ctx context.Context, actor *auth.Identity, in RecordChunkInput) (*RecordedChunk, error) {
	if err := assertGatewayActor(actor); err != nil {
		return nil, err
	}
	listed, err := s.authorizeUpload(ctx, actor, in.SessionID)
	if err != nil {
		return nil, err
	}
	session := listed.Session
	if err := models.VerifyUploadToken(in.UploadToken, session.UploadTokenHash()); err != nil {
		return nil, err
	}
	if err := models.CheckChunkSize(in.CiphertextBytes); err != nil {
		return nil, err
	}
	if !IsBase64(in.CiphertextSHA256) || !IsBase64(in.IV) {
		return nil, errutil.BadRequest("Invalid base64 in chunk metadata")
	}
	sha := models.DecodeLenientBase64(in.CiphertextSHA256)
	iv := models.DecodeLenientBase64(in.IV)
	if err := models.CheckChunkDigestAndIV(sha, iv); err != nil {
		return nil, err
	}
	config, err := s.recordingConfig(ctx, session)
	if err != nil {
		return nil, err
	}
	backend := models.StoragePostgres
	if config != nil {
		backend = config.Backend
	}
	recorded := &RecordedChunk{ProjectID: session.ProjectID(), AccountID: session.AccountID(), StorageBackend: backend}

	// A repeat of a committed chunk changes nothing, and checking it could delete the committed blob.
	committed, err := s.deps.Chunks.FindByIndex(ctx, session.ID(), in.ChunkIndex)
	if err != nil {
		return nil, err
	}
	if committed != nil {
		return recorded, nil
	}

	if backend == models.StoragePostgres {
		if in.Ciphertext == nil {
			return nil, errutil.BadRequest("Postgres backend requires the ciphertext bytes to be POSTed inline")
		}
		if int64(len(in.Ciphertext)) != in.CiphertextBytes {
			return nil, errutil.BadRequest("Declared ciphertextBytes does not match body length [declared=%d, actual=%d]", in.CiphertextBytes, len(in.Ciphertext))
		}
		saved, err := s.sessionPostgresBytes(ctx, session.ID())
		if err != nil {
			return nil, err
		}
		if saved+in.CiphertextBytes > models.MaxPostgresBytesPerSession {
			s.endOverLimit(ctx, session)
			return nil, errutil.BadRequest("Session recording reached the %d GB limit for recordings stored in Infisical, so the session was ended [sessionId=%s]",
				models.MaxPostgresBytesPerSession/1_000_000_000, session.ID()).WithName("PAM_RECORDING_SESSION_STORAGE_EXCEEDED")
		}
	}

	chunk := models.Chunk{
		SessionID: session.ID(), ChunkIndex: in.ChunkIndex, StartElapsedMs: in.StartElapsedMs, EndElapsedMs: in.EndElapsedMs,
		StorageBackend: backend, CiphertextSHA256: sha, CiphertextBytes: in.CiphertextBytes, IV: iv, KeyframeSizeBytes: in.KeyframeSizeBytes,
	}
	if backend.IsExternal() {
		key := models.ExternalChunkObjectKey(config.KeyPrefix, session.ProjectID(), session.ID(), in.ChunkIndex, false)
		chunk.ExternalChunkObjectKey = &key
		size := in.CiphertextBytes
		chunk.ChunkSizeBytes = &size
		if err := config.Storage.VerifyUploaded(ctx, key, in.CiphertextBytes); err != nil {
			return nil, err
		}
		if in.KeyframeObjectKey != nil && *in.KeyframeObjectKey != "" {
			keyframeKey := models.ExternalChunkObjectKey(config.KeyPrefix, session.ProjectID(), session.ID(), in.ChunkIndex, true)
			chunk.ExternalKeyframeObjectKey = &keyframeKey
			var keyframeBytes int64
			if in.KeyframeSizeBytes != nil {
				keyframeBytes = *in.KeyframeSizeBytes
			}
			if keyframeBytes <= 0 || keyframeBytes > models.MaxChunkBytes {
				return nil, errutil.BadRequest("Keyframe size out of range [bytes=%d, max=%d]", keyframeBytes, models.MaxChunkBytes)
			}
			if err := config.Storage.VerifyUploaded(ctx, keyframeKey, keyframeBytes); err != nil {
				return nil, err
			}
		}
	} else {
		chunk.EncryptedEventsBlob = in.Ciphertext
	}

	inserted, err := s.deps.Chunks.InsertIgnoreDuplicate(ctx, chunk)
	if err != nil {
		s.logger.ErrorContext(ctx, fmt.Sprintf("Chunk insert failed [sessionId=%s] [chunkIndex=%d]", session.ID(), in.ChunkIndex), "error", err)
		return nil, err
	}
	if inserted && backend == models.StoragePostgres {
		s.countSavedPostgresBytes(ctx, session.ID(), in.CiphertextBytes)
	}
	return recorded, nil
}

func (s *Service) sessionPostgresBytes(ctx context.Context, sessionID uuid.UUID) (int64, error) {
	key := postgresBytesCounterKey(sessionID)
	if cached, found, err := s.deps.Counter.LookupItem(ctx, key); err != nil {
		return 0, err
	} else if found {
		return parseCount(cached), nil
	}
	total, err := s.deps.Chunks.SumPostgresBytesBySession(ctx, sessionID)
	if err != nil {
		return 0, err
	}
	// Set only if absent: a racing fill must never overwrite an increment another upload already applied.
	if _, err := s.deps.Counter.SetItemWithExpiryNX(ctx, key, postgresBytesCounterTTL, strconv.FormatInt(total, 10)); err != nil {
		return 0, err
	}
	cached, found, err := s.deps.Counter.LookupItem(ctx, key)
	if err != nil {
		return 0, err
	}
	if !found {
		return total, nil
	}
	return parseCount(cached), nil
}

func parseCount(v string) int64 {
	n, _ := strconv.ParseInt(v, 10, 64)
	return n
}

func (s *Service) countSavedPostgresBytes(ctx context.Context, sessionID uuid.UUID, ciphertextBytes int64) {
	key := postgresBytesCounterKey(sessionID)
	total, err := s.deps.Counter.IncrementByWithExpiry(ctx, key, ciphertextBytes, postgresBytesCounterTTL)
	if err == nil && total > ciphertextBytes {
		return
	}
	if err != nil {
		s.logger.ErrorContext(ctx, fmt.Sprintf("Failed to count saved recording bytes [sessionId=%s]", sessionID), "error", err)
	}
	// The key expired before this increment, so it holds only this chunk; drop it to re-sum on the next upload.
	if _, err := s.deps.Counter.DeleteItem(ctx, key); err != nil {
		s.logger.ErrorContext(ctx, fmt.Sprintf("Failed to reset recording byte count [sessionId=%s]", sessionID), "error", err)
	}
}

const recordingLimitReason = "Session recording reached the limit for recordings stored in Infisical"

// endOverLimit terminates a session whose inline recording hit the backstop, since a session
// must not keep running unrecorded.
func (s *Service) endOverLimit(ctx context.Context, session *models.Session) {
	terminated, err := s.deps.Store.Terminate(ctx, session.ID())
	if err != nil {
		s.logger.ErrorContext(ctx, "Failed to end PAM session over its recording limit", "sessionId", session.ID(), "error", err)
		return
	}
	if terminated == nil {
		return
	}
	s.deps.Events.SessionTerminated(ctx, session.ID())
	r := session.Record()
	if owner, ok := sessionOwner(r); ok && session.GatewayID() != nil {
		s.deps.Gateways.CancelSession(ctx, CancelInput{
			SessionID: session.ID(), GatewayID: *session.GatewayID(), AccountType: r.AccountType, Actor: owner, ActorEmail: r.ActorEmail,
		})
	}
	name := r.ActorName
	if name == "" {
		name = r.ActorEmail
	}
	description := fmt.Sprintf("%s on %s, started %s", name, r.AccountName, r.CreatedAt.UTC().Format("2006-01-02T15:04:05.000Z"))
	reason := recordingLimitReason
	var accountID *string
	if r.AccountID != nil {
		id := r.AccountID.String()
		accountID = &id
	}
	platform := audit.PlatformActor()
	s.deps.Audit.Record(ctx, auth.PlatformIdentity(), &audit.RecordInput{
		ProjectID: r.ProjectID,
		Actor:     &platform,
		Event: audit.Event{Type: audit.EventTypePamSessionTerminate, Metadata: audit.PamSessionTerminateEventMetadata{
			SessionID: r.ID.String(), AccountID: accountID, AccountName: r.AccountName, SessionDescription: &description, Reason: &reason,
		}},
	})
}

func sessionOwner(r models.Record) (models.Owner, bool) {
	switch {
	case r.IdentityID != nil:
		return models.Owner{Kind: models.OwnerIdentity, ID: *r.IdentityID}, true
	case r.UserID != nil:
		return models.Owner{Kind: models.OwnerUser, ID: *r.UserID}, true
	default:
		return models.Owner{}, false
	}
}

// checkSessionView is the view check shared by playback and ciphertext reads.
func (s *Service) checkSessionView(ctx context.Context, actor *auth.Identity, sessionID uuid.UUID) (*models.Session, error) {
	projectID, err := s.deps.Projects.PamProjectID(ctx, actor.OrgID)
	if err != nil {
		return nil, err
	}
	listed, err := s.deps.Store.FindByID(ctx, sessionID)
	if err != nil {
		return nil, err
	}
	if listed == nil || !listed.Session.BelongsToProject(projectID) {
		return nil, errutil.NotFound("Session %s not found", sessionID)
	}
	session := listed.Session
	if session.IsOrphaned() {
		isAdmin, err := s.deps.Permission.ProductMembership(ctx, actor, projectID)
		if err != nil {
			return nil, err
		}
		if !isAdmin {
			return nil, errutil.Forbidden("Only a project admin can access a session whose account has been deleted")
		}
		return session, nil
	}
	folderID, found, err := s.deps.Accounts.FindFolder(ctx, *session.AccountID())
	if err != nil {
		return nil, err
	}
	if !found {
		return nil, errutil.NotFound("Account not found")
	}
	if err := s.deps.Permission.AssertAccountAccess(ctx, actor, projectID, *session.AccountID(), folderID, ActionViewSessions); err != nil {
		return nil, err
	}
	return session, nil
}

type PlaybackChunk struct {
	Chunk           models.Chunk
	PresignedGetURL *string
}

type Playback struct {
	SessionComplete   bool
	SessionKey        string
	ProjectID         string
	StorageBackend    models.StorageBackend
	PlaybackLinkError *string
	Chunks            []PlaybackChunk
}

const playbackLinkFailure = "Infisical could not create links to this recording's external storage. Check the recording connection and storage settings of the session's account template."

func (s *Service) Playback(ctx context.Context, actor *auth.Identity, sessionID uuid.UUID) (*Playback, error) {
	session, err := s.checkSessionView(ctx, actor, sessionID)
	if err != nil {
		return nil, err
	}
	if len(session.EncryptedKey()) == 0 {
		return nil, errutil.NotFound("No recording available for session %s", sessionID)
	}
	key, err := s.unwrapKey(ctx, session, session.EncryptedKey())
	if err != nil {
		return nil, err
	}
	chunks, err := s.deps.Chunks.ListBySession(ctx, sessionID)
	if err != nil {
		return nil, err
	}

	links := map[string]string{}
	var linkError *string
	config, err := s.recordingConfig(ctx, session)
	if err == nil && config != nil && config.Backend.IsExternal() {
		err = presignChunks(ctx, config, chunks, links)
	}
	if err != nil {
		s.logger.ErrorContext(ctx, fmt.Sprintf("Could not create playback links for external recording chunks [sessionId=%s]", sessionID), "error", err)
		message := playbackLinkFailure
		var apiErr *errutil.Error
		if errors.As(err, &apiErr) && apiErr.Status == 400 {
			message = apiErr.Message
		}
		linkError = &message
		config = nil
	}

	backend := models.StoragePostgres
	if config != nil {
		backend = config.Backend
	}
	if linkError == nil {
		for _, c := range chunks {
			if c.StorageBackend.IsExternal() && c.StorageBackend != backend {
				message := strandedChunkMessage(c.StorageBackend, session.IsOrphaned())
				linkError = &message
				break
			}
		}
	}

	out := &Playback{
		SessionComplete: session.IsFinished(), SessionKey: base64.StdEncoding.EncodeToString(key), ProjectID: session.ProjectID(),
		StorageBackend: backend, PlaybackLinkError: linkError, Chunks: make([]PlaybackChunk, 0, len(chunks)),
	}
	for _, c := range chunks {
		pc := PlaybackChunk{Chunk: c}
		if c.ExternalChunkObjectKey != nil {
			if url, ok := links[*c.ExternalChunkObjectKey]; ok {
				pc.PresignedGetURL = &url
			}
		}
		out.Chunks = append(out.Chunks, pc)
	}
	return out, nil
}

func presignChunks(ctx context.Context, config *RecordingConfig, chunks []models.Chunk, links map[string]string) error {
	for _, c := range chunks {
		if c.StorageBackend != config.Backend || c.ExternalChunkObjectKey == nil || *c.ExternalChunkObjectKey == "" {
			continue
		}
		url, err := config.Storage.PresignGet(ctx, *c.ExternalChunkObjectKey)
		if err != nil {
			return err
		}
		links[*c.ExternalChunkObjectKey] = url
	}
	return nil
}

func strandedChunkMessage(backend models.StorageBackend, accountDeleted bool) string {
	name := backend.DisplayName()
	if accountDeleted {
		return fmt.Sprintf("Parts of this recording are stored in %s, and the session's account was deleted, so Infisical no longer has the connection to play them back.", name)
	}
	return fmt.Sprintf("Parts of this recording are stored in %s, but the account's template no longer stores recordings there, so they can't be played back.", name)
}

func (s *Service) ChunkCiphertext(ctx context.Context, actor *auth.Identity, sessionID uuid.UUID, chunkIndex int) ([]byte, error) {
	if _, err := s.checkSessionView(ctx, actor, sessionID); err != nil {
		return nil, err
	}
	chunk, err := s.deps.Chunks.FindByIndex(ctx, sessionID, chunkIndex)
	if err != nil {
		return nil, err
	}
	if chunk == nil {
		return nil, errutil.NotFound("Chunk %d not found", chunkIndex)
	}
	if chunk.StorageBackend != models.StoragePostgres {
		return nil, errutil.BadRequest("This part of the recording is in external storage, and Infisical could not create a link to it. Check the recording connection and storage settings of the session's account template.")
	}
	if len(chunk.EncryptedEventsBlob) == 0 {
		return nil, errutil.BadRequest("Chunk has no inline ciphertext")
	}
	return chunk.EncryptedEventsBlob, nil
}

// ChunkEvents is a decrypted chunk read server-side; TooLarge means it was not read.
type ChunkEvents struct {
	Events   []json.RawMessage
	TooLarge bool
}

// ReadChunkEvents decrypts one chunk's events for export. It runs without an actor. A nil result
// means a retry will not help; an error means it might (the chunk may not have reached the replica).
func (s *Service) ReadChunkEvents(ctx context.Context, session *models.Session, chunkIndex int) (*ChunkEvents, error) {
	if len(session.EncryptedKey()) == 0 {
		return nil, nil
	}
	chunk, err := s.deps.Chunks.FindByIndex(ctx, session.ID(), chunkIndex)
	if err != nil {
		return nil, err
	}
	if chunk == nil {
		return nil, errutil.NotFound("Recording chunk %d of session %s not found", chunkIndex, session.ID())
	}
	if chunk.CiphertextBytes > models.MaxServerReadBytes {
		return &ChunkEvents{TooLarge: true}, nil
	}
	var ciphertext []byte
	if chunk.StorageBackend == models.StoragePostgres {
		if len(chunk.EncryptedEventsBlob) == 0 {
			return nil, nil
		}
		ciphertext = chunk.EncryptedEventsBlob
	} else {
		config, err := s.recordingConfig(ctx, session)
		if err != nil {
			return nil, err
		}
		if config == nil || config.Backend != chunk.StorageBackend || chunk.ExternalChunkObjectKey == nil {
			s.logger.WarnContext(ctx, fmt.Sprintf("Recording chunk is in external storage the account no longer points to [sessionId=%s] [chunkIndex=%d]", session.ID(), chunkIndex))
			return nil, nil
		}
		// The extra byte reveals an object larger than declared.
		ciphertext, err = config.Storage.Read(ctx, *chunk.ExternalChunkObjectKey, chunk.CiphertextBytes+1)
		if err != nil {
			return nil, err
		}
	}
	if int64(len(ciphertext)) != chunk.CiphertextBytes {
		s.logger.WarnContext(ctx, fmt.Sprintf("Recording chunk doesn't match its declared size [sessionId=%s] [chunkIndex=%d] [declared=%d] [read=%d]",
			session.ID(), chunkIndex, chunk.CiphertextBytes, len(ciphertext)))
		return nil, nil
	}
	key, err := s.unwrapKey(ctx, session, session.EncryptedKey())
	if err != nil {
		return nil, err
	}
	plain, err := models.DecryptChunk(key, models.ChunkLocation{
		ProjectID: session.ProjectID(), SessionID: session.ID(), ChunkIndex: chunkIndex, StorageBackend: chunk.StorageBackend,
	}, chunk.IV, ciphertext)
	var events []json.RawMessage
	if err == nil {
		err = json.Unmarshal(plain, &events)
	}
	if err != nil || events == nil {
		s.logger.ErrorContext(ctx, fmt.Sprintf("Recording chunk could not be decrypted [sessionId=%s] [chunkIndex=%d]", session.ID(), chunkIndex), "error", err)
		return nil, nil
	}
	return &ChunkEvents{Events: events}, nil
}

// PamProjectID is the organization's PAM project, which the routes audit against.
func (s *Service) PamProjectID(ctx context.Context, actor *auth.Identity) (string, error) {
	return s.deps.Projects.PamProjectID(ctx, actor.OrgID)
}
