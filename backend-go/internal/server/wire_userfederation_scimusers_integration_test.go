//go:build integration

package server

import (
	"context"
	"testing"

	"github.com/google/uuid"

	eventsmodels "github.com/infisical/api/internal/domain/platform/events/models"
	scimmodels "github.com/infisical/api/internal/domain/platform/userfederation/scimdirectory/models"
	scimservice "github.com/infisical/api/internal/domain/platform/userfederation/scimdirectory/service"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func countRows(t *testing.T, db pg.DB, query string, args ...any) int {
	t.Helper()
	var n int
	if err := db.Primary().QueryRow(t.Context(), query, args...).Scan(&n); err != nil {
		t.Fatalf("%s: %v", query, err)
	}
	return n
}

func TestScimProvisionerCreatesAnInvitedMember(t *testing.T) {
	db := pgtest.New(t)
	orgID := uuid.MustParse(pgtest.NewOrg(t, db))
	provisioner := scimProvisioner{db: db}
	ctx := t.Context()
	in := scimservice.Provisioning{OrgID: orgID, AliasType: scimmodels.AliasSAML, ExternalID: "ada", Email: "ada@acme.com", Active: true}

	account, err := provisioner.Provision(ctx, in)
	if err != nil {
		t.Fatalf("Provision: %v", err)
	}
	if !account.IsNewUser || !account.IsNewMembership || !account.IsActive || account.Username != "ada@acme.com" {
		t.Fatalf("account = %+v", account)
	}
	var status string
	if err := db.Primary().QueryRow(ctx, `SELECT status FROM memberships WHERE id = $1`, account.MembershipID).Scan(&status); err != nil || status != "invited" {
		t.Fatalf("membership status = %q, %v", status, err)
	}
	aliasID, err := provisioner.FindAliasID(ctx, orgID, scimmodels.AliasSAML, "ada")
	if err != nil || aliasID == nil {
		t.Fatalf("alias = %v, %v", aliasID, err)
	}

	in.ExpectedAliasID = aliasID
	again, err := provisioner.Provision(ctx, in)
	if err != nil {
		t.Fatalf("second Provision: %v", err)
	}
	if again.IsNewUser || again.IsNewMembership || again.MembershipID != account.MembershipID {
		t.Fatalf("second account = %+v", again)
	}
	if n := countRows(t, db, `SELECT count(*) FROM memberships WHERE "actorUserId" = $1`, account.UserID); n != 1 {
		t.Fatalf("memberships = %d", n)
	}
}

func TestScimMemberRemoverCascades(t *testing.T) {
	db := pgtest.New(t)
	ctx := t.Context()
	orgID := uuid.MustParse(pgtest.NewOrg(t, db))
	var subOrg, projectID string
	if err := db.Primary().QueryRow(ctx, `INSERT INTO organizations (name, slug, "rootOrgId", "parentOrgId") VALUES ($1, $1, $2, $2) RETURNING id::text`,
		"sub-"+uuid.NewString()[:8], orgID).Scan(&subOrg); err != nil {
		t.Fatal(err)
	}
	if err := db.Primary().QueryRow(ctx, `INSERT INTO projects (name, slug, "orgId", type) VALUES ($1, $1, $2, 'secret-manager') RETURNING id`,
		"p-"+uuid.NewString()[:8], subOrg).Scan(&projectID); err != nil {
		t.Fatal(err)
	}
	admin, _ := insertScimOrgUser(t, db, orgID, "accepted")
	if _, err := db.Primary().Exec(ctx, `UPDATE membership_roles SET role = 'admin' WHERE "membershipId" = $1`, admin); err != nil {
		t.Fatal(err)
	}
	ada, userID := insertScimOrgUser(t, db, orgID, "accepted")
	for _, q := range []string{
		`INSERT INTO memberships (scope, "actorUserId", "scopeOrgId", status) VALUES ('organization', $1, '` + subOrg + `', 'accepted')`,
		`INSERT INTO memberships (scope, "actorUserId", "scopeOrgId", "scopeProjectId", status) VALUES ('project', $1, '` + subOrg + `', '` + projectID + `', 'accepted')`,
		`INSERT INTO user_aliases ("userId", "aliasType", "externalId", emails, "orgId") VALUES ($1, 'saml', 'ada', '{}', '` + orgID.String() + `')`,
		`INSERT INTO pam_sessions ("projectId", "accountType", "accountName", "userId", "actorName", "actorEmail", "actorIp", "actorUserAgent", status, "expiresAt")
			VALUES ('` + projectID + `', 'postgres', 'db', $1, 'Ada', 'ada@acme.com', '127.0.0.1', 'test', 'active', now() + interval '1 hour')`,
	} {
		if _, err := db.Primary().Exec(ctx, q, userID); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
	var emitted []eventsmodels.Input
	remover := scimMemberRemover{db: db, emit: func(_ context.Context, _ *pgtx.Tx, events []eventsmodels.Input) error {
		emitted = append(emitted, events...)
		return nil
	}}

	member, err := remover.FindOrgUserMember(ctx, orgID, ada)
	if err != nil || member == nil || member.ScimEnabled {
		t.Fatalf("member = %+v, %v", member, err)
	}
	if err := remover.RemoveOrgUserMember(ctx, orgID, ada); err != nil {
		t.Fatalf("RemoveOrgUserMember: %v", err)
	}

	if n := countRows(t, db, `SELECT count(*) FROM memberships WHERE "actorUserId" = $1`, userID); n != 0 {
		t.Fatalf("memberships left = %d", n)
	}
	if n := countRows(t, db, `SELECT count(*) FROM user_aliases WHERE "userId" = $1`, userID); n != 0 {
		t.Fatalf("aliases left = %d", n)
	}
	if n := countRows(t, db, `SELECT count(*) FROM pam_sessions WHERE "userId" = $1 AND status = 'terminated' AND "endedAt" IS NOT NULL`, userID); n != 1 {
		t.Fatalf("terminated sessions = %d", n)
	}
	if len(emitted) != 1 || emitted[0].Type != orgMembershipRemovedEvent {
		t.Fatalf("events = %+v", emitted)
	}

	if err := remover.RemoveOrgUserMember(ctx, orgID, admin); err == nil {
		t.Fatal("removing the last admin was allowed")
	}
	if n := countRows(t, db, `SELECT count(*) FROM memberships WHERE id = $1`, admin); n != 1 {
		t.Fatalf("last admin removed")
	}
}
