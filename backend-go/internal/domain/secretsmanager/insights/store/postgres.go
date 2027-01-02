package store

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/secretsmanager/insights/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct {
	conn pgtx.Conn
}

// NewPostgres returns the Store reading the Postgres tables of the domains insights summarizes.
func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

// Severity weights of a project warning. A failed rotation or sync breaks a consumer today; a
// duplicated value is only a hygiene issue.
const (
	weightFailedRotation   = 100
	weightFailedSync       = 50
	weightOrphanedLease    = 25
	weightDuplicatedSecret = 1
)

const (
	projectTypeSecretManager  = "secret-manager"
	projectVersionV3          = 3
	rotationStatusFailed      = "failed"
	syncStatusFailed          = "failed"
	leaseStatusFailedDeletion = "Failed to delete"
	membershipScopeProject    = "project"
	honeyTokenStatusRevoked   = "revoked"
)

// liveSecrets joins a shared secret to its live environment; callers add the project filter.
const liveSecrets = `secrets_v2 s
	JOIN secret_folders f ON f.id = s."folderId"
	JOIN project_environments e ON e.id = f."envId" AND e."deleteAfter" IS NULL`

func (p *postgres) read() pgxQuerier { return p.conn.Reader(pgtx.Replica) }

type pgxQuerier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

func (p *postgres) count(ctx context.Context, op, sql string, args pgx.NamedArgs) (int, error) {
	var n int
	if err := p.read().QueryRow(ctx, sql, args).Scan(&n); err != nil {
		return 0, errutil.DatabaseErr("Failed to count insights").WithErrf("insights.%s: %w", op, err)
	}
	return n, nil
}

func (p *postgres) FindProject(ctx context.Context, projectID string) (*models.Project, error) {
	var out models.Project
	err := p.read().QueryRow(ctx, `SELECT id, "orgId"::text, type, version, "secretBlindIndexEnabled"
		FROM projects WHERE id = @id`, pgx.NamedArgs{"id": projectID}).
		Scan(&out.ID, &out.OrgID, &out.Type, &out.Version, &out.SecretBlindIndexEnabled)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find project").WithErrf("insights.FindProject(id=%s): %w", projectID, err)
	}
	return &out, nil
}

func (p *postgres) FindOrgSecretValueTracking(ctx context.Context, orgID string) (bool, bool, error) {
	var enabled bool
	err := p.read().QueryRow(ctx, `SELECT "orgWideSecretValueTrackingEnabled" FROM organizations WHERE id::text = @id`,
		pgx.NamedArgs{"id": orgID}).Scan(&enabled)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, false, nil
	}
	if err != nil {
		return false, false, errutil.DatabaseErr("Failed to find organization").WithErrf("insights.FindOrgSecretValueTracking(id=%s): %w", orgID, err)
	}
	return true, enabled, nil
}

func (p *postgres) FindUsers(ctx context.Context, ids []string) ([]models.User, error) {
	rows, err := p.read().Query(ctx, `SELECT id::text, "firstName", "lastName", email, username
		FROM users WHERE id::text = ANY(@ids)`, pgx.NamedArgs{"ids": ids})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find users").WithErrf("insights.FindUsers: %w", err)
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (models.User, error) {
		var u models.User
		err := r.Scan(&u.ID, &u.FirstName, &u.LastName, &u.Email, &u.Username)
		return u, err
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find users").WithErrf("insights.FindUsers: %w", err)
	}
	return out, nil
}

const rotationSelect = `SELECT r.id::text, r.name, r.type, r."nextRotationAt", e.slug, r."folderId"::text,
		r."rotationInterval", r."rotationStatus", r."isAutoRotationEnabled", array_agg(s.key)
	FROM secret_rotations_v2 r
	JOIN secret_folders f ON f.id = r."folderId"
	JOIN project_environments e ON e.id = f."envId" AND e."deleteAfter" IS NULL
	JOIN app_connections c ON c.id = r."connectionId"
	JOIN secret_rotation_v2_secret_mappings m ON m."rotationId" = r.id
	JOIN secrets_v2 s ON s.id = m."secretId"
	WHERE e."projectId" = @projectId`

