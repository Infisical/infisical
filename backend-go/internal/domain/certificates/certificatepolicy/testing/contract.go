package certificatepolicytest

import (
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/certificates/certificatepolicy/models"
	"github.com/infisical/api/internal/domain/certificates/certificatepolicy/store"
)

// Fixture is a Certificate Manager project of an org, and a way to bind a profile to one of its policies.
type Fixture struct {
	OrgID      uuid.UUID
	ProjectID  string
	AddProfile func(t *testing.T, policyID uuid.UUID, profile store.BoundProfile)
}

func ptr[T any](v T) *T { return &v }

func fullRules() models.Rules {
	critical := models.Criticality("critical")
	return models.Rules{
		Subject:           []models.SubjectRule{{Type: models.SubjectCommonName, ValueRule: models.ValueRule{Allowed: []string{"*.example.com"}}}},
		SANs:              []models.SANRule{{Type: models.SANDNSName, ValueRule: models.ValueRule{Allowed: []string{}, Denied: []string{"bad.example.com"}}}},
		KeyUsages:         &models.ValueRule{Required: []string{"digital_signature"}},
		ExtendedKeyUsages: &models.ValueRule{Allowed: []string{"server_auth"}},
		Algorithms:        &models.Algorithms{Signature: []string{"SHA256-RSA"}, KeyAlgorithm: []string{"RSA-2048"}},
		Validity:          &models.Validity{Max: ptr("365d")},
		BasicConstraints:  &models.BasicConstraints{IsCA: ptr(models.StateDenied), MaxPathLength: ptr(0)},
		CustomExtensions: []models.CustomExtensionRule{{
			OID: "1.2.3.4", Label: ptr("Internal"), Critical: &critical, ValueRule: models.ValueRule{Allowed: []string{"abc"}},
		}},
	}
}

