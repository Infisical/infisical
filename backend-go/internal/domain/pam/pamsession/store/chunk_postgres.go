package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/pam/pamsession/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type chunkPostgres struct {
	conn pgtx.Conn
}

// NewChunkPostgres returns the ChunkStore backed by the pam_session_event_chunks table.
func NewChunkPostgres(conn pgtx.Conn) ChunkStore { return &chunkPostgres{conn: conn} }

const chunkColumns = `id, "sessionId", "chunkIndex", "startElapsedMs", "endElapsedMs", "storageBackend",
	"encryptedEventsBlob", "externalChunkObjectKey", "chunkSizeBytes", "externalKeyframeObjectKey",
	"keyframeSizeBytes", "ciphertextSha256", "ciphertextBytes", iv, "createdAt"`

type chunkRow struct {
	ID                        uuid.UUID `db:"id"`
	SessionID                 uuid.UUID `db:"sessionId"`
	ChunkIndex                int       `db:"chunkIndex"`
	StartElapsedMs            int64     `db:"startElapsedMs"`
	EndElapsedMs              int64     `db:"endElapsedMs"`
	StorageBackend            string    `db:"storageBackend"`
	EncryptedEventsBlob       []byte    `db:"encryptedEventsBlob"`
	ExternalChunkObjectKey    *string   `db:"externalChunkObjectKey"`
	ChunkSizeBytes            *int64    `db:"chunkSizeBytes"`
	ExternalKeyframeObjectKey *string   `db:"externalKeyframeObjectKey"`
	KeyframeSizeBytes         *int64    `db:"keyframeSizeBytes"`
	CiphertextSHA256          []byte    `db:"ciphertextSha256"`
	CiphertextBytes           int64     `db:"ciphertextBytes"`
	IV                        []byte    `db:"iv"`
	CreatedAt                 time.Time `db:"createdAt"`
}

func (r *chunkRow) model() models.Chunk {
	return models.Chunk{
		ID: r.ID, SessionID: r.SessionID, ChunkIndex: r.ChunkIndex, StartElapsedMs: r.StartElapsedMs,
		EndElapsedMs: r.EndElapsedMs, StorageBackend: models.StorageBackend(r.StorageBackend),
		EncryptedEventsBlob: r.EncryptedEventsBlob, ExternalChunkObjectKey: r.ExternalChunkObjectKey,
		ChunkSizeBytes: r.ChunkSizeBytes, ExternalKeyframeObjectKey: r.ExternalKeyframeObjectKey,
		KeyframeSizeBytes: r.KeyframeSizeBytes, CiphertextSHA256: r.CiphertextSHA256,
		CiphertextBytes: r.CiphertextBytes, IV: r.IV, CreatedAt: r.CreatedAt,
	}
}

func manyChunks(rows pgx.Rows, queryErr error, op string) ([]models.Chunk, error) {
	if queryErr != nil {
		return nil, dbErr(op, queryErr)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[chunkRow])
	if err != nil {
		return nil, dbErr(op, err)
	}
	chunks := make([]models.Chunk, 0, len(found))
	for i := range found {
		chunks = append(chunks, found[i].model())
	}
	return chunks, nil
}

func (s *chunkPostgres) ListBySession(ctx context.Context, sessionID uuid.UUID) ([]models.Chunk, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+chunkColumns+` FROM pam_session_event_chunks
		WHERE "sessionId" = @sessionId ORDER BY "chunkIndex" ASC`, pgx.NamedArgs{"sessionId": sessionID})
	return manyChunks(rows, err, "pamsession.ListChunksBySession")
}

func (s *chunkPostgres) ListBySessionPage(ctx context.Context, sessionID uuid.UUID, offset, limit int) ([]models.Chunk, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+chunkColumns+` FROM pam_session_event_chunks
		WHERE "sessionId" = @sessionId ORDER BY "chunkIndex" ASC OFFSET @offset LIMIT @limit`,
		pgx.NamedArgs{"sessionId": sessionID, "offset": offset, "limit": limit})
	return manyChunks(rows, err, "pamsession.ListChunksBySessionPage")
}

