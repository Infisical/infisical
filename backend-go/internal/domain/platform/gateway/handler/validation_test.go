package handler

import (
	"strings"
	"testing"
)

func TestSlugIssuesMissingIsRequired(t *testing.T) {
	issues := slugIssues("name", nil, 32)
	if len(issues) != 1 || issues[0].Code != "invalid_type" || issues[0].Expected != "string" || issues[0].Received != "undefined" {
		t.Fatalf("issues = %+v", issues)
	}
}

func TestSlugIssuesReportsLengthAndRefinementTogether(t *testing.T) {
	value := strings.Repeat("A", 33)
	issues := slugIssues("name", &value, 32)
	if len(issues) != 2 || issues[0].Code != "too_big" || issues[1].Code != "custom" {
		t.Fatalf("issues = %+v", issues)
	}
}

func TestSlugIssuesEmptyIsOnlyTooSmall(t *testing.T) {
	value := "  "
	issues := slugIssues("name", &value, 32)
	if len(issues) != 1 || issues[0].Code != "too_small" || issues[0].Minimum != 1 {
		t.Fatalf("issues = %+v", issues)
	}
}

func TestAuthMethodUnionIssues(t *testing.T) {
	missing := authMethodUnionIssues(nil, relayAuthMethods)
	if len(missing) != 1 || missing[0].Code != "invalid_union" || len(missing[0].UnionErrors) != 2 {
		t.Fatalf("missing = %+v", missing)
	}
	if got := authMethodUnionIssues(&authMethodInput{Method: "token"}, relayAuthMethods); got != nil {
		t.Fatalf("known method = %+v, want nil", got)
	}
	unknown := authMethodUnionIssues(&authMethodInput{Method: "gcp"}, relayAuthMethods)
	if len(unknown) != 1 || unknown[0].UnionErrors[0].Issues[0].Code != "invalid_literal" {
		t.Fatalf("unknown = %+v", unknown)
	}
}
