package store

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func (s *postgres) Create(ctx context.Context, rec models.Record) (*models.Connection, error) {
	return s.write(ctx, rec.Name, `INSERT INTO app_connections AS a
		(name, description, app, method, "orgId", "projectId", "encryptedCredentials", "isPlatformManagedCredentials")
		VALUES (@name, @description, @app, @method, @orgId, @projectId, @encrypted, COALESCE(@platformManaged, false))`,
		pgx.NamedArgs{"name": rec.Name, "description": rec.Description, "app": string(rec.App), "method": rec.Method,
			"orgId": rec.OrgID, "projectId": rec.ProjectID, "encrypted": rec.EncryptedCredentials, "platformManaged": rec.PlatformManaged})
}

func (s *postgres) Update(ctx context.Context, id uuid.UUID, changes models.Changes) (*models.Connection, error) {
	var name string
	if changes.Name != nil {
		name = *changes.Name
	}
	var desc *string
	if changes.Description != nil {
		desc = *changes.Description
	}
	return s.write(ctx, name, `UPDATE app_connections AS a SET
		name = COALESCE(@name, name),
		description = CASE WHEN @setDescription THEN @description ELSE description END,
		"encryptedCredentials" = COALESCE(@encrypted, "encryptedCredentials"),
		"updatedAt" = NOW() WHERE id = @id`,
		pgx.NamedArgs{"id": id, "name": changes.Name, "description": desc, "setDescription": changes.Description != nil, "encrypted": changes.EncryptedCredentials})
}

func (s *postgres) write(ctx context.Context, name, query string, args pgx.NamedArgs) (*models.Connection, error) {
	rows, err := s.conn.Writer().Query(ctx, query+" RETURNING "+connectionColumns, args)
	var result row
	if err == nil {
		result, err = pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[row])
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	} //nolint:nilnil // absent row is not an error
	var dbErr *pgconn.PgError
	if errors.As(err, &dbErr) && dbErr.Code == "23505" {
		return nil, errutil.BadRequest("An App Connection with the name %q already exists", name)
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to save app connection").WithErrf("%w", err)
	}
	return models.Restore(result.record()), nil
}

func (s *postgres) CountInOrgTree(ctx context.Context, orgID uuid.UUID) (int, error) {
	var count int
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `WITH root AS (
		SELECT COALESCE("rootOrgId", id) AS id FROM organizations WHERE id = @orgId
	)
	SELECT count(*) FROM app_connections a
	JOIN organizations o ON o.id = a."orgId" JOIN root ON root.id = COALESCE(o."rootOrgId", o.id)
	LEFT JOIN projects p ON p.id = a."projectId" WHERE p."deleteAfter" IS NULL`,
		pgx.NamedArgs{"orgId": orgID}).Scan(&count)
	if err != nil {
		return 0, errutil.DatabaseErr("Failed to count app connections").WithErrf("%w", err)
	}
	return count, nil
}

func (s *postgres) Lock(ctx context.Context, id uuid.UUID) error {
	_, err := s.conn.Writer().Exec(ctx, "SELECT id FROM app_connections WHERE id = $1 FOR UPDATE", id)
	if err != nil {
		return errutil.DatabaseErr("Failed to lock app connection").WithErrf("%w", err)
	}
	return nil
}

func (s *postgres) Delete(ctx context.Context, id uuid.UUID) (*models.Connection, error) {
	if _, err := s.conn.Writer().Exec(ctx, "SET CONSTRAINTS ALL IMMEDIATE"); err != nil {
		return nil, errutil.DatabaseErr("Failed to delete app connection").WithErrf("%w", err)
	}
	rows, err := s.conn.Writer().Query(ctx, "DELETE FROM app_connections AS a WHERE id = $1 RETURNING "+connectionColumns, id)
	var rec row
	if err == nil {
		rec, err = pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[row])
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	} //nolint:nilnil // absent row is not an error
	var dbErr *pgconn.PgError
	if errors.As(err, &dbErr) && dbErr.Code == "23503" {
		return nil, errutil.BadRequest("Cannot delete App Connection with existing connections. Remove all existing connections and try again.")
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to delete app connection").WithErrf("%w", err)
	}
	return models.Restore(rec.record()), nil
}

