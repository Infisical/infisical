package server

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	scimmodels "github.com/infisical/api/internal/domain/platform/userfederation/scimdirectory/models"
	scimservice "github.com/infisical/api/internal/domain/platform/userfederation/scimdirectory/service"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/pg"
)

// scimUserWriter changes provisioned members straight in the tables the org membership and user domains own.
// TODO(port): organizations — go through the org membership and user services once they are wired.
// TODO(port): pam — a deactivated member's PAM sessions are marked terminated, but the gateway cancellation signal is not sent.
type scimUserWriter struct{ db pg.DB }

func (w scimUserWriter) FindProvisionedUser(ctx context.Context, orgID, membershipID uuid.UUID, aliasType scimmodels.AliasType) (*scimservice.ProvisionedUser, error) {
	var user scimservice.ProvisionedUser
	err := w.db.Primary().QueryRow(ctx, `SELECT m.id, m."actorUserId", m."isActive", m."createdAt", m."updatedAt", u.email, u.username, u."firstName", u."lastName"
		FROM memberships m JOIN users u ON u.id = m."actorUserId"
		WHERE m.id = @id AND m.scope = 'organization' AND m."scopeOrgId" = @org`,
		pgx.NamedArgs{"id": membershipID, "org": orgID}).Scan(&user.MembershipID, &user.UserID, &user.IsActive, &user.CreatedAt,
		&user.UpdatedAt, &user.Email, &user.Username, &user.FirstName, &user.LastName)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load user").WithErr(err)
	}
	rows, err := w.db.Primary().Query(ctx, `SELECT id, "externalId", COALESCE(emails, '{}') FROM user_aliases
		WHERE "userId" = @user AND "orgId" = @org AND "aliasType" = @type ORDER BY "createdAt", id`,
		pgx.NamedArgs{"user": user.UserID, "org": orgID, "type": string(aliasType)})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load user aliases").WithErr(err)
	}
	user.Aliases, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (alias scimservice.UserAlias, err error) {
		err = row.Scan(&alias.ID, &alias.ExternalID, &alias.Emails)
		return alias, err
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load user aliases").WithErr(err)
	}
	return &user, nil
}

func (w scimUserWriter) ChangeUser(ctx context.Context, change scimservice.UserChange) error {
	return pgx.BeginFunc(ctx, w.db.Primary(), func(tx pgx.Tx) error {
		if change.Deactivating {
			if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(@key)`, pgx.NamedArgs{"key": keystore.PgLockLastAdminGuard("org", change.OrgID.String())}); err != nil {
				return errutil.DatabaseErr("Failed to lock org admins").WithErr(err)
			}
			var admins int
			err := tx.QueryRow(ctx, `SELECT count(DISTINCT m.id) FROM memberships m JOIN membership_roles r ON r."membershipId" = m.id
				WHERE m."actorUserId" IS NOT NULL AND m."isActive" AND r.role = 'admin' AND NOT r."isTemporary"
				AND m.scope = 'organization' AND m."scopeOrgId" = @org AND m.id <> @membership`,
				pgx.NamedArgs{"org": change.OrgID, "membership": change.MembershipID}).Scan(&admins)
			if err != nil {
				return errutil.DatabaseErr("Failed to count org admins").WithErr(err)
			}
			if admins < 1 {
				return errutil.BadRequest("This action would leave the organization with no admin. Promote another user to admin first.")
			}
		}
		if _, err := tx.Exec(ctx, `UPDATE memberships SET "isActive" = @active WHERE id = @id`,
			pgx.NamedArgs{"id": change.MembershipID, "active": change.Active}); err != nil {
			return errutil.DatabaseErr("Failed to update membership").WithErr(err)
		}
		if change.Deactivating {
			_, err := tx.Exec(ctx, `UPDATE pam_sessions SET status = 'terminated', "endedAt" = now(), "updatedAt" = now()
				WHERE "userId" = @user AND status IN ('starting', 'active') AND "projectId" IN (SELECT id FROM projects
				WHERE "orgId" = @org OR "orgId" IN (SELECT id FROM organizations WHERE "rootOrgId" = @org))`,
				pgx.NamedArgs{"user": change.UserID, "org": change.OrgID})
			if err != nil {
				return errutil.DatabaseErr("Failed to terminate PAM sessions").WithErr(err)
			}
		}
		_, err := tx.Exec(ctx, `UPDATE users SET "firstName" = COALESCE(@first::text, "firstName"), "lastName" = COALESCE(@last::text, "lastName"),
			email = COALESCE(NULLIF(@email::text, ''), email), username = COALESCE(NULLIF(@email::text, ''), username),
			"isEmailVerified" = CASE WHEN @email::text = '' THEN "isEmailVerified" ELSE false END
			WHERE id = @id`,
			pgx.NamedArgs{"id": change.UserID, "first": change.FirstName, "last": change.LastName, "email": change.NewEmail})
		if isUniqueViolation(err) {
			return scimservice.ErrEmailTaken
		}
		if err != nil {
			return errutil.DatabaseErr("Failed to update user").WithErr(err)
		}
		aliasIDs := make([]uuid.UUID, len(change.Aliases))
		for i, alias := range change.Aliases {
			aliasIDs[i] = alias.ID
		}
		_, err = tx.Exec(ctx, `UPDATE user_aliases SET
			"isEmailVerified" = CASE WHEN @externalId::text IS NOT NULL AND @externalId::text <> "externalId" THEN false ELSE "isEmailVerified" END,
			"externalId" = COALESCE(@externalId::text, "externalId"),
			emails = CASE WHEN @email::text = '' OR @email::text = ANY(COALESCE(emails, '{}')) THEN emails
				ELSE array_append(COALESCE(emails, '{}'), @email::text) END
			WHERE id = ANY(@ids)`,
			pgx.NamedArgs{"ids": aliasIDs, "externalId": change.ExternalID, "email": change.NewEmail})
		if err != nil {
			return errutil.DatabaseErr("Failed to update user aliases").WithErr(err)
		}
		return nil
	})
}

func (w scimUserWriter) FindUserIDByUsername(ctx context.Context, username string) (*uuid.UUID, error) {
	var id uuid.UUID
	err := w.db.Primary().QueryRow(ctx, `SELECT id FROM users WHERE username = @username LIMIT 1`, pgx.NamedArgs{"username": username}).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load user").WithErr(err)
	}
	return &id, nil
}

func (w scimUserWriter) HasVerifiedEmailDomain(ctx context.Context, orgID uuid.UUID, domain string) (bool, error) {
	var verified bool
	err := w.db.Primary().QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM email_domains WHERE "orgId" = @org AND domain = @domain AND status = 'verified')`,
		pgx.NamedArgs{"org": orgID, "domain": domain}).Scan(&verified)
	if err != nil {
		return false, errutil.DatabaseErr("Failed to load email domain").WithErr(err)
	}
	return verified, nil
}