const rotationGroup = ` GROUP BY r.id, e.slug`

func (p *postgres) findRotations(ctx context.Context, op, sql string, args pgx.NamedArgs) ([]models.Rotation, error) {
	rows, err := p.read().Query(ctx, sql, args)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find secret rotations").WithErrf("insights.%s: %w", op, err)
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (models.Rotation, error) {
		var rot models.Rotation
		err := r.Scan(&rot.ID, &rot.Name, &rot.Type, &rot.NextRotationAt, &rot.EnvironmentSlug, &rot.FolderID,
			&rot.RotationInterval, &rot.RotationStatus, &rot.IsAutoRotationEnabled, &rot.SecretKeys)
		return rot, err
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find secret rotations").WithErrf("insights.%s: %w", op, err)
	}
	return out, nil
}

func (p *postgres) FindRotationsDue(ctx context.Context, projectID string, start, end time.Time) ([]models.Rotation, error) {
	return p.findRotations(ctx, "FindRotationsDue", rotationSelect+
		` AND r."nextRotationAt" IS NOT NULL AND r."nextRotationAt" BETWEEN @start AND @end`+rotationGroup,
		pgx.NamedArgs{"projectId": projectID, "start": start, "end": end})
}

func (p *postgres) FindRotations(ctx context.Context, projectID string) ([]models.Rotation, error) {
	return p.findRotations(ctx, "FindRotations", rotationSelect+rotationGroup, pgx.NamedArgs{"projectId": projectID})
}

func (p *postgres) FindRemindersDue(ctx context.Context, projectID string, start, end time.Time) ([]models.Reminder, error) {
	rows, err := p.read().Query(ctx, `SELECT r.id::text, r."secretId"::text, s.key, r."nextReminderDate", r.message,
			r."repeatDays", s."folderId"::text, e.slug
		FROM reminders r
		JOIN secrets_v2 s ON s.id = r."secretId"
		JOIN secret_folders f ON f.id = s."folderId"
		JOIN project_environments e ON e.id = f."envId" AND e."deleteAfter" IS NULL
		WHERE r."secretId" IS NOT NULL AND r."nextReminderDate" BETWEEN @start AND @end AND e."projectId" = @projectId`,
		pgx.NamedArgs{"projectId": projectID, "start": start, "end": end})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find reminders").WithErrf("insights.FindRemindersDue: %w", err)
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (models.Reminder, error) {
		var rem models.Reminder
		err := r.Scan(&rem.ID, &rem.SecretID, &rem.SecretKey, &rem.NextReminderDate, &rem.Message, &rem.RepeatDays,
			&rem.FolderID, &rem.EnvironmentSlug)
		return rem, err
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find reminders").WithErrf("insights.FindRemindersDue: %w", err)
	}
	return out, nil
}

