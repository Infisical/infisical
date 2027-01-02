package store

import (
	"context"
	"encoding/json"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/certificates/pkiapplication/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type profileRow struct {
	LinkID                          uuid.UUID  `db:"id"`
	ApplicationID                   uuid.UUID  `db:"applicationId"`
	ProfileID                       uuid.UUID  `db:"profileId"`
	ProfileSlug                     string     `db:"profileSlug"`
	ProfileDescription              *string    `db:"profileDescription"`
	EstConfigID                     *uuid.UUID `db:"estConfigId"`
	APIConfigID                     *uuid.UUID `db:"apiConfigId"`
	AcmeConfigID                    *uuid.UUID `db:"acmeConfigId"`
	ScepConfigID                    *uuid.UUID `db:"scepConfigId"`
	MicrosoftAutoenrollmentConfigID *uuid.UUID `db:"microsoftAutoenrollmentConfigId"`
	CreatedAt                       time.Time  `db:"createdAt"`
	UpdatedAt                       time.Time  `db:"updatedAt"`
}

func (s *postgres) ListProfiles(ctx context.Context, applicationID uuid.UUID) ([]models.Profile, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT ap.id, ap."applicationId", ap."profileId", p.slug AS "profileSlug", p.description AS "profileDescription",
			ap."estConfigId", ap."apiConfigId", ap."acmeConfigId", ap."scepConfigId", ap."microsoftAutoenrollmentConfigId",
			ap."createdAt", ap."updatedAt"
		FROM pki_application_profiles ap
		JOIN pki_certificate_profiles p ON p.id = ap."profileId"
		WHERE ap."applicationId" = @applicationId
		ORDER BY ap."createdAt" DESC`, pgx.NamedArgs{"applicationId": applicationID})
	if err != nil {
		return nil, dbErr("pkiapplication.ListProfiles", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[profileRow])
	if err != nil {
		return nil, dbErr("pkiapplication.ListProfiles", err)
	}
	profiles := make([]models.Profile, len(found))
	for i, r := range found {
		profiles[i] = models.Profile(r)
	}
	return profiles, nil
}

func (s *postgres) HasProfile(ctx context.Context, applicationID, profileID uuid.UUID) (bool, error) {
	var exists bool
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM pki_application_profiles WHERE "applicationId" = @applicationId AND "profileId" = @profileId)`,
		pgx.NamedArgs{"applicationId": applicationID, "profileId": profileID}).Scan(&exists)
	if err != nil {
		return false, dbErr("pkiapplication.HasProfile", err)
	}
	return exists, nil
}

func (s *postgres) AttachProfiles(ctx context.Context, applicationID uuid.UUID, profileIDs []uuid.UUID) error {
	if len(profileIDs) == 0 {
		return nil
	}
	_, err := s.conn.Writer().Exec(ctx, `
		INSERT INTO pki_application_profiles ("applicationId", "profileId")
		SELECT @applicationId, unnest(@profileIds::uuid[])`,
		pgx.NamedArgs{"applicationId": applicationID, "profileIds": profileIDs})
	if err != nil {
		return dbErr("pkiapplication.AttachProfiles", err)
	}
	return nil
}

func (s *postgres) DetachProfile(ctx context.Context, applicationID, profileID uuid.UUID) error {
	_, err := s.conn.Writer().Exec(ctx,
		`DELETE FROM pki_application_profiles WHERE "applicationId" = @applicationId AND "profileId" = @profileId`,
		pgx.NamedArgs{"applicationId": applicationID, "profileId": profileID})
	if err != nil {
		return dbErr("pkiapplication.DetachProfile", err)
	}
	return nil
}

