package syncs_test

import (
	"fmt"
	"net/http"
	"slices"
	"testing"

	"github.com/Infisical/infisical/tests/fakes/vercel"
	"github.com/Infisical/infisical/tests/fixture/secretmanager"
	"github.com/Infisical/infisical/tests/internal/spec"
	"github.com/stretchr/testify/require"
)

// A team-scope sync writes team shared variables, which Vercel lets several records hold
// for one key as long as their targets do not overlap. The sync owns a record scoped
// exactly as it writes (targets, projects, and whether it applies to every custom
// environment); one that overlaps its targets without matching belongs to someone else,
// and the sync takes only its own targets from it.
func TestVercelSecretSync_TeamScope(t *testing.T) {
	t.Parallel()

	t.Run("should create one shared variable per secret with the sync's targets and projects", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, fake := setupVercel(t)
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "value")
		s := newVercelSync(t, proj, conn, vercelShared("production", "preview"))

		// Action
		s.trigger(t)

		// Assert
		got := sharedRecords(t, fake, "API_KEY")
		require.Len(t, got, 1)
		require.Equal(t, vercel.SharedEnv{Value: "value", Type: "encrypted", Target: []string{"production", "preview"}, ProjectID: []string{vercelProject}},
			vercel.SharedEnv{Value: got[0].Value, Type: got[0].Type, Target: got[0].Target, ProjectID: got[0].ProjectID})
	})

	t.Run("should apply its shared variables to every custom environment when the sync asks", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, fake := setupVercel(t)
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "value")
		s := newVercelSync(t, proj, conn, vercelShared().allCustomEnvironments())

		// Action
		s.trigger(t)

		// Assert
		got := sharedRecords(t, fake, "API_KEY")
		require.Len(t, got, 1)
		require.True(t, got[0].ApplyToAllCustomEnvironments)
		require.Empty(t, got[0].Target)
	})

	t.Run("should update its own shared variable in place", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, fake := setupVercel(t)
		owned := ownedShared("API_KEY", "old", "production")
		owned.ID = "env_owned"
		fake.Seed(t, vercel.SeedSharedEnv(owned))
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "new")
		s := newVercelSync(t, proj, conn, vercelShared("production"))

		// Action
		s.trigger(t)

		// Assert
		got := sharedRecords(t, fake, "API_KEY")
		require.Len(t, got, 1)
		require.Equal(t, vercel.SharedEnv{ID: "env_owned", Value: "new"}, vercel.SharedEnv{ID: got[0].ID, Value: got[0].Value})
	})

	t.Run("should take its targets from a shared variable that also covers others and leave them their value", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, fake := setupVercel(t)
		fake.Seed(t, vercel.SeedSharedEnv(vercel.SharedEnv{
			ID: "env_theirs", Key: "API_KEY", Value: "old", Target: []string{"production", "development"}, ProjectID: []string{vercelProject},
		}))
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "new")
		s := newVercelSync(t, proj, conn, vercelShared("production"))

		// Action
		s.trigger(t)

		// Assert
		require.Equal(t, map[string]string{"API_KEY": "new"}, sharedValues(t, fake, "production"))
		require.Equal(t, map[string]string{"API_KEY": "old"}, sharedValues(t, fake, "development"))
		kept := slices.IndexFunc(sharedRecords(t, fake, "API_KEY"), func(e vercel.SharedEnv) bool { return e.ID == "env_theirs" })
		require.NotEqual(t, -1, kept, "the original record was deleted instead of narrowed")
	})

	t.Run("should replace a shared variable whose targets it covers entirely", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, fake := setupVercel(t)
		fake.Seed(t, vercel.SeedSharedEnv(vercel.SharedEnv{
			Key: "API_KEY", Value: "old", Target: []string{"production"}, ProjectID: []string{"prj_other"},
		}))
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "new")
		s := newVercelSync(t, proj, conn, vercelShared("production", "preview"))

		// Action
		s.trigger(t)

		// Assert
		got := sharedRecords(t, fake, "API_KEY")
		require.Len(t, got, 1)
		require.Equal(t, vercel.SharedEnv{Value: "new", Target: []string{"production", "preview"}, ProjectID: []string{vercelProject}},
			vercel.SharedEnv{Value: got[0].Value, Target: got[0].Target, ProjectID: got[0].ProjectID})
	})

	t.Run("should take the custom environments from a shared variable applying to all of them when the sync applies to all of them", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, fake := setupVercel(t)
		fake.Seed(t, vercel.SeedSharedEnv(vercel.SharedEnv{
			ID: "env_theirs", Key: "API_KEY", Value: "old", Target: []string{"development"}, ProjectID: []string{vercelProject}, ApplyToAllCustomEnvironments: true,
		}))
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "new")
		s := newVercelSync(t, proj, conn, vercelShared("production").allCustomEnvironments())

		// Action
		s.trigger(t)

		// Assert
		byID := map[string]vercel.SharedEnv{}
		for _, e := range sharedRecords(t, fake, "API_KEY") {
			byID[e.ID] = e
		}
		require.Len(t, byID, 2)
		require.Equal(t, vercel.SharedEnv{Value: "old", Target: []string{"development"}},
			vercel.SharedEnv{Value: byID["env_theirs"].Value, Target: byID["env_theirs"].Target, ApplyToAllCustomEnvironments: byID["env_theirs"].ApplyToAllCustomEnvironments})
		require.Equal(t, map[string]string{"API_KEY": "new"}, sharedValues(t, fake, "production"))
	})

	t.Run("should delete its own stale shared variables and keep those scoped differently", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, fake := setupVercel(t)
		fake.Seed(t, vercel.SeedSharedEnv(
			ownedShared("STALE", "old", "production"),
			vercel.SharedEnv{Key: "OTHER_PROJECTS", Value: "theirs", Target: []string{"production"}, ProjectID: []string{"prj_other"}},
			ownedShared("OTHER_TARGETS", "theirs", "production", "preview"),
		))
		secretmanager.CreateSecret(t, proj, "dev", "KEEP", "v")
		s := newVercelSync(t, proj, conn, vercelShared("production"))

		// Action
		s.trigger(t)

		// Assert
		require.Empty(t, sharedRecords(t, fake, "STALE"))
		require.Len(t, sharedRecords(t, fake, "OTHER_PROJECTS"), 1)
		require.Len(t, sharedRecords(t, fake, "OTHER_TARGETS"), 1)
		require.Len(t, sharedRecords(t, fake, "KEEP"), 1)
	})

	t.Run("should keep its stale shared variables when secret deletion is disabled", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, fake := setupVercel(t)
		fake.Seed(t, vercel.SeedSharedEnv(ownedShared("STALE", "old", "production")))
		secretmanager.CreateSecret(t, proj, "dev", "KEEP", "v")
		s := newVercelSync(t, proj, conn, vercelShared("production"), disableSecretDeletion())

		// Action
		s.trigger(t)

		// Assert
		require.Equal(t, map[string]string{"KEEP": "v", "STALE": "old"}, sharedValues(t, fake, "production"))
	})

	t.Run("should see every shared variable when more than a page of them share one millisecond", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `Vercel pages shared variables by createdAt, and a batch create gives every variable
			in it the same millisecond. A listing that resumed after that millisecond, or
			stopped at the first page, would miss variables and leave stale ones behind.`)

		// Setup
		proj, conn, fake := setupVercel(t)
		var seeded []vercel.SharedEnv
		for i := range 130 {
			e := ownedShared(fmt.Sprintf("STALE_%03d", i), "old", "production")
			e.CreatedAt = 1700000000000
			seeded = append(seeded, e)
		}
		fake.Seed(t, vercel.SeedSharedEnv(seeded...))
		secretmanager.CreateSecret(t, proj, "dev", "KEEP", "v")
		s := newVercelSync(t, proj, conn, vercelShared("production"))

		// Action
		s.trigger(t)

		// Assert
		require.Equal(t, map[string]string{"KEEP": "v"}, sharedValues(t, fake, "production"))
	})

	t.Run("should leave development out of a sensitive shared variable's targets", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `Vercel refuses a sensitive variable for development.`)

		// Setup
		proj, conn, fake := setupVercel(t)
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "value")
		s := newVercelSync(t, proj, conn, vercelShared("production", "development").sensitive())

		// Action
		s.trigger(t)

		// Assert
		got := sharedRecords(t, fake, "API_KEY")
		require.Len(t, got, 1)
		require.Equal(t, vercel.SharedEnv{Type: "sensitive", Target: []string{"production"}}, vercel.SharedEnv{Type: got[0].Type, Target: got[0].Target})
	})

	t.Run("should keep its sensitive shared variables after a second run", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `The record holds production only, while the sync names production and
			development. A sync that compared the two as written would stop owning it and
			try to create a second one.`)

		// Setup
		proj, conn, fake := setupVercel(t)
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "value")
		s := newVercelSync(t, proj, conn, vercelShared("production", "development").sensitive())
		s.trigger(t)
		secretmanager.UpdateSecret(t, proj, "dev", "API_KEY", "value-2")

		// Action
		s.trigger(t)

		// Assert
		require.Equal(t, map[string]string{"API_KEY": "value-2"}, sharedValues(t, fake, "production"))
		require.Len(t, sharedRecords(t, fake, "API_KEY"), 1)
	})

	t.Run("should fail naming the reason and create nothing when a sensitive sync targets only development", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, fake := setupVercel(t)
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "value")
		s := newVercelSync(t, proj, conn, vercelShared("development").sensitive())

		// Action
		got := s.triggerExpectingFailure(t)

		// Assert
		require.Equal(t, "failed", got.status)
		require.Contains(t, got.message, "Marking secrets as sensitive in Vercel is not supported for development environments.")
		require.Empty(t, fake.SharedEnvs(t))
	})

	t.Run("should make its own shared variable sensitive in place", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, fake := setupVercel(t)
		owned := ownedShared("API_KEY", "old", "production")
		owned.ID = "env_owned"
		fake.Seed(t, vercel.SeedSharedEnv(owned))
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "new")
		s := newVercelSync(t, proj, conn, vercelShared("production").sensitive())

		// Action
		s.trigger(t)

		// Assert
		got := sharedRecords(t, fake, "API_KEY")
		require.Len(t, got, 1)
		require.Equal(t, vercel.SharedEnv{ID: "env_owned", Value: "new", Type: "sensitive"},
			vercel.SharedEnv{ID: got[0].ID, Value: got[0].Value, Type: got[0].Type})
	})

	t.Run("should recreate its sensitive shared variables as encrypted once the sync stops marking them sensitive", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `Vercel refuses to change a sensitive variable's type, so the sync deletes and
			recreates it.`)

		// Setup
		proj, conn, fake := setupVercel(t)
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "value")
		s := newVercelSync(t, proj, conn, vercelShared("production").sensitive())
		s.trigger(t)
		status, body := s.update(t, map[string]any{"destinationConfig": vercelShared("production")})
		require.Equalf(t, http.StatusOK, status, "turning sensitive off: %s", body)

		// Action
		s.trigger(t)

		// Assert
		got := sharedRecords(t, fake, "API_KEY")
		require.Len(t, got, 1)
		require.Equal(t, vercel.SharedEnv{Value: "value", Type: "encrypted"}, vercel.SharedEnv{Value: got[0].Value, Type: got[0].Type})
	})
}
