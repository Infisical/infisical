package store

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type CredentialRotationStore interface {
	FindByConnection(ctx context.Context, id uuid.UUID, from pgtx.ReadFrom) (*models.CredentialRotation, error)
	FindByID(ctx context.Context, id uuid.UUID, from pgtx.ReadFrom) (*models.CredentialRotation, error)
	ListDue(ctx context.Context, by time.Time) ([]*models.CredentialRotation, error)
	Insert(ctx context.Context, rotation *models.CredentialRotation) (*models.CredentialRotation, error)
	Save(ctx context.Context, rotation *models.CredentialRotation) error
}

type rotationPostgres struct{ conn pgtx.Conn }

func NewRotationPostgres(conn pgtx.Conn) CredentialRotationStore {
	return &rotationPostgres{conn: conn}
}

const rotationTable = "app_connection_credential_rotations"

type rotationRow struct {
	ID                 uuid.UUID               `db:"id"`
	ConnectionID       uuid.UUID               `db:"connectionId"`
	Strategy           models.RotationStrategy `db:"strategy"`
	EncryptedConfig    []byte                  `db:"encryptedStrategyConfig"`
	Interval           int                     `db:"rotationInterval"`
	At                 json.RawMessage         `db:"rotateAtUtc"`
	Status             models.RotationStatus   `db:"rotationStatus"`
	LastAttemptedAt    *time.Time              `db:"lastRotationAttemptedAt"`
	LastRotatedAt      *time.Time              `db:"lastRotatedAt"`
	EncryptedMessage   []byte                  `db:"encryptedLastRotationMessage"`
	LastJobID          *string                 `db:"lastRotationJobId"`
	NextRotationAt     *time.Time              `db:"nextRotationAt"`
	ActiveIndex        int                     `db:"activeIndex"`
	EncryptedGenerated []byte                  `db:"encryptedGeneratedCredentials"`
	CreatedAt          time.Time               `db:"createdAt"`
	UpdatedAt          time.Time               `db:"updatedAt"`
}

func rotationSchedule(interval int, raw []byte) (models.RotationSchedule, error) {
	var at struct{ Hours, Minutes *int }
	if err := json.Unmarshal(raw, &at); err != nil || at.Hours == nil || at.Minutes == nil {
		return models.NewRotationSchedule(interval, models.RotateAtUTC{Hours: -1})
	}
	return models.NewRotationSchedule(interval, models.RotateAtUTC{Hours: *at.Hours, Minutes: *at.Minutes})
}

func (r *rotationRow) model() *models.CredentialRotation {
	schedule, err := rotationSchedule(r.Interval, r.At)
	if err != nil {
		return nil
	}
	return models.RestoreCredentialRotation(&models.CredentialRotationRecord{
		ID: r.ID, ConnectionID: r.ConnectionID, Strategy: r.Strategy, Schedule: schedule, Status: r.Status,
		EncryptedConfig: r.EncryptedConfig, EncryptedGenerated: r.EncryptedGenerated, EncryptedMessage: r.EncryptedMessage,
		LastAttemptedAt: r.LastAttemptedAt, LastRotatedAt: r.LastRotatedAt, NextRotationAt: r.NextRotationAt,
		LastJobID: r.LastJobID, ActiveIndex: r.ActiveIndex, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
	})
}

func (s *rotationPostgres) FindByConnection(ctx context.Context, id uuid.UUID, from pgtx.ReadFrom) (*models.CredentialRotation, error) {
	return rotationOne(s.conn.Reader(from).Query(ctx, `SELECT * FROM `+rotationTable+` WHERE "connectionId" = @id`, pgx.NamedArgs{"id": id}))
}

func (s *rotationPostgres) FindByID(ctx context.Context, id uuid.UUID, from pgtx.ReadFrom) (*models.CredentialRotation, error) {
	return rotationOne(s.conn.Reader(from).Query(ctx, `SELECT * FROM `+rotationTable+` WHERE id = @id`, pgx.NamedArgs{"id": id}))
}

