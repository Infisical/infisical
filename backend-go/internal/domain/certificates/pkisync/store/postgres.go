package store

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"github.com/infisical/api/internal/platform/crypto/hashing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/certificates/pkisync/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct{ conn pgtx.Conn }

// NewPostgres returns the Store backed by pki_syncs and certificate_syncs.
func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const syncSelect = `SELECT s.id, s.name, s.description, s.destination, s."isAutoSyncEnabled", s."destinationConfig",
	s."syncOptions", s."projectId", s."applicationId", s."subscriberId", s."connectionId", s."createdAt", s."updatedAt",
	s."syncStatus", s."lastSyncJobId", s."lastSyncMessage", s."lastSyncedAt",
	s."importStatus", s."lastImportJobId", s."lastImportMessage", s."lastImportedAt",
	s."removeStatus", s."lastRemoveJobId", s."lastRemoveMessage", s."lastRemovedAt",
	s."lastHealthCheckRanAt", s."lastHealthCheckStatus", s."lastHealthCheckMessage", s.filters,
	COALESCE(c.name, '') AS "appConnectionName", COALESCE(c.app, '') AS "appConnectionApp",
	a.name AS "applicationName", sub.name AS "subscriberName"
FROM pki_syncs s
LEFT JOIN app_connections c ON c.id = s."connectionId"
LEFT JOIN pki_applications a ON a.id = s."applicationId"
LEFT JOIN pki_subscribers sub ON sub.id = s."subscriberId"`

type syncRow struct {
	ID                     uuid.UUID       `db:"id"`
	Name                   string          `db:"name"`
	Description            *string         `db:"description"`
	Destination            string          `db:"destination"`
	IsAutoSyncEnabled      bool            `db:"isAutoSyncEnabled"`
	DestinationConfig      json.RawMessage `db:"destinationConfig"`
	SyncOptions            json.RawMessage `db:"syncOptions"`
	ProjectID              string          `db:"projectId"`
	ApplicationID          *uuid.UUID      `db:"applicationId"`
	SubscriberID           *uuid.UUID      `db:"subscriberId"`
	ConnectionID           uuid.UUID       `db:"connectionId"`
	CreatedAt              time.Time       `db:"createdAt"`
	UpdatedAt              time.Time       `db:"updatedAt"`
	SyncStatus             *string         `db:"syncStatus"`
	LastSyncJobID          *string         `db:"lastSyncJobId"`
	LastSyncMessage        *string         `db:"lastSyncMessage"`
	LastSyncedAt           *time.Time      `db:"lastSyncedAt"`
	ImportStatus           *string         `db:"importStatus"`
	LastImportJobID        *string         `db:"lastImportJobId"`
	LastImportMessage      *string         `db:"lastImportMessage"`
	LastImportedAt         *time.Time      `db:"lastImportedAt"`
	RemoveStatus           *string         `db:"removeStatus"`
	LastRemoveJobID        *string         `db:"lastRemoveJobId"`
	LastRemoveMessage      *string         `db:"lastRemoveMessage"`
	LastRemovedAt          *time.Time      `db:"lastRemovedAt"`
	LastHealthCheckRanAt   *time.Time      `db:"lastHealthCheckRanAt"`
	LastHealthCheckStatus  *string         `db:"lastHealthCheckStatus"`
	LastHealthCheckMessage *string         `db:"lastHealthCheckMessage"`
	Filters                json.RawMessage `db:"filters"`
	AppConnectionName      string          `db:"appConnectionName"`
	AppConnectionApp       string          `db:"appConnectionApp"`
	ApplicationName        *string         `db:"applicationName"`
	SubscriberName         *string         `db:"subscriberName"`
}

func dbErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query PKI syncs").WithErrf("pkisync.%s: %w", op, err)
}

