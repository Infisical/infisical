//go:build integration

package store_test

import (
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/orgmembers/models"
	"github.com/infisical/api/internal/domain/platform/orgmembers/store"
	orgmemberstest "github.com/infisical/api/internal/domain/platform/orgmembers/testing"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type pgSeeder struct{ db pg.DB }

func (s pgSeeder) NewOrg(t *testing.T) uuid.UUID { return uuid.MustParse(pgtest.NewOrg(t, s.db)) }

func (s pgSeeder) membership(t *testing.T, scope string, orgID uuid.UUID, projectID *string, userID uuid.UUID, role string) uuid.UUID {
	t.Helper()
	var id uuid.UUID
	require.NoError(t, s.db.Primary().QueryRow(t.Context(), `INSERT INTO memberships (scope, "scopeOrgId", "scopeProjectId", "actorUserId", status)
		VALUES ($1, $2, $3, $4, 'accepted') RETURNING id`, scope, orgID, projectID, userID).Scan(&id))
	_, err := s.db.Primary().Exec(t.Context(), `INSERT INTO membership_roles ("membershipId", role) VALUES ($1, $2)`, id, role)
	require.NoError(t, err)
	return id
}

func (s pgSeeder) AddMember(t *testing.T, orgID uuid.UUID, firstName, role string) models.Member {
	t.Helper()
	var userID uuid.UUID
	username := fmt.Sprintf("%s-%d@example.com", firstName, time.Now().UnixNano())
	require.NoError(t, s.db.Primary().QueryRow(t.Context(), `INSERT INTO users (username, email, "firstName") VALUES ($1, $1, $2) RETURNING id`,
		username, firstName).Scan(&userID))
	id := s.membership(t, "organization", orgID, nil, userID, role)
	return models.Member{ID: id, OrgID: orgID, Role: role, User: models.User{ID: userID, Username: username}}
}

func (s pgSeeder) AddProject(t *testing.T, orgID, userID uuid.UUID, name, projectType, role string) models.Project {
	t.Helper()
	var projectID string
	require.NoError(t, s.db.Primary().QueryRow(t.Context(), `INSERT INTO projects (name, slug, "orgId", type) VALUES ($1, $2, $3, $4) RETURNING id`,
		name, fmt.Sprintf("%s-%d", name, time.Now().UnixNano()), orgID, projectType).Scan(&projectID))
	_, err := s.db.Primary().Exec(t.Context(), `INSERT INTO project_environments (name, slug, position, "projectId") VALUES ('Development', 'dev', 1, $1)`, projectID)
	require.NoError(t, err)
	s.membership(t, "project", orgID, &projectID, userID, role)
	return models.Project{ID: projectID, Name: name, OrgID: orgID}
}

func (s pgSeeder) AddGroupMember(t *testing.T, orgID, userID uuid.UUID, groupName, role string) uuid.UUID {
	t.Helper()
	var groupID, membershipID uuid.UUID
	require.NoError(t, s.db.Primary().QueryRow(t.Context(), `INSERT INTO groups ("orgId", name, slug) VALUES ($1, $2, $3) RETURNING id`,
		orgID, groupName, fmt.Sprintf("%s-%d", groupName, time.Now().UnixNano())).Scan(&groupID))
	require.NoError(t, s.db.Primary().QueryRow(t.Context(), `INSERT INTO memberships (scope, "scopeOrgId", "actorGroupId")
		VALUES ('organization', $1, $2) RETURNING id`, orgID, groupID).Scan(&membershipID))
	_, err := s.db.Primary().Exec(t.Context(), `INSERT INTO membership_roles ("membershipId", role) VALUES ($1, $2)`, membershipID, role)
	require.NoError(t, err)
	_, err = s.db.Primary().Exec(t.Context(), `INSERT INTO user_group_membership ("userId", "groupId") VALUES ($1, $2)`, userID, groupID)
	require.NoError(t, err)
	return groupID
}

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	orgmemberstest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), pgSeeder{db})
}