func (s *postgres) FindProjectProfiles(ctx context.Context, projectID string, ids []uuid.UUID) ([]models.CertificateProfile, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT id, slug FROM pki_certificate_profiles WHERE id = ANY(@ids) AND "projectId" = @projectId`,
		pgx.NamedArgs{"ids": ids, "projectId": projectID})
	if err != nil {
		return nil, dbErr("pkiapplication.FindProjectProfiles", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByPos[models.CertificateProfile])
	if err != nil {
		return nil, dbErr("pkiapplication.FindProjectProfiles", err)
	}
	return found, nil
}

func (s *postgres) AddCreatorMembership(ctx context.Context, m CreatorMembership) error {
	var userID, identityID *uuid.UUID
	switch m.ActorKind {
	case ActorUser:
		userID = &m.ActorID
	case ActorIdentity:
		identityID = &m.ActorID
	}
	_, err := s.conn.Writer().Exec(ctx, `
		WITH membership AS (
			INSERT INTO memberships (scope, "scopeOrgId", "scopeProjectId", "scopeResourceType", "scopeResourceId",
				"actorUserId", "actorIdentityId", "actorGroupId", "isActive")
			VALUES ('resource', @orgId, @projectId, @resourceType, @applicationId, @userId, @identityId, NULL, true)
			RETURNING id
		)
		INSERT INTO membership_roles ("membershipId", role) SELECT id, 'admin' FROM membership`,
		pgx.NamedArgs{
			"orgId": m.OrgID, "projectId": m.ProjectID, "resourceType": models.ResourceType,
			"applicationId": m.ApplicationID.String(), "userId": userID, "identityId": identityID,
		})
	if err != nil {
		return dbErr("pkiapplication.AddCreatorMembership", err)
	}
	return nil
}

func (s *postgres) DeleteMemberships(ctx context.Context, applicationID uuid.UUID) error {
	args := pgx.NamedArgs{"resourceType": models.ResourceType, "applicationId": applicationID.String()}
	const memberships = `SELECT id FROM memberships WHERE scope = 'resource' AND "scopeResourceType" = @resourceType AND "scopeResourceId" = @applicationId`
	if _, err := s.conn.Writer().Exec(ctx, `DELETE FROM membership_roles WHERE "membershipId" IN (`+memberships+`)`, args); err != nil {
		return dbErr("pkiapplication.DeleteMemberships", err)
	}
	if _, err := s.conn.Writer().Exec(ctx, `DELETE FROM memberships WHERE id IN (`+memberships+`)`, args); err != nil {
		return dbErr("pkiapplication.DeleteMemberships", err)
	}
	return nil
}

func (s *postgres) MemberApplicationIDs(ctx context.Context, projectID string, kind ActorKind, actorID uuid.UUID) ([]uuid.UUID, error) {
	actorMatch := `m."actorUserId" = @actorId OR m."actorGroupId" IN (SELECT "groupId" FROM user_group_membership WHERE "userId" = @actorId)`
	if kind != ActorUser {
		actorMatch = `m."actorIdentityId" = @actorId OR m."actorGroupId" IN (SELECT "groupId" FROM identity_group_membership WHERE "identityId" = @actorId)`
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT m."scopeResourceId" FROM memberships m
		WHERE m.scope = 'resource' AND m."scopeProjectId" = @projectId AND m."scopeResourceType" = @resourceType
		AND m."scopeResourceId" IS NOT NULL AND (`+actorMatch+`)`,
		pgx.NamedArgs{"projectId": projectID, "resourceType": models.ResourceType, "actorId": actorID})
	if err != nil {
		return nil, dbErr("pkiapplication.MemberApplicationIDs", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, dbErr("pkiapplication.MemberApplicationIDs", err)
	}
	var ids []uuid.UUID
	for _, raw := range found {
		if id, err := uuid.Parse(raw); err == nil {
			ids = append(ids, id)
		}
	}
	return ids, nil
}

func stringsOf(value any) []string {
	list, _ := value.([]any)
	var out []string
	for _, item := range list {
		if s, ok := item.(string); ok {
			out = append(out, s)
		}
	}
	return out
}

func (s *postgres) ApplicationSyncs(ctx context.Context, applicationID uuid.UUID) ([]models.CertificateSync, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT name, filters FROM pki_syncs WHERE "applicationId" = @applicationId`, pgx.NamedArgs{"applicationId": applicationID})
	if err != nil {
		return nil, dbErr("pkiapplication.ApplicationSyncs", err)
	}
	var syncs []models.CertificateSync
	defer rows.Close()
	for rows.Next() {
		var name string
		var filters []byte
		if err := rows.Scan(&name, &filters); err != nil {
			return nil, dbErr("pkiapplication.ApplicationSyncs", err)
		}
		var decoded map[string]any
		if len(filters) > 0 {
			_ = json.Unmarshal(filters, &decoded)
		}
		syncs = append(syncs, models.CertificateSync{Name: name, ProfileIDs: stringsOf(decoded["profileIds"])})
	}
	if err := rows.Err(); err != nil {
		return nil, dbErr("pkiapplication.ApplicationSyncs", err)
	}
	return syncs, nil
}

func (s *postgres) ProjectSyncs(ctx context.Context, projectID string, applicationID *uuid.UUID, syncIDs []string) ([]models.SyncRef, error) {
	if syncIDs != nil && len(syncIDs) == 0 {
		return nil, nil
	}
	where := `"projectId" = @projectId`
	args := pgx.NamedArgs{"projectId": projectID}
	if applicationID != nil {
		where += ` AND "applicationId" = @applicationId`
		args["applicationId"] = *applicationID
	}
	if syncIDs != nil {
		where += ` AND id = ANY(@syncIds::uuid[])`
		args["syncIds"] = syncIDs
	}
	// Called while deleting an application, in its transaction.
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx, `SELECT id::text, "applicationId"::text FROM pki_syncs WHERE `+where, args)
	if err != nil {
		return nil, dbErr("pkiapplication.ProjectSyncs", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByPos[models.SyncRef])
	if err != nil {
		return nil, dbErr("pkiapplication.ProjectSyncs", err)
	}
	return found, nil
}

func (s *postgres) ListAlertsForUpdate(ctx context.Context, projectID, resourceType string) ([]models.Alert, error) {
	rows, err := s.conn.Writer().Query(ctx,
		`SELECT id::text, condition FROM alerts WHERE "resourceType" = @resourceType AND "projectId" = @projectId FOR UPDATE`,
		pgx.NamedArgs{"resourceType": resourceType, "projectId": projectID})
	if err != nil {
		return nil, dbErr("pkiapplication.ListAlertsForUpdate", err)
	}
	defer rows.Close()
	var alerts []models.Alert
	for rows.Next() {
		var alert models.Alert
		var condition []byte
		if err := rows.Scan(&alert.ID, &condition); err != nil {
			return nil, dbErr("pkiapplication.ListAlertsForUpdate", err)
		}
		if len(condition) > 0 {
			_ = json.Unmarshal(condition, &alert.Condition)
		}
		alerts = append(alerts, alert)
	}
	if err := rows.Err(); err != nil {
		return nil, dbErr("pkiapplication.ListAlertsForUpdate", err)
	}
	return alerts, nil
}
