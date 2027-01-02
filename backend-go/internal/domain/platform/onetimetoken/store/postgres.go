package store

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/onetimetoken/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const columns = `id::text, type, "phoneNumber", "tokenHash", "triesLeft", "expiresAt", "createdAt", "updatedAt",
	"userId"::text, "orgId"::text, "aliasId", payload`

// A token with no organization is stored with a NULL orgId.
const matchesKey = `type = @type AND "userId" = @userId AND "orgId" IS NOT DISTINCT FROM @orgId::uuid`

type postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

func orgIDOrNull(orgID string) *string {
	if orgID == "" {
		return nil
	}
	return &orgID
}

func keyArgs(key models.Key) pgx.NamedArgs {
	return pgx.NamedArgs{"type": string(key.Type), "userId": key.UserID, "orgId": orgIDOrNull(key.OrgID)}
}

func dbErr(operation string, err error) error {
	return errutil.DatabaseErr("%s", operation).WithErrf("onetimetoken store %s: %w", operation, err)
}

func scan(row pgx.Row) (*models.OneTimeToken, error) {
	var (
		rec       models.Record
		triesLeft *int32
	)
	err := row.Scan(&rec.ID, &rec.Type, &rec.PhoneNumber, &rec.TokenHash, &triesLeft, &rec.ExpiresAt, &rec.CreatedAt,
		&rec.UpdatedAt, &rec.UserID, &rec.OrgID, &rec.AliasID, &rec.Payload)
	if err != nil {
		return nil, err
	}
	if triesLeft != nil {
		tries := int(*triesLeft)
		rec.TriesLeft = &tries
	}
	return models.Restore(rec), nil
}

func (s *postgres) Find(ctx context.Context, key models.Key, readFrom pgtx.ReadFrom) (*models.OneTimeToken, error) {
	row := s.conn.Reader(readFrom).QueryRow(ctx, `SELECT `+columns+` FROM auth_tokens WHERE `+matchesKey+` LIMIT 1`, keyArgs(key))
	token, err := scan(row)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if err != nil {
		return nil, dbErr("Find one-time token", err)
	}
	return token, nil
}

func (s *postgres) InsertMany(ctx context.Context, tokens []models.NewToken) error {
	if len(tokens) == 0 {
		return nil
	}
	var (
		types     = make([]string, len(tokens))
		userIDs   = make([]string, len(tokens))
		orgIDs    = make([]*string, len(tokens))
		hashes    = make([]string, len(tokens))
		expiries  = make([]time.Time, len(tokens))
		triesLeft = make([]*int32, len(tokens))
		aliasIDs  = make([]*string, len(tokens))
		payloads  = make([]*string, len(tokens))
	)
	for i := range tokens {
		token := &tokens[i]
		types[i], userIDs[i], orgIDs[i] = string(token.Type), token.UserID, orgIDOrNull(token.OrgID)
		hashes[i], expiries[i], aliasIDs[i], payloads[i] = token.TokenHash, token.ExpiresAt, token.AliasID, token.Payload
		if token.TriesLeft != nil {
			tries := int32(*token.TriesLeft) //nolint:gosec // a policy's handful of tries
			triesLeft[i] = &tries
		}
	}
	_, err := s.conn.Writer().Exec(ctx, `
		INSERT INTO auth_tokens (type, "userId", "orgId", "tokenHash", "expiresAt", "triesLeft", "aliasId", payload)
		SELECT * FROM unnest(@types::text[], @userIds::uuid[], @orgIds::uuid[], @hashes::text[],
			@expiries::timestamptz[], @triesLeft::int[], @aliasIds::text[], @payloads::text[])`,
		pgx.NamedArgs{
			"types": types, "userIds": userIDs, "orgIds": orgIDs, "hashes": hashes,
			"expiries": expiries, "triesLeft": triesLeft, "aliasIds": aliasIDs, "payloads": payloads,
		})
	if err != nil {
		return dbErr("Insert one-time tokens", err)
	}
	return nil
}

func (s *postgres) Delete(ctx context.Context, key models.Key) ([]*models.OneTimeToken, error) {
	rows, err := s.conn.Writer().Query(ctx, `DELETE FROM auth_tokens WHERE `+matchesKey+` RETURNING `+columns, keyArgs(key))
	if err != nil {
		return nil, dbErr("Delete one-time token", err)
	}
	defer rows.Close()
	var deleted []*models.OneTimeToken
	for rows.Next() {
		token, err := scan(rows)
		if err != nil {
			return nil, dbErr("Delete one-time token", err)
		}
		deleted = append(deleted, token)
	}
	if err := rows.Err(); err != nil {
		return nil, dbErr("Delete one-time token", err)
	}
	return deleted, nil
}

func (s *postgres) DeleteMany(ctx context.Context, keys []models.Key) error {
	if len(keys) == 0 {
		return nil
	}
	types, userIDs, orgIDs := make([]string, len(keys)), make([]string, len(keys)), make([]string, len(keys))
	for i, key := range keys {
		types[i], userIDs[i], orgIDs[i] = string(key.Type), key.UserID, key.OrgID
	}
	_, err := s.conn.Writer().Exec(ctx, `
		DELETE FROM auth_tokens WHERE (type, "userId", "orgId") IN (
			SELECT * FROM unnest(@types::text[], @userIds::uuid[], @orgIds::uuid[])
		)`, pgx.NamedArgs{"types": types, "userIds": userIDs, "orgIds": orgIDs})
	if err != nil {
		return dbErr("Delete one-time tokens", err)
	}
	return nil
}

func (s *postgres) DecrementTries(ctx context.Context, key models.Key) error {
	_, err := s.conn.Writer().Exec(ctx, `UPDATE auth_tokens SET "triesLeft" = "triesLeft" - 1 WHERE `+matchesKey, keyArgs(key))
	if err != nil {
		return dbErr("Decrement one-time token tries", err)
	}
	return nil
}
