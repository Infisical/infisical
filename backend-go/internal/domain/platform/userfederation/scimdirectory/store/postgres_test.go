//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/scimdirectory/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/scimdirectory/store"
	scimdirectorytest "github.com/infisical/api/internal/domain/platform/userfederation/scimdirectory/testing"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func insert(t *testing.T, db pg.DB, sql string, args ...any) uuid.UUID {
	t.Helper()
	var id uuid.UUID
	if err := db.Primary().QueryRow(t.Context(), sql+" RETURNING id", args...).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

// newMember adds a user to the org and returns the user and membership ids.
func newMember(t *testing.T, db pg.DB, orgID uuid.UUID, email, firstName string) (userID, membershipID uuid.UUID) {
	t.Helper()
	userID = insert(t, db, `INSERT INTO users (username, email, "firstName", "lastName") VALUES ($1, $1, $2, 'Tester')`, email, firstName)
	membershipID = insert(t, db, `INSERT INTO memberships (scope, "scopeOrgId", "actorUserId") VALUES ('organization', $1, $2)`, orgID, userID)
	return userID, membershipID
}

func seed(t *testing.T, db pg.DB) (scimdirectorytest.Fixtures, string) {
	t.Helper()
	f := scimdirectorytest.Fixtures{
		Org: uuid.MustParse(pgtest.NewOrg(t, db)), OtherOrg: uuid.MustParse(pgtest.NewOrg(t, db)),
		AliasedExternalID: "idp-" + uuid.NewString(),
	}
	plainEmail := uuid.NewString() + "@example.com"
	var aliasedUser, plainUser uuid.UUID
	aliasedUser, f.Aliased = newMember(t, db, f.Org, uuid.NewString()+"@example.com", "Ada")
	plainUser, f.Plain = newMember(t, db, f.Org, plainEmail, "Bob")
	insert(t, db, `INSERT INTO user_aliases ("userId", "aliasType", "externalId", "orgId") VALUES ($1, 'saml', $2, $3)`, aliasedUser, f.AliasedExternalID, f.Org)
	// An OIDC alias must not show through when the org's method is SAML.
	insert(t, db, `INSERT INTO user_aliases ("userId", "aliasType", "externalId", "orgId") VALUES ($1, 'oidc', 'oidc-bob', $2)`, plainUser, f.Org)

	f.Engineers = insert(t, db, `INSERT INTO groups ("orgId", name, slug) VALUES ($1, 'Engineers', $2)`, f.Org, "engineers-"+uuid.NewString())
	f.Empty = insert(t, db, `INSERT INTO groups ("orgId", name, slug) VALUES ($1, 'Empty', $2)`, f.Org, "empty-"+uuid.NewString())
	for _, groupID := range []uuid.UUID{f.Engineers, f.Empty} {
		insert(t, db, `INSERT INTO memberships (scope, "scopeOrgId", "actorGroupId") VALUES ('organization', $1, $2)`, f.Org, groupID)
	}
	for _, userID := range []uuid.UUID{aliasedUser, plainUser} {
		insert(t, db, `INSERT INTO user_group_membership ("userId", "groupId") VALUES ($1, $2)`, userID, f.Engineers)
	}
	return f, plainEmail
}

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	f, _ := seed(t, db)
	scimdirectorytest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), f)
}

func TestPostgresStore_Filters(t *testing.T) {
	db := pgtest.New(t)
	f, plainEmail := seed(t, db)
	s := store.NewPostgres(pgtx.PoolConn(db))

	cases := []struct {
		filter string
		want   []uuid.UUID
	}{
		{`userName eq "` + f.AliasedExternalID + `"`, []uuid.UUID{f.Aliased}},
		{`userName ne "` + f.AliasedExternalID + `"`, []uuid.UUID{f.Plain}},
		{`userName eq "oidc-bob"`, nil},
		{`userName eq "` + plainEmail + `"`, nil},
		{`name.givenName eq "Ada"`, []uuid.UUID{f.Aliased}},
		{`name.givenName sw "B" and name.familyName eq "Tester"`, []uuid.UUID{f.Plain}},
		{`email.value eq "` + plainEmail + `"`, []uuid.UUID{f.Plain}},
		{`email[value eq "` + plainEmail + `"]`, []uuid.UUID{f.Plain}},
		{`active eq true`, []uuid.UUID{f.Aliased, f.Plain}},
		{`id eq "` + f.Plain.String() + `"`, []uuid.UUID{f.Plain}},
	}
	for _, tc := range cases {
		query := store.MemberQuery{OrgID: f.Org, AliasType: models.AliasSAML, Filter: tc.filter}
		found, err := s.ListMembers(t.Context(), query, store.Page{})
		if err != nil {
			t.Fatalf("%s: %v", tc.filter, err)
		}
		got := map[uuid.UUID]bool{}
		for _, member := range found {
			got[member.MembershipID] = true
		}
		if len(got) != len(tc.want) {
			t.Fatalf("%s matched %v, want %v", tc.filter, got, tc.want)
		}
		for _, id := range tc.want {
			if !got[id] {
				t.Fatalf("%s matched %v, want %v", tc.filter, got, tc.want)
			}
		}
		if count, err := s.CountMembers(t.Context(), query); err != nil || count != len(tc.want) {
			t.Fatalf("%s counted %d, %v; want %d", tc.filter, count, err, len(tc.want))
		}
	}
}
