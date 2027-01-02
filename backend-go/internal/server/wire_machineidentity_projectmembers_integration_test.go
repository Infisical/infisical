//go:build integration

package server

import (
	"context"
	"testing"
	"time"

	accesscontrol "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	miservice "github.com/infisical/api/internal/domain/platform/machineidentity/service"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestProjectIdentityMembers_AddAndKeepAdmin(t *testing.T) {
	db := pgtest.New(t)
	projectID := pgtest.NewProject(t, db)
	var orgID string
	if err := db.Primary().QueryRow(t.Context(), `SELECT "orgId"::text FROM projects WHERE id = $1`, projectID).Scan(&orgID); err != nil {
		t.Fatalf("project org: %v", err)
	}
	members := newProjectIdentityMembers(db, projectIdentityAccess{})
	newIdentity := func(name string) string {
		var id string
		if err := db.Primary().QueryRow(t.Context(), `INSERT INTO identities (name, "orgId") VALUES ($1, $2) RETURNING id::text`, name, orgID).Scan(&id); err != nil {
			t.Fatalf("insert identity: %v", err)
		}
		return id
	}
	inTx := func(work func(ctx context.Context, tx *pgtx.Tx) error) error {
		return members.tx.Run(t.Context(), func(ctx context.Context, _ pgtx.Conn, tx *pgtx.Tx) error { return work(ctx, tx) })
	}

	if projectType, err := members.ProjectType(t.Context(), projectID); err != nil || projectType != "secret-manager" {
		t.Fatalf("ProjectType = %q, %v", projectType, err)
	}
	start := time.Now().Add(-time.Minute)
	admin := newIdentity("admin")
	err := inTx(func(ctx context.Context, tx *pgtx.Tx) error {
		return members.AddProjectMemberIn(ctx, tx, orgID, projectID, admin, []miservice.ProjectRoleGrant{
			{Role: "admin"},
			{Role: "viewer", Temporary: &accesscontrol.Window{Range: "1h", StartsAt: start, EndsAt: start.Add(time.Hour)}},
		})
	})
	if err != nil {
		t.Fatalf("AddProjectMemberIn: %v", err)
	}
	var roles, temporary int
	if err := db.Primary().QueryRow(t.Context(), `
		SELECT count(*), count(*) FILTER (WHERE mr."isTemporary" AND mr."temporaryMode" = 'relative')
		FROM memberships m JOIN membership_roles mr ON mr."membershipId" = m.id
		WHERE m."actorIdentityId" = $1 AND m.scope = 'project' AND m."scopeProjectId" = $2`, admin, projectID).Scan(&roles, &temporary); err != nil {
		t.Fatalf("count roles: %v", err)
	}
	if roles != 2 || temporary != 1 {
		t.Errorf("roles = %d, temporary = %d", roles, temporary)
	}

	keep := func(identityID string) error {
		return inTx(func(ctx context.Context, tx *pgtx.Tx) error {
			return members.AssertKeepsAdminIn(ctx, tx, projectID, identityID, "This project must keep at least one admin")
		})
	}
	if err := keep(admin); err == nil {
		t.Error("removing the last admin was allowed")
	}
	if err := keep(newIdentity("bystander")); err != nil {
		t.Errorf("removing a non-admin: %v", err)
	}
	other := newIdentity("other-admin")
	if err := inTx(func(ctx context.Context, tx *pgtx.Tx) error {
		return members.AddProjectMemberIn(ctx, tx, orgID, projectID, other, []miservice.ProjectRoleGrant{{Role: "admin"}})
	}); err != nil {
		t.Fatalf("AddProjectMemberIn: %v", err)
	}
	if err := keep(admin); err != nil {
		t.Errorf("removing one of two admins: %v", err)
	}

	ids, err := members.ResolveCustomRoles(t.Context(), projectID, []string{"missing"})
	if err != nil || len(ids) != 0 {
		t.Errorf("ResolveCustomRoles = %v, %v", ids, err)
	}
}