// FolderPaths walks each folder up to its environment root. The root folder is not part of a path.
func (p *postgres) FolderPaths(ctx context.Context, projectID string, folderIDs []string) (map[string]string, error) {
	out := make(map[string]string, len(folderIDs))
	if len(folderIDs) == 0 {
		return out, nil
	}
	rows, err := p.read().Query(ctx, `WITH RECURSIVE chain AS (
			SELECT f.id AS "folderId", f."parentId", f.name, 0 AS depth
			FROM secret_folders f
			JOIN project_environments e ON e.id = f."envId" AND e."deleteAfter" IS NULL
			WHERE f.id::text = ANY(@ids) AND e."projectId" = @projectId
			UNION ALL
			SELECT c."folderId", parent."parentId", parent.name, c.depth + 1
			FROM chain c JOIN secret_folders parent ON parent.id = c."parentId"
			WHERE c.depth < 1000
		)
		SELECT "folderId"::text,
			COALESCE('/' || string_agg(name, '/' ORDER BY depth DESC) FILTER (WHERE "parentId" IS NOT NULL), '/')
		FROM chain GROUP BY "folderId"`, pgx.NamedArgs{"ids": folderIDs, "projectId": projectID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find folder paths").WithErrf("insights.FolderPaths: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var id, path string
		if err := rows.Scan(&id, &path); err != nil {
			return nil, errutil.DatabaseErr("Failed to find folder paths").WithErrf("insights.FolderPaths: %w", err)
		}
		out[id] = path
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("Failed to find folder paths").WithErrf("insights.FolderPaths: %w", err)
	}
	return out, nil
}

func (p *postgres) FindStaleSecrets(ctx context.Context, projectID string, before time.Time, offset, limit int) ([]models.StaleSecret, error) {
	rows, err := p.read().Query(ctx, `SELECT s.key, s."updatedAt", s."folderId"::text, e.slug FROM `+liveSecrets+`
		WHERE e."projectId" = @projectId AND s."userId" IS NULL AND s."updatedAt" < @before
		ORDER BY s."updatedAt" ASC OFFSET @offset LIMIT @limit`,
		pgx.NamedArgs{"projectId": projectID, "before": before, "offset": offset, "limit": limit})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find stale secrets").WithErrf("insights.FindStaleSecrets: %w", err)
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (models.StaleSecret, error) {
		var s models.StaleSecret
		err := r.Scan(&s.Key, &s.UpdatedAt, &s.FolderID, &s.EnvironmentSlug)
		return s, err
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find stale secrets").WithErrf("insights.FindStaleSecrets: %w", err)
	}
	return out, nil
}

func (p *postgres) CountStaleSecrets(ctx context.Context, projectID string, before time.Time) (int, error) {
	return p.count(ctx, "CountStaleSecrets", `SELECT count(*) FROM `+liveSecrets+`
		WHERE e."projectId" = @projectId AND s."userId" IS NULL AND s."updatedAt" < @before`,
		pgx.NamedArgs{"projectId": projectID, "before": before})
}

// groupByDigest splits rows sorted by digest into one group per digest.
func (p *postgres) duplicateGroups(ctx context.Context, op, sql string, args pgx.NamedArgs) ([]models.DuplicateGroup, error) {
	rows, err := p.read().Query(ctx, sql, args)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find duplicated secrets").WithErrf("insights.%s: %w", op, err)
	}
	defer rows.Close()
	var groups []models.DuplicateGroup
	current := ""
	for rows.Next() {
		var digest string
		var s models.DuplicateSecret
		if err := rows.Scan(&digest, &s.Key, &s.FolderID, &s.EncryptedValue, &s.EnvironmentSlug, &s.EnvironmentName,
			&s.ProjectID, &s.ProjectName); err != nil {
			return nil, errutil.DatabaseErr("Failed to find duplicated secrets").WithErrf("insights.%s: %w", op, err)
		}
		if len(groups) == 0 || digest != current {
			groups = append(groups, models.DuplicateGroup{})
			current = digest
		}
		last := &groups[len(groups)-1]
		last.Secrets = append(last.Secrets, s)
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("Failed to find duplicated secrets").WithErrf("insights.%s: %w", op, err)
	}
	return groups, nil
}

func (p *postgres) FindDuplicateGroups(ctx context.Context, projectID string) ([]models.DuplicateGroup, error) {
	return p.duplicateGroups(ctx, "FindDuplicateGroups", `SELECT s."secretValueBlindIndex", s.key, s."folderId"::text,
			s."encryptedValue", e.slug, e.name, e."projectId", ''
		FROM `+liveSecrets+`
		WHERE e."projectId" = @projectId AND s."userId" IS NULL AND s."secretValueBlindIndex" IN (
			SELECT s."secretValueBlindIndex" FROM `+liveSecrets+`
			WHERE e."projectId" = @projectId AND s."userId" IS NULL AND s."secretValueBlindIndex" IS NOT NULL
			GROUP BY s."secretValueBlindIndex" HAVING count(*) > 1)
		ORDER BY s."secretValueBlindIndex"`, pgx.NamedArgs{"projectId": projectID})
}

const orgSharedSecrets = liveSecrets + `
	JOIN projects pr ON pr.id = e."projectId"
	WHERE pr."orgId"::text = @orgId AND pr.type = '` + projectTypeSecretManager + `' AND pr."deleteAfter" IS NULL
		AND s."userId" IS NULL`