func decodeObject(raw json.RawMessage) (map[string]any, error) {
	out := map[string]any{}
	if len(raw) == 0 || bytes.Equal(raw, []byte("null")) {
		return out, nil
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	if err := dec.Decode(&out); err != nil {
		return nil, err
	}
	return out, nil
}

type storedFilters struct {
	ProfileIDs          []uuid.UUID `json:"profileIds"`
	CertificateOrderIDs []uuid.UUID `json:"certificateOrderIds"`
	Metadata            []struct {
		Key   string  `json:"key"`
		Value *string `json:"value"`
	} `json:"metadata"`
}

func decodeFilters(raw json.RawMessage) (*models.Filters, error) {
	if len(raw) == 0 || bytes.Equal(raw, []byte("null")) {
		return nil, nil //nolint:nilnil // no filters stored
	}
	var stored storedFilters
	if err := json.Unmarshal(raw, &stored); err != nil {
		return nil, err
	}
	f := &models.Filters{ProfileIDs: stored.ProfileIDs, CertificateOrderIDs: stored.CertificateOrderIDs}
	if stored.Metadata != nil {
		f.Metadata = make([]models.MetadataFilter, 0, len(stored.Metadata))
		for _, m := range stored.Metadata {
			f.Metadata = append(f.Metadata, models.MetadataFilter{Key: m.Key, Value: m.Value})
		}
	}
	return f, nil
}

func (r syncRow) model() (*models.Sync, error) {
	destinationConfig, err := decodeObject(r.DestinationConfig)
	if err != nil {
		return nil, err
	}
	syncOptions, err := decodeObject(r.SyncOptions)
	if err != nil {
		return nil, err
	}
	filters, err := decodeFilters(r.Filters)
	if err != nil {
		return nil, err
	}
	return &models.Sync{
		ID: r.ID, Name: r.Name, Description: r.Description, Destination: models.Destination(r.Destination),
		IsAutoSyncEnabled: r.IsAutoSyncEnabled, DestinationConfig: destinationConfig, SyncOptions: syncOptions,
		ProjectID: r.ProjectID, ApplicationID: r.ApplicationID, ApplicationName: r.ApplicationName,
		SubscriberID: r.SubscriberID, SubscriberName: r.SubscriberName,
		ConnectionID: r.ConnectionID, ConnectionName: r.AppConnectionName, ConnectionApp: r.AppConnectionApp,
		CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
		LastSync:    models.Run{Status: r.SyncStatus, JobID: r.LastSyncJobID, Message: r.LastSyncMessage, At: r.LastSyncedAt},
		LastImport:  models.Run{Status: r.ImportStatus, JobID: r.LastImportJobID, Message: r.LastImportMessage, At: r.LastImportedAt},
		LastRemove:  models.Run{Status: r.RemoveStatus, JobID: r.LastRemoveJobID, Message: r.LastRemoveMessage, At: r.LastRemovedAt},
		HealthCheck: models.HealthCheck{RanAt: r.LastHealthCheckRanAt, Status: r.LastHealthCheckStatus, Message: r.LastHealthCheckMessage},
		Filters:     filters,
	}, nil
}

func (s *postgres) FindByID(ctx context.Context, id uuid.UUID) (*models.Sync, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, syncSelect+` WHERE s.id = @id`, pgx.NamedArgs{"id": id})
	if err != nil {
		return nil, dbErr("FindByID", err)
	}
	row, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[syncRow])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent sync
	}
	if err != nil {
		return nil, dbErr("FindByID", err)
	}
	m, err := row.model()
	if err != nil {
		return nil, dbErr("FindByID", err)
	}
	return m, nil
}

