package store

import (
	"context"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/organizations/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/pg/sqlfilter"
)

const listedByInstanceAdmin = `o."rootOrgId" IS NULL AND o.id IN (SELECT id FROM organizations WHERE name ILIKE @term %s)
	AND EXISTS (SELECT 1 FROM memberships m LEFT JOIN users u ON u.id = m."actorUserId"
		WHERE m."scopeOrgId" = o.id AND m.scope = 'organization' AND m."actorUserId" IS NOT NULL
		  AND (u."isGhost" = false OR u.id IS NULL))`

func (s *postgres) ListForInstanceAdmin(ctx context.Context, q models.InstanceAdminOrganizationsQuery) (models.InstanceAdminOrganizationPage, error) {
	page := models.InstanceAdminOrganizationPage{Organizations: []models.InstanceAdminOrganization{}}
	db := s.conn.Reader(pgtx.Replica)
	args := pgx.NamedArgs{"term": "%" + sqlfilter.EscapeLike(q.Search) + "%", "limit": q.Limit, "offset": q.Offset}

	// The page is cut before sub-orgs and member-less orgs are dropped, as the TS DAL does, so a page can be short.
	rows, err := db.Query(ctx, `SELECT `+viewColumns+`, "createdByUserId", "orgWideSecretValueTrackingEnabled", "kmsEncryptedDataKey",
		"googleSsoAuthLastUsed", "defaultCertManagerProjectId"::text, "aiConnectionId"::text, "aiModel" FROM organizations o WHERE `+
		sprintfFilter(`ORDER BY name LIMIT @limit OFFSET @offset`)+` ORDER BY o.name`, args)
	if err != nil {
		return page, queryFailed("organizations.ListForInstanceAdmin", err)
	}
	views, err := pgx.CollectRows(rows, pgx.RowToStructByName[instanceAdminOrgRow])
	if err != nil {
		return page, queryFailed("organizations.ListForInstanceAdmin", err)
	}
	if err := db.QueryRow(ctx, `SELECT count(*) FROM organizations o WHERE `+sprintfFilter(""), args).Scan(&page.Total); err != nil {
		return page, queryFailed("organizations.ListForInstanceAdmin count", err)
	}
	if len(views) == 0 {
		return page, nil
	}
	ids := make([]uuid.UUID, len(views))
	byID := make(map[uuid.UUID]*models.InstanceAdminOrganization, len(views))
	page.Organizations = make([]models.InstanceAdminOrganization, len(views))
	for i, v := range views {
		ids[i] = v.ID
		page.Organizations[i] = models.InstanceAdminOrganization{
			View: models.View(v.viewRow), Record: models.InstanceAdminOrgRecord(v.instanceAdminOrgRecord), Members: []models.InstanceAdminOrgMember{}, Projects: []models.InstanceAdminOrgProject{},
		}
		byID[v.ID] = &page.Organizations[i]
	}

	rows, err = db.Query(ctx, `SELECT DISTINCT ON (m."scopeOrgId", u.id) m."scopeOrgId", u.id, u.email, u.username, u."firstName", u."lastName",
			m.id, m.status, COALESCE(r.name, mr.role, ''), mr."customRoleId"
		FROM memberships m
		JOIN users u ON u.id = m."actorUserId"
		LEFT JOIN membership_roles mr ON mr."membershipId" = m.id
		LEFT JOIN roles r ON r.id = mr."customRoleId"
		WHERE m."scopeOrgId" = ANY(@ids) AND m.scope = 'organization' AND u."isGhost" = false
		ORDER BY m."scopeOrgId", u.id, m."createdAt"`, pgx.NamedArgs{"ids": ids})
	if err != nil {
		return page, queryFailed("organizations.ListForInstanceAdmin members", err)
	}
	var orgID uuid.UUID
	var member models.InstanceAdminOrgMember
	_, err = pgx.ForEachRow(rows, []any{&orgID, &member.UserID, &member.Email, &member.Username, &member.FirstName, &member.LastName,
		&member.MembershipID, &member.Status, &member.Role, &member.RoleID}, func() error {
		byID[orgID].Members = append(byID[orgID].Members, member)
		return nil
	})
	if err != nil {
		return page, queryFailed("organizations.ListForInstanceAdmin members", err)
	}

	rows, err = db.Query(ctx, `SELECT "orgId", id, name, slug, "createdAt" FROM projects WHERE "orgId" = ANY(@ids) ORDER BY "createdAt"`,
		pgx.NamedArgs{"ids": ids})
	if err != nil {
		return page, queryFailed("organizations.ListForInstanceAdmin projects", err)
	}
	var project models.InstanceAdminOrgProject
	_, err = pgx.ForEachRow(rows, []any{&orgID, &project.ID, &project.Name, &project.Slug, &project.CreatedAt}, func() error {
		byID[orgID].Projects = append(byID[orgID].Projects, project)
		return nil
	})
	if err != nil {
		return page, queryFailed("organizations.ListForInstanceAdmin projects", err)
	}
	return page, nil
}

func sprintfFilter(pageClause string) string {
	return fmt.Sprintf(listedByInstanceAdmin, pageClause)
}

type instanceAdminOrgRecord struct {
	CreatedByUserID                   *uuid.UUID `db:"createdByUserId"`
	OrgWideSecretValueTrackingEnabled bool       `db:"orgWideSecretValueTrackingEnabled"`
	KmsEncryptedDataKey               []byte     `db:"kmsEncryptedDataKey"`
	GoogleSsoAuthLastUsed             *time.Time `db:"googleSsoAuthLastUsed"`
	DefaultCertManagerProjectID       *string    `db:"defaultCertManagerProjectId"`
	AIConnectionID                    *string    `db:"aiConnectionId"`
	AIModel                           *string    `db:"aiModel"`
}

type instanceAdminOrgRow struct {
	viewRow
	instanceAdminOrgRecord
}
