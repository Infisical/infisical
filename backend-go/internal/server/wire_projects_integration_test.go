//go:build integration

package server

import (
	"slices"
	"testing"

	"github.com/google/uuid"

	pmservice "github.com/infisical/api/internal/domain/platform/projectmanagement/service"
	projectmodels "github.com/infisical/api/internal/domain/platform/projects/models"
	"github.com/infisical/api/internal/platform/pg/pgtest"
)

func TestProjectMemberships(t *testing.T) {
	ctx := t.Context()
	db := pgtest.New(t)
	memberships := projectMemberships{db}
	insert := func(sql string, args ...any) uuid.UUID {
		t.Helper()
		var id uuid.UUID
		if err := db.Primary().QueryRow(ctx, sql+" RETURNING id", args...).Scan(&id); err != nil {
			t.Fatalf("%s: %v", sql, err)
		}
		return id
	}
	newOrg := func(slug string, rootOrgID *uuid.UUID) uuid.UUID {
		return insert(`INSERT INTO organizations (name, slug, "rootOrgId", "parentOrgId") VALUES ($1, $1, $2, $2)`, slug+"-"+uuid.NewString(), rootOrgID)
	}
	orgRow := func(orgID uuid.UUID, userID, groupID *uuid.UUID, status *string, isActive bool) {
		insert(`INSERT INTO memberships (scope, "scopeOrgId", "actorUserId", "actorGroupId", status, "isActive") VALUES ('organization', $1, $2, $3, $4, $5)`,
			orgID, userID, groupID, status, isActive)
	}
	newProject := func(orgID uuid.UUID, name string) string {
		t.Helper()
		var id string
		err := db.Primary().QueryRow(ctx,
			`INSERT INTO projects (name, slug, "orgId", type) VALUES ($1, $2, $3, 'secret-manager') RETURNING id`,
			name, name+"-"+uuid.NewString()[:8], orgID).Scan(&id)
		if err != nil {
			t.Fatal(err)
		}
		return id
	}
	accepted, invited := "accepted", "invited"

	user := insert(`INSERT INTO users (username) VALUES ($1)`, "user-"+uuid.NewString())
	root := newOrg("root", nil)
	group := insert(`INSERT INTO groups ("orgId", name, slug) VALUES ($1, 'g', $2)`, root, "g-"+uuid.NewString())
	insert(`INSERT INTO user_group_membership ("userId", "groupId") VALUES ($1, $2)`, user, group)
	orgRow(root, &user, nil, &accepted, true)

	ownActive, viaGroup, ownInactive, ownInvited, noAccess :=
		newOrg("own", &root), newOrg("group", &root), newOrg("inactive", &root), newOrg("invited", &root), newOrg("none", &root)
	orgRow(ownActive, &user, nil, nil, true)
	orgRow(viaGroup, nil, &group, &accepted, true)
	// The user's own deactivated row wins over the group's active one.
	orgRow(ownInactive, &user, nil, &accepted, false)
	orgRow(ownInactive, nil, &group, &accepted, true)
	orgRow(ownInvited, &user, nil, &invited, true)

	t.Run("active sub-organizations", func(t *testing.T) {
		got, err := memberships.ActiveSubOrgIDs(ctx, user, root)
		if err != nil {
			t.Fatal(err)
		}
		want := []uuid.UUID{ownActive, viaGroup}
		slices.SortFunc(want, func(a, b uuid.UUID) int { return slices.Compare(a[:], b[:]) })
		slices.SortFunc(got, func(a, b uuid.UUID) int { return slices.Compare(a[:], b[:]) })
		if !slices.Equal(got, want) {
			t.Fatalf("got %v, want %v (not %v %v %v)", got, want, ownInactive, ownInvited, noAccess)
		}
		if got, err := memberships.ActiveSubOrgIDs(ctx, user, ownActive); err != nil || len(got) != 0 {
			t.Fatalf("a sub-organization has none: %v %v", got, err)
		}
		stranger := insert(`INSERT INTO users (username) VALUES ($1)`, "user-"+uuid.NewString())
		if got, err := memberships.ActiveSubOrgIDs(ctx, stranger, root); err != nil || len(got) != 0 {
			t.Fatalf("a user outside the root has none: %v %v", got, err)
		}
	})

	t.Run("reachable projects are paged by name with the total", func(t *testing.T) {
		direct, throughGroup, inSubOrg := newProject(root, "bravo"), newProject(root, "Alpha"), newProject(viaGroup, "charlie")
		newProject(root, "unjoined")
		deleted := newProject(root, "deleted")
		if _, err := db.Primary().Exec(ctx, `UPDATE projects SET "deleteAfter" = now() WHERE id = $1`, deleted); err != nil {
			t.Fatal(err)
		}
		projectRow := `INSERT INTO memberships (scope, "scopeOrgId", "scopeProjectId", "actorUserId", "actorGroupId") VALUES ('project', $1, $2, $3, $4)`
		insert(projectRow, root, direct, &user, nil)
		insert(projectRow, root, deleted, &user, nil)
		insert(projectRow, root, throughGroup, nil, &group)
		insert(projectRow, viaGroup, inSubOrg, &user, nil)
		member := projectmodels.Member{IsUser: true, ID: user}

		ids, total, err := memberships.PageReachableProjects(ctx, pmservice.ReachablePage{Member: member, OrgIDs: []uuid.UUID{root}})
		if err != nil || total != 2 || !slices.Equal(ids, []string{throughGroup, direct}) {
			t.Fatalf("root org: %v %d %v", ids, total, err)
		}
		one := 1
		ids, total, err = memberships.PageReachableProjects(ctx, pmservice.ReachablePage{
			Member: member, OrgIDs: []uuid.UUID{root, viaGroup}, Limit: &one, Offset: 2,
		})
		if err != nil || total != 3 || !slices.Equal(ids, []string{inSubOrg}) {
			t.Fatalf("third of three: %v %d %v", ids, total, err)
		}
		ids, total, err = memberships.PageReachableProjects(ctx, pmservice.ReachablePage{Member: member, OrgIDs: []uuid.UUID{root}, Offset: 9})
		if err != nil || total != 2 || len(ids) != 0 {
			t.Fatalf("past the end keeps the total: %v %d %v", ids, total, err)
		}
	})
}