func (s *postgres) DeleteRefusal(ctx context.Context, app models.App, id uuid.UUID) error {
	db := s.conn.Writer()
	failed := func(err error) error {
		return errutil.DatabaseErr("Failed to check app connection usage").WithErrf("%w", err)
	}
	if app == models.AppSentinelOne {
		match, err := json.Marshal([]map[string]uuid.UUID{{"connectionId": id}})
		if err != nil {
			return failed(err)
		}
		rows, err := db.Query(ctx, `SELECT name FROM pam_account_templates WHERE policies -> 'device-posture' -> 'providers' @> $1::jsonb`, match)
		if err != nil {
			return failed(err)
		}
		names, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			return failed(err)
		}
		if len(names) > 0 {
			plural := ""
			if len(names) > 1 {
				plural = "s"
			}
			return errutil.BadRequest("Cannot delete this App Connection because the PAM account template%s %s check devices with it. Remove it from their Require Device Posture settings first.", plural, strings.Join(names, ", "))
		}
	}
	if app == models.AppOpenAI {
		var count int
		if err := db.QueryRow(ctx, `SELECT count(*) FROM honey_tokens WHERE config->>'connectionId' = $1 AND status <> 'revoked'`, id.String()).Scan(&count); err != nil {
			return failed(err)
		}
		if count > 0 {
			usage := "s still use"
			if count == 1 {
				usage = " still uses"
			}
			return errutil.BadRequest("Cannot delete this App Connection because %d honey token%s it. Infisical needs it to check and revoke them, so revoke them first.", count, usage)
		}
	}
	var external bool
	err := db.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM external_certificate_authorities
		WHERE type IN ('digicert', 'zerossl') AND configuration::jsonb @> jsonb_build_object('dnsZones', jsonb_build_array(jsonb_build_object('appConnectionId', $1::text))))`, id.String()).Scan(&external)
	if err != nil {
		return failed(err)
	}
	if external {
		return errutil.BadRequest("Cannot delete this App Connection because one or more external certificate authorities validate domains in DNS zones linked through it. Remove those DNS zones from the certificate authorities first.")
	}
	const shown = 3
	rows, err := db.Query(ctx, `SELECT id, metadata FROM certificate_requests WHERE status = 'pending_validation' AND metadata LIKE $1 LIMIT $2`, "%"+id.String()+"%", shown+1)
	if err != nil {
		return failed(err)
	}
	ids, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (string, error) {
		var candidate string
		var metadata []byte
		if err := row.Scan(&candidate, &metadata); err != nil {
			return "", err
		}
		var payload struct {
			ZeroSSL struct {
				Records []struct {
					Connection string `json:"appConnectionId"`
				} `json:"dcvRecords"`
			} `json:"zerossl"`
		}
		if json.Unmarshal(metadata, &payload) == nil {
			for _, record := range payload.ZeroSSL.Records {
				if record.Connection == id.String() {
					return candidate, nil
				}
			}
		}
		return "", nil
	})
	if err != nil {
		return failed(err)
	}
	var used []string
	for _, candidate := range ids {
		if candidate != "" {
			used = append(used, candidate)
		}
	}
	if len(used) == 0 {
		return nil
	}
	subject, more := "pending certificate requests still have", ""
	if len(used) == 1 {
		subject = "a pending certificate request still has"
	}
	if len(used) > shown {
		used, more = used[:shown], ", and more"
	}
	return errutil.BadRequest("Cannot delete this App Connection because %s DNS validation records created through it (%s%s). Wait for them to be issued or fail, or cancel them, then try again.", subject, strings.Join(used, ", "), more)
}
