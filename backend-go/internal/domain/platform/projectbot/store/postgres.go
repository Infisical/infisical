package store

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/projectbot/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const columns = `b.id, b.name, b."projectId", b."publicKey", b."encryptedPrivateKey", b.iv, b.tag,
	b.algorithm, b."keyEncoding", b."isActive", b."encryptedProjectKey", b."encryptedProjectKeyNonce",
	b."senderId", b."createdAt", b."updatedAt"`

func scan(row pgx.Row, op string, includeSender bool) (*models.Bot, error) {
	var rec models.Record
	fields := []any{&rec.ID, &rec.Name, &rec.ProjectID, &rec.PublicKey, &rec.PrivateKey.Ciphertext, &rec.PrivateKey.IV,
		&rec.PrivateKey.Tag, &rec.PrivateKey.Algorithm, &rec.PrivateKey.Encoding, &rec.Active, &rec.Ciphertext,
		&rec.Nonce, &rec.SenderID, &rec.CreatedAt, &rec.UpdatedAt}
	if includeSender {
		fields = append(fields, &rec.SenderPublicKey)
	}
	if err := row.Scan(fields...); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil //nolint:nilnil // missing row, per Store contract
		}
		return nil, errutil.DatabaseErr("Failed to %s project bot", op).WithErrf("projectbot.%s: %w", op, err)
	}
	return models.Restore(&rec), nil
}

func (s *postgres) FindByID(ctx context.Context, id string) (*models.Bot, error) {
	return scan(s.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT `+columns+` FROM project_bots b WHERE b.id = @id`,
		pgx.NamedArgs{"id": id}), "find", false)
}

func (s *postgres) FindByProject(ctx context.Context, projectID string) (*models.Bot, error) {
	// A miss can create a bot, so this read must see writes that the replica hasn't applied.
	return scan(s.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT `+columns+`, k."publicKey"
		FROM project_bots b LEFT JOIN user_encryption_keys k ON k."userId" = b."senderId"
		WHERE b."projectId" = @projectID`, pgx.NamedArgs{"projectID": projectID}), "find", true)
}

func (s *postgres) CreateIfMissing(ctx context.Context, bot *models.Bot) (*models.Bot, error) {
	rec := bot.Record()
	args := keyArgs(bot)
	args["projectID"], args["name"] = rec.ProjectID, rec.Name
	created, err := scan(s.conn.Writer().QueryRow(ctx, `INSERT INTO project_bots AS b
		(id, name, "projectId", "publicKey", "encryptedPrivateKey", iv, tag, algorithm, "keyEncoding",
		 "isActive", "encryptedProjectKey", "encryptedProjectKeyNonce", "senderId")
		VALUES (@id, @name, @projectID, @publicKey, @privateKey, @iv, @tag, @algorithm, @encoding,
		 @active, @ciphertext, @nonce, @senderID)
		ON CONFLICT ("projectId") DO NOTHING RETURNING `+columns, args), "create", false)
	if err != nil || created != nil {
		return created, err
	}
	return s.FindByProject(ctx, rec.ProjectID)
}

func (s *postgres) SaveActivation(ctx context.Context, bot *models.Bot) (*models.Bot, error) {
	rec := bot.Record()
	return scan(s.conn.Writer().QueryRow(ctx, `UPDATE project_bots AS b SET
		"isActive" = @active, "encryptedProjectKey" = @ciphertext, "encryptedProjectKeyNonce" = @nonce,
		"senderId" = CASE WHEN @active THEN @senderID ELSE b."senderId" END
		WHERE b.id = @id RETURNING `+columns, pgx.NamedArgs{"id": rec.ID, "active": rec.Active,
		"ciphertext": rec.Ciphertext, "nonce": rec.Nonce, "senderID": rec.SenderID}), "update", false)
}

func (s *postgres) SaveRotatedKeys(ctx context.Context, bot *models.Bot) (*models.Bot, error) {
	return scan(s.conn.Writer().QueryRow(ctx, `UPDATE project_bots AS b SET
		"publicKey" = @publicKey, "encryptedPrivateKey" = @privateKey, iv = @iv, tag = @tag,
		algorithm = @algorithm, "keyEncoding" = @encoding, "isActive" = @active,
		"encryptedProjectKey" = @ciphertext, "encryptedProjectKeyNonce" = @nonce, "senderId" = @senderID
		WHERE b.id = @id RETURNING `+columns, keyArgs(bot)), "rotate", false)
}

func keyArgs(bot *models.Bot) pgx.NamedArgs {
	rec := bot.Record()
	return pgx.NamedArgs{"id": rec.ID, "publicKey": rec.PublicKey, "privateKey": rec.PrivateKey.Ciphertext,
		"iv": rec.PrivateKey.IV, "tag": rec.PrivateKey.Tag, "algorithm": rec.PrivateKey.Algorithm,
		"encoding": rec.PrivateKey.Encoding, "active": rec.Active, "ciphertext": rec.Ciphertext,
		"nonce": rec.Nonce, "senderID": rec.SenderID}
}
