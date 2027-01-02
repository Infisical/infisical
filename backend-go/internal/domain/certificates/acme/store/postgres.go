package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/certificates/acme/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Postgres struct{ conn pgtx.Conn }

var _ Store = (*Postgres)(nil)

func NewPostgres(conn pgtx.Conn) *Postgres { return &Postgres{conn: conn} }

const accountColumns = `id, "profileId", "applicationProfileId", emails, "publicKey", "publicKeyThumbprint", alg, "createdAt", "updatedAt"`

func scanAccount(row pgx.Row) (*models.Account, error) {
	var rec models.AccountRecord
	var key []byte
	if err := row.Scan(&rec.ID, &rec.ProfileID, &rec.ApplicationProfileID, &rec.Emails, &key, &rec.PublicKeyThumbprint, &rec.Alg, &rec.CreatedAt, &rec.UpdatedAt); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil
		}
		return nil, err
	}
	rec.PublicKey = json.RawMessage(key)
	return models.RestoreAccount(rec), nil
}

func (p *Postgres) CreateAccount(ctx context.Context, account *models.Account) (*models.Account, error) {
	rec := account.Record()
	created, err := scanAccount(p.conn.Writer().QueryRow(ctx, `
		INSERT INTO pki_acme_accounts (id, "profileId", "applicationProfileId", emails, "publicKey", "publicKeyThumbprint", alg)
		VALUES (@id, @profileId, @applicationProfileId, @emails, @publicKey, @thumbprint, @alg)
		RETURNING `+accountColumns,
		pgx.NamedArgs{
			"id": rec.ID, "profileId": rec.ProfileID, "applicationProfileId": rec.ApplicationProfileID,
			"emails": rec.Emails, "publicKey": string(rec.PublicKey), "thumbprint": rec.PublicKeyThumbprint, "alg": rec.Alg,
		}))
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to create ACME account").WithErrf("acme.CreateAccount: %w", err)
	}
	return created, nil
}

func (p *Postgres) FindAccount(ctx context.Context, profileID, accountID uuid.UUID) (*models.Account, error) {
	account, err := scanAccount(p.conn.Reader(pgtx.Primary).QueryRow(ctx,
		`SELECT `+accountColumns+` FROM pki_acme_accounts WHERE "profileId" = @profileId AND id = @id`,
		pgx.NamedArgs{"profileId": profileID, "id": accountID}))
	if err != nil {
		return nil, errutil.DatabaseErr("Find PKI ACME account by id").WithErrf("acme.FindAccount(id=%s): %w", accountID, err)
	}
	return account, nil
}

func (p *Postgres) FindAccountByKey(ctx context.Context, profileID uuid.UUID, alg, thumbprint string, applicationProfileID *uuid.UUID) (*models.Account, error) {
	// Primary: a client retrying new-account right after creating one must find it, not create a duplicate.
	account, err := scanAccount(p.conn.Reader(pgtx.Primary).QueryRow(ctx, `
		SELECT `+accountColumns+` FROM pki_acme_accounts
		WHERE "profileId" = @profileId AND alg = @alg AND "publicKeyThumbprint" = @thumbprint
		  AND "applicationProfileId" IS NOT DISTINCT FROM @applicationProfileId
		LIMIT 1`,
		pgx.NamedArgs{"profileId": profileID, "alg": alg, "thumbprint": thumbprint, "applicationProfileId": applicationProfileID}))
	if err != nil {
		return nil, errutil.DatabaseErr("Find PKI ACME account by profile id, public key thumbprint and alg").WithErrf("acme.FindAccountByKey: %w", err)
	}
	return account, nil
}

