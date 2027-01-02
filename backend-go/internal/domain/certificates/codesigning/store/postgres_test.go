//go:build integration

package store_test

import (
	"encoding/json"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/codesigning/models"
	"github.com/infisical/api/internal/domain/certificates/codesigning/store"
	codesigningtest "github.com/infisical/api/internal/domain/certificates/codesigning/testing"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func postgresFixtures(db pg.DB) codesigningtest.Fixtures {
	return codesigningtest.Fixtures{
		NewProject: func(t *testing.T) (string, uuid.UUID) {
			project := pgtest.NewProject(t, db)
			var org uuid.UUID
			if err := db.Primary().QueryRow(t.Context(), `SELECT "orgId" FROM projects WHERE id = $1`, project).Scan(&org); err != nil {
				t.Fatal(err)
			}
			return project, org
		},
		NewSigner: func(t *testing.T, rec models.Record) models.Record {
			if err := db.Primary().QueryRow(t.Context(), `
				INSERT INTO pki_signers ("projectId", name, status, "createdAt", "updatedAt")
				VALUES ($1, $2, $3, $4, $4) RETURNING id`, rec.ProjectID, rec.Name, string(rec.Status), rec.CreatedAt,
			).Scan(&rec.ID); err != nil {
				t.Fatal(err)
			}
			return rec
		},
		NewOperation: func(t *testing.T, op models.Operation) models.Operation {
			if err := db.Primary().QueryRow(t.Context(), `
				INSERT INTO pki_signing_operations ("signerId", "projectId", status, "signingAlgorithm", "dataHash",
					"actorType", "actorId", "actorName", "createdAt")
				VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
				op.SignerID, op.ProjectID, string(op.Status), op.SigningAlgorithm, op.DataHash, op.ActorType, op.ActorID,
				op.ActorName, op.CreatedAt,
			).Scan(&op.ID); err != nil {
				t.Fatal(err)
			}
			return op
		},
		NewSignerRequest: func(t *testing.T, in codesigningtest.SignerRequestFixture) uuid.UUID {
			var requestID uuid.UUID
			if err := db.Primary().QueryRow(t.Context(), `
				INSERT INTO approval_requests ("projectId", "organizationId", "requesterName", "requesterEmail", type, status,
					"currentStep", "requestData", "scopeType", "scopeId", "createdAt", "updatedAt")
				VALUES ($1, $2, 'requester', 'requester@example.com', 'cert-code-signing', $3, 1, '{}', 'pki-signer', $4, $5, $5)
				RETURNING id`, in.ProjectID, in.OrgID, in.Status, in.SignerID, in.CreatedAt,
			).Scan(&requestID); err != nil {
				t.Fatal(err)
			}
			if in.Grant == nil {
				return requestID
			}
			attributes, _ := json.Marshal(map[string]any{"signerId": in.SignerID, "maxSignings": in.MaxSignings})
			var grantID uuid.UUID
			if err := db.Primary().QueryRow(t.Context(), `
				INSERT INTO approval_request_grants ("projectId", "requestId", status, type, attributes, "expiresAt", "revokedAt")
				VALUES ($1, $2, $3, 'cert-code-signing', $4, $5, $6) RETURNING id`,
				in.ProjectID, requestID, in.Grant.Status, string(attributes), in.Grant.ExpiresAt, in.Grant.RevokedAt,
			).Scan(&grantID); err != nil {
				t.Fatal(err)
			}
			for range in.UsedSignings {
				if _, err := db.Primary().Exec(t.Context(), `
					INSERT INTO pki_signing_operations ("signerId", "projectId", status, "signingAlgorithm", "dataHash",
						"actorType", "actorId", "approvalGrantId")
					VALUES ($1, $2, 'success', 'ECDSA_SHA_256', 'hash', 'user', $3, $4)`,
					in.SignerID, in.ProjectID, uuid.New(), grantID); err != nil {
					t.Fatal(err)
				}
			}
			return requestID
		},
	}
}

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	codesigningtest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), postgresFixtures(db))
}

func TestPostgresStore_MemberContract(t *testing.T) {
	db := pgtest.New(t)
	exec := func(t *testing.T, sql string, args ...any) {
		t.Helper()
		if _, err := db.Primary().Exec(t.Context(), sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	codesigningtest.RunMemberStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), codesigningtest.MemberFixtures{
		Fixtures: postgresFixtures(db),
		NewPrincipal: func(t *testing.T, orgID uuid.UUID, projectID string, p codesigningtest.Principal) models.MemberRef {
			ref := models.MemberRef{Kind: p.Kind, ID: uuid.New()}
			column := `"actorGroupId"`
			switch p.Kind {
			case models.MemberUser:
				username := p.Username
				if username == "" {
					username = ref.ID.String() + "@example.com"
				}
				exec(t, `INSERT INTO users (id, email, username) VALUES ($1, $2, $2)`, ref.ID, username)
				column = `"actorUserId"`
			case models.MemberIdentity:
				exec(t, `INSERT INTO identities (id, name, "orgId") VALUES ($1, 'identity', $2)`, ref.ID, orgID)
				column = `"actorIdentityId"`
			case models.MemberGroup:
				exec(t, `INSERT INTO groups (id, "orgId", name, slug) VALUES ($1, $2, 'group', $3)`, ref.ID, orgID, "group-"+ref.ID.String())
			}
			if p.OrgActive != nil {
				exec(t, `INSERT INTO memberships (scope, "scopeOrgId", `+column+`, "isActive") VALUES ('organization', $1, $2, $3)`,
					orgID, ref.ID, *p.OrgActive)
			}
			if p.InProject {
				exec(t, `INSERT INTO memberships (scope, "scopeOrgId", "scopeProjectId", `+column+`) VALUES ('project', $1, $2, $3)`,
					orgID, projectID, ref.ID)
			}
			return ref
		},
		AddToGroup: func(t *testing.T, kind models.MemberKind, groupID, memberID uuid.UUID) {
			if kind == models.MemberIdentity {
				exec(t, `INSERT INTO identity_group_membership ("identityId", "groupId") VALUES ($1, $2)`, memberID, groupID)
				return
			}
			exec(t, `INSERT INTO user_group_membership ("userId", "groupId") VALUES ($1, $2)`, memberID, groupID)
		},
		Tx: pgtx.NewRunner(db, func(c pgtx.Conn) store.Store { return store.NewPostgres(c) }),
	})
}