func (s *postgres) List(ctx context.Context, f ListFilter) ([]*models.Sync, error) {
	sql := syncSelect + ` WHERE s."projectId" = @projectId`
	args := pgx.NamedArgs{"projectId": f.ProjectID}
	if f.ApplicationID != nil {
		sql += ` AND s."applicationId" = @applicationId`
		args["applicationId"] = *f.ApplicationID
	}
	if f.IDs != nil {
		sql += ` AND s.id = ANY(@ids)`
		args["ids"] = f.IDs
	}
	if f.Destination != nil {
		sql += ` AND s.destination = @destination`
		args["destination"] = string(*f.Destination)
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, sql, args)
	if err != nil {
		return nil, dbErr("List", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[syncRow])
	if err != nil {
		return nil, dbErr("List", err)
	}
	out := make([]*models.Sync, 0, len(found))
	for _, row := range found {
		m, err := row.model()
		if err != nil {
			return nil, dbErr("List", err)
		}
		out = append(out, m)
	}
	return out, nil
}

type certificateRow struct {
	ID                     uuid.UUID       `db:"id"`
	SyncID                 uuid.UUID       `db:"pkiSyncId"`
	CertificateID          uuid.UUID       `db:"certificateId"`
	Status                 *string         `db:"syncStatus"`
	LastSyncMessage        *string         `db:"lastSyncMessage"`
	LastSyncedAt           *time.Time      `db:"lastSyncedAt"`
	CreatedAt              time.Time       `db:"createdAt"`
	UpdatedAt              time.Time       `db:"updatedAt"`
	ExternalIdentifier     *string         `db:"externalIdentifier"`
	Metadata               json.RawMessage `db:"syncMetadata"`
	SerialNumber           *string         `db:"certificateSerialNumber"`
	CommonName             *string         `db:"certificateCommonName"`
	OrderID                *uuid.UUID      `db:"certificateOrderId"`
	AltNames               *string         `db:"certificateAltNames"`
	CertificateStatus      *string         `db:"certificateStatus"`
	NotBefore              *time.Time      `db:"certificateNotBefore"`
	NotAfter               *time.Time      `db:"certificateNotAfter"`
	RenewBeforeDays        *int32          `db:"certificateRenewBeforeDays"`
	RenewedByCertificateID *uuid.UUID      `db:"certificateRenewedByCertificateId"`
	RenewalError           *string         `db:"certificateRenewalError"`
	SyncName               *string         `db:"pkiSyncName"`
	SyncDestination        *string         `db:"pkiSyncDestination"`
}

const certificateFrom = ` FROM certificate_syncs cs
LEFT JOIN certificates c ON c.id = cs."certificateId"
LEFT JOIN pki_syncs s ON s.id = cs."pkiSyncId"
WHERE c."deletedAt" IS NULL AND cs."pkiSyncId" = @syncId`

func (s *postgres) ListCertificates(ctx context.Context, syncID uuid.UUID, offset, limit int) ([]models.SyncedCertificate, int, error) {
	q := s.conn.Reader(pgtx.Replica)
	args := pgx.NamedArgs{"syncId": syncID, "offset": offset, "limit": limit}
	var total int
	if err := q.QueryRow(ctx, `SELECT COUNT(*)`+certificateFrom, args).Scan(&total); err != nil {
		return nil, 0, dbErr("ListCertificates", err)
	}
	rows, err := q.Query(ctx, `SELECT cs.id, cs."pkiSyncId", cs."certificateId", cs."syncStatus", cs."lastSyncMessage",
		cs."lastSyncedAt", cs."createdAt", cs."updatedAt", cs."externalIdentifier", cs."syncMetadata",
		c."serialNumber" AS "certificateSerialNumber", c."commonName" AS "certificateCommonName",
		c."orderId" AS "certificateOrderId", c."altNames" AS "certificateAltNames", c.status AS "certificateStatus",
		c."notBefore" AS "certificateNotBefore", c."notAfter" AS "certificateNotAfter",
		c."renewBeforeDays" AS "certificateRenewBeforeDays", c."renewedByCertificateId" AS "certificateRenewedByCertificateId",
		c."renewalError" AS "certificateRenewalError", s.name AS "pkiSyncName", s.destination AS "pkiSyncDestination"`+
		certificateFrom+`
		ORDER BY CASE WHEN cs."syncMetadata"->>'isDefault' = 'true' THEN 0 ELSE 1 END ASC, cs."createdAt" DESC
		OFFSET @offset LIMIT @limit`, args)
	if err != nil {
		return nil, 0, dbErr("ListCertificates", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[certificateRow])
	if err != nil {
		return nil, 0, dbErr("ListCertificates", err)
	}
	out := make([]models.SyncedCertificate, 0, len(found))
	for _, r := range found {
		var metadata map[string]any
		if len(r.Metadata) > 0 && !bytes.Equal(r.Metadata, []byte("null")) {
			if metadata, err = decodeObject(r.Metadata); err != nil {
				return nil, 0, dbErr("ListCertificates", err)
			}
		}
		var renewBefore *int
		if r.RenewBeforeDays != nil {
			days := int(*r.RenewBeforeDays)
			renewBefore = &days
		}
		out = append(out, models.SyncedCertificate{
			ID: r.ID, SyncID: r.SyncID, CertificateID: r.CertificateID, Status: r.Status, LastSyncMessage: r.LastSyncMessage,
			LastSyncedAt: r.LastSyncedAt, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt, ExternalIdentifier: r.ExternalIdentifier,
			Metadata: metadata, SerialNumber: r.SerialNumber, CommonName: r.CommonName, OrderID: r.OrderID, AltNames: r.AltNames,
			CertificateStatus: r.CertificateStatus, NotBefore: r.NotBefore, NotAfter: r.NotAfter, RenewBeforeDays: renewBefore,
			RenewedByCertificateID: r.RenewedByCertificateID, RenewalError: r.RenewalError, SyncName: r.SyncName,
			SyncDestination: r.SyncDestination,
		})
	}
	return out, total, nil
}

func (s *postgres) LockProjectDeletes(ctx context.Context, projectID string) error {
	_, err := s.conn.Writer().Exec(ctx, `SELECT pg_advisory_xact_lock(@key)`,
		pgx.NamedArgs{"key": hashing.PgAdvisoryLockHashText("delete-pki-sync:" + projectID)})
	if err != nil {
		return dbErr("LockProjectDeletes", err)
	}
	return nil
}

func (s *postgres) Delete(ctx context.Context, id uuid.UUID) (bool, error) {
	tag, err := s.conn.Writer().Exec(ctx, `DELETE FROM pki_syncs WHERE id = @id`, pgx.NamedArgs{"id": id})
	if err != nil {
		return false, dbErr("Delete", err)
	}
	return tag.RowsAffected() > 0, nil
}

func (s *postgres) MarkSyncPending(ctx context.Context, id uuid.UUID) error {
	_, err := s.conn.Writer().Exec(ctx, `UPDATE pki_syncs SET "syncStatus" = 'pending', "lastSyncMessage" = NULL, "updatedAt" = NOW() WHERE id = @id`,
		pgx.NamedArgs{"id": id})
	if err != nil {
		return dbErr("MarkSyncPending", err)
	}
	return nil
}
