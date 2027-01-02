// Package migrate ports the boot-time migration check of the TypeScript backend
// (backend/src/auto-start-migrations.ts).
//
// The schema is still authored as Knex migrations under backend/src/db/migrations.
// This binary bundles their result (pg/schema/baseline.sql) and their names, so it
// can create the schema in an empty database (application and audit log) and
// recognize one the TypeScript image migrated, but it cannot apply a single
// migration to a database that is partly migrated: boot fails with
// ErrIncrementalMigration in that case.
//
// Instances of both backends serialize on the infisical_migrations_startup_lock
// row (startuplock.go), so a mixed rollout migrates once.
package migrate

import (
	"regexp"
	"slices"
	"strings"
)

// Direction says how the migrations applied to a database relate to the ones this binary bundles.
type Direction string

const (
	DirectionCurrent Direction = "current"
	DirectionBehind  Direction = "behind"
	DirectionAhead   Direction = "ahead"
	DirectionInvalid Direction = "invalid"
)

// BootState is the outcome of comparing applied and bundled migration names.
type BootState struct {
	Direction Direction
	// UnknownApplied are in the database but not in this binary.
	UnknownApplied []string
	// Pending are in this binary but not yet applied.
	Pending []string
}

// partlyMigrated reports a database that is behind but has some of the bundled
// migrations, which only the TypeScript image can bring up to date.
func (s BootState) partlyMigrated(bundled []string) bool {
	return s.Direction == DirectionBehind && len(s.Pending) < len(bundled)
}

// BootDirection compares the migrations applied to a database with the bundled ones.
func BootDirection(applied, bundled []string) BootState {
	var unknownApplied, pending []string
	for _, name := range applied {
		if !slices.Contains(bundled, name) {
			unknownApplied = append(unknownApplied, name)
		}
	}
	for _, name := range bundled {
		if !slices.Contains(applied, name) {
			pending = append(pending, name)
		}
	}

	switch {
	// A true fork: applying pending migrations on top of a history this binary does not know is the one unsafe case.
	case len(unknownApplied) > 0 && len(pending) > 0:
		return BootState{Direction: DirectionInvalid, UnknownApplied: unknownApplied, Pending: pending}
	// Nothing to apply, so it is safe to boot however the unknown migrations interleave with the bundled ones.
	case len(unknownApplied) > 0:
		return BootState{Direction: DirectionAhead, UnknownApplied: unknownApplied}
	case len(pending) > 0:
		return BootState{Direction: DirectionBehind, Pending: pending}
	default:
		return BootState{Direction: DirectionCurrent}
	}
}

var bundledMigrationRow = regexp.MustCompile(`(?m)^INSERT INTO public\.infisical_migrations VALUES \(\d+, '([^']+)'`)

// BundledNames lists the migrations in a knex bookkeeping dump, sorted, with the
// file extension the TypeScript build records: ".mjs" in production, ".ts" otherwise.
func BundledNames(knexMigrationsDump string, production bool) []string {
	rows := bundledMigrationRow.FindAllStringSubmatch(knexMigrationsDump, -1)
	names := make([]string, 0, len(rows))
	for _, row := range rows {
		names = append(names, migrationFileName(row[1], production))
	}
	slices.Sort(names)
	return names
}

func migrationFileName(name string, production bool) string {
	if production {
		return strings.TrimSuffix(name, ".ts") + ".mjs"
	}
	return name
}

type dateRange struct{ Earliest, Latest string }

var migrationDatePrefix = regexp.MustCompile(`^\d{8}`)

// migrationDateRange reads the YYYYMMDD prefix of migration names; ok is false when none has one.
func migrationDateRange(names []string) (r dateRange, ok bool) {
	var stamps []string
	for _, name := range names {
		if stamp := migrationDatePrefix.FindString(name); stamp != "" {
			stamps = append(stamps, stamp)
		}
	}
	if len(stamps) == 0 {
		return dateRange{}, false
	}
	slices.Sort(stamps)
	format := func(stamp string) string { return stamp[0:4] + "-" + stamp[4:6] + "-" + stamp[6:8] }
	return dateRange{Earliest: format(stamps[0]), Latest: format(stamps[len(stamps)-1])}, true
}