func rotationOne(rows pgx.Rows, err error) (*models.CredentialRotation, error) {
	if err != nil {
		return nil, dbErr("CredentialRotation", err)
	}
	row, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[rotationRow])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // Missing rows are not errors.
	}
	if err != nil {
		return nil, dbErr("CredentialRotation", err)
	}
	return row.model(), nil
}

func (s *rotationPostgres) ListDue(ctx context.Context, by time.Time) ([]*models.CredentialRotation, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT r.* FROM `+rotationTable+` r JOIN app_connections c
		ON c.id = r."connectionId" WHERE c."isAutoRotationEnabled" AND r."nextRotationAt" <= @by`, pgx.NamedArgs{"by": by})
	if err != nil {
		return nil, dbErr("CredentialRotation: ListDue", err)
	}
	result, err := pgx.CollectRows(rows, pgx.RowToStructByName[rotationRow])
	if err != nil {
		return nil, dbErr("CredentialRotation: ListDue", err)
	}
	out := make([]*models.CredentialRotation, 0, len(result))
	for i := range result {
		if rotation := result[i].model(); rotation != nil {
			out = append(out, rotation)
		}
	}
	return out, nil
}

func (s *rotationPostgres) Insert(ctx context.Context, rotation *models.CredentialRotation) (*models.CredentialRotation, error) {
	rec := rotation.Record()
	return rotationOne(s.conn.Writer().Query(ctx, `INSERT INTO `+rotationTable+`
		(id, "connectionId", strategy, "encryptedStrategyConfig", "rotationInterval", "rotateAtUtc",
		"rotationStatus", "lastRotationAttemptedAt", "lastRotatedAt", "encryptedLastRotationMessage",
		"lastRotationJobId", "nextRotationAt", "activeIndex", "encryptedGeneratedCredentials")
		VALUES (@id, @connection, @strategy, @config, @interval, @at, @status, @attempted, @rotated, @message,
		@job, @next, @active, @generated) RETURNING *`, pgx.NamedArgs{
		"id": rec.ID, "connection": rec.ConnectionID, "strategy": rec.Strategy, "config": rec.EncryptedConfig,
		"interval": rec.Schedule.Interval(), "at": rotationTime(rec.Schedule.At()), "status": rec.Status,
		"attempted": rec.LastAttemptedAt, "rotated": rec.LastRotatedAt, "message": rec.EncryptedMessage,
		"job": rec.LastJobID, "next": rec.NextRotationAt, "active": rec.ActiveIndex, "generated": rec.EncryptedGenerated,
	}))
}

func rotationTime(at models.RotateAtUTC) map[string]int {
	return map[string]int{"hours": at.Hours, "minutes": at.Minutes}
}

func (s *rotationPostgres) Save(ctx context.Context, rotation *models.CredentialRotation) error {
	rec, fields := rotation.Record(), rotation.Changed()
	set := make([]string, 0, 10)
	args := pgx.NamedArgs{"id": rec.ID}
	add := func(field string, value any) {
		set = append(set, `"`+field+`" = @`+field)
		args[field] = value
	}
	if fields.Interval {
		add("rotationInterval", rec.Schedule.Interval())
	}
	if fields.Time {
		add("rotateAtUtc", rotationTime(rec.Schedule.At()))
	}
	if fields.NextRun {
		add("nextRotationAt", rec.NextRotationAt)
	}
	if fields.Attempt {
		add("rotationStatus", rec.Status)
		add("lastRotationAttemptedAt", rec.LastAttemptedAt)
		add("lastRotationJobId", rec.LastJobID)
	}
	if fields.Generated {
		add("lastRotatedAt", rec.LastRotatedAt)
		add("activeIndex", rec.ActiveIndex)
		add("encryptedGeneratedCredentials", rec.EncryptedGenerated)
	}
	if fields.Message {
		add("encryptedLastRotationMessage", rec.EncryptedMessage)
	}
	if len(set) == 0 {
		return nil
	}
	_, err := s.conn.Writer().Exec(ctx, `UPDATE `+rotationTable+` SET `+strings.Join(set, ", ")+` WHERE id = @id`, args)
	if err != nil {
		return dbErr("CredentialRotation: Save", err)
	}
	return nil
}
