package server

import (
	"context"
	"errors"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	scimmodels "github.com/infisical/api/internal/domain/platform/userfederation/scimdirectory/models"
	scimservice "github.com/infisical/api/internal/domain/platform/userfederation/scimdirectory/service"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
)

// scimProvisioner creates SCIM users' accounts, aliases and invited org memberships in the tables User Accounts and
// Access Control own, in two transactions as the TS federated account port and org admission do.
// TODO(port): user-accounts — resolve the account through the federated account port once it is on the base branch.
// TODO(port): organizations — admit the member through the org user membership service once it is on the base branch.
type scimProvisioner struct{ db pg.DB }

var builtInOrgRoles = map[string]bool{"admin": true, "member": true, "no-access": true}

func (p scimProvisioner) FindAliasID(ctx context.Context, orgID uuid.UUID, aliasType scimmodels.AliasType, externalID string) (*uuid.UUID, error) {
	return findAliasID(ctx, p.db.Replica(), orgID, aliasType, externalID)
}

type rowQuerier interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

func findAliasID(ctx context.Context, q rowQuerier, orgID uuid.UUID, aliasType scimmodels.AliasType, externalID string) (*uuid.UUID, error) {
	var id uuid.UUID
	err := q.QueryRow(ctx, `SELECT id FROM user_aliases WHERE "orgId" = @org AND "aliasType" = @type AND "externalId" = @externalId LIMIT 1`,
		pgx.NamedArgs{"org": orgID, "type": string(aliasType), "externalId": externalID}).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load user alias").WithErr(err)
	}
	return &id, nil
}

func (p scimProvisioner) Provision(ctx context.Context, in scimservice.Provisioning) (*scimservice.ProvisionedAccount, error) {
	account, err := p.resolveAccount(ctx, in)
	if err != nil {
		return nil, err
	}
	if err := p.admit(ctx, in, account); err != nil {
		return nil, err
	}
	// The primary: the membership was written moments ago.
	err = p.db.Primary().QueryRow(ctx, `SELECT id, "isActive", "createdAt", "updatedAt" FROM memberships
		WHERE scope = 'organization' AND "scopeOrgId" = @org AND "actorUserId" = @user LIMIT 1`,
		pgx.NamedArgs{"org": in.OrgID, "user": account.UserID}).Scan(&account.MembershipID, &account.IsActive, &account.CreatedAt, &account.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, scimservice.ErrMembershipRemoved
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load organization membership").WithErr(err)
	}
	return account, nil
}

