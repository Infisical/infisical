package permission

import (
	"strings"

	"github.com/infisical/gocasl"

	"github.com/infisical/api/internal/platform/permission/casl"
)

// opGlob implements the $glob operator with picomatch semantics, which is what stored rules were
// written against.
func opGlob(fieldValue, constraint any) bool {
	val, ok := fieldValue.(string)
	pattern, ok2 := constraint.(string)
	if !ok || !ok2 || strings.TrimSpace(pattern) == "" {
		return false
	}
	matcher := casl.GlobMatcher(pattern)
	return matcher != nil && matcher.Match(val)
}

// PermissionFieldOps returns the default gocasl field operators extended with the custom $glob operator.
func PermissionFieldOps() gocasl.FieldOps {
	return gocasl.DefaultFieldOps().With("$glob", gocasl.Compare(opGlob))
}
