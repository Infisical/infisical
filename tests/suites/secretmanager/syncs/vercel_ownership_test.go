package syncs_test

import (
	"fmt"
	"testing"

	"github.com/Infisical/infisical/tests/fakes/vercel"
	"github.com/Infisical/infisical/tests/fixture/secretmanager"
	"github.com/Infisical/infisical/tests/internal/spec"
	"github.com/stretchr/testify/require"
)

// Which variables already in Vercel a sync treats as its own. A sync owns a record that
// covers exactly its environment (and branch, for preview): it writes over it and, when
// Infisical no longer holds the key, deletes it. A record that also covers other
// environments is shared with whatever else uses them, so the sync never deletes it and
// gives its environment a record of its own instead.
func TestVercelSecretSync_Ownership(t *testing.T) {
	t.Parallel()

	t.Run("should update a variable created by hand in place when it covers only the sync's environment", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, fake := setupVercel(t)
		fake.Seed(t, vercel.SeedEnv(vercelProject, vercel.Env{ID: "env_hand", Key: "API_KEY", Value: "old", Target: []string{"production"}}))
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "new")
		s := newVercelSync(t, proj, conn, vercelEnv("production"))

		// Action
		s.trigger(t)

		// Assert
		require.Len(t, fake.Envs(t, vercelProject), 1)
		got := vercelRecord(t, fake, "production", "", "API_KEY")
		require.Equal(t, vercel.Env{ID: "env_hand", Value: "new"}, vercel.Env{ID: got.ID, Value: got.Value})
	})

	t.Run("should delete a variable covering only the sync's environment when Infisical does not hold it", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, fake := setupVercel(t)
		fake.Seed(t, vercel.SeedEnv(vercelProject, vercel.Env{Key: "STALE", Value: "old", Target: []string{"production"}}))
		secretmanager.CreateSecret(t, proj, "dev", "KEEP", "v")
		s := newVercelSync(t, proj, conn, vercelEnv("production"))

		// Action
		s.trigger(t)

		// Assert
		require.Equal(t, map[string]string{"KEEP": "v"}, vercelValues(t, fake, "production", ""))
	})

	t.Run("should keep a variable Infisical does not hold when it also covers other environments", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `Deleting by id removes the whole record, so deleting it would take the value
			away from the other environments as well.`)

		// Setup
		proj, conn, fake := setupVercel(t)
		fake.Seed(t, vercel.SeedEnv(vercelProject, vercel.Env{
			ID: "env_shared", Key: "UNMANAGED", Value: "theirs", Target: []string{"production", "preview", "development"},
		}))
		secretmanager.CreateSecret(t, proj, "dev", "KEEP", "v")
		s := newVercelSync(t, proj, conn, vercelEnv("production"))

		// Action
		s.trigger(t)

		// Assert
		require.Equal(t, map[string]string{"KEEP": "v", "UNMANAGED": "theirs"}, vercelValues(t, fake, "production", ""))
		require.Equal(t, []string{"production", "preview", "development"}, vercelRecord(t, fake, "preview", "", "UNMANAGED").Target)
	})

	t.Run("should give the sync's environment its own record and leave the old value in the others when a variable covers several", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, fake := setupVercel(t)
		fake.Seed(t, vercel.SeedEnv(vercelProject, vercel.Env{
			ID: "env_shared", Key: "API_KEY", Value: "old", Target: []string{"production", "preview"},
		}))
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "new")
		s := newVercelSync(t, proj, conn, vercelEnv("production"))

		// Action
		s.trigger(t)

		// Assert
		require.Equal(t, map[string]string{"API_KEY": "new"}, vercelValues(t, fake, "production", ""))
		require.Equal(t, map[string]string{"API_KEY": "old"}, vercelValues(t, fake, "preview", ""))
		require.Equal(t, "env_shared", vercelRecord(t, fake, "preview", "", "API_KEY").ID)
	})

	t.Run("should keep variables Infisical does not hold when secret deletion is disabled", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, fake := setupVercel(t)
		fake.Seed(t, vercel.SeedEnv(vercelProject, vercel.Env{Key: "STALE", Value: "old", Target: []string{"production"}}))
		secretmanager.CreateSecret(t, proj, "dev", "KEEP", "v")
		s := newVercelSync(t, proj, conn, vercelEnv("production"), disableSecretDeletion())

		// Action
		s.trigger(t)

		// Assert
		require.Equal(t, map[string]string{"KEEP": "v", "STALE": "old"}, vercelValues(t, fake, "production", ""))
	})

	t.Run("should write keys through the key schema and delete only stale variables that match it", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `The key schema is how several syncs, or a sync and a person, share one
			environment: a variable outside the schema belongs to someone else.`)

		// Setup
		proj, conn, fake := setupVercel(t)
		fake.Seed(t, vercel.SeedEnv(vercelProject,
			vercel.Env{Key: "APP_STALE", Value: "old", Target: []string{"production"}},
			vercel.Env{Key: "OTHER_TEAM_KEY", Value: "theirs", Target: []string{"production"}},
		))
		secretmanager.CreateSecret(t, proj, "dev", "DB_URL", "postgres://db")
		s := newVercelSync(t, proj, conn, vercelEnv("production"), keySchema("APP_{{secretKey}}"))

		// Action
		s.trigger(t)

		// Assert
		require.Equal(t, map[string]string{"APP_DB_URL": "postgres://db", "OTHER_TEAM_KEY": "theirs"}, vercelValues(t, fake, "production", ""))
	})

	t.Run("should delete its own stale preview variables only on its branch", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, fake := setupVercel(t)
		fake.Seed(t, vercel.SeedEnv(vercelProject,
			vercel.Env{Key: "STALE", Value: "old", Target: []string{"preview"}, GitBranch: "staging"},
			vercel.Env{Key: "STALE", Value: "every-branch", Target: []string{"preview"}},
		))
		secretmanager.CreateSecret(t, proj, "dev", "KEEP", "v")
		s := newVercelSync(t, proj, conn, vercelPreview("staging"))

		// Action
		s.trigger(t)

		// Assert
		require.Equal(t, map[string]string{"KEEP": "v"}, vercelValues(t, fake, "preview", "staging"))
		require.Equal(t, map[string]string{"STALE": "every-branch"}, vercelValues(t, fake, "preview", ""))
	})
}

