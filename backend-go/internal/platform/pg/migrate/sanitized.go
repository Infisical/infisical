package migrate

import (
	"bufio"
	"context"
	_ "embed"
	"errors"
	"fmt"
	"log/slog"
	"regexp"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// sanitizedSchemaName is the schema of read-only views that expose the
// non-sensitive columns of the application tables (GENERATE_SANITIZED_SCHEMA).
const sanitizedSchemaName = "analytics"

// sanitizedSchemaLock is PgSqlLock.SanitizedSchemaGeneration.
const sanitizedSchemaLock int64 = 2026

// sanitizedSchemaConfig is a copy of backend/src/db/sanitized-schema.yaml, the
// list of tables and columns to expose. `make sanitized-schema-sync` refreshes it.
//
//go:embed sanitized-schema.yaml
var sanitizedSchemaConfig string

type sanitizedView struct {
	Name    string
	Source  string
	Columns []string
}

// parseSanitizedViews reads the one YAML shape sanitized-schema.yaml uses:
//
//	tables:
//	  - name: users
//	    source: public.users
//	    columns:
//	      - id
//
// Anything else is an error, so a file this parser does not understand never
// produces a partial schema.
func parseSanitizedViews(config string) ([]sanitizedView, error) {
	var views []sanitizedView
	sawTables := false
	scanner := bufio.NewScanner(strings.NewReader(config))
	for lineNo := 1; scanner.Scan(); lineNo++ {
		line := strings.TrimRight(scanner.Text(), " \t\r")
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		value := func(prefix string) string { return strings.TrimSpace(strings.TrimPrefix(line, prefix)) }
		switch {
		case line == "tables:":
			sawTables = true
		case !sawTables:
			return nil, fmt.Errorf("sanitized schema config line %d: expected \"tables:\"", lineNo)
		case strings.HasPrefix(line, "  - name:"):
			views = append(views, sanitizedView{Name: value("  - name:")})
		case len(views) == 0:
			return nil, fmt.Errorf("sanitized schema config line %d: expected a table entry", lineNo)
		case strings.HasPrefix(line, "    source:"):
			views[len(views)-1].Source = value("    source:")
		case line == "    columns:":
		case strings.HasPrefix(line, "      - "):
			last := &views[len(views)-1]
			last.Columns = append(last.Columns, value("      - "))
		default:
			return nil, fmt.Errorf("sanitized schema config line %d: unsupported syntax %q", lineNo, line)
		}
	}
	if len(views) == 0 {
		return nil, errors.New("at least one table is required")
	}
	for i, view := range views {
		if view.Name == "" {
			return nil, fmt.Errorf("table[%d]: name is required and must be a non-empty string", i)
		}
		if view.Source == "" {
			return nil, fmt.Errorf("table[%d]: source is required and must be a non-empty string", i)
		}
		if len(view.Columns) == 0 {
			return nil, fmt.Errorf("table[%d]: columns is required and must be a non-empty array of strings", i)
		}
	}
	return views, nil
}

var plainIdentifier = regexp.MustCompile(`^[a-z_][a-z0-9_]*$`)

// quoteIdentifier quotes a name unless Postgres reads it unquoted as written.
func quoteIdentifier(name string) string {
	if plainIdentifier.MatchString(name) {
		return name
	}
	return pgx.Identifier{name}.Sanitize()
}

func quoteQualifiedName(name string) string {
	parts := strings.Split(name, ".")
	for i, part := range parts {
		parts[i] = quoteIdentifier(part)
	}
	return strings.Join(parts, ".")
}

// sanitizedSchemaSQL is the script that creates the schema and one view per configured table.
func sanitizedSchemaSQL(views []sanitizedView) string {
	var sql strings.Builder
	fmt.Fprintf(&sql, "CREATE SCHEMA IF NOT EXISTS %s;\n", quoteIdentifier(sanitizedSchemaName))
	for _, view := range views {
		columns := make([]string, len(view.Columns))
		for i, column := range view.Columns {
			columns[i] = quoteIdentifier(column)
		}
		fmt.Fprintf(&sql, "CREATE VIEW %s.%s AS\nSELECT %s\nFROM %s;\n",
			quoteIdentifier(sanitizedSchemaName), quoteIdentifier(view.Name),
			strings.Join(columns, ", "), quoteQualifiedName(view.Source))
	}
	return sql.String()
}

// validateSanitizedSQL refuses a script that does anything but create the schema and views, since it runs unparameterized.
func validateSanitizedSQL(sql string) error {
	for statement := range strings.SplitSeq(sql, ";") {
		statement = strings.TrimSpace(statement)
		if statement == "" || strings.HasPrefix(statement, "--") {
			continue
		}
		upper := strings.ToUpper(statement)
		if !strings.HasPrefix(upper, "CREATE SCHEMA IF NOT EXISTS") && !strings.HasPrefix(upper, "CREATE VIEW") {
			return fmt.Errorf("SANITIZED_SCHEMA_SECURITY_VIOLATION: Only CREATE SCHEMA IF NOT EXISTS and CREATE VIEW allowed. Got: %s",
				statement[:min(len(statement), 100)])
		}
	}
	return nil
}

var (
	sanitizedRoleChars = regexp.MustCompile(`^[a-zA-Z0-9_-]+$`)
	// roleIdentifier is the stricter rule the TypeScript view generator applies after the character check.
	roleIdentifier = regexp.MustCompile(`^[a-zA-Z_][a-zA-Z0-9_-]*$`)
)

func grantSanitizedSchemaSQL(role string) (string, error) {
	if !sanitizedRoleChars.MatchString(role) {
		return "", fmt.Errorf("SANITIZED_SCHEMA_SECURITY_VIOLATION: Invalid role name. Only alphanumeric characters, underscores, and hyphens are allowed. Got: %s", role)
	}
	if !roleIdentifier.MatchString(role) {
		return "", fmt.Errorf("Invalid role name: %q. Role names must start with a letter or underscore, and contain only letters, digits, underscores, and hyphens.", role) //nolint:staticcheck // the TypeScript backend's message
	}
	schema, quotedRole := quoteIdentifier(sanitizedSchemaName), quoteIdentifier(role)
	return fmt.Sprintf("GRANT USAGE ON SCHEMA %s TO %s;\nGRANT SELECT ON ALL TABLES IN SCHEMA %s TO %s;\n",
		schema, quotedRole, schema, quotedRole), nil
}

// execer runs a script of several statements; pgx pools and transactions both satisfy it.
type execer interface {
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
}

func dropSanitizedSchema(ctx context.Context, logger *slog.Logger, db execer) error {
	if _, err := db.Exec(ctx, `DROP SCHEMA IF EXISTS "`+sanitizedSchemaName+`" CASCADE`); err != nil {
		return fmt.Errorf("dropping sanitized schema: %w", err)
	}
	logger.InfoContext(ctx, "Dropped existing sanitized schema")
	return nil
}

// createSanitizedSchema creates the views and, when role is set, grants it read access.
func createSanitizedSchema(ctx context.Context, logger *slog.Logger, db execer, role string) error {
	views, err := parseSanitizedViews(sanitizedSchemaConfig)
	if err != nil {
		return err
	}
	sql := sanitizedSchemaSQL(views)
	if err := validateSanitizedSQL(sql); err != nil {
		return err
	}
	if _, err := db.Exec(ctx, sql); err != nil {
		return fmt.Errorf("creating sanitized schema: %w", err)
	}
	logger.InfoContext(ctx, "Created sanitized schema and views")

	if role == "" {
		return nil
	}
	grant, err := grantSanitizedSchemaSQL(role)
	if err != nil {
		return err
	}
	if _, err := db.Exec(ctx, grant); err != nil {
		return fmt.Errorf("granting access to sanitized schema: %w", err)
	}
	logger.InfoContext(ctx, "Granted read access on sanitized schema to role: "+role)
	return nil
}
