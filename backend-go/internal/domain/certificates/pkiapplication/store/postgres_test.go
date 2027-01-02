//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkiapplication/models"
	"github.com/infisical/api/internal/domain/certificates/pkiapplication/store"
	pkiapplicationtest "github.com/infisical/api/internal/domain/certificates/pkiapplication/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	insert := func(t *testing.T, query string, args ...any) string {
		t.Helper()
		var id string
		if err := db.Primary().QueryRow(t.Context(), query, args...).Scan(&id); err != nil {
			t.Fatalf("%s: %v", query, err)
		}
		return id
	}
	pkiapplicationtest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), pkiapplicationtest.Fixtures{
		NewProject: func(t *testing.T) (string, uuid.UUID) {
			org := pgtest.NewOrg(t, db)
			slug := "cm-" + uuid.NewString()
			project := insert(t, `INSERT INTO projects (name, slug, "orgId", type) VALUES ($1, $1, $2, 'certificate-manager') RETURNING id`, slug, org)
			return project, uuid.MustParse(org)
		},
		NewProfile: func(t *testing.T, project, slug string) uuid.UUID {
			policy := insert(t, `INSERT INTO pki_certificate_policies ("projectId", name) VALUES ($1, $2) RETURNING id::text`, project, "policy-"+uuid.NewString())
			return uuid.MustParse(insert(t, `INSERT INTO pki_certificate_profiles ("projectId", "certificatePolicyId", slug, "enrollmentType")
				VALUES ($1, $2, $3, 'api') RETURNING id::text`, project, policy, slug))
		},
		NewUser: func(t *testing.T) uuid.UUID {
			return uuid.MustParse(insert(t, `INSERT INTO users (username) VALUES ($1) RETURNING id::text`, "user-"+uuid.NewString()))
		},
		NewGroup: func(t *testing.T, org uuid.UUID) uuid.UUID {
			slug := "group-" + uuid.NewString()
			return uuid.MustParse(insert(t, `INSERT INTO groups ("orgId", name, slug) VALUES ($1, $2, $2) RETURNING id::text`, org, slug))
		},
		AddOrgMember: func(t *testing.T, org uuid.UUID, kind models.MemberKind, id uuid.UUID, active bool) {
			insert(t, `INSERT INTO memberships (scope, "scopeOrgId", "actorUserId", "actorIdentityId", "actorGroupId", "isActive")
				VALUES ('organization', $1, $2, $3, $4, $5) RETURNING id::text`, org, actorIf(kind, models.MemberUser, id), actorIf(kind, models.MemberIdentity, id), actorIf(kind, models.MemberGroup, id), active)
		},
		AddProjectMember: func(t *testing.T, org uuid.UUID, project string, kind models.MemberKind, id uuid.UUID) {
			insert(t, `INSERT INTO memberships (scope, "scopeOrgId", "scopeProjectId", "actorUserId", "actorIdentityId", "actorGroupId")
				VALUES ('project', $1, $2, $3, $4, $5) RETURNING id::text`, org, project, actorIf(kind, models.MemberUser, id), actorIf(kind, models.MemberIdentity, id), actorIf(kind, models.MemberGroup, id))
		},
		AddGroupMember: func(t *testing.T, group uuid.UUID, kind models.MemberKind, id uuid.UUID) {
			table, column := "user_group_membership", `"userId"`
			if kind == models.MemberIdentity {
				table, column = "identity_group_membership", `"identityId"`
			}
			insert(t, `INSERT INTO `+table+` ("groupId", `+column+`) VALUES ($1, $2) RETURNING id::text`, group, id)
		}, SetProfileCA: func(t *testing.T, project string, profile uuid.UUID, caType models.CAType) {
			ca := insert(t, `INSERT INTO certificate_authorities ("projectId", status, name) VALUES ($1, 'active', $2) RETURNING id::text`, project, "ca-"+uuid.NewString())
			if caType != "internal" {
				insert(t, `INSERT INTO external_certificate_authorities (type, "caId") VALUES ($1, $2) RETURNING id::text`, string(caType), ca)
			}
			insert(t, `UPDATE pki_certificate_profiles SET "caId" = $1 WHERE id = $2 RETURNING id::text`, ca, profile)
		},
	})
}

func actorIf(kind, want models.MemberKind, id uuid.UUID) *uuid.UUID {
	if kind != want {
		return nil
	}
	return &id
}
