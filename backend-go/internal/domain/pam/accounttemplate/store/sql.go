package store

import (
	"fmt"
	"strings"
)

func sprintf(format string, column string) string { return fmt.Sprintf(format, column) }

// likeEscape escapes LIKE wildcards so a search matches them literally (sanitizeSqlLikeString in TS).
func likeEscape(s string) string {
	return strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(s)
}
