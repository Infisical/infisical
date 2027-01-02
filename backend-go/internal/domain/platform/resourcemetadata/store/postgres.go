package store

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/resourcemetadata/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct {
	conn pgtx.Conn
}

// NewPostgres returns the Store backed by the resource_metadata table.
func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

var ownerColumns = map[models.OwnerKind]string{
	models.OwnerUser:               "userId",
	models.OwnerIdentity:           "identityId",
	models.OwnerSecret:             "secretId",
	models.OwnerDynamicSecret:      "dynamicSecretId",
	models.OwnerCertificate:        "certificateId",
	models.OwnerCertificateRequest: "certificateRequestId",
	models.OwnerPAMResource:        "pamResourceId",
	models.OwnerPAMAccount:         "pamAccountId",
	models.OwnerPAMDomain:          "pamDomainId",
	models.OwnerAgentVaultSession:  "agentVaultSessionId",
}

func ownerColumn(owner models.Owner) (string, error) {
	column, ok := ownerColumns[owner.Kind]
	if !ok {
		return "", fmt.Errorf("resourcemetadata: unknown owner kind %q", owner.Kind)
	}
	return column, nil
}

func dbErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query resource metadata").WithErrf("resourcemetadata.%s: %w", op, err)
}

func (s *postgres) ListByOwner(ctx context.Context, owner models.Owner) ([]models.Entry, error) {
	column, err := ownerColumn(owner)
	if err != nil {
		return nil, err
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT key, value, "encryptedValue" FROM resource_metadata WHERE "`+column+`" = $1 ORDER BY "createdAt", id`, owner.ID)
	if err != nil {
		return nil, dbErr("ListByOwner", err)
	}
	entries, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (models.Entry, error) {
		var key string
		var value *string
		var encrypted []byte
		if err := row.Scan(&key, &value, &encrypted); err != nil {
			return models.Entry{}, err
		}
		return entry(key, value, encrypted), nil
	})
	if err != nil {
		return nil, dbErr("ListByOwner", err)
	}
	return entries, nil
}

func entry(key string, value *string, encrypted []byte) models.Entry {
	e := models.Entry{Key: key, EncryptedValue: encrypted}
	if value != nil {
		e.Value = *value
	}
	return e
}

func (s *postgres) Add(ctx context.Context, orgID uuid.UUID, owner models.Owner, entries []models.Entry) error {
	if len(entries) == 0 {
		return nil
	}
	column, err := ownerColumn(owner)
	if err != nil {
		return err
	}
	keys := make([]string, len(entries))
	values := make([]*string, len(entries))
	encrypted := make([][]byte, len(entries))
	for i, e := range entries {
		keys[i] = e.Key
		if e.EncryptedValue != nil {
			encrypted[i] = e.EncryptedValue
		} else {
			values[i] = &entries[i].Value
		}
	}
	var requestCreatedAt *time.Time
	if owner.Kind == models.OwnerCertificateRequest {
		requestCreatedAt = &owner.RequestCreatedAt
	}
	_, err = s.conn.Writer().Exec(ctx, `
		INSERT INTO resource_metadata ("orgId", "`+column+`", "certificateRequestCreatedAt", key, value, "encryptedValue")
		SELECT $1, $2, $3, entry.key, entry.value, entry.encrypted
		FROM unnest($4::text[], $5::text[], $6::bytea[]) AS entry(key, value, encrypted)`,
		orgID, owner.ID, requestCreatedAt, keys, values, encrypted)
	if err != nil {
		return dbErr("Add", err)
	}
	return nil
}

func (s *postgres) DeleteByOwner(ctx context.Context, owner models.Owner) error {
	column, err := ownerColumn(owner)
	if err != nil {
		return err
	}
	if _, err := s.conn.Writer().Exec(ctx, `DELETE FROM resource_metadata WHERE "`+column+`" = $1`, owner.ID); err != nil {
		return dbErr("DeleteByOwner", err)
	}
	return nil
}

// scopedSecrets builds the FROM/WHERE shared by both searches: metadata rows of shared secrets in
// live environments of one project. Without a folder list it walks the folder tree from each
// environment's root and skips reserved folders, so the candidate limit is applied after scoping.
func scopedSecrets(scope SecretScope) (with, fromWhere string, args pgx.NamedArgs) {
	args = pgx.NamedArgs{"orgId": scope.OrgID, "projectId": scope.ProjectID}
	var where strings.Builder
	where.WriteString(`
		FROM resource_metadata rm
		JOIN secrets_v2 s ON s.id = rm."secretId"
		JOIN secret_folders f ON f.id = s."folderId"
		JOIN project_environments e ON e.id = f."envId"
		JOIN projects p ON p.id = e."projectId"
		WHERE rm."orgId" = @orgId AND e."projectId" = @projectId AND rm."secretId" IS NOT NULL
		  AND e."deleteAfter" IS NULL AND p."deleteAfter" IS NULL AND s.type = 'shared'`)

	if scope.FolderIDs != nil {
		args["folderIds"] = scope.FolderIDs
		where.WriteString(` AND s."folderId" = ANY(@folderIds)`)
	} else {
		rootEnvironments := ""
		if scope.Environments != nil {
			rootEnvironments = ` AND scope_env.slug = ANY(@environments)`
		}
		with = `
		WITH RECURSIVE metadata_search_folders(id, "envId") AS (
			SELECT root.id, root."envId" FROM secret_folders root
			JOIN project_environments scope_env ON scope_env.id = root."envId"
			WHERE root."parentId" IS NULL AND scope_env."projectId" = @projectId
			  AND scope_env."deleteAfter" IS NULL` + rootEnvironments + `
			UNION
			SELECT child.id, child."envId" FROM secret_folders child
			JOIN metadata_search_folders ON child."parentId" = metadata_search_folders.id
			  AND child."envId" = metadata_search_folders."envId"
			WHERE child."isReserved" = false
		)`
		where.WriteString(` AND s."folderId" IN (SELECT id FROM metadata_search_folders)`)
	}
	if scope.Environments != nil {
		args["environments"] = scope.Environments
		where.WriteString(` AND e.slug = ANY(@environments)`)
	}
	if len(scope.TagSlugs) > 0 {
		args["tagSlugs"] = scope.TagSlugs
		where.WriteString(` AND EXISTS (
			SELECT 1 FROM secret_v2_tag_junction j JOIN secret_tags t ON j."secret_tagsId" = t.id
			WHERE j."secrets_v2Id" = s.id AND t.slug = ANY(@tagSlugs))`)
	}
	return with, where.String(), args
}

func filterColumns(filters []models.Pair) (keys, values []string) {
	for _, filter := range filters {
		keys = append(keys, filter.Key)
		values = append(values, filter.Value)
	}
	return keys, values
}

const equalsAnyFilter = `EXISTS (SELECT 1 FROM unnest(@filterKeys::text[], @filterValues::text[]) AS flt(key, value)
	WHERE flt.key = %[1]s.key AND flt.value = %[1]s.value)`

func (s *postgres) SearchSecrets(ctx context.Context, scope SecretScope, combine models.Combine, filters []models.Pair) ([]SecretMatch, error) {
	with, fromWhere, args := scopedSecrets(scope)
	args["filterKeys"], args["filterValues"] = filterColumns(filters)

	condition := fmt.Sprintf(equalsAnyFilter, "rm")
	if combine == models.MatchAll {
		condition = `NOT EXISTS (
			SELECT 1 FROM unnest(@filterKeys::text[], @filterValues::text[]) AS flt(key, value)
			WHERE NOT EXISTS (
				SELECT 1 FROM resource_metadata rm2
				WHERE rm2."secretId" = rm."secretId" AND rm2.key = flt.key AND rm2.value = flt.value))`
	}
	ids, err := s.secretIDs(ctx, with+`SELECT DISTINCT rm."secretId"`+fromWhere+` AND `+condition, args)
	if err != nil {
		return nil, dbErr("SearchSecrets", err)
	}
	matches, err := s.hydrate(ctx, ids, fmt.Sprintf(equalsAnyFilter, "rm"), pgx.NamedArgs{
		"filterKeys": args["filterKeys"], "filterValues": args["filterValues"],
	})
	if err != nil {
		return nil, dbErr("SearchSecrets", err)
	}
	return matches, nil
}

func (s *postgres) SearchSecretsWithEncryptedValues(ctx context.Context, scope SecretScope, filters []models.Pair) ([]SecretMatch, error) {
	with, fromWhere, args := scopedSecrets(scope)
	keys, _ := filterColumns(filters)
	args["keys"] = keys

	ids, err := s.secretIDs(ctx,
		with+`SELECT DISTINCT rm."secretId"`+fromWhere+` AND rm."encryptedValue" IS NOT NULL AND rm.key = ANY(@keys)`, args)
	if err != nil {
		return nil, dbErr("SearchSecretsWithEncryptedValues", err)
	}
	matches, err := s.hydrate(ctx, ids, `rm.key = ANY(@keys)`, pgx.NamedArgs{"keys": keys})
	if err != nil {
		return nil, dbErr("SearchSecretsWithEncryptedValues", err)
	}
	return matches, nil
}

func (s *postgres) secretIDs(ctx context.Context, query string, args pgx.NamedArgs) ([]uuid.UUID, error) {
	args["limit"] = MaxSearchSecrets
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, query+` ORDER BY rm."secretId" LIMIT @limit`, args)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
}

// hydrate loads the chosen secrets with their tags and the metadata rows passing metadataCondition.
func (s *postgres) hydrate(ctx context.Context, secretIDs []uuid.UUID, metadataCondition string, args pgx.NamedArgs) ([]SecretMatch, error) {
	if len(secretIDs) == 0 {
		return nil, nil
	}
	args["secretIds"] = secretIDs
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT rm."secretId", rm.id, rm.key, rm.value, rm."encryptedValue", s.key, s."folderId", t.id, t.slug
		FROM resource_metadata rm
		JOIN secrets_v2 s ON s.id = rm."secretId"
		LEFT JOIN secret_v2_tag_junction j ON s.id = j."secrets_v2Id"
		LEFT JOIN secret_tags t ON j."secret_tagsId" = t.id
		WHERE rm."secretId" = ANY(@secretIds) AND `+metadataCondition+`
		ORDER BY rm."secretId", rm."createdAt", rm.id, t.slug`, args)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var matches []SecretMatch
	seenMetadata, seenTags := map[uuid.UUID]bool{}, map[[2]uuid.UUID]bool{}
	for rows.Next() {
		var secretID, metadataID, folderID uuid.UUID
		var key, secretKey string
		var value, tagSlug *string
		var encrypted []byte
		var tagID *uuid.UUID
		if err := rows.Scan(&secretID, &metadataID, &key, &value, &encrypted, &secretKey, &folderID, &tagID, &tagSlug); err != nil {
			return nil, err
		}
		if len(matches) == 0 || matches[len(matches)-1].SecretID != secretID {
			matches = append(matches, SecretMatch{SecretID: secretID, SecretKey: secretKey, FolderID: folderID})
		}
		match := &matches[len(matches)-1]
		if !seenMetadata[metadataID] {
			seenMetadata[metadataID] = true
			match.Metadata = append(match.Metadata, entry(key, value, encrypted))
		}
		if tagID != nil && !seenTags[[2]uuid.UUID{secretID, *tagID}] {
			seenTags[[2]uuid.UUID{secretID, *tagID}] = true
			match.Tags = append(match.Tags, SecretTag{ID: *tagID, Slug: *tagSlug})
		}
	}
	return matches, rows.Err()
}
