//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/codesigning/models"
	"github.com/infisical/api/internal/domain/certificates/codesigning/store"
	codesigningtest "github.com/infisical/api/internal/domain/certificates/codesigning/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	codesigningtest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), codesigningtest.Fixtures{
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
	})
}
