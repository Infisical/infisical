//go:build integration

package server

import (
	"context"
	"errors"
	"slices"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/server/api"
)

func TestPamMembershipUsersByIdentifier(t *testing.T) {
	ctx := t.Context()
	db := pgtest.New(t)
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := db.Primary().Exec(ctx, sql, args...); err != nil {
			t.Fatalf("%s: %v", sql, err)
		}
	}
	rootOrg := uuid.MustParse(pgtest.NewOrg(t, db))
	subOrg, otherOrg := uuid.New(), uuid.MustParse(pgtest.NewOrg(t, db))
	exec(`INSERT INTO organizations (id, name, slug, "rootOrgId", "parentOrgId") VALUES ($1, $2, $2, $3, $3)`, subOrg, "sub-"+subOrg.String()[:8], rootOrg)
	newUser := func(ghost bool) (uuid.UUID, string) {
		id := uuid.New()
		username := id.String() + "@test.local"
		exec(`INSERT INTO users (id, email, username, "isGhost") VALUES ($1, $2, $2, $3)`, id, username, ghost)
		return id, username
	}
	alias := func(userID uuid.UUID, aliasType, externalID string, orgID uuid.UUID) {
		exec(`INSERT INTO user_aliases ("userId", "aliasType", "externalId", "orgId") VALUES ($1, $2, $3, $4)`, userID, aliasType, externalID, orgID)
	}
	suffix := uuid.NewString()[:8]
	direct, directName := newUser(false)
	oidc, _ := newUser(false)
	alias(oidc, "oidc", "oidc-"+suffix, subOrg)
	rooted, _ := newUser(false)
	alias(rooted, "saml", "root-"+suffix, rootOrg)
	alias(rooted, "ldap", "root-"+suffix, subOrg)
	dupA, _ := newUser(false)
	dupB, _ := newUser(false)
	alias(dupA, "oidc", "dup-"+suffix, subOrg)
	alias(dupB, "saml", "dup-"+suffix, rootOrg)
	ghost, _ := newUser(true)
	alias(ghost, "oidc", "ghost-"+suffix, subOrg)
	elsewhere, _ := newUser(false)
	alias(elsewhere, "oidc", "other-"+suffix, otherOrg)
	github, _ := newUser(false)
	alias(github, "github", "github-"+suffix, subOrg)

	found, ambiguous, err := pamMembershipDirectory{db}.UsersByIdentifier(ctx, subOrg, []string{
		directName, "oidc-" + suffix, "OIDC-" + suffix, "root-" + suffix, "dup-" + suffix, "ghost-" + suffix, "other-" + suffix, "github-" + suffix, "",
	})
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]uuid.UUID{directName: direct, "oidc-" + suffix: oidc, "root-" + suffix: rooted}
	if len(found) != len(want) {
		t.Fatalf("found %v, want %v", found, want)
	}
	for k, v := range want {
		if found[k] != v {
			t.Fatalf("found[%s] = %s, want %s", k, found[k], v)
		}
	}
	if !slices.Equal(ambiguous, []string{"dup-" + suffix}) {
		t.Fatalf("ambiguous = %v", ambiguous)
	}
}

var errRollback = errors.New("rollback")

