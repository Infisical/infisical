//go:build integration

package server

import (
	"testing"

	"github.com/google/uuid"

	scimmodels "github.com/infisical/api/internal/domain/platform/userfederation/scimdirectory/models"
	scimservice "github.com/infisical/api/internal/domain/platform/userfederation/scimdirectory/service"
	"github.com/infisical/api/internal/platform/pg/pgtest"
)

func TestScimUserWriter(t *testing.T) {
	db := pgtest.New(t)
	ctx := t.Context()
	orgID := uuid.MustParse(pgtest.NewOrg(t, db))
	membership, userID := insertScimOrgUser(t, db, orgID, "accepted")
	if _, err := db.Primary().Exec(ctx, `UPDATE membership_roles SET role = 'admin' WHERE "membershipId" = $1`, membership); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Primary().Exec(ctx, `INSERT INTO user_aliases ("userId", "aliasType", "externalId", "orgId", "isEmailVerified") VALUES ($1, 'saml', 'ada', $2, true)`, userID, orgID); err != nil {
		t.Fatal(err)
	}
	writer := scimUserWriter{db: db}

	user, err := writer.FindProvisionedUser(ctx, orgID, membership, scimmodels.AliasSAML)
	if err != nil || user == nil || len(user.Aliases) != 1 || user.Aliases[0].ExternalID != "ada" {
		t.Fatalf("FindProvisionedUser = %+v, %v", user, err)
	}
	if none, err := writer.FindProvisionedUser(ctx, orgID, membership, scimmodels.AliasOIDC); err != nil || len(none.Aliases) != 0 {
		t.Fatalf("oidc aliases = %+v, %v", none, err)
	}

	err = writer.ChangeUser(ctx, scimservice.UserChange{OrgID: orgID, MembershipID: membership, UserID: userID, Deactivating: true, Aliases: user.Aliases})
	if err == nil || err.Error() != "This action would leave the organization with no admin. Promote another user to admin first." {
		t.Fatalf("deactivating the last admin: %v", err)
	}
	var active bool
	if err := db.Primary().QueryRow(ctx, `SELECT "isActive" FROM memberships WHERE id = $1`, membership).Scan(&active); err != nil || !active {
		t.Fatalf("refused deactivation changed the membership: %v, %v", active, err)
	}

	first, externalID, newEmail := "Ada", "ada.l", "ada.l-"+uuid.NewString()+"@acme.com"
	err = writer.ChangeUser(ctx, scimservice.UserChange{OrgID: orgID, MembershipID: membership, UserID: userID, Active: true,
		FirstName: &first, NewEmail: newEmail, ExternalID: &externalID, Aliases: user.Aliases})
	if err != nil {
		t.Fatalf("ChangeUser: %v", err)
	}
	changed, err := writer.FindProvisionedUser(ctx, orgID, membership, scimmodels.AliasSAML)
	if err != nil || *changed.FirstName != "Ada" || changed.Username != newEmail || changed.Aliases[0].ExternalID != "ada.l" ||
		len(changed.Aliases[0].Emails) != 1 || changed.Aliases[0].Emails[0] != newEmail {
		t.Fatalf("changed = %+v, %v", changed, err)
	}
	if owner, err := writer.FindUserIDByUsername(ctx, newEmail); err != nil || owner == nil || *owner != userID {
		t.Fatalf("FindUserIDByUsername = %v, %v", owner, err)
	}
	if verified, err := writer.HasVerifiedEmailDomain(ctx, orgID, "acme.com"); err != nil || verified {
		t.Fatalf("HasVerifiedEmailDomain = %v, %v", verified, err)
	}
}
