package pkiapplicationtest_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkiapplication/models"
	pkiapplicationtest "github.com/infisical/api/internal/domain/certificates/pkiapplication/testing"
)

func TestFakeStore_Contract(t *testing.T) {
	fake := pkiapplicationtest.NewFakeStore()
	pkiapplicationtest.RunStoreContract(t, fake, pkiapplicationtest.Fixtures{
		NewProject: func(*testing.T) (string, uuid.UUID) {
			project, org := uuid.NewString(), uuid.New()
			fake.AddProject(project, org)
			return project, org
		},
		NewProfile: func(_ *testing.T, project, slug string) uuid.UUID { return fake.AddCertificateProfile(project, slug) },
		NewUser:    func(*testing.T) uuid.UUID { return uuid.New() },
		NewGroup:   func(*testing.T, uuid.UUID) uuid.UUID { return uuid.New() },
		AddOrgMember: func(_ *testing.T, org uuid.UUID, kind models.MemberKind, id uuid.UUID, active bool) {
			fake.AddOrgMember(org, kind, id, active)
		},
		AddProjectMember: func(_ *testing.T, _ uuid.UUID, project string, kind models.MemberKind, id uuid.UUID) {
			fake.AddProjectMember(project, kind, id)
		},
		AddGroupMember: func(_ *testing.T, group uuid.UUID, kind models.MemberKind, id uuid.UUID) {
			fake.AddGroupMember(group, kind, id)
		},
		SetProfileCA: func(_ *testing.T, _ string, profile uuid.UUID, caType models.CAType) {
			fake.SetProfileCAType(profile, caType)
		},
	})
}
