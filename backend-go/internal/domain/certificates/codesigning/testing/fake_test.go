package codesigningtest_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/codesigning/models"
	codesigningtest "github.com/infisical/api/internal/domain/certificates/codesigning/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	fake := codesigningtest.NewFakeStore()
	orgs := map[string]uuid.UUID{}
	codesigningtest.RunStoreContract(t, fake, codesigningtest.Fixtures{
		NewProject: func(*testing.T) (string, uuid.UUID) {
			project, org := uuid.NewString(), uuid.New()
			orgs[project] = org
			return project, org
		},
		NewSigner: func(_ *testing.T, rec models.Record) models.Record {
			rec.OwnerOrgID = orgs[rec.ProjectID]
			return fake.SeedSigner(rec)
		},
		NewOperation: func(_ *testing.T, op models.Operation) models.Operation { return fake.SeedOperation(op) },
	})
}
