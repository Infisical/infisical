//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkiresourceaccess/models"
	"github.com/infisical/api/internal/domain/certificates/pkiresourceaccess/store"
	pkiresourceaccesstest "github.com/infisical/api/internal/domain/certificates/pkiresourceaccess/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func actorIf(kind, want models.MemberKind, id uuid.UUID) *uuid.UUID {
	if kind == want {
		return &id
	}
	return nil
}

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
	addMembership := func(t *testing.T, scope, org, project, resourceType, resourceID any, kind models.MemberKind, id uuid.UUID, active bool, role models.RoleAssignment) uuid.UUID {
		membership := insert(t, `INSERT INTO memberships (scope, "scopeOrgId", "scopeProjectId", "scopeResourceType", "scopeResourceId", "actorUserId", "actorIdentityId", "actorGroupId", "isActive")
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id::text`, scope, org, project, resourceType, resourceID,
			actorIf(kind, models.MemberUser, id), actorIf(kind, models.MemberIdentity, id), actorIf(kind, models.MemberGroup, id), active)
		if role.Role != "" {
			insert(t, `INSERT INTO membership_roles ("membershipId", role, "customRoleId", "isTemporary", "temporaryAccessStartTime", "temporaryAccessEndTime")
				VALUES ($1, $2, $3, $4, $5, $6) RETURNING id::text`, membership, role.Role, role.CustomRoleID, role.IsTemporary, role.Start, role.End)
		}
		return uuid.MustParse(membership)
	}
	pkiresourceaccesstest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), pkiresourceaccesstest.Fixtures{
		NewProject: func(t *testing.T) (string, uuid.UUID) {
			org := pgtest.NewOrg(t, db)
			slug := "cm-" + uuid.NewString()
			return insert(t, `INSERT INTO projects (name, slug, "orgId", type) VALUES ($1, $1, $2, 'cert-manager') RETURNING id`, slug, org), uuid.MustParse(org)
		},
		NewResource: func(t *testing.T, project string, rt models.ResourceType, name string) string {
			switch rt {
			case models.CertificateAuthority:
				return insert(t, `INSERT INTO certificate_authorities ("projectId", status, name) VALUES ($1, 'active', $2) RETURNING id::text`, project, name)
			case models.CertificatePolicy:
				return insert(t, `INSERT INTO pki_certificate_policies ("projectId", name) VALUES ($1, $2) RETURNING id::text`, project, name)
			case models.CertificateProfile:
			}
			policy := insert(t, `INSERT INTO pki_certificate_policies ("projectId", name) VALUES ($1, $2) RETURNING id::text`, project, "policy-"+uuid.NewString())
			return insert(t, `INSERT INTO pki_certificate_profiles ("projectId", "certificatePolicyId", slug, "enrollmentType")
				VALUES ($1, $2, $3, 'api') RETURNING id::text`, project, policy, name)
		},
		NewActor: func(t *testing.T, org uuid.UUID, kind models.MemberKind) uuid.UUID {
			name := string(kind) + "-" + uuid.NewString()
			switch kind {
			case models.MemberUser:
				return uuid.MustParse(insert(t, `INSERT INTO users (username) VALUES ($1) RETURNING id::text`, name))
			case models.MemberIdentity:
				return uuid.MustParse(insert(t, `INSERT INTO identities (name, "orgId") VALUES ($1, $2) RETURNING id::text`, name, org))
			case models.MemberGroup:
			}
			return uuid.MustParse(insert(t, `INSERT INTO groups ("orgId", name, slug) VALUES ($1, $2, $2) RETURNING id::text`, org, name))
		},
		AddOrgMember: func(t *testing.T, org uuid.UUID, kind models.MemberKind, id uuid.UUID, active bool) {
			addMembership(t, "organization", org, nil, nil, nil, kind, id, active, models.RoleAssignment{Role: "member"})
		},
		AddProjectMember: func(t *testing.T, org uuid.UUID, project string, kind models.MemberKind, id uuid.UUID, role models.RoleAssignment) {
			addMembership(t, "project", org, project, nil, nil, kind, id, true, role)
		},
		AddGroupMember: func(t *testing.T, group, id uuid.UUID) {
			var isUser bool
			if err := db.Primary().QueryRow(t.Context(), `SELECT EXISTS (SELECT 1 FROM users WHERE id = $1)`, id).Scan(&isUser); err != nil {
				t.Fatal(err)
			}
			table, column := "identity_group_membership", `"identityId"`
			if isUser {
				table, column = "user_group_membership", `"userId"`
			}
			insert(t, `INSERT INTO `+table+` ("groupId", `+column+`) VALUES ($1, $2) RETURNING id::text`, group, id)
		},
		AddResourceMember: func(t *testing.T, scope models.Scope, kind models.MemberKind, id uuid.UUID, active bool, role models.RoleAssignment) uuid.UUID {
			return addMembership(t, "resource", scope.OrgID, scope.ProjectID, string(scope.ResourceType), scope.ResourceID, kind, id, active, role)
		},
	})
}
