package migrate

import (
	"os"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestParseSanitizedViews_ReadsTablesSourcesAndColumns(t *testing.T) {
	views, err := parseSanitizedViews("tables:\n  - name: users\n    source: public.users\n    columns:\n      - id\n      # excluded: password\n      - createdAt\n\n  - name: orgs\n    source: public.organizations\n    columns:\n      - id\n")

	require.NoError(t, err)
	require.Equal(t, []sanitizedView{
		{Name: "users", Source: "public.users", Columns: []string{"id", "createdAt"}},
		{Name: "orgs", Source: "public.organizations", Columns: []string{"id"}},
	}, views)
}

func TestParseSanitizedViews_RejectsWhatItDoesNotUnderstand(t *testing.T) {
	for name, config := range map[string]string{
		"no tables":       "tables:\n",
		"unknown key":     "tables:\n  - name: users\n    source: public.users\n    where: true\n    columns:\n      - id\n",
		"missing source":  "tables:\n  - name: users\n    columns:\n      - id\n",
		"missing columns": "tables:\n  - name: users\n    source: public.users\n",
		"not a table map": "views:\n  - name: users\n",
	} {
		t.Run(name, func(t *testing.T) {
			_, err := parseSanitizedViews(config)
			require.Error(t, err)
		})
	}
}

func TestParseSanitizedViews_BundledConfig(t *testing.T) {
	views, err := parseSanitizedViews(sanitizedSchemaConfig)

	require.NoError(t, err)
	require.Greater(t, len(views), 100)
	require.NoError(t, validateSanitizedSQL(sanitizedSchemaSQL(views)))
}

func TestSanitizedSchemaConfig_MatchesTypeScriptBackend(t *testing.T) {
	spec, err := os.ReadFile("../../../../../backend/src/db/sanitized-schema.yaml")
	if os.IsNotExist(err) {
		t.Skip("the TypeScript backend is not checked out next to backend-go")
	}
	require.NoError(t, err)
	require.Equal(t, string(spec), sanitizedSchemaConfig, "run `make sanitized-schema-sync`")
}

func TestSanitizedSchemaSQL_QuotesOnlyWhereNeeded(t *testing.T) {
	sql := sanitizedSchemaSQL([]sanitizedView{{Name: "users", Source: "public.users", Columns: []string{"id", "createdAt"}}})

	require.Equal(t, "CREATE SCHEMA IF NOT EXISTS analytics;\nCREATE VIEW analytics.users AS\nSELECT id, \"createdAt\"\nFROM public.users;\n", sql)
}

func TestValidateSanitizedSQL_RejectsOtherStatements(t *testing.T) {
	err := validateSanitizedSQL("CREATE SCHEMA IF NOT EXISTS analytics; DROP TABLE public.users;")

	require.ErrorContains(t, err, "SANITIZED_SCHEMA_SECURITY_VIOLATION: Only CREATE SCHEMA IF NOT EXISTS and CREATE VIEW allowed. Got: DROP TABLE public.users")
}

func TestGrantSanitizedSchemaSQL(t *testing.T) {
	sql, err := grantSanitizedSchemaSQL("Analyst-1")
	require.NoError(t, err)
	require.Equal(t, "GRANT USAGE ON SCHEMA analytics TO \"Analyst-1\";\nGRANT SELECT ON ALL TABLES IN SCHEMA analytics TO \"Analyst-1\";\n", sql)

	_, err = grantSanitizedSchemaSQL(`x"; DROP SCHEMA public; --`)
	require.ErrorContains(t, err, "SANITIZED_SCHEMA_SECURITY_VIOLATION: Invalid role name.")

	_, err = grantSanitizedSchemaSQL("1analyst")
	require.ErrorContains(t, err, "Role names must start with a letter or underscore")
}

func TestJitter_StaysWithinTwentyPercent(t *testing.T) {
	for range 1000 {
		d := jitter(1000)
		require.GreaterOrEqual(t, int64(d), int64(800))
		require.LessOrEqual(t, int64(d), int64(1200))
	}
}