func (p *postgres) FindOrgDuplicateGroups(ctx context.Context, orgID string) ([]models.DuplicateGroup, error) {
	return p.duplicateGroups(ctx, "FindOrgDuplicateGroups", `SELECT s."secretValueOrgBlindIndex", s.key, s."folderId"::text,
			s."encryptedValue", e.slug, e.name, pr.id, pr.name
		FROM `+orgSharedSecrets+` AND s."secretValueOrgBlindIndex" IN (
			SELECT s."secretValueOrgBlindIndex" FROM `+orgSharedSecrets+` AND s."secretValueOrgBlindIndex" IS NOT NULL
			GROUP BY s."secretValueOrgBlindIndex" HAVING count(*) > 1)
		ORDER BY s."secretValueOrgBlindIndex"`, pgx.NamedArgs{"orgId": orgID})
}

func (p *postgres) FindSecretsByOrgDigest(ctx context.Context, orgID, digest string, limit int) ([]models.ValueMatch, error) {
	rows, err := p.read().Query(ctx, `SELECT s.id::text, s.key, s."folderId"::text, e.slug, e.name, pr.id, pr.name
		FROM `+orgSharedSecrets+` AND s."secretValueOrgBlindIndex" = @digest LIMIT @limit`,
		pgx.NamedArgs{"orgId": orgID, "digest": digest, "limit": limit})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to search secrets").WithErrf("insights.FindSecretsByOrgDigest: %w", err)
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (models.ValueMatch, error) {
		var m models.ValueMatch
		err := r.Scan(&m.ID, &m.Key, &m.FolderID, &m.EnvironmentSlug, &m.EnvironmentName, &m.ProjectID, &m.ProjectName)
		return m, err
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to search secrets").WithErrf("insights.FindSecretsByOrgDigest: %w", err)
	}
	return out, nil
}

func (p *postgres) CountSecrets(ctx context.Context, projectID string) (int, error) {
	return p.count(ctx, "CountSecrets", `SELECT count(*) FROM `+liveSecrets+`
		WHERE e."projectId" = @projectId AND s."userId" IS NULL`, pgx.NamedArgs{"projectId": projectID})
}

func (p *postgres) CountFolders(ctx context.Context, projectID string) (int, error) {
	return p.count(ctx, "CountFolders", `SELECT count(*) FROM secret_folders f
		JOIN project_environments e ON e.id = f."envId" AND e."deleteAfter" IS NULL
		WHERE e."projectId" = @projectId AND f."isReserved" = false AND f."parentId" IS NOT NULL`,
		pgx.NamedArgs{"projectId": projectID})
}

func (p *postgres) CountDynamicSecrets(ctx context.Context, projectID string) (int, error) {
	return p.count(ctx, "CountDynamicSecrets", `SELECT count(*) FROM dynamic_secrets d
		JOIN secret_folders f ON f.id = d."folderId"
		JOIN project_environments e ON e.id = f."envId" AND e."deleteAfter" IS NULL
		WHERE e."projectId" = @projectId`, pgx.NamedArgs{"projectId": projectID})
}

func (p *postgres) CountRotations(ctx context.Context, projectID string) (int, error) {
	return p.count(ctx, "CountRotations", `SELECT count(DISTINCT r.id) FROM secret_rotations_v2 r
		JOIN secret_folders f ON f.id = r."folderId"
		JOIN project_environments e ON e.id = f."envId" AND e."deleteAfter" IS NULL
		WHERE e."projectId" = @projectId`, pgx.NamedArgs{"projectId": projectID})
}

func (p *postgres) CountHoneyTokens(ctx context.Context, projectID string) (int, error) {
	return p.count(ctx, "CountHoneyTokens", `SELECT count(h.id) FROM honey_tokens h
		JOIN secret_folders f ON f.id = h."folderId"
		JOIN project_environments e ON e.id = f."envId" AND e."deleteAfter" IS NULL
		WHERE h."projectId" = @projectId AND h.status <> @revoked`,
		pgx.NamedArgs{"projectId": projectID, "revoked": honeyTokenStatusRevoked})
}