// RunStoreContract is the behaviour every store.Store must have.
func RunStoreContract(t *testing.T, s store.Store, newFixture func(t *testing.T) Fixture) {
	t.Helper()
	ctx := t.Context()

	create := func(t *testing.T, projectID, name string, description *string, rules models.Rules) *models.Policy {
		t.Helper()
		p, err := s.Create(ctx, models.NewPolicy(projectID, name, description, rules))
		require.NoError(t, err)
		require.NotNil(t, p)
		return p
	}

	t.Run("round-trips every rule", func(t *testing.T) {
		fx := newFixture(t)
		created := create(t, fx.ProjectID, "full", ptr("desc"), fullRules())
		require.False(t, created.CreatedAt().IsZero())
		got, err := s.FindByID(ctx, created.ID())
		require.NoError(t, err)
		require.Equal(t, fullRules(), got.Rules())
		require.Equal(t, "full", got.Name())
		require.Equal(t, fx.ProjectID, got.ProjectID())
		require.Equal(t, ptr("desc"), got.Description())
	})

	t.Run("keeps unset rules unset", func(t *testing.T) {
		fx := newFixture(t)
		created := create(t, fx.ProjectID, "empty", nil, models.Rules{AllowWildcardCertificates: true})
		got, err := s.FindByID(ctx, created.ID())
		require.NoError(t, err)
		require.Equal(t, models.Rules{AllowWildcardCertificates: true}, got.Rules())
		require.Nil(t, got.Description())
	})

	t.Run("missing policy is nil", func(t *testing.T) {
		got, err := s.FindByID(ctx, uuid.New())
		require.NoError(t, err)
		require.Nil(t, got)
	})

	t.Run("finds by name within a project", func(t *testing.T) {
		fx := newFixture(t)
		created := create(t, fx.ProjectID, "by-name", nil, models.Rules{})
		got, err := s.FindByName(ctx, fx.ProjectID, "by-name")
		require.NoError(t, err)
		require.Equal(t, created.ID(), got.ID())
		other := newFixture(t)
		got, err = s.FindByName(ctx, other.ProjectID, "by-name")
		require.NoError(t, err)
		require.Nil(t, got)
	})

	t.Run("lists newest first with search and ids", func(t *testing.T) {
		fx := newFixture(t)
		first := create(t, fx.ProjectID, "alpha", ptr("web servers"), models.Rules{})
		second := create(t, fx.ProjectID, "beta", nil, models.Rules{})
		third := create(t, fx.ProjectID, "gamma_1", nil, models.Rules{})
		create(t, newFixture(t).ProjectID, "alpha", nil, models.Rules{})

		all, err := s.List(ctx, store.ListFilter{ProjectID: fx.ProjectID})
		require.NoError(t, err)
		require.Equal(t, []uuid.UUID{third.ID(), second.ID(), first.ID()}, ids(all))

		found, err := s.List(ctx, store.ListFilter{ProjectID: fx.ProjectID, Search: "WEB"})
		require.NoError(t, err)
		require.Equal(t, []uuid.UUID{first.ID()}, ids(found))

		found, err = s.List(ctx, store.ListFilter{ProjectID: fx.ProjectID, Search: "a_"})
		require.NoError(t, err)
		require.Equal(t, []uuid.UUID{third.ID()}, ids(found))

		found, err = s.List(ctx, store.ListFilter{ProjectID: fx.ProjectID, IDs: []string{second.ID().String()}})
		require.NoError(t, err)
		require.Equal(t, []uuid.UUID{second.ID()}, ids(found))

		found, err = s.List(ctx, store.ListFilter{ProjectID: fx.ProjectID, IDs: []string{}})
		require.NoError(t, err)
		require.Empty(t, found)
	})

	t.Run("updates and deletes", func(t *testing.T) {
		fx := newFixture(t)
		p := create(t, fx.ProjectID, "before", nil, fullRules())
		p.Rename("after")
		p.Apply(models.Change{Description: ptr("new"), KeyUsages: ptr[*models.ValueRule](nil)})
		updated, err := s.Update(ctx, p)
		require.NoError(t, err)
		require.Equal(t, "after", updated.Name())
		require.Nil(t, updated.Rules().KeyUsages)
		require.Equal(t, ptr("new"), updated.Description())

		require.NoError(t, s.Delete(ctx, p.ID()))
		got, err := s.FindByID(ctx, p.ID())
		require.NoError(t, err)
		require.Nil(t, got)
	})

	t.Run("reports bound profiles", func(t *testing.T) {
		fx := newFixture(t)
		p := create(t, fx.ProjectID, "bound", nil, models.Rules{})
		used, err := s.IsInUse(ctx, p.ID())
		require.NoError(t, err)
		require.False(t, used)
		profiles, err := s.BoundProfiles(ctx, p.ID())
		require.NoError(t, err)
		require.Empty(t, profiles)

		bound := store.BoundProfile{Slug: "web", DeclaresCustomExtensions: true,
			DefaultSANs: []models.DefaultSAN{{Type: models.SANDNSName, Value: models.CommonNameReference}}}
		fx.AddProfile(t, p.ID(), bound)
		used, err = s.IsInUse(ctx, p.ID())
		require.NoError(t, err)
		require.True(t, used)
		profiles, err = s.BoundProfiles(ctx, p.ID())
		require.NoError(t, err)
		require.Len(t, profiles, 1)
		require.NotEmpty(t, profiles[0].ID)
		profiles[0].ID = ""
		require.Equal(t, bound, profiles[0])

		autoenroll, err := s.HasMicrosoftAutoenrollmentProfiles(ctx, p.ID())
		require.NoError(t, err)
		require.False(t, autoenroll)
		require.NoError(t, s.LockByID(ctx, p.ID()))
	})

	t.Run("counts the org's policies", func(t *testing.T) {
		fx := newFixture(t)
		before, err := s.CountInOrgTree(ctx, fx.OrgID)
		require.NoError(t, err)
		create(t, fx.ProjectID, "counted", nil, models.Rules{})
		after, err := s.CountInOrgTree(ctx, fx.OrgID)
		require.NoError(t, err)
		require.Equal(t, before+1, after)
	})
}

func ids(policies []*models.Policy) []uuid.UUID {
	out := make([]uuid.UUID, len(policies))
	for i, p := range policies {
		out[i] = p.ID()
	}
	return out
}
