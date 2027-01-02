//go:build integration

package server

import (
	"errors"
	"sort"
	"testing"

	"github.com/google/uuid"

	scimmodels "github.com/infisical/api/internal/domain/platform/userfederation/scimdirectory/models"
	scimservice "github.com/infisical/api/internal/domain/platform/userfederation/scimdirectory/service"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
)

func insertScimOrgUser(t *testing.T, db pg.DB, orgID uuid.UUID, status string) (membershipID, userID uuid.UUID) {
	t.Helper()
	err := db.Primary().QueryRow(t.Context(), `INSERT INTO users (username, email, "isAccepted") VALUES ($1, $1, true) RETURNING id`,
		uuid.NewString()+"@example.com").Scan(&userID)
	if err != nil {
		t.Fatalf("insert user: %v", err)
	}
	err = db.Primary().QueryRow(t.Context(), `INSERT INTO memberships (scope, "actorUserId", "scopeOrgId", status) VALUES ('organization', $1, $2, $3) RETURNING id`,
		userID, orgID, status).Scan(&membershipID)
	if err != nil {
		t.Fatalf("insert membership: %v", err)
	}
	if _, err := db.Primary().Exec(t.Context(), `INSERT INTO membership_roles (role, "membershipId") VALUES ('member', $1)`, membershipID); err != nil {
		t.Fatalf("insert role: %v", err)
	}
	return membershipID, userID
}

func scimMemberIDs(members []scimmodels.GroupMember) []string {
	ids := make([]string, len(members))
	for i, m := range members {
		ids[i] = m.MembershipID.String()
	}
	sort.Strings(ids)
	return ids
}

func TestScimGroupWriter(t *testing.T) {
	db := pgtest.New(t)
	orgID := uuid.MustParse(pgtest.NewOrg(t, db))
	otherOrg := uuid.MustParse(pgtest.NewOrg(t, db))
	alice, _ := insertScimOrgUser(t, db, orgID, "accepted")
	bob, _ := insertScimOrgUser(t, db, orgID, "invited")
	stranger, _ := insertScimOrgUser(t, db, otherOrg, "accepted")
	writer := scimGroupWriter{db: db}
	ctx := t.Context()

	if _, err := db.Primary().Exec(ctx, `INSERT INTO external_group_org_role_mappings ("groupName", role, "orgId") VALUES ('Platform', 'admin', $1)`, orgID); err != nil {
		t.Fatal(err)
	}

	created, err := writer.CreateGroup(ctx, orgID, orgID, scimservice.GroupState{Name: "Eng", MembershipIDs: []string{alice.String(), stranger.String(), "junk"}})
	if err != nil {
		t.Fatalf("CreateGroup: %v", err)
	}
	if got := scimMemberIDs(created.Members); len(got) != 1 || got[0] != alice.String() {
		t.Fatalf("created members = %v", got)
	}
	var groupRole string
	if err := db.Primary().QueryRow(ctx, `SELECT r.role FROM memberships m JOIN membership_roles r ON r."membershipId" = m.id WHERE m."actorGroupId" = $1`, created.Group.ID).Scan(&groupRole); err != nil || groupRole != "no-access" {
		t.Fatalf("group org role = %q, %v", groupRole, err)
	}
	if _, err := writer.CreateGroup(ctx, orgID, orgID, scimservice.GroupState{Name: "Eng"}); !errors.Is(err, scimservice.ErrGroupNameTaken) {
		t.Fatalf("duplicate create: %v", err)
	}

	replaced, err := writer.UpdateGroup(ctx, orgID, orgID, created.Group.ID, func(_ scimmodels.Group, current []scimmodels.GroupMember) (scimservice.GroupState, error) {
		if got := scimMemberIDs(current); len(got) != 1 || got[0] != alice.String() {
			t.Fatalf("current members = %v", got)
		}
		return scimservice.GroupState{Name: "Platform", MembershipIDs: []string{bob.String()}}, nil
	})
	if err != nil {
		t.Fatalf("UpdateGroup: %v", err)
	}
	if replaced.Group.Name != "Platform" || scimMemberIDs(replaced.Members)[0] != bob.String() || len(replaced.Members) != 1 {
		t.Fatalf("replaced = %+v", replaced)
	}
	var bobRole string
	if err := db.Primary().QueryRow(ctx, `SELECT role FROM membership_roles WHERE "membershipId" = $1`, bob).Scan(&bobRole); err != nil || bobRole != "admin" {
		t.Fatalf("invited member role = %q, %v", bobRole, err)
	}

	refused := errors.New("refused")
	if _, err := writer.UpdateGroup(ctx, orgID, orgID, created.Group.ID, func(scimmodels.Group, []scimmodels.GroupMember) (scimservice.GroupState, error) {
		return scimservice.GroupState{}, refused
	}); !errors.Is(err, refused) {
		t.Fatalf("refused update: %v", err)
	}
	missing, err := writer.UpdateGroup(ctx, otherOrg, otherOrg, created.Group.ID, func(scimmodels.Group, []scimmodels.GroupMember) (scimservice.GroupState, error) {
		t.Fatal("decide called for another org's group")
		return scimservice.GroupState{}, nil
	})
	if err != nil || missing != nil {
		t.Fatalf("other org update = %+v, %v", missing, err)
	}

	if deleted, err := writer.DeleteGroup(ctx, otherOrg, created.Group.ID); err != nil || deleted != nil {
		t.Fatalf("other org delete = %+v, %v", deleted, err)
	}
	deleted, err := writer.DeleteGroup(ctx, orgID, created.Group.ID)
	if err != nil || deleted == nil || deleted.Name != "Platform" {
		t.Fatalf("DeleteGroup = %+v, %v", deleted, err)
	}
	var left int
	if err := db.Primary().QueryRow(ctx, `SELECT count(*) FROM user_group_membership WHERE "groupId" = $1`, created.Group.ID).Scan(&left); err != nil || left != 0 {
		t.Fatalf("member rows left = %d, %v", left, err)
	}
}
