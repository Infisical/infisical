package handler

import (
	"errors"
	"strings"
	"testing"

	"github.com/infisical/api/internal/platform/errutil"
)

func issueMessages(t *testing.T, err error) []string {
	t.Helper()
	var v *errutil.ValidationError
	if !errors.As(err, &v) {
		t.Fatalf("want a validation error, got %v", err)
	}
	out := make([]string, len(v.Issues))
	for i, issue := range v.Issues {
		out[i] = issue.Message
	}
	return out
}

func ptr[T any](v T) *T { return &v }

func validCreate() *createBody {
	return &createBody{ProjectID: "p", Environment: ptr("dev"), SecretPath: "/", Approvers: []ReviewerBody{{Type: "user", ID: ptr("u")}}}
}

func TestValidateCreate(t *testing.T) {
	if err := validateCreate(validCreate()); err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		name   string
		change func(b *createBody)
		want   string
	}{
		{"empty path", func(b *createBody) { b.SecretPath = "" }, secretPathEmptyErr},
		{"dot segment", func(b *createBody) { b.SecretPath = "/a/../b" }, secretPathDotSegErr},
		{"long path", func(b *createBody) { b.SecretPath = "/" + strings.Repeat("a", 1024) }, "String must contain at most 1024 character(s)"},
		{"no approvers", func(b *createBody) { b.Approvers = []ReviewerBody{} }, noApproverErr},
		{"too many approvers", func(b *createBody) { b.Approvers = make([]ReviewerBody, 101); fillUsers(b.Approvers) }, tooManyApproversErr},
		{"too many bypassers", func(b *createBody) { b.Bypassers = make([]ReviewerBody, 101); fillUsers(b.Bypassers) }, tooManyBypassersErr},
		{"bad approver type", func(b *createBody) { b.Approvers[0].Type = "robot" }, "Invalid discriminator value. Expected 'group' | 'user'"},
		{"zero approvals", func(b *createBody) { b.Approvals = ptr(0) }, "Number must be greater than or equal to 1"},
		{"no environment", func(b *createBody) { b.Environment = nil }, noEnvironmentRefineErr},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			b := validCreate()
			tc.change(b)
			if got := issueMessages(t, validateCreate(b)); got[0] != tc.want {
				t.Fatalf("want %q, got %q", tc.want, got)
			}
		})
	}
}

func fillUsers(list []ReviewerBody) {
	for i := range list {
		list[i] = ReviewerBody{Type: "user", ID: ptr("u")}
	}
}

func TestValidateUpdateTrimsPath(t *testing.T) {
	b := &updateBody{Approvers: []ReviewerBody{{Type: "group", ID: ptr("g")}}, SecretPath: ptr("   ")}
	if got := issueMessages(t, validateUpdate(b)); got[0] != secretPathEmptyErr {
		t.Fatalf("got %q", got)
	}
	b.SecretPath = ptr(" /app ")
	if err := validateUpdate(b); err != nil {
		t.Fatal(err)
	}
}

func TestDefaultName(t *testing.T) {
	name := defaultName(&createBody{Environments: []string{"dev", "prod"}})
	if !strings.HasPrefix(name, "dev,prod-") || len(name) != len("dev,prod-")+3 {
		t.Fatalf("got %q", name)
	}
}
