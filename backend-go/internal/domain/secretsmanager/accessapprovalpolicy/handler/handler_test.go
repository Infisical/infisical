package handler

import (
	"encoding/json"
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
	return &createBody{ProjectSlug: "p", Environment: ptr("dev"), SecretPath: "/", Approvers: []ApproverBody{{Type: "user", ID: ptr("u")}}}
}

func setString(v string) optionalString { return optionalString{Set: true, Value: &v} }

func TestValidateCreate(t *testing.T) {
	if err := validateCreate(validCreate()); err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		name   string
		change func(b *createBody)
		want   []string
	}{
		{"empty path", func(b *createBody) { b.SecretPath = "  " }, []string{secretPathEmptyErr}},
		{"no approvers", func(b *createBody) { b.Approvers = nil }, []string{noApproverErr}},
		{"no environment and no approvers", func(b *createBody) { b.Environment, b.Approvers = nil, nil }, []string{noEnvironmentErr, noApproverErr}},
		{"neither id nor username", func(b *createBody) { b.Approvers[0].ID = nil }, []string{usernameOrIDErr}},
		{"bad approver type skips refinements", func(b *createBody) { b.Approvers[0].Type = "robot"; b.Environment = nil },
			[]string{"Invalid discriminator value. Expected 'group' | 'user'"}},
		{"group without id", func(b *createBody) { b.Approvers[0] = ApproverBody{Type: "group"} }, []string{"Required"}},
		{"too many bypassers", func(b *createBody) {
			b.Bypassers = make([]BypasserBody, 101)
			for i := range b.Bypassers {
				b.Bypassers[i] = BypasserBody{Type: "user", ID: ptr("u")}
			}
		}, []string{tooManyBypassersErr}},
		{"zero approvals", func(b *createBody) { b.Approvals = ptr(0.0) }, []string{"Number must be greater than or equal to 1"}},
		{"bad max period", func(b *createBody) { b.MaxTimePeriod = setString("forever") }, []string{maxPeriodErr}},
		{"short expiration", func(b *createBody) { b.RequestExpirationTime = setString("30s") }, []string{expirationMinErr}},
		{"long expiration", func(b *createBody) { b.RequestExpirationTime = setString("400d") }, []string{expirationMaxErr}},
		{"negative expiration", func(b *createBody) { b.RequestExpirationTime = setString("-1h") }, []string{expirationErr}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			b := validCreate()
			tc.change(b)
			got := issueMessages(t, validateCreate(b))
			if strings.Join(got, "|") != strings.Join(tc.want, "|") {
				t.Fatalf("want %q, got %q", tc.want, got)
			}
		})
	}
}

func TestValidateCreate_KeywordsClearDurations(t *testing.T) {
	b := validCreate()
	b.MaxTimePeriod, b.RequestExpirationTime = setString("permanent"), setString("never")
	if err := validateCreate(b); err != nil {
		t.Fatal(err)
	}
	if durationSetting(b.MaxTimePeriod, "permanent") != nil || durationSetting(setString(" 2h "), "never") == nil {
		t.Fatal("keyword handling")
	}
}

func TestValidateUpdate(t *testing.T) {
	b := &updateBody{SecretPath: ptr("   ")}
	if got := issueMessages(t, validateUpdate(b)); got[0] != secretPathEmptyErr {
		t.Fatalf("got %q", got)
	}
	if err := validateUpdate(&updateBody{SecretPath: ptr(" /app/ ")}); err != nil {
		t.Fatal(err)
	}
	if trimPath(" /app/ ") != "/app" || trimPath("/") != "/" {
		t.Fatal("trimPath")
	}
}

func TestUpdateBodyTellsNullFromAbsent(t *testing.T) {
	var b updateBody
	if err := json.Unmarshal([]byte(`{"delegatedApproval":null,"maxTimePeriod":null}`), &b); err != nil {
		t.Fatal(err)
	}
	if !b.DelegatedApproval.Set || b.DelegatedApproval.Value != nil || !b.MaxTimePeriod.Set || b.RequestExpirationTime.Set {
		t.Fatalf("got %+v", b)
	}
}

func TestDefaultName(t *testing.T) {
	name := defaultName(&createBody{Environments: []string{"dev", "prod"}})
	if !strings.HasPrefix(name, "dev-prod-") || len(name) != len("dev-prod-")+3 {
		t.Fatalf("got %q", name)
	}
	if name := defaultName(&createBody{Environment: ptr("dev")}); !strings.HasPrefix(name, "dev-") {
		t.Fatalf("got %q", name)
	}
}
