package handler

import (
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/infisical/api/internal/platform/errutil"
)

// slugIssues applies slugSchema({ min: 1, max, field }) to a required field, trimming it in place.
// Zod runs the refinement even after a failed length check, so both issues can appear.
func slugIssues(field string, value *string, max int) []errutil.Issue {
	if value == nil {
		return []errutil.Issue{errutil.Required("string", field)}
	}
	*value = strings.TrimSpace(*value)
	var issues []errutil.Issue
	if *value == "" {
		issues = append(issues, errutil.TooSmall(errutil.SizeString, 1, field+" field must be at least 1 lowercase character", field))
	}
	if utf8.RuneCountInString(*value) > max {
		issues = append(issues, errutil.TooBig(errutil.SizeString, max, fmt.Sprintf("%s field must be at most %d lowercase characters", field, max), field))
	}
	if *value != "" && !slugPattern.MatchString(*value) {
		issues = append(issues, errutil.Custom(field+" field can only contain lowercase letters, numbers, and hyphens", field))
	}
	return issues
}

// stringLengthIssues applies z.string().min(min).max(max) to a required field.
func stringLengthIssues(field string, value *string, min, max int) []errutil.Issue {
	if value == nil {
		return []errutil.Issue{errutil.Required("string", field)}
	}
	length := utf8.RuneCountInString(*value)
	switch {
	case length < min:
		return []errutil.Issue{errutil.TooSmall(errutil.SizeString, min, "", field)}
	case length > max:
		return []errutil.Issue{errutil.TooBig(errutil.SizeString, max, "", field)}
	}
	return nil
}

// authMethodUnionIssues applies the z.union of the settable auth method objects: a missing object
// or an unknown method fails every branch.
func authMethodUnionIssues(in *authMethodInput, methods []string) []errutil.Issue {
	branches := make([][]errutil.Issue, len(methods))
	for i, method := range methods {
		if in == nil {
			branches[i] = []errutil.Issue{errutil.Required("object", "authMethod")}
			continue
		}
		if in.Method == method {
			return nil
		}
		branches[i] = []errutil.Issue{{
			Code: "invalid_literal", Expected: method, Received: in.Method,
			Message: fmt.Sprintf("Invalid literal value, expected %q", method), Path: []any{"authMethod", "method"},
		}}
	}
	return []errutil.Issue{errutil.InvalidUnion(branches, "authMethod")}
}

var (
	gatewayAuthMethods = []string{"aws", "gcp", "kubernetes", "token"}
	relayAuthMethods   = []string{"aws", "token"}
)
