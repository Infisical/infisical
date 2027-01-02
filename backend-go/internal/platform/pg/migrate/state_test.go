package migrate

import (
	"testing"

	"github.com/stretchr/testify/require"
)

const (
	first         = "20240101000000_first.mjs"
	second        = "20240102000000_second.mjs"
	renamedSecond = "20240102000000_second-renamed.mjs"
	future        = "20240103000000_future.mjs"
)

func TestBootDirection_Current(t *testing.T) {
	require.Equal(t, BootState{Direction: DirectionCurrent}, BootDirection([]string{first, second}, []string{first, second}))
	require.Equal(t, BootState{Direction: DirectionCurrent}, BootDirection([]string{first, second, future}, []string{first, second, future}))
}

func TestBootDirection_Behind(t *testing.T) {
	require.Equal(t,
		BootState{Direction: DirectionBehind, Pending: []string{second}},
		BootDirection([]string{first}, []string{first, second}))
}

func TestBootDirection_FirstDeploymentIsBehind(t *testing.T) {
	require.Equal(t,
		BootState{Direction: DirectionBehind, Pending: []string{first, second}},
		BootDirection(nil, []string{first, second}))
}

func TestBootDirection_Ahead(t *testing.T) {
	require.Equal(t,
		BootState{Direction: DirectionAhead, UnknownApplied: []string{future}},
		BootDirection([]string{first, second, future}, []string{first, second}))
}

func TestBootDirection_AheadWithBackdatedUnknownMigration(t *testing.T) {
	backdated := "20240101120000_backdated.mjs"

	state := BootDirection([]string{first, backdated, second}, []string{first, second})

	require.Equal(t, BootState{Direction: DirectionAhead, UnknownApplied: []string{backdated}}, state)
}

func TestBootDirection_InvalidOnUnknownHistoricalMigration(t *testing.T) {
	require.Equal(t,
		BootState{Direction: DirectionInvalid, UnknownApplied: []string{renamedSecond}, Pending: []string{second, future}},
		BootDirection([]string{first, renamedSecond}, []string{first, second, future}))
}

func TestBootDirection_InvalidOnUnknownFutureAndMissingBundled(t *testing.T) {
	require.Equal(t,
		BootState{Direction: DirectionInvalid, UnknownApplied: []string{future}, Pending: []string{second}},
		BootDirection([]string{first, future}, []string{first, second}))
}

const knexDump = `SET statement_timeout = 0;
INSERT INTO public.infisical_migrations VALUES (2, '20231128092347_user-encryption-key.ts', 1, '2027-01-02 09:03:53.701+00');
INSERT INTO public.infisical_migrations VALUES (1, '20231128072457_user.ts', 1, '2027-01-02 09:03:53.69+00');
INSERT INTO public.infisical_migrations_lock VALUES (1, 0);
`

func TestBundledNames_ProductionRecordsMjs(t *testing.T) {
	require.Equal(t,
		[]string{"20231128072457_user.mjs", "20231128092347_user-encryption-key.mjs"},
		BundledNames(knexDump, true))
}

func TestBundledNames_DevelopmentRecordsTs(t *testing.T) {
	require.Equal(t,
		[]string{"20231128072457_user.ts", "20231128092347_user-encryption-key.ts"},
		BundledNames(knexDump, false))
}

func TestImageVersionTag(t *testing.T) {
	require.Equal(t, "development", imageVersionTag(""))
	require.Equal(t, "v0.150.0", imageVersionTag("0.150.0"))
	require.Equal(t, "v0.150.0", imageVersionTag("v0.150.0"))
}

func TestInvalidHistoryError_NamesBothSidesAndTimeline(t *testing.T) {
	err := invalidHistoryError("application", "v1.2.3", BootState{
		Direction: DirectionInvalid, UnknownApplied: []string{future}, Pending: []string{second},
	})

	require.EqualError(t, err, "Database migration history does not match this image [database=application] [imageVersion=v1.2.3]. "+
		"This usually means the database was migrated by a different (typically newer) Infisical image than the one currently running — for example after a rollback or a mixed-version rollout. "+
		"Unknown applied migrations (in DB but not in this image, count=1): "+future+". "+
		"Pending bundled migrations (in this image but not yet applied, count=1): "+second+". "+
		"Timeline: this image's pending migrations are dated 2024-01-02 to 2024-01-02; the unknown applied migrations in the database are dated 2024-01-03 to 2024-01-03. "+
		"To resolve: deploy an Infisical image released on or after 2024-01-03 so its bundled migrations include the unknown ones above, or restore the database to a state matching this image's migrations.")
}

func TestInvalidHistoryError_WithoutDatedNames(t *testing.T) {
	err := invalidHistoryError("audit-log", "development", BootState{
		Direction: DirectionInvalid, UnknownApplied: []string{"manual.mjs"}, Pending: []string{second},
	})

	require.ErrorContains(t, err, "[database=audit-log] [imageVersion=development]")
	require.NotContains(t, err.Error(), "Timeline:")
	require.ErrorContains(t, err, "To resolve: deploy a newer Infisical image whose bundled migrations include the unknown ones above")
}

func TestUnknownAppliedMessage(t *testing.T) {
	dated := unknownAppliedMessage("application", "v1.2.3", []string{future})
	require.Contains(t, dated, "Database has applied migrations that this image does not bundle [database=application] [imageVersion=v1.2.3].")
	require.Contains(t, dated, "an Infisical image released on or after 2024-01-03 should include them.")

	undated := unknownAppliedMessage("application", "v1.2.3", []string{"manual.mjs"})
	require.Contains(t, undated, "If this is not a rolling deployment, verify that the intended image version is deployed.")
}