// Variables created through a Vercel integration, such as Infisical's old Vercel
// Marketplace integration, carry its configurationId, and Vercel's upsert refuses to write
// over them with "already exists". Customers who moved from that integration to secret
// syncs have many of them, which is how a switch to upserts failed every sync that
// touched one.
func TestVercelSecretSync_IntegrationOwnedRecords(t *testing.T) {
	t.Parallel()

	legacy := func(key, value string, target ...string) vercel.Env {
		return vercel.Env{ID: "env_legacy_" + key, Key: key, Value: value, Target: target, ConfigurationID: "icfg_legacy"}
	}

	t.Run("should update a variable created through another Vercel integration in place", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, fake := setupVercel(t)
		fake.Seed(t, vercel.SeedEnv(vercelProject, legacy("API_KEY", "old", "production")))
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "new")
		s := newVercelSync(t, proj, conn, vercelEnv("production"))

		// Action
		s.trigger(t)

		// Assert
		require.Len(t, fake.Envs(t, vercelProject), 1)
		got := vercelRecord(t, fake, "production", "", "API_KEY")
		require.Equal(t, vercel.Env{ID: "env_legacy_API_KEY", Value: "new", ConfigurationID: "icfg_legacy"},
			vercel.Env{ID: got.ID, Value: got.Value, ConfigurationID: got.ConfigurationID})
	})

	t.Run("should update a variable created through another Vercel integration on the sync's preview branch in place", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, fake := setupVercel(t)
		legacyStaging := legacy("BLOB_TOKEN", "old", "preview")
		legacyStaging.GitBranch = "staging"
		fake.Seed(t, vercel.SeedEnv(vercelProject, legacyStaging))
		secretmanager.CreateSecret(t, proj, "dev", "BLOB_TOKEN", "new")
		s := newVercelSync(t, proj, conn, vercelPreview("staging"))

		// Action
		s.trigger(t)

		// Assert
		got := vercelRecord(t, fake, "preview", "staging", "BLOB_TOKEN")
		require.Equal(t, vercel.Env{ID: "env_legacy_BLOB_TOKEN", Value: "new"}, vercel.Env{ID: got.ID, Value: got.Value})
	})

	t.Run("should update every variable created through another integration when they are most of a sync larger than one batch", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `The reported production sync held 192 variables, 73 of them created by the old
			integration, and failed on exactly those 73.`)

		// Setup
		proj, conn, fake := setupVercel(t)
		var seeded []vercel.Env
		for i := range 80 {
			seeded = append(seeded, legacy(fmt.Sprintf("BULK_%03d", i), "old", "production"))
		}
		fake.Seed(t, vercel.SeedEnv(vercelProject, seeded...))
		createSecrets(t, proj, 120)
		s := newVercelSync(t, proj, conn, vercelEnv("production"))

		// Action
		s.trigger(t)

		// Assert
		got := vercelValues(t, fake, "production", "")
		require.Len(t, got, 120)
		for key, value := range got {
			require.Equalf(t, "v", value, "%s was not updated", key)
		}
		require.Equal(t, "env_legacy_BULK_079", vercelRecord(t, fake, "production", "", "BULK_079").ID)
	})

	t.Run("should leave a variable created through another integration untouched when its value already matches", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, fake := setupVercel(t)
		fake.Seed(t, vercel.SeedEnv(vercelProject, legacy("API_KEY", "same", "production")))
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "same")
		s := newVercelSync(t, proj, conn, vercelEnv("production"))

		// Action
		s.trigger(t)

		// Assert
		require.Zero(t, fake.Received(t, "PATCH", "/v9/projects/"+vercelProject+"/env/env_legacy_API_KEY"))
		require.Equal(t, map[string]string{"API_KEY": "same"}, vercelValues(t, fake, "production", ""))
	})

	t.Run("should keep the other environments of a variable created through another integration", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, fake := setupVercel(t)
		fake.Seed(t, vercel.SeedEnv(vercelProject, legacy("API_KEY", "old", "production", "preview")))
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "new")
		s := newVercelSync(t, proj, conn, vercelEnv("production"))

		// Action
		s.trigger(t)

		// Assert
		require.Equal(t, map[string]string{"API_KEY": "new"}, vercelValues(t, fake, "production", ""))
		kept := vercelRecord(t, fake, "preview", "", "API_KEY")
		require.Equal(t, vercel.Env{ID: "env_legacy_API_KEY", Value: "old", Target: []string{"preview"}, ConfigurationID: "icfg_legacy"},
			vercel.Env{ID: kept.ID, Value: kept.Value, Target: kept.Target, ConfigurationID: kept.ConfigurationID})
	})

	t.Run("should replace a variable created through another integration with a sensitive one, keeping its comment, when the sync marks secrets sensitive", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `Vercel never changes a variable to or from sensitive in place, so the sync deletes
			it and writes it again.`)

		// Setup
		proj, conn, fake := setupVercel(t)
		seeded := legacy("API_KEY", "old", "production")
		seeded.Comment = "rotated monthly"
		fake.Seed(t, vercel.SeedEnv(vercelProject, seeded))
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "new")
		s := newVercelSync(t, proj, conn, vercelEnv("production").sensitive())

		// Action
		s.trigger(t)

		// Assert
		got := vercelRecord(t, fake, "production", "", "API_KEY")
		require.Equal(t, vercel.Env{Value: "new", Type: "sensitive", Comment: "rotated monthly"},
			vercel.Env{Value: got.Value, Type: got.Type, Comment: got.Comment})
	})

	t.Run("should update a sensitive variable created through another integration in place when the sync marks secrets sensitive", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, fake := setupVercel(t)
		seeded := legacy("API_KEY", "old", "production")
		seeded.Type = "sensitive"
		fake.Seed(t, vercel.SeedEnv(vercelProject, seeded))
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "new")
		s := newVercelSync(t, proj, conn, vercelEnv("production").sensitive())

		// Action
		s.trigger(t)

		// Assert
		got := vercelRecord(t, fake, "production", "", "API_KEY")
		require.Equal(t, vercel.Env{ID: "env_legacy_API_KEY", Value: "new", Type: "sensitive"},
			vercel.Env{ID: got.ID, Value: got.Value, Type: got.Type})
	})

	t.Run("should replace a sensitive variable created through another integration with an encrypted one when the sync does not mark secrets sensitive", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, fake := setupVercel(t)
		seeded := legacy("API_KEY", "old", "production")
		seeded.Type = "sensitive"
		fake.Seed(t, vercel.SeedEnv(vercelProject, seeded))
		secretmanager.CreateSecret(t, proj, "dev", "API_KEY", "new")
		s := newVercelSync(t, proj, conn, vercelEnv("production"))

		// Action
		s.trigger(t)

		// Assert
		got := vercelRecord(t, fake, "production", "", "API_KEY")
		require.Equal(t, vercel.Env{Value: "new", Type: "encrypted"}, vercel.Env{Value: got.Value, Type: got.Type})
	})

	t.Run("should delete a stale variable created through another integration when it covers only the sync's environment", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, fake := setupVercel(t)
		fake.Seed(t, vercel.SeedEnv(vercelProject,
			legacy("STALE", "old", "production"),
			legacy("SHARED_STALE", "old", "production", "preview"),
		))
		secretmanager.CreateSecret(t, proj, "dev", "KEEP", "v")
		s := newVercelSync(t, proj, conn, vercelEnv("production"))

		// Action
		s.trigger(t)

		// Assert
		require.Equal(t, map[string]string{"KEEP": "v", "SHARED_STALE": "old"}, vercelValues(t, fake, "production", ""))
	})

	t.Run("should write over integration records and its own records in one run when Infisical holds both", func(t *testing.T) {
		t.Parallel()

		// Setup
		proj, conn, fake := setupVercel(t)
		fake.Seed(t, vercel.SeedEnv(vercelProject,
			legacy("LEGACY", "old", "production"),
			legacy("LEGACY_SHARED", "old", "production", "development"),
			vercel.Env{Key: "HAND_MADE", Value: "old", Target: []string{"production"}},
		))
		secretmanager.CreateSecret(t, proj, "dev", "LEGACY", "new")
		secretmanager.CreateSecret(t, proj, "dev", "LEGACY_SHARED", "new")
		secretmanager.CreateSecret(t, proj, "dev", "HAND_MADE", "new")
		secretmanager.CreateSecret(t, proj, "dev", "BRAND_NEW", "new")
		s := newVercelSync(t, proj, conn, vercelEnv("production"))

		// Action
		s.trigger(t)

		// Assert
		require.Equal(t, map[string]string{"LEGACY": "new", "LEGACY_SHARED": "new", "HAND_MADE": "new", "BRAND_NEW": "new"},
			vercelValues(t, fake, "production", ""))
		require.Equal(t, map[string]string{"LEGACY_SHARED": "old"}, vercelValues(t, fake, "development", ""))
	})
}
