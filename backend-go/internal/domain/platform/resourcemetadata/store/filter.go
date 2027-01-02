package store

import (
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/resourcemetadata/models"
)

// KeyFilter keeps resources that have metadata under Key, with exactly Value when it is set.
type KeyFilter struct {
	Key   string
	Value *string
}

// HasMetadataSQL returns a WHERE condition for another table's list query that keeps rows having
// metadata for every filter. parentID is the SQL expression for the row's ID (such as
// `certificates.id`); the filter values are added to args. No filters gives "TRUE".
func HasMetadataSQL(kind models.OwnerKind, parentID string, filters []KeyFilter, args pgx.NamedArgs) (string, error) {
	column, ok := ownerColumns[kind]
	if !ok {
		return "", fmt.Errorf("resourcemetadata: unknown owner kind %q", kind)
	}
	if len(filters) == 0 {
		return "TRUE", nil
	}
	conditions := make([]string, len(filters))
	for i, filter := range filters {
		keyArg := fmt.Sprintf("metadataKey%d", i)
		args[keyArg] = filter.Key
		condition := fmt.Sprintf(`EXISTS (SELECT 1 FROM resource_metadata WHERE resource_metadata.%q = %s AND resource_metadata.key = @%s`,
			column, parentID, keyArg)
		if filter.Value != nil {
			valueArg := fmt.Sprintf("metadataValue%d", i)
			args[valueArg] = *filter.Value
			condition += ` AND resource_metadata.value = @` + valueArg
		}
		conditions[i] = condition + ")"
	}
	return "(" + strings.Join(conditions, " AND ") + ")", nil
}