func (s *chunkPostgres) FindByIndex(ctx context.Context, sessionID uuid.UUID, chunkIndex int) (*models.Chunk, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+chunkColumns+` FROM pam_session_event_chunks
		WHERE "sessionId" = @sessionId AND "chunkIndex" = @chunkIndex LIMIT 1`,
		pgx.NamedArgs{"sessionId": sessionID, "chunkIndex": chunkIndex})
	if err != nil {
		return nil, dbErr("pamsession.FindChunkByIndex", err)
	}
	r, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[chunkRow])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see ChunkStore
	}
	if err != nil {
		return nil, dbErr("pamsession.FindChunkByIndex", err)
	}
	chunk := r.model()
	return &chunk, nil
}

func (s *chunkPostgres) InsertIgnoreDuplicate(ctx context.Context, c models.Chunk) (bool, error) {
	tag, err := s.conn.Writer().Exec(ctx, `
		INSERT INTO pam_session_event_chunks ("sessionId", "chunkIndex", "startElapsedMs", "endElapsedMs",
			"storageBackend", "encryptedEventsBlob", "externalChunkObjectKey", "chunkSizeBytes",
			"externalKeyframeObjectKey", "keyframeSizeBytes", "ciphertextSha256", "ciphertextBytes", iv)
		VALUES (@sessionId, @chunkIndex, @startElapsedMs, @endElapsedMs, @storageBackend, @blob, @chunkKey,
			@chunkSize, @keyframeKey, @keyframeSize, @sha, @bytes, @iv)
		ON CONFLICT ("sessionId", "chunkIndex") DO NOTHING`, pgx.NamedArgs{
		"sessionId": c.SessionID, "chunkIndex": c.ChunkIndex, "startElapsedMs": c.StartElapsedMs,
		"endElapsedMs": c.EndElapsedMs, "storageBackend": string(c.StorageBackend), "blob": c.EncryptedEventsBlob,
		"chunkKey": c.ExternalChunkObjectKey, "chunkSize": c.ChunkSizeBytes, "keyframeKey": c.ExternalKeyframeObjectKey,
		"keyframeSize": c.KeyframeSizeBytes, "sha": c.CiphertextSHA256, "bytes": c.CiphertextBytes, "iv": c.IV,
	})
	if err != nil {
		return false, dbErr("pamsession.InsertChunk", err)
	}
	return tag.RowsAffected() > 0, nil
}

func (s *chunkPostgres) SumPostgresBytesInOrgTree(ctx context.Context, rootOrgID uuid.UUID) (int64, error) {
	var total int64
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `
		SELECT coalesce(sum(c."ciphertextBytes"), 0)::bigint FROM pam_session_event_chunks c
		JOIN pam_sessions s ON s.id = c."sessionId"
		WHERE s."projectId" IN (`+pamProjectsInOrgTree+`) AND c."storageBackend" = 'postgres'`,
		pgx.NamedArgs{"rootOrgId": rootOrgID}).Scan(&total)
	if err != nil {
		return 0, dbErr("pamsession.SumPostgresBytesInOrgTree", err)
	}
	return total, nil
}

// SumPostgresBytesBySession reads the primary: it decides whether an upload just stored overflows.
func (s *chunkPostgres) SumPostgresBytesBySession(ctx context.Context, sessionID uuid.UUID) (int64, error) {
	var total int64
	err := s.conn.Writer().QueryRow(ctx, `
		SELECT coalesce(sum("ciphertextBytes"), 0)::bigint FROM pam_session_event_chunks
		WHERE "sessionId" = @sessionId AND "storageBackend" = 'postgres'`,
		pgx.NamedArgs{"sessionId": sessionID}).Scan(&total)
	if err != nil {
		return 0, dbErr("pamsession.SumPostgresBytesBySession", err)
	}
	return total, nil
}