const orgInsightsProjects = `SELECT id FROM projects WHERE "orgId"::text = @orgId AND type = '` + projectTypeSecretManager +
	`' AND version = 3 AND "deleteAfter" IS NULL`

func (p *postgres) CountActiveLeases(ctx context.Context, orgID string) (int, error) {
	return p.count(ctx, "CountActiveLeases", `SELECT count(l.id) FROM dynamic_secret_leases l
		JOIN dynamic_secrets d ON d.id = l."dynamicSecretId"
		JOIN secret_folders f ON f.id = d."folderId"
		JOIN project_environments e ON e.id = f."envId" AND e."deleteAfter" IS NULL
		WHERE e."projectId" IN (`+orgInsightsProjects+`)`, pgx.NamedArgs{"orgId": orgID})
}

func (p *postgres) CountProjectUsers(ctx context.Context, orgID string) (int, error) {
	return p.count(ctx, "CountProjectUsers", `SELECT count(DISTINCT u.id) FROM users u
		WHERE u."isGhost" = false AND u.id IN (
			SELECT coalesce(m."actorUserId", ug."userId") FROM memberships m
			LEFT JOIN user_group_membership ug ON ug."groupId" = m."actorGroupId"
			WHERE m.scope = @scope AND m."isActive" = true AND m."scopeProjectId" IN (`+orgInsightsProjects+`))`,
		pgx.NamedArgs{"orgId": orgID, "scope": membershipScopeProject})
}

func (p *postgres) CountProjectIdentities(ctx context.Context, orgID string) (int, error) {
	return p.count(ctx, "CountProjectIdentities", `SELECT count(DISTINCT coalesce(m."actorIdentityId", ig."identityId"))
		FROM memberships m
		LEFT JOIN identity_group_membership ig ON ig."groupId" = m."actorGroupId"
		WHERE m.scope = @scope AND m."isActive" = true AND m."scopeProjectId" IN (`+orgInsightsProjects+`)
			AND coalesce(m."actorIdentityId", ig."identityId") IS NOT NULL`,
		pgx.NamedArgs{"orgId": orgID, "scope": membershipScopeProject})
}