func (p scimProvisioner) resolveAccount(ctx context.Context, in scimservice.Provisioning) (*scimservice.ProvisionedAccount, error) {
	aliasID, err := findAliasID(ctx, p.db.Replica(), in.OrgID, in.AliasType, in.ExternalID)
	if err != nil {
		return nil, err
	}
	if !sameAlias(aliasID, in.ExpectedAliasID) {
		return nil, scimservice.ErrConcurrentProvisioning
	}
	if aliasID != nil {
		var userID uuid.UUID
		err := p.db.Replica().QueryRow(ctx, `SELECT "userId" FROM user_aliases WHERE id = @id`, pgx.NamedArgs{"id": *aliasID}).Scan(&userID)
		if err != nil {
			return nil, errutil.DatabaseErr("Failed to load user alias").WithErr(err)
		}
		account, err := findAccount(ctx, p.db.Replica(), `id = @key`, userID)
		if err != nil {
			return nil, err
		}
		if account == nil {
			return nil, errutil.NotFound("User with ID '%s' not found", userID)
		}
		return account, nil
	}

	var account *scimservice.ProvisionedAccount
	err = pgx.BeginFunc(ctx, p.db.Primary(), func(tx pgx.Tx) error {
		// SSO aliases have no unique index, so two first sign-ins would each insert one without this lock and re-read.
		lockKey := fmt.Sprintf("user-alias:%s:%s:%s", in.AliasType, in.OrgID, in.ExternalID)
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended(@key, 0))`, pgx.NamedArgs{"key": lockKey}); err != nil {
			return errutil.DatabaseErr("Failed to lock user alias").WithErr(err)
		}
		existing, err := findAliasID(ctx, tx, in.OrgID, in.AliasType, in.ExternalID)
		if err != nil {
			return err
		}
		if existing != nil {
			return scimservice.ErrConcurrentProvisioning
		}
		account, err = findAccount(ctx, tx, `username = @key`, in.Email)
		if err != nil {
			return err
		}
		if account == nil {
			account = &scimservice.ProvisionedAccount{Username: in.Email, Email: &in.Email, FirstName: in.FirstName, LastName: in.LastName, IsNewUser: true}
			err := tx.QueryRow(ctx, `INSERT INTO users (email, username, "firstName", "lastName", "isEmailVerified", "isAccepted", "authMethods", "isGhost")
				VALUES (@email, @email, @firstName, @lastName, false, false, '{}', false) RETURNING id`,
				pgx.NamedArgs{"email": in.Email, "firstName": in.FirstName, "lastName": in.LastName}).Scan(&account.UserID)
			if err != nil {
				return errutil.DatabaseErr("Failed to create user").WithErr(err)
			}
		}
		_, err = tx.Exec(ctx, `INSERT INTO user_aliases ("userId", "aliasType", "externalId", emails, "orgId", "isEmailVerified")
			VALUES (@user, @type, @externalId, @emails, @org, false)`,
			pgx.NamedArgs{"user": account.UserID, "type": string(in.AliasType), "externalId": in.ExternalID, "emails": []string{in.Email}, "org": in.OrgID})
		if err != nil {
			return errutil.DatabaseErr("Failed to create user alias").WithErr(err)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return account, nil
}

func sameAlias(found, expected *uuid.UUID) bool {
	if found == nil || expected == nil {
		return found == nil && expected == nil
	}
	return *found == *expected
}

func findAccount(ctx context.Context, q rowQuerier, where string, key any) (*scimservice.ProvisionedAccount, error) {
	var account scimservice.ProvisionedAccount
	err := q.QueryRow(ctx, `SELECT id, username, email, "firstName", "lastName" FROM users WHERE `+where+` LIMIT 1`,
		pgx.NamedArgs{"key": key}).Scan(&account.UserID, &account.Username, &account.Email, &account.FirstName, &account.LastName)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load user").WithErr(err)
	}
	return &account, nil
}

// admit invites the account to the org with its default role unless it already holds a membership there.
func (p scimProvisioner) admit(ctx context.Context, in scimservice.Provisioning, account *scimservice.ProvisionedAccount) error {
	return pgx.BeginFunc(ctx, p.db.Primary(), func(tx pgx.Tx) error {
		var exists bool
		err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM memberships WHERE scope = 'organization' AND "scopeOrgId" = @org AND "actorUserId" = @user)`,
			pgx.NamedArgs{"org": in.OrgID, "user": account.UserID}).Scan(&exists)
		if err != nil {
			return errutil.DatabaseErr("Failed to load organization membership").WithErr(err)
		}
		if exists {
			return nil
		}
		var defaultRole string
		err = tx.QueryRow(ctx, `SELECT "defaultMembershipRole" FROM organizations WHERE id = @org`, pgx.NamedArgs{"org": in.OrgID}).Scan(&defaultRole)
		if errors.Is(err, pgx.ErrNoRows) {
			return errutil.NotFound("Organization with ID '%s' not found", in.OrgID)
		}
		if err != nil {
			return errutil.DatabaseErr("Failed to load organization").WithErr(err)
		}
		var membershipID uuid.UUID
		err = tx.QueryRow(ctx, `INSERT INTO memberships (scope, "scopeOrgId", "actorUserId", status, "inviteEmail", "isActive")
			VALUES ('organization', @org, @user, 'invited', @inviteEmail, @active) RETURNING id`,
			pgx.NamedArgs{"org": in.OrgID, "user": account.UserID, "inviteEmail": in.Email, "active": in.Active}).Scan(&membershipID)
		if err != nil {
			return errutil.DatabaseErr("Failed to create organization membership").WithErr(err)
		}
		role, customRoleID := defaultRole, (*string)(nil)
		if !builtInOrgRoles[defaultRole] {
			role, customRoleID = "custom", &defaultRole
		}
		_, err = tx.Exec(ctx, `INSERT INTO membership_roles ("membershipId", role, "customRoleId", "isTemporary") VALUES (@membership, @role, @customRoleId, false)`,
			pgx.NamedArgs{"membership": membershipID, "role": role, "customRoleId": customRoleID})
		if err != nil {
			return errutil.DatabaseErr("Failed to create organization membership role").WithErr(err)
		}
		account.IsNewMembership = true
		return nil
	})
}
