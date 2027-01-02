package store

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/pam/project/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct {
	conn pgtx.Conn
}

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

func dbErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to set up Privileged Access Manager").WithErrf("%s: %w", op, err)
}

func (s *postgres) LockBootstrap(ctx context.Context, orgID uuid.UUID) error {
	// hashtext, not pgtx's hashtextextended: TS pods take this same int4 lock.
	if _, err := s.conn.Writer().Exec(ctx, `SELECT pg_advisory_xact_lock(hashtext($1))`, "pam-bootstrap:"+orgID.String()); err != nil {
		return dbErr("pamproject.LockBootstrap", err)
	}
	return nil
}

func (s *postgres) FindNewestLiveID(ctx context.Context, orgID uuid.UUID) (string, error) {
	var id string
	// Primary: this is the re-check under the bootstrap lock.
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT id FROM projects
		WHERE "orgId" = @orgId AND type = 'pam' AND "deleteAfter" IS NULL ORDER BY "createdAt" DESC LIMIT 1`,
		pgx.NamedArgs{"orgId": orgID}).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", dbErr("pamproject.FindNewestLiveID", err)
	}
	return id, nil
}

func (s *postgres) ListOrgAdmins(ctx context.Context, orgID uuid.UUID) (models.OrgAdmins, error) {
	var admins models.OrgAdmins
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx, `SELECT DISTINCT m."actorUserId", m."actorIdentityId", m."actorGroupId"
		FROM memberships m JOIN membership_roles mr ON mr."membershipId" = m.id
		WHERE m.scope = 'organization' AND m."scopeOrgId" = @orgId AND m."isActive" AND mr.role = 'admin' AND NOT mr."isTemporary"`,
		pgx.NamedArgs{"orgId": orgID})
	if err != nil {
		return admins, dbErr("pamproject.ListOrgAdmins", err)
	}
	defer rows.Close()
	seen := map[uuid.UUID]bool{}
	for rows.Next() {
		var user, identity, group *uuid.UUID
		if err := rows.Scan(&user, &identity, &group); err != nil {
			return admins, dbErr("pamproject.ListOrgAdmins", err)
		}
		switch {
		case user != nil && !seen[*user]:
			admins.UserIDs = append(admins.UserIDs, *user)
			seen[*user] = true
		case identity != nil && !seen[*identity]:
			admins.IdentityIDs = append(admins.IdentityIDs, *identity)
			seen[*identity] = true
		case group != nil && !seen[*group]:
			admins.GroupIDs = append(admins.GroupIDs, *group)
			seen[*group] = true
		}
	}
	if err := rows.Err(); err != nil {
		return admins, dbErr("pamproject.ListOrgAdmins", err)
	}
	return admins, nil
}

func (s *postgres) AddAdmins(ctx context.Context, orgID uuid.UUID, projectID string, admins models.OrgAdmins) error {
	add := func(column string, ids []uuid.UUID) error {
		for _, id := range ids {
			var membershipID uuid.UUID
			if err := s.conn.Writer().QueryRow(ctx, `INSERT INTO memberships (scope, "scopeOrgId", "scopeProjectId", `+column+`, "isActive")
				VALUES ('project', @orgId, @projectId, @actorId, true) RETURNING id`,
				pgx.NamedArgs{"orgId": orgID, "projectId": projectID, "actorId": id}).Scan(&membershipID); err != nil {
				return dbErr("pamproject.AddAdmins", err)
			}
			if _, err := s.conn.Writer().Exec(ctx, `INSERT INTO membership_roles ("membershipId", role) VALUES (@id, 'admin')`,
				pgx.NamedArgs{"id": membershipID}); err != nil {
				return dbErr("pamproject.AddAdmins", err)
			}
		}
		return nil
	}
	if err := add(`"actorUserId"`, admins.UserIDs); err != nil {
		return err
	}
	if err := add(`"actorIdentityId"`, admins.IdentityIDs); err != nil {
		return err
	}
	return add(`"actorGroupId"`, admins.GroupIDs)
}

type settingsJSON struct {
	RecordingEnabled                  bool   `json:"recordingEnabled"`
	RecordingStorageBackend           string `json:"recordingStorageBackend"`
	SessionLogMaskingBuiltInDetection bool   `json:"sessionLogMaskingBuiltInDetection"`
}

type outputMaskingJSON struct {
	Presets  []string `json:"presets"`
	Patterns string   `json:"patterns"`
}

func (s *postgres) InsertTemplates(ctx context.Context, projectID string, templates []models.Template) error {
	for _, t := range templates {
		var policies any // nil stores NULL, as the TS bootstrap leaves the column unset
		if t.Policies != nil {
			policies = map[string]outputMaskingJSON{"output-masking": {Presets: t.Policies.OutputMaskingPresets, Patterns: t.Policies.OutputMaskingPatterns}}
		}
		if _, err := s.conn.Writer().Exec(ctx, `INSERT INTO pam_account_templates ("projectId", name, type, settings, policies)
			VALUES (@projectId, @name, @type, @settings, @policies)`, pgx.NamedArgs{
			"projectId": projectID, "name": t.Name, "type": t.Type,
			"settings": settingsJSON{t.Settings.RecordingEnabled, t.Settings.RecordingStorageBackend, t.Settings.SessionLogMaskingBuiltInDetection},
			"policies": policies,
		}); err != nil {
			return dbErr("pamproject.InsertTemplates", err)
		}
	}
	return nil
}