func (p *postgres) FindProjectWarnings(ctx context.Context, orgID string, staleBefore time.Time, offset, limit int, onlyWithIssues bool) (models.ProjectWarnings, error) {
	rows, err := p.read().Query(ctx, `WITH org_projects AS (
			SELECT id, name, slug, "secretBlindIndexEnabled" FROM projects
			WHERE "orgId"::text = @orgId AND "deleteAfter" IS NULL AND type = @type AND version = @version
		), secret_counts AS (
			SELECT e."projectId", count(*) AS "totalSecrets", count(*) FILTER (WHERE s."updatedAt" < @staleBefore) AS "staleSecrets"
			FROM `+liveSecrets+` JOIN org_projects op ON op.id = e."projectId"
			WHERE s."userId" IS NULL GROUP BY e."projectId"
		), duplicate_groups AS (
			SELECT e."projectId", count(*) AS "dupCount"
			FROM `+liveSecrets+` JOIN org_projects op ON op.id = e."projectId"
			WHERE s."userId" IS NULL AND s."secretValueBlindIndex" IS NOT NULL
			GROUP BY e."projectId", s."secretValueBlindIndex" HAVING count(*) > 1
		), duplicated_counts AS (
			SELECT "projectId", sum("dupCount") AS "duplicatedSecrets" FROM duplicate_groups GROUP BY "projectId"
		), failed_rotations AS (
			SELECT e."projectId", count(*) AS "failedRotations" FROM secret_rotations_v2 r
			JOIN secret_folders f ON f.id = r."folderId"
			JOIN project_environments e ON e.id = f."envId" AND e."deleteAfter" IS NULL
			JOIN org_projects op ON op.id = e."projectId"
			WHERE r."rotationStatus" = @rotationFailed GROUP BY e."projectId"
		), failed_syncs AS (
			SELECT ss."projectId", count(*) AS "failedSyncs" FROM secret_syncs ss
			JOIN org_projects op ON op.id = ss."projectId"
			WHERE ss."syncStatus" = @syncFailed GROUP BY ss."projectId"
		), orphaned_leases AS (
			SELECT e."projectId", count(*) AS "orphanedLeases" FROM dynamic_secret_leases l
			JOIN dynamic_secrets d ON d.id = l."dynamicSecretId"
			JOIN secret_folders f ON f.id = d."folderId"
			JOIN project_environments e ON e.id = f."envId" AND e."deleteAfter" IS NULL
			JOIN org_projects op ON op.id = e."projectId"
			WHERE l.status = @leaseFailed GROUP BY e."projectId"
		), scored AS (
			SELECT p.id AS "projectId", p.name AS "projectName", p.slug AS "projectSlug",
				coalesce(sc."totalSecrets", 0) AS "totalSecrets", coalesce(sc."staleSecrets", 0) AS "staleSecrets",
				CASE WHEN p."secretBlindIndexEnabled" THEN coalesce(dc."duplicatedSecrets", 0) ELSE NULL END AS "duplicatedSecrets",
				coalesce(fr."failedRotations", 0) AS "failedRotations", coalesce(fs."failedSyncs", 0) AS "failedSyncs",
				coalesce(ol."orphanedLeases", 0) AS "orphanedLeases",
				(@wRotation * coalesce(fr."failedRotations", 0) + @wSync * coalesce(fs."failedSyncs", 0)
					+ @wLease * coalesce(ol."orphanedLeases", 0)
					+ @wDuplicate * (CASE WHEN p."secretBlindIndexEnabled" THEN coalesce(dc."duplicatedSecrets", 0) ELSE 0 END)
				) AS "severityScore"
			FROM org_projects p
			LEFT JOIN secret_counts sc ON sc."projectId" = p.id
			LEFT JOIN duplicated_counts dc ON dc."projectId" = p.id
			LEFT JOIN failed_rotations fr ON fr."projectId" = p.id
			LEFT JOIN failed_syncs fs ON fs."projectId" = p.id
			LEFT JOIN orphaned_leases ol ON ol."projectId" = p.id
		)
		SELECT "projectId", "projectName", "projectSlug", "totalSecrets"::int, "staleSecrets"::int,
			"duplicatedSecrets"::int, "failedRotations"::int, "failedSyncs"::int, "orphanedLeases"::int,
			"severityScore"::int, (count(*) OVER ())::int, (count(*) FILTER (WHERE "severityScore" > 0) OVER ())::int
		FROM scored
		WHERE NOT @onlyWithIssues OR "severityScore" > 0
		ORDER BY "severityScore" DESC, "projectName" ASC, "projectId" ASC
		OFFSET @offset LIMIT @limit`, pgx.NamedArgs{
		"orgId": orgID, "type": projectTypeSecretManager, "version": projectVersionV3, "staleBefore": staleBefore,
		"rotationFailed": rotationStatusFailed, "syncFailed": syncStatusFailed, "leaseFailed": leaseStatusFailedDeletion,
		"wRotation": weightFailedRotation, "wSync": weightFailedSync, "wLease": weightOrphanedLease,
		"wDuplicate": weightDuplicatedSecret, "offset": offset, "limit": limit, "onlyWithIssues": onlyWithIssues,
	})
	if err != nil {
		return models.ProjectWarnings{}, errutil.DatabaseErr("Failed to find project warnings").WithErrf("insights.FindProjectWarnings: %w", err)
	}
	defer rows.Close()
	out := models.ProjectWarnings{Projects: []models.ProjectWarning{}}
	for rows.Next() {
		var w models.ProjectWarning
		if err := rows.Scan(&w.ProjectID, &w.ProjectName, &w.ProjectSlug, &w.TotalSecrets, &w.StaleSecrets,
			&w.DuplicatedSecrets, &w.FailedRotations, &w.FailedSyncs, &w.OrphanedLeases, &w.SeverityScore,
			&out.TotalProjects, &out.ProjectsWithIssues); err != nil {
			return models.ProjectWarnings{}, errutil.DatabaseErr("Failed to find project warnings").WithErrf("insights.FindProjectWarnings: %w", err)
		}
		out.Projects = append(out.Projects, w)
	}
	if err := rows.Err(); err != nil {
		return models.ProjectWarnings{}, errutil.DatabaseErr("Failed to find project warnings").WithErrf("insights.FindProjectWarnings: %w", err)
	}
	return out, nil
}