func (p *Postgres) CreateOrder(ctx context.Context, order *models.Order, auths []*models.Authorization) error {
	rec := order.Record()
	fail := func(err error) error {
		return errutil.DatabaseErr("Failed to create ACME order").WithErrf("acme.CreateOrder(id=%s): %w", rec.ID, err)
	}
	w := p.conn.Writer()
	if _, err := w.Exec(ctx, `
		INSERT INTO pki_acme_orders (id, "accountId", "notBefore", "notAfter", "expiresAt", status)
		VALUES (@id, @accountId, @notBefore, @notAfter, @expiresAt, @status)`,
		pgx.NamedArgs{
			"id": rec.ID, "accountId": rec.AccountID, "notBefore": rec.NotBefore, "notAfter": rec.NotAfter,
			"expiresAt": rec.ExpiresAt, "status": string(rec.Status),
		}); err != nil {
		return fail(err)
	}
	for _, auth := range auths {
		a := auth.Record()
		if _, err := w.Exec(ctx, `
			INSERT INTO pki_acme_auths (id, "accountId", status, token, "identifierType", "identifierValue", wildcard, "expiresAt")
			VALUES (@id, @accountId, @status, @token, @type, @value, @wildcard, @expiresAt)`,
			pgx.NamedArgs{
				"id": a.ID, "accountId": a.AccountID, "status": string(a.Status), "token": a.Token,
				"type": string(a.IdentifierType), "value": a.IdentifierValue, "wildcard": a.Wildcard, "expiresAt": a.ExpiresAt,
			}); err != nil {
			return fail(err)
		}
		for _, c := range auth.Challenges() {
			if _, err := w.Exec(ctx, `INSERT INTO pki_acme_challenges (id, "authId", type, status) VALUES (@id, @authId, @type, @status)`,
				pgx.NamedArgs{"id": c.ID, "authId": a.ID, "type": string(c.Type), "status": string(c.Status)}); err != nil {
				return fail(err)
			}
		}
		if _, err := w.Exec(ctx, `INSERT INTO pki_acme_order_auths ("orderId", "authId") VALUES (@orderId, @authId)`,
			pgx.NamedArgs{"orderId": rec.ID, "authId": a.ID}); err != nil {
			return fail(err)
		}
	}
	return nil
}

const orderColumns = `o.id, o."accountId", o."certificateId", o."notBefore", o."notAfter", o."expiresAt", o.csr, o.error, o.status, o."createdAt", o."updatedAt"`

func scanOrderRecord(row pgx.Row, extra ...any) (models.OrderRecord, error) {
	var rec models.OrderRecord
	var status string
	dest := append([]any{&rec.ID, &rec.AccountID, &rec.CertificateID, &rec.NotBefore, &rec.NotAfter, &rec.ExpiresAt, &rec.CSR, &rec.Error, &status, &rec.CreatedAt, &rec.UpdatedAt}, extra...)
	err := row.Scan(dest...)
	rec.Status = models.OrderStatus(status)
	return rec, err
}

func (p *Postgres) FindOrder(ctx context.Context, accountID, orderID uuid.UUID) (*models.Order, error) {
	fail := func(err error) error {
		return errutil.DatabaseErr("Find PKI ACME order by id").WithErrf("acme.FindOrder(id=%s): %w", orderID, err)
	}
	// Primary: order status moves under the client (challenge validation, finalization) and clients poll it.
	rows, err := p.conn.Reader(pgtx.Primary).Query(ctx, `
		SELECT `+orderColumns+`, a.id, a."identifierType", a."identifierValue", a.wildcard, a."expiresAt"
		FROM pki_acme_orders o
		JOIN pki_acme_order_auths oa ON oa."orderId" = o.id
		JOIN pki_acme_auths a ON oa."authId" = a.id
		WHERE o.id = @orderId AND o."accountId" = @accountId
		ORDER BY a."identifierValue" ASC`,
		pgx.NamedArgs{"orderId": orderID, "accountId": accountID})
	if err != nil {
		return nil, fail(err)
	}
	defer rows.Close()
	var rec models.OrderRecord
	var auths []models.OrderAuthorization
	for rows.Next() {
		var auth models.OrderAuthorization
		var idType string
		if rec, err = scanOrderRecord(rows, &auth.ID, &idType, &auth.IdentifierValue, &auth.Wildcard, &auth.ExpiresAt); err != nil {
			return nil, fail(err)
		}
		auth.IdentifierType = models.IdentifierType(idType)
		auths = append(auths, auth)
	}
	if err := rows.Err(); err != nil {
		return nil, fail(err)
	}
	if len(auths) == 0 {
		return nil, nil
	}
	return models.RestoreOrder(rec, auths), nil
}

func (p *Postgres) LockOrder(ctx context.Context, orderID uuid.UUID) (*models.Order, error) {
	rec, err := scanOrderRecord(p.conn.Writer().QueryRow(ctx,
		`SELECT `+orderColumns+` FROM pki_acme_orders o WHERE o.id = @id FOR UPDATE`, pgx.NamedArgs{"id": orderID}))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Find PKI ACME order by id for finalization").WithErrf("acme.LockOrder(id=%s): %w", orderID, err)
	}
	return models.RestoreOrder(rec, nil), nil
}

