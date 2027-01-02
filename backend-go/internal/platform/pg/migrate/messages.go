package migrate

import (
	"fmt"
	"strings"
)

func imageVersionTag(platformVersion string) string {
	if platformVersion == "" {
		return "development"
	}
	if strings.HasPrefix(platformVersion, "v") {
		return platformVersion
	}
	return "v" + platformVersion
}

func joinOrNone(names []string) string {
	if len(names) == 0 {
		return "none"
	}
	return strings.Join(names, ", ")
}

func unknownAppliedMessage(databaseName, imageVersion string, unknownApplied []string) string {
	sections := []string{
		fmt.Sprintf("Database has applied migrations that this image does not bundle [database=%s] [imageVersion=%s].", databaseName, imageVersion),
		"This image has nothing pending to apply, so startup migrations are skipped.",
		"This is expected during rolling deployments or rollbacks when a peer instance on a different image has already applied them.",
	}
	if dates, ok := migrationDateRange(unknownApplied); ok {
		sections = append(sections, fmt.Sprintf(
			"The database contains migrations dated up to %[1]s that this image does not bundle. If this is not a rolling deployment, verify the intended image version is deployed — an Infisical image released on or after %[1]s should include them.",
			dates.Latest))
	} else {
		sections = append(sections, "If this is not a rolling deployment, verify that the intended image version is deployed.")
	}
	return strings.Join(sections, " ")
}

func invalidHistoryError(databaseName, imageVersion string, state BootState) error {
	sections := []string{
		fmt.Sprintf("Database migration history does not match this image [database=%s] [imageVersion=%s].", databaseName, imageVersion),
		"This usually means the database was migrated by a different (typically newer) Infisical image than the one currently running — for example after a rollback or a mixed-version rollout.",
		fmt.Sprintf("Unknown applied migrations (in DB but not in this image, count=%d): %s.", len(state.UnknownApplied), joinOrNone(state.UnknownApplied)),
		fmt.Sprintf("Pending bundled migrations (in this image but not yet applied, count=%d): %s.", len(state.Pending), joinOrNone(state.Pending)),
	}

	unknownDates, hasUnknownDates := migrationDateRange(state.UnknownApplied)
	pendingDates, hasPendingDates := migrationDateRange(state.Pending)
	if hasUnknownDates && hasPendingDates {
		sections = append(sections, fmt.Sprintf(
			"Timeline: this image's pending migrations are dated %s to %s; the unknown applied migrations in the database are dated %s to %s.",
			pendingDates.Earliest, pendingDates.Latest, unknownDates.Earliest, unknownDates.Latest))
	} else if hasUnknownDates {
		sections = append(sections, fmt.Sprintf(
			"Timeline: the unknown applied migrations in the database are dated %s to %s.", unknownDates.Earliest, unknownDates.Latest))
	}

	if hasUnknownDates {
		sections = append(sections, fmt.Sprintf(
			"To resolve: deploy an Infisical image released on or after %s so its bundled migrations include the unknown ones above, or restore the database to a state matching this image's migrations.",
			unknownDates.Latest))
	} else {
		sections = append(sections, "To resolve: deploy a newer Infisical image whose bundled migrations include the unknown ones above, or restore the database to a state matching this image's migrations.")
	}
	return fmt.Errorf("%s", strings.Join(sections, " "))
}