func TestPamSessionRevocationsTerminatesOnlySessionsLosingLaunchAccess(t *testing.T) {
	ctx := t.Context()
	db := pgtest.New(t)
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := db.Primary().Exec(ctx, sql, args...); err != nil {
			t.Fatalf("%s: %v", sql, err)
		}
	}
	insert := func(sql string, args ...any) uuid.UUID {
		t.Helper()
		var id uuid.UUID
		if err := db.Primary().QueryRow(ctx, sql+" RETURNING id", args...).Scan(&id); err != nil {
			t.Fatalf("%s: %v", sql, err)
		}
		return id
	}
	orgID := uuid.MustParse(pgtest.NewOrg(t, db))
	var projectID string
	if err := db.Primary().QueryRow(ctx, `INSERT INTO projects (name, slug, "orgId", type) VALUES ($1, $1, $2, 'pam') RETURNING id`,
		"pam-"+uuid.NewString()[:8], orgID).Scan(&projectID); err != nil {
		t.Fatal(err)
	}
	folderID := insert(`INSERT INTO pam_folders ("projectId", name) VALUES ($1, $2)`, projectID, "f-"+uuid.NewString()[:8])
	templateID := insert(`INSERT INTO pam_account_templates ("projectId", name, type) VALUES ($1, $2, 'aws-iam')`, projectID, "t-"+uuid.NewString()[:8])
	accountID := insert(`INSERT INTO pam_accounts ("projectId", "folderId", "templateId", name, "encryptedCredentials", "encryptedConnectionDetails")
		VALUES ($1, $2, $3, $4, '\x00', '\x00')`, projectID, folderID, templateID, "a-"+uuid.NewString()[:8])
	newUser := func() uuid.UUID {
		id := uuid.New()
		exec(`INSERT INTO users (id, email, username) VALUES ($1, $2, $2)`, id, id.String()+"@test.local")
		return id
	}
	admin, keeper, loser := newUser(), newUser(), newUser()
	identity := uuid.New()
	exec(`INSERT INTO identities (id, name, "orgId") VALUES ($1, $2, $3)`, identity, "id-"+identity.String()[:8], orgID)
	membership := insert(`INSERT INTO memberships (scope, "scopeOrgId", "scopeProjectId", "scopeResourceType", "scopeResourceId", "actorUserId", "isActive")
		VALUES ('resource', $1, $2, 'pam-folder', $3, $4, true)`, orgID, projectID, folderID.String(), keeper)
	exec(`INSERT INTO membership_roles ("membershipId", role) VALUES ($1, 'connector')`, membership)

	session := func(userID, identityID *uuid.UUID, status string) uuid.UUID {
		return insert(`INSERT INTO pam_sessions ("projectId", "accountId", "accountType", "accountName", "userId", "identityId",
			"actorName", "actorEmail", "actorIp", "actorUserAgent", status, "expiresAt")
			VALUES ($1, $2, 'aws-iam', 'acc', $3, $4, 'n', 'e', 'ip', 'ua', $5, now() + interval '1 hour')`, projectID, accountID, userID, identityID, status)
	}
	kept := session(&keeper, nil, "active")
	lost := session(&loser, nil, "active")
	lostIdentity := session(nil, &identity, "starting")
	ended := session(&loser, nil, "ended")

	status := func(conn pgtx.Conn, id uuid.UUID) string {
		t.Helper()
		var s string
		if err := conn.Writer().QueryRow(ctx, `SELECT status FROM pam_sessions WHERE id = $1`, id).Scan(&s); err != nil {
			t.Fatal(err)
		}
		return s
	}
	revocations := newPamSessionRevocations(&Wiring{Infra: &api.Infra{DB: db}})
	runner := pgtx.NewRunner(db, func(c pgtx.Conn) pgtx.Conn { return c })
	err := runner.Run(ctx, func(ctx context.Context, conn pgtx.Conn, tx *pgtx.Tx) error {
		if err := revocations.CloseLosingAccess(ctx, tx, projectID, admin, []uuid.UUID{keeper, loser}, []uuid.UUID{identity}); err != nil {
			return err
		}
		for id, want := range map[uuid.UUID]string{kept: "active", lost: "terminated", lostIdentity: "terminated", ended: "ended"} {
			if got := status(conn, id); got != want {
				t.Errorf("session %s status = %s, want %s", id, got, want)
			}
		}
		return errRollback
	})
	if !errors.Is(err, errRollback) {
		t.Fatal(err)
	}
	if got := status(pgtx.PoolConn(db), lost); got != "active" {
		t.Fatalf("rolled back termination left status %s", got)
	}
}
