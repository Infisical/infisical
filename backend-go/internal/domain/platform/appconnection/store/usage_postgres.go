package store

import (
	"context"
	"encoding/json"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/pg/sqlfilter"
)

type usagePostgres struct {
	conn pgtx.Conn
}

// NewUsagePostgres returns the UsageStore. Its queries guard a delete, so all but the template
// lookup read through the writer to see what the transaction sees.
func NewUsagePostgres(conn pgtx.Conn) UsageStore { return &usagePostgres{conn: conn} }

// Device posture keeps connection IDs in JSON, so no foreign key blocks a delete.
// TODO(port): pam - move to the PAM account template owner once it can answer inside our transaction.
func (s *usagePostgres) FindDevicePostureTemplateNames(ctx context.Context, connectionID uuid.UUID) ([]string, error) {
	needle, err := json.Marshal([]map[string]string{{"connectionId": connectionID.String()}})
	if err != nil {
		return nil, dbErr("FindDevicePostureTemplateNames", err)
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT name FROM pam_account_templates WHERE policies -> 'device-posture' -> 'providers' @> @needle::jsonb`,
		pgx.NamedArgs{"needle": string(needle)})
	if err != nil {
		return nil, dbErr("FindDevicePostureTemplateNames", err)
	}
	names, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, dbErr("FindDevicePostureTemplateNames", err)
	}
	return names, nil
}

// DNS zones live in the CA's JSON configuration, so no foreign key blocks a delete.
// TODO(port): certificates - move to the external CA owner.
func (s *usagePostgres) HasExternalCAValidatingThrough(ctx context.Context, connectionID uuid.UUID) (bool, error) {
	id := connectionID.String()
	rows, err := s.conn.Writer().Query(ctx, `
		SELECT configuration::text FROM external_certificate_authorities
		WHERE type IN ('digicert', 'zerossl') AND configuration::text LIKE @pattern`,
		pgx.NamedArgs{"pattern": "%" + id + "%"})
	if err != nil {
		return false, dbErr("HasExternalCAValidatingThrough", err)
	}
	configurations, err := pgx.CollectRows(rows, pgx.RowTo[*string])
	if err != nil {
		return false, dbErr("HasExternalCAValidatingThrough", err)
	}
	for _, raw := range configurations {
		if raw == nil {
			continue
		}
		var configuration struct {
			DNSZones []struct {
				AppConnectionID string `json:"appConnectionId"`
			} `json:"dnsZones"`
		}
		if json.Unmarshal([]byte(*raw), &configuration) != nil {
			continue
		}
		for _, zone := range configuration.DNSZones {
			if zone.AppConnectionID == id {
				return true, nil
			}
		}
	}
	return false, nil
}

// TODO(port): certificates - move to the certificate request owner.
func (s *usagePostgres) FindPendingCertificateRequestIDsValidatingThrough(ctx context.Context, connectionID uuid.UUID, limit int) ([]string, error) {
	id := connectionID.String()
	rows, err := s.conn.Writer().Query(ctx, `
		SELECT id::text, metadata FROM certificate_requests
		WHERE status = 'pending_validation' AND metadata LIKE @pattern LIMIT @limit`,
		pgx.NamedArgs{"pattern": "%" + sqlfilter.EscapeLike(id) + "%", "limit": limit})
	if err != nil {
		return nil, dbErr("FindPendingCertificateRequestIDsValidatingThrough", err)
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var requestID string
		var metadata *string
		if err := rows.Scan(&requestID, &metadata); err != nil {
			return nil, dbErr("FindPendingCertificateRequestIDsValidatingThrough", err)
		}
		if metadata == nil {
			continue
		}
		var parsed struct {
			ZeroSSL struct {
				DCVRecords []struct {
					AppConnectionID string `json:"appConnectionId"`
				} `json:"dcvRecords"`
			} `json:"zerossl"`
		}
		if json.Unmarshal([]byte(*metadata), &parsed) != nil {
			continue
		}
		for _, record := range parsed.ZeroSSL.DCVRecords {
			if record.AppConnectionID == id {
				ids = append(ids, requestID)
				break
			}
		}
	}
	if err := rows.Err(); err != nil {
		return nil, dbErr("FindPendingCertificateRequestIDsValidatingThrough", err)
	}
	return ids, nil
}

// OpenAI honey tokens keep their connection in config with no foreign key, and checking or
// revoking them needs it.
// TODO(port): honey tokens - move to the honey token owner.
func (s *usagePostgres) CountUnrevokedHoneyTokens(ctx context.Context, connectionID uuid.UUID) (int, error) {
	var count int
	err := s.conn.Writer().QueryRow(ctx,
		`SELECT count(id) FROM honey_tokens WHERE config->>'connectionId' = @connectionId AND status <> 'revoked'`,
		pgx.NamedArgs{"connectionId": connectionID.String()}).Scan(&count)
	if err != nil {
		return 0, dbErr("CountUnrevokedHoneyTokens", err)
	}
	return count, nil
}
