package proxiedservicetest

import (
	"reflect"
	"testing"

	"github.com/infisical/api/internal/domain/secretsmanager/proxiedservice/models"
	"github.com/infisical/api/internal/domain/secretsmanager/proxiedservice/store"
)

// Fixtures puts rows in the store under test that the Store interface cannot create: services
// are no longer created through the API.
type Fixtures struct {
	// NewFolder returns the ID of a new folder and the project and environment slug it is in.
	NewFolder func(t *testing.T) (folderID, projectID, environmentSlug string)
	// SeedService stores an enabled service in the folder and returns its ID.
	SeedService func(t *testing.T, folderID, projectID, environmentSlug, name, hostPattern string) string
}

// RunStoreContract checks the behavior every store.Store must have.
func RunStoreContract(t *testing.T, s store.Store, fx Fixtures) {
	t.Helper()
	const missing = "00000000-0000-4000-8000-000000000000"

	prefix := "Bearer "
	credentials := []models.Credential{
		{SecretKey: "API_KEY", Role: models.RoleHeaderRewrite, HeaderName: "Authorization", HeaderPrefix: &prefix},
		{
			DynamicSecretName: "github", DynamicSecretField: "TOKEN", Role: models.RoleCredentialSubstitution,
			PlaceholderKey: "GH_TOKEN", PlaceholderValue: "placeholder",
			SubstitutionSurfaces: []models.SubstitutionSurface{models.SurfaceHeader, models.SurfaceBody},
		},
	}
	// withoutIDs strips what the store assigns, so stored credentials compare with the input.
	withoutIDs := func(stored []models.Credential) []models.Credential {
		out := make([]models.Credential, len(stored))
		for i, c := range stored {
			c.ID, c.ServiceID = "", ""
			out[i] = c
		}
		return out
	}

	t.Run("finds a service with the place of its folder", func(t *testing.T) {
		folder, project, env := fx.NewFolder(t)
		id := fx.SeedService(t, folder, project, env, "stripe", "api.stripe.com")

		byID, err := s.FindByID(t.Context(), id)
		if err != nil || byID == nil {
			t.Fatalf("FindByID = %v, %v", byID, err)
		}
		rec := byID.Record()
		if rec.Name != "stripe" || rec.HostPattern != "api.stripe.com" || !rec.IsEnabled || rec.FolderID != folder ||
			rec.ProjectID != project || rec.EnvironmentSlug != env || rec.LastUsedAt != nil || rec.CreatedAt.IsZero() {
			t.Fatalf("record = %+v", rec)
		}
		byName, err := s.FindByName(t.Context(), folder, "stripe")
		if err != nil || byName == nil || byName.ID() != id {
			t.Fatalf("FindByName = %v, %v", byName, err)
		}
	})

	t.Run("a missing service is nil, not an error", func(t *testing.T) {
		folder, project, env := fx.NewFolder(t)
		fx.SeedService(t, folder, project, env, "stripe", "api.stripe.com")
		otherFolder, _, _ := fx.NewFolder(t)

		if got, err := s.FindByID(t.Context(), missing); got != nil || err != nil {
			t.Fatalf("FindByID = %v, %v", got, err)
		}
		if got, err := s.FindByName(t.Context(), folder, "github"); got != nil || err != nil {
			t.Fatalf("FindByName(other name) = %v, %v", got, err)
		}
		if got, err := s.FindByName(t.Context(), otherFolder, "stripe"); got != nil || err != nil {
			t.Fatalf("FindByName(other folder) = %v, %v", got, err)
		}
		if got, err := s.Save(t.Context(), models.RestoreService(models.ServiceRecord{ID: missing, Name: "x", HostPattern: "x"})); got != nil || err != nil {
			t.Fatalf("Save = %v, %v", got, err)
		}
	})

	t.Run("lists services for the dashboard a page of names at a time", func(t *testing.T) {
		folder, project, env := fx.NewFolder(t)
		otherFolder, otherProject, otherEnv := fx.NewFolder(t)
		fx.SeedService(t, folder, project, env, "stripe", "api.stripe.com")
		fx.SeedService(t, folder, project, env, "github", "api.github.com")
		fx.SeedService(t, folder, project, env, "50%_off", "shop.example.com")
		fx.SeedService(t, otherFolder, otherProject, otherEnv, "stripe", "api.stripe.com")
		fx.SeedService(t, otherFolder, otherProject, otherEnv, "aws", "aws.amazon.com")
		names := func(entries []store.DashboardEntry) []string {
			out := []string{}
			for _, e := range entries {
				out = append(out, e.Service.Name())
			}
			return out
		}
		both := []string{folder, otherFolder}
		cases := []struct {
			name   string
			filter store.DashboardFilter
			want   []string
		}{
			{"every service by name", store.DashboardFilter{FolderIDs: both}, []string{"50%_off", "aws", "github", "stripe", "stripe"}},
			{"descending", store.DashboardFilter{FolderIDs: both, Descending: true}, []string{"stripe", "stripe", "github", "aws", "50%_off"}},
			{"a page keeps a name together", store.DashboardFilter{FolderIDs: both, Limit: 2, Offset: 2}, []string{"github", "stripe", "stripe"}},
			{"search ignores case", store.DashboardFilter{FolderIDs: both, Search: "STRI"}, []string{"stripe", "stripe"}},
			{"search wildcards match literally", store.DashboardFilter{FolderIDs: both, Search: "%_"}, []string{"50%_off"}},
			{"one folder", store.DashboardFilter{FolderIDs: []string{otherFolder}}, []string{"aws", "stripe"}},
			{"no folder", store.DashboardFilter{FolderIDs: []string{missing}}, []string{}},
		}
		for _, tc := range cases {
			got, err := s.ListForDashboard(t.Context(), tc.filter)
			if err != nil || !reflect.DeepEqual(names(got), tc.want) {
				t.Fatalf("%s: ListForDashboard = %v, %v; want %v", tc.name, names(got), err, tc.want)
			}
		}
		if count, err := s.CountNames(t.Context(), both, ""); count != 4 || err != nil {
			t.Fatalf("CountNames = %d, %v", count, err)
		}
		if count, err := s.CountNames(t.Context(), both, "_"); count != 1 || err != nil {
			t.Fatalf("CountNames(_) = %d, %v", count, err)
		}
	})

	t.Run("lists the services of one folder", func(t *testing.T) {
		folder, project, env := fx.NewFolder(t)
		otherFolder, otherProject, otherEnv := fx.NewFolder(t)
		first := fx.SeedService(t, folder, project, env, "stripe", "api.stripe.com")
		second := fx.SeedService(t, folder, project, env, "github", "api.github.com")
		fx.SeedService(t, otherFolder, otherProject, otherEnv, "stripe", "api.stripe.com")

		services, err := s.ListByFolder(t.Context(), folder)
		if err != nil || len(services) != 2 {
			t.Fatalf("ListByFolder = %v, %v", services, err)
		}
		for _, service := range services {
			if service.ID() != first && service.ID() != second {
				t.Fatalf("listed %s from another folder", service.ID())
			}
		}
		empty, _, _ := fx.NewFolder(t)
		if services, err := s.ListByFolder(t.Context(), empty); err != nil || services == nil || len(services) != 0 {
			t.Fatalf("ListByFolder(empty) = %v, %v", services, err)
		}
	})

	t.Run("saves the name, host pattern and enabled state", func(t *testing.T) {
		folder, project, env := fx.NewFolder(t)
		id := fx.SeedService(t, folder, project, env, "stripe", "api.stripe.com")
		service, _ := s.FindByID(t.Context(), id)
		before := service.Record()

		service.Rename("billing")
		service.RouteTo("*.stripe.com")
		service.Disable()
		saved, err := s.Save(t.Context(), service)
		if err != nil || saved == nil {
			t.Fatalf("Save = %v, %v", saved, err)
		}
		rec := saved.Record()
		if rec.Name != "billing" || rec.HostPattern != "*.stripe.com" || rec.IsEnabled || rec.ProjectID != project ||
			rec.EnvironmentSlug != env || !rec.CreatedAt.Equal(before.CreatedAt) || rec.UpdatedAt.Before(before.UpdatedAt) {
			t.Fatalf("saved = %+v, before = %+v", rec, before)
		}
		if old, _ := s.FindByName(t.Context(), folder, "stripe"); old != nil {
			t.Fatal("still found under the old name")
		}
	})

	t.Run("replaces the whole set of credentials", func(t *testing.T) {
		folder, project, env := fx.NewFolder(t)
		id := fx.SeedService(t, folder, project, env, "stripe", "api.stripe.com")
		other := fx.SeedService(t, folder, project, env, "github", "api.github.com")
		if _, err := s.ReplaceCredentials(t.Context(), other, credentials[:1]); err != nil {
			t.Fatal(err)
		}

		stored, err := s.ReplaceCredentials(t.Context(), id, credentials)
		if err != nil || !reflect.DeepEqual(withoutIDs(stored), credentials) {
			t.Fatalf("ReplaceCredentials = %+v, %v", stored, err)
		}
		for _, c := range stored {
			if c.ID == "" || c.ServiceID != id {
				t.Fatalf("stored credential = %+v", c)
			}
		}
		listed, err := s.ListCredentials(t.Context(), []string{id})
		if err != nil || !reflect.DeepEqual(listed, stored) {
			t.Fatalf("ListCredentials = %+v, %v", listed, err)
		}
		both, _ := s.ListCredentials(t.Context(), []string{id, other})
		if len(both) != 3 {
			t.Fatalf("credentials of both services = %d", len(both))
		}

		stored, err = s.ReplaceCredentials(t.Context(), id, credentials[1:])
		if err != nil || len(stored) != 1 {
			t.Fatalf("second ReplaceCredentials = %+v, %v", stored, err)
		}
		listed, _ = s.ListCredentials(t.Context(), []string{id})
		if !reflect.DeepEqual(listed, stored) {
			t.Fatalf("after replacing = %+v", listed)
		}
		if untouched, _ := s.ListCredentials(t.Context(), []string{other}); len(untouched) != 1 {
			t.Fatalf("the other service has %d credentials", len(untouched))
		}
		if none, err := s.ListCredentials(t.Context(), nil); err != nil || len(none) != 0 {
			t.Fatalf("ListCredentials(nil) = %v, %v", none, err)
		}
	})

	t.Run("deletes a service with its credentials", func(t *testing.T) {
		folder, project, env := fx.NewFolder(t)
		id := fx.SeedService(t, folder, project, env, "stripe", "api.stripe.com")
		kept := fx.SeedService(t, folder, project, env, "github", "api.github.com")
		if _, err := s.ReplaceCredentials(t.Context(), id, credentials); err != nil {
			t.Fatal(err)
		}

		if err := s.Delete(t.Context(), id); err != nil {
			t.Fatal(err)
		}
		if got, _ := s.FindByID(t.Context(), id); got != nil {
			t.Fatal("still found")
		}
		if left, _ := s.ListCredentials(t.Context(), []string{id}); len(left) != 0 {
			t.Fatalf("%d credentials left", len(left))
		}
		if got, _ := s.FindByID(t.Context(), kept); got == nil {
			t.Fatal("deleted another service")
		}
		if err := s.Delete(t.Context(), missing); err != nil {
			t.Fatalf("deleting a missing service: %v", err)
		}
	})

	t.Run("stamps the last use", func(t *testing.T) {
		folder, project, env := fx.NewFolder(t)
		id := fx.SeedService(t, folder, project, env, "stripe", "api.stripe.com")
		other := fx.SeedService(t, folder, project, env, "github", "api.github.com")

		if err := s.StampLastUsed(t.Context(), id); err != nil {
			t.Fatal(err)
		}
		if got, _ := s.FindByID(t.Context(), id); got.LastUsedAt() == nil {
			t.Fatal("not stamped")
		}
		if got, _ := s.FindByID(t.Context(), other); got.LastUsedAt() != nil {
			t.Fatal("stamped another service")
		}
	})
}