func (p *Postgres) ListOrderIDs(ctx context.Context, accountID uuid.UUID) ([]uuid.UUID, error) {
	rows, err := p.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT id FROM pki_acme_orders WHERE "accountId" = @accountId ORDER BY "createdAt" DESC`, pgx.NamedArgs{"accountId": accountID})
	if err != nil {
		return nil, errutil.DatabaseErr("List PKI ACME orders by account id").WithErrf("acme.ListOrderIDs: %w", err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		return nil, errutil.DatabaseErr("List PKI ACME orders by account id").WithErrf("acme.ListOrderIDs: %w", err)
	}
	return ids, nil
}

func (p *Postgres) UpdateOrderStatus(ctx context.Context, orderID uuid.UUID, change OrderStatusChange) error {
	if _, err := p.conn.Writer().Exec(ctx, `
		UPDATE pki_acme_orders SET status = @status,
			"certificateId" = COALESCE(@certificateId, "certificateId"),
			error = COALESCE(@error, error),
			"updatedAt" = now()
		WHERE id = @id`,
		pgx.NamedArgs{"id": orderID, "status": string(change.Status), "certificateId": change.CertificateID, "error": change.Error}); err != nil {
		return errutil.DatabaseErr("Failed to update ACME order").WithErrf("acme.UpdateOrderStatus(id=%s): %w", orderID, err)
	}
	return nil
}

func (p *Postgres) FindAuthorization(ctx context.Context, accountID, authID uuid.UUID) (*models.Authorization, error) {
	fail := func(err error) error {
		return errutil.DatabaseErr("Find PKI ACME auth by account id and auth id with challenges").WithErrf("acme.FindAuthorization(id=%s): %w", authID, err)
	}
	rows, err := p.conn.Reader(pgtx.Primary).Query(ctx, `
		SELECT a.id, a."accountId", a.status, COALESCE(a.token, ''), a."identifierType", a."identifierValue", a.wildcard, a."expiresAt",
		       c.id, c.type, c.status, c."validatedAt"
		FROM pki_acme_auths a
		LEFT JOIN pki_acme_challenges c ON c."authId" = a.id
		WHERE a."accountId" = @accountId AND a.id = @authId
		ORDER BY c."createdAt" ASC, c.type ASC`,
		pgx.NamedArgs{"accountId": accountID, "authId": authID})
	if err != nil {
		return nil, fail(err)
	}
	defer rows.Close()
	var rec models.AuthorizationRecord
	var challenges []models.Challenge
	found := false
	for rows.Next() {
		var status, idType string
		var cID *uuid.UUID
		var cType, cStatus *string
		var validatedAt *time.Time
		if err := rows.Scan(&rec.ID, &rec.AccountID, &status, &rec.Token, &idType, &rec.IdentifierValue, &rec.Wildcard, &rec.ExpiresAt,
			&cID, &cType, &cStatus, &validatedAt); err != nil {
			return nil, fail(err)
		}
		found = true
		rec.Status = models.AuthStatus(status)
		rec.IdentifierType = models.IdentifierType(idType)
		if cID != nil {
			challenges = append(challenges, models.Challenge{
				ID: *cID, AuthID: rec.ID, Type: models.ChallengeType(*cType), Status: models.ChallengeStatus(*cStatus), ValidatedAt: validatedAt,
			})
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fail(err)
	}
	if !found {
		return nil, nil
	}
	return models.RestoreAuthorization(rec, challenges), nil
}

func (p *Postgres) FindChallenge(ctx context.Context, accountID, authID, challengeID uuid.UUID) (*models.Challenge, error) {
	var c models.Challenge
	var cType, cStatus string
	err := p.conn.Reader(pgtx.Primary).QueryRow(ctx, `
		SELECT c.id, c."authId", c.type, c.status, c."validatedAt"
		FROM pki_acme_challenges c JOIN pki_acme_auths a ON c."authId" = a.id
		WHERE c.id = @challengeId AND c."authId" = @authId AND a."accountId" = @accountId`,
		pgx.NamedArgs{"challengeId": challengeID, "authId": authID, "accountId": accountID}).
		Scan(&c.ID, &c.AuthID, &cType, &cStatus, &c.ValidatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Find PKI ACME challenge by account id, auth id and challenge id").WithErrf("acme.FindChallenge(id=%s): %w", challengeID, err)
	}
	c.Type, c.Status = models.ChallengeType(cType), models.ChallengeStatus(cStatus)
	return &c, nil
}

func (p *Postgres) FindChallengeTarget(ctx context.Context, challengeID uuid.UUID) (*models.ChallengeTarget, error) {
	var t models.ChallengeTarget
	var cType, cStatus, authStatus, idType string
	err := p.conn.Writer().QueryRow(ctx, `
		SELECT c.id, c."authId", c.type, c.status, c."validatedAt",
		       a.status, COALESCE(a.token, ''), a."expiresAt", a."identifierType", a."identifierValue",
		       acc.id, acc."publicKeyThumbprint", acc."profileId", prof."projectId"
		FROM pki_acme_challenges c
		JOIN pki_acme_auths a ON c."authId" = a.id
		JOIN pki_acme_accounts acc ON a."accountId" = acc.id
		JOIN pki_certificate_profiles prof ON acc."profileId" = prof.id
		WHERE c.id = @id
		FOR UPDATE OF a`, pgx.NamedArgs{"id": challengeID}).
		Scan(&t.Challenge.ID, &t.Challenge.AuthID, &cType, &cStatus, &t.Challenge.ValidatedAt,
			&authStatus, &t.AuthToken, &t.AuthExpiresAt, &idType, &t.IdentifierValue,
			&t.AccountID, &t.AccountThumbprint, &t.ProfileID, &t.ProjectID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find ACME challenge").WithErrf("acme.FindChallengeTarget(id=%s): %w", challengeID, err)
	}
	t.Challenge.Type, t.Challenge.Status = models.ChallengeType(cType), models.ChallengeStatus(cStatus)
	t.AuthStatus, t.IdentifierType = models.AuthStatus(authStatus), models.IdentifierType(idType)
	return &t, nil
}

func (p *Postgres) SetChallengeStatus(ctx context.Context, challengeID uuid.UUID, status models.ChallengeStatus) error {
	if _, err := p.conn.Writer().Exec(ctx, `UPDATE pki_acme_challenges SET status = @status, "updatedAt" = now() WHERE id = @id`,
		pgx.NamedArgs{"id": challengeID, "status": string(status)}); err != nil {
		return errutil.DatabaseErr("Failed to update ACME challenge").WithErrf("acme.SetChallengeStatus(id=%s): %w", challengeID, err)
	}
	return nil
}

func (p *Postgres) MarkChallengeValid(ctx context.Context, challengeID uuid.UUID) error {
	if _, err := p.conn.Writer().Exec(ctx, `
		WITH challenge AS (
			UPDATE pki_acme_challenges SET status = 'valid', "validatedAt" = now(), "updatedAt" = now()
			WHERE id = @id RETURNING "authId"
		), auth AS (
			UPDATE pki_acme_auths SET status = 'valid', "updatedAt" = now()
			WHERE id = (SELECT "authId" FROM challenge) AND status = 'pending' RETURNING id
		)
		UPDATE pki_acme_orders SET status = 'ready', "updatedAt" = now()
		WHERE status = 'pending' AND id IN (
			SELECT oa."orderId" FROM pki_acme_order_auths oa WHERE oa."authId" IN (SELECT id FROM auth)
		) AND NOT EXISTS (
			SELECT 1 FROM pki_acme_order_auths oa2 JOIN pki_acme_auths a2 ON oa2."authId" = a2.id
			WHERE oa2."orderId" = pki_acme_orders.id AND a2.status <> 'valid' AND a2.id NOT IN (SELECT id FROM auth)
		)`, pgx.NamedArgs{"id": challengeID}); err != nil {
		return errutil.DatabaseErr("Update certificate profile").WithErrf("acme.MarkChallengeValid(id=%s): %w", challengeID, err)
	}
	return nil
}

func (p *Postgres) MarkChallengeInvalid(ctx context.Context, challengeID uuid.UUID) error {
	if _, err := p.conn.Writer().Exec(ctx, `
		WITH challenge AS (
			UPDATE pki_acme_challenges SET status = 'invalid', "updatedAt" = now()
			WHERE id = @id RETURNING "authId"
		), auth AS (
			UPDATE pki_acme_auths SET status = 'invalid', "updatedAt" = now()
			WHERE id = (SELECT "authId" FROM challenge) AND status = 'pending' RETURNING id
		)
		UPDATE pki_acme_orders SET status = 'invalid', "updatedAt" = now()
		WHERE status = 'pending' AND id IN (
			SELECT oa."orderId" FROM pki_acme_order_auths oa WHERE oa."authId" IN (SELECT id FROM auth)
		)`, pgx.NamedArgs{"id": challengeID}); err != nil {
		return errutil.DatabaseErr("Update certificate profile").WithErrf("acme.MarkChallengeInvalid(id=%s): %w", challengeID, err)
	}
	return nil
}
