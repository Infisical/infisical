package codesigningtest_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/codesigning/models"
	"github.com/infisical/api/internal/domain/certificates/codesigning/store"
	codesigningtest "github.com/infisical/api/internal/domain/certificates/codesigning/testing"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func fakeFixtures(fake *codesigningtest.FakeStore) codesigningtest.Fixtures {
	orgs := map[string]uuid.UUID{}
	return codesigningtest.Fixtures{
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
		NewSignerRequest: func(_ *testing.T, in codesigningtest.SignerRequestFixture) uuid.UUID {
			return fake.SeedSignerRequest(in)
		},
	}
}

func TestFakeStore_Contract(t *testing.T) {
	fake := codesigningtest.NewFakeStore()
	codesigningtest.RunStoreContract(t, fake, fakeFixtures(fake))
}

func TestFakeStore_MemberContract(t *testing.T) {
	fake := codesigningtest.NewFakeStore()
	codesigningtest.RunMemberStoreContract(t, fake, codesigningtest.MemberFixtures{
		Fixtures: fakeFixtures(fake),
		NewPrincipal: func(_ *testing.T, orgID uuid.UUID, projectID string, p codesigningtest.Principal) models.MemberRef {
			ref := models.MemberRef{Kind: p.Kind, ID: uuid.New()}
			switch p.Kind {
			case models.MemberUser:
				username := p.Username
				if username == "" {
					username = ref.ID.String() + "@example.com"
				}
				fake.SeedUser(codesigningtest.FakeUser{ID: ref.ID, Username: username})
			case models.MemberIdentity:
				fake.SeedIdentity(codesigningtest.FakeIdentity{ID: ref.ID, Name: "identity"})
			case models.MemberGroup:
				fake.SeedGroup(codesigningtest.FakeGroup{ID: ref.ID, Name: "group", Slug: "group"})
			}
			if p.OrgActive != nil {
				fake.SeedOrgMembership(orgID, ref, *p.OrgActive)
			}
			if p.InProject {
				fake.SeedProjectMembership(projectID, ref)
			}
			return ref
		},
		AddToGroup: func(_ *testing.T, kind models.MemberKind, groupID, memberID uuid.UUID) {
			fake.SeedGroupMember(kind, groupID, memberID)
		},
		Tx: pgtx.NewInMemoryRunner[store.Store](fake, fake.Snapshot),
	})
}