const orgStaticSecrets = liveSecrets + `
	JOIN projects pr ON pr.id = e."projectId"
	WHERE pr."orgId"::text = @orgId AND pr.type = '` + projectTypeSecretManager + `' AND pr.version = 3
		AND pr."deleteAfter" IS NULL AND s."userId" IS NULL`

func (p *postgres) FindSecretCreationsByWeek(ctx context.Context, orgID string, from, before time.Time) ([]models.WeekCount, error) {
	rows, err := p.read().Query(ctx, `SELECT to_char(date_trunc('week', s."createdAt" AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS "weekStart",
			count(*)::int
		FROM `+orgStaticSecrets+` AND s."createdAt" >= @from AND s."createdAt" < @before
		GROUP BY "weekStart"`, pgx.NamedArgs{"orgId": orgID, "from": from, "before": before})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to count secret creations").WithErrf("insights.FindSecretCreationsByWeek: %w", err)
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (models.WeekCount, error) {
		var w models.WeekCount
		err := r.Scan(&w.WeekStart, &w.Count)
		return w, err
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to count secret creations").WithErrf("insights.FindSecretCreationsByWeek: %w", err)
	}
	return out, nil
}

func (p *postgres) CountSecretCreations(ctx context.Context, orgID string, from time.Time) (int, error) {
	return p.count(ctx, "CountSecretCreations", `SELECT count(*) FROM `+orgStaticSecrets+` AND s."createdAt" >= @from`,
		pgx.NamedArgs{"orgId": orgID, "from": from})
}

// TODO(port): audit-log-storage - the project analytics reads go through auditLogAnalyticsService in
// TypeScript; until that is ported they read the Postgres audit_logs table directly.
const projectEvents = `FROM audit_logs WHERE "orgId"::text = @orgId AND "projectId" = @projectId
	AND "eventType" = ANY(@eventTypes) AND "createdAt" >= @start AND "createdAt" < @end`

func (p *postgres) eventCounts(ctx context.Context, op, sql string, q EventQuery, withDate bool) ([]models.EventCount, error) {
	rows, err := p.read().Query(ctx, sql, pgx.NamedArgs{"orgId": q.OrgID, "projectId": q.ProjectID,
		"eventTypes": q.EventTypes, "start": q.Start, "end": q.End})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to count audit log events").WithErrf("insights.%s: %w", op, err)
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (models.EventCount, error) {
		var c models.EventCount
		if withDate {
			var date time.Time
			err := r.Scan(&date, &c.Actor, &c.ActorMetadata, &c.Count)
			c.Date = date.Format(time.DateOnly)
			return c, err
		}
		err := r.Scan(&c.Actor, &c.ActorMetadata, &c.Count)
		return c, err
	})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to count audit log events").WithErrf("insights.%s: %w", op, err)
	}
	return out, nil
}

func (p *postgres) CountProjectEventsByDateAndActor(ctx context.Context, q EventQuery) ([]models.EventCount, error) {
	return p.eventCounts(ctx, "CountProjectEventsByDateAndActor", `SELECT DATE("createdAt" AT TIME ZONE 'UTC'), actor,
		"actorMetadata", COUNT(*)::int `+projectEvents+` GROUP BY 1, actor, "actorMetadata"`, q, true)
}

func (p *postgres) CountProjectEventsByActor(ctx context.Context, q EventQuery) ([]models.EventCount, error) {
	return p.eventCounts(ctx, "CountProjectEventsByActor", `SELECT actor, "actorMetadata", COUNT(*)::int `+projectEvents+`
		GROUP BY actor, "actorMetadata"`, q, false)
}
