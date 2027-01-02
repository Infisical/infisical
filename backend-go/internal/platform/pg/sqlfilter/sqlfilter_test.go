package sqlfilter

import (
	"errors"
	"reflect"
	"testing"
	"time"

	"github.com/infisical/api/internal/platform/errutil"
)

func TestFindWhere_RendersEveryPartInStableOrder(t *testing.T) {
	args := NewArgs(nil)
	sql, err := Find{
		Table:    "secret_tags",
		Equal:    map[string]any{"projectId": "p1", "deletedAt": nil},
		In:       map[string]any{"id": []string{"a", "b"}, "skipped": nil},
		NotEqual: map[string]any{"slug": "x", "empty": ""},
		Search:   map[string]string{"name": "50%_off", "blank": ""},
		NotNull:  []string{"color"},
		Complex:  &Node{Operator: OpOr, Children: []Node{{Operator: OpEq, Field: "a", Value: "1"}, {Operator: OpStartsWith, Field: "b", Value: "z"}}},
	}.Where(args)
	if err != nil {
		t.Fatalf("Where: %v", err)
	}
	want := `"secret_tags"."deletedAt" IS NULL AND "secret_tags"."projectId" = @f0 AND "secret_tags"."id" = ANY(@f1)` +
		` AND NOT "secret_tags"."slug" = @f2 AND "secret_tags"."color" IS NOT NULL AND "secret_tags"."name" ILIKE @f3` +
		` AND (("a" = @f4) OR ("b" ILIKE @f5))`
	if sql != want {
		t.Errorf("sql =\n%s\nwant\n%s", sql, want)
	}
	named := args.Named()
	if named["f3"] != `%50\%\_off%` || named["f5"] != "z%" {
		t.Errorf("args = %v", named)
	}
}

func TestFindWhere_EmptyFilterAddsNoCondition(t *testing.T) {
	sql, err := Find{}.Where(NewArgs(nil))
	if err != nil || sql != "" {
		t.Errorf("Where = %q, %v", sql, err)
	}
}

func TestDynamic_NotGroupNegatesEveryChild(t *testing.T) {
	args := NewArgs(nil)
	sql, err := Dynamic(args, Node{Operator: OpNot, Children: []Node{
		{Operator: OpEq, Field: "a", Value: "1"},
		{Operator: OpNotIn, Field: "b", Values: []string{"x"}},
		{Operator: OpEndsWith, Field: "c", Value: "z"},
		{Operator: OpNe, Field: "d", Value: "q"},
	}})
	if err != nil {
		t.Fatalf("Dynamic: %v", err)
	}
	want := `NOT ("a" = @f0) AND NOT (NOT "b" = ANY(@f1)) AND NOT ("c" ILIKE @f2) AND NOT (NOT "d" = @f3)`
	if sql != want {
		t.Errorf("sql = %s", sql)
	}
}

func TestDynamic_RejectsUnknownOperator(t *testing.T) {
	_, err := Dynamic(NewArgs(nil), Node{Operator: "in", Field: "a"})
	var apiErr *errutil.Error
	if !errors.As(err, &apiErr) {
		t.Fatalf("err = %v, want *errutil.Error", err)
	}
}

func TestArgsBind_DoesNotOverwriteExistingNames(t *testing.T) {
	args := NewArgs(map[string]any{"f1": "kept"})
	if got := args.Bind("new"); got != "@f1_" {
		t.Errorf("placeholder = %s", got)
	}
	if args.Named()["f1"] != "kept" {
		t.Error("existing argument was overwritten")
	}
}

func TestPermissionRulesWhere_AllowIsOrForbidIsAnd(t *testing.T) {
	args := NewArgs(nil)
	sql := PermissionRules{
		Allow: []PermissionRule{
			{"name": {{Operator: "LIKE", Value: "prod-*", IsPattern: true}}},
			{"status": {{Operator: "IN", Value: []string{"active"}}}, "ignored": {{Operator: "=", Value: nil}}},
		},
		Forbid: []PermissionRule{
			{"name": {{Operator: "NOT LIKE", Value: "secret*", IsPattern: true}, {Operator: "!=", Value: "x"}}},
			{"status": {{Operator: "NOT IN", Value: "revoked"}}},
		},
	}.Where(args, "certificates")
	want := `(("certificates"."name" LIKE @f0) OR ("certificates"."status" = ANY(@f1)))` +
		` AND "certificates"."name" NOT LIKE @f2 AND "certificates"."name" != @f3 AND NOT "certificates"."status" = ANY(@f4)`
	if sql != want {
		t.Errorf("sql =\n%s\nwant\n%s", sql, want)
	}
	if args.Named()["f0"] != "prod-%" || args.Named()["f2"] != "secret%" {
		t.Errorf("args = %v", args.Named())
	}
}

func TestPermissionRulesWhere_NoRulesAddsNoCondition(t *testing.T) {
	if sql := (PermissionRules{}).Where(NewArgs(nil), "certificates"); sql != "" {
		t.Errorf("sql = %q", sql)
	}
}

func scimTestResolver(attr string) ScimAttribute {
	switch attr {
	case "userName":
		return ScimAttribute{Column: "users.email"}
	case "displayName":
		return ScimAttribute{Column: "groups.name"}
	case "emails.value":
		return ScimAttribute{Column: "users.email"}
	case "active":
		return ScimAttribute{Condition: func(args *Args, op string, value any) (string, error) {
			return `"isActive" = ` + args.Bind(value), nil
		}}
	default:
		return ScimAttribute{}
	}
}

func TestScim_RendersFilters(t *testing.T) {
	tests := []struct {
		name   string
		filter string
		want   string
		arg    any
	}{
		{"eq lowercases email", `userName eq "Bob@Example.com"`, `"users"."email" = @f0`, "bob@example.com"},
		{"case-insensitive operator", `displayName EQ "Eng"`, `"groups"."name" = @f0`, "Eng"},
		{"starts with escapes wildcards", `displayName sw "a_b"`, `"groups"."name" ILIKE @f0`, `a\_b%`},
		{"contains", `displayName co "x"`, `"groups"."name" ILIKE @f0`, "%x%"},
		{"present", `displayName pr`, `"groups"."name" IS NOT NULL`, nil},
		{"custom condition", `active eq true`, `"isActive" = @f0`, true},
		{"and binds tighter than or", `displayName eq "a" or displayName eq "b" and displayName eq "c"`,
			`("groups"."name" = @f0) OR (("groups"."name" = @f1) AND ("groups"."name" = @f2))`, "a"},
		{"not", `not (displayName eq "a")`, `NOT ("groups"."name" = @f0)`, "a"},
		{"value path", `emails[value eq "A@b.c"]`, `("users"."email" = @f0)`, "a@b.c"},
		{"unknown attribute is ignored", `nickName eq "a"`, ``, nil},
		{"unknown attribute inside and", `nickName eq "a" and displayName eq "b"`, `("groups"."name" = @f0)`, "b"},
		{"empty ends-with is ignored", `displayName ew ""`, ``, nil},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			args := NewArgs(nil)
			sql, err := Scim(args, tt.filter, scimTestResolver)
			if err != nil {
				t.Fatalf("Scim: %v", err)
			}
			if sql != tt.want {
				t.Errorf("sql = %s, want %s", sql, tt.want)
			}
			if tt.arg != nil && args.Named()["f0"] != tt.arg {
				t.Errorf("f0 = %v, want %v", args.Named()["f0"], tt.arg)
			}
		})
	}
}

func TestScim_EmptyStartsWithIsBadRequest(t *testing.T) {
	_, err := Scim(NewArgs(nil), `displayName sw ""`, scimTestResolver)
	var apiErr *errutil.Error
	if !errors.As(err, &apiErr) {
		t.Fatalf("err = %v, want *errutil.Error", err)
	}
}

func TestParseScimFilter_RejectsMalformedInput(t *testing.T) {
	for _, filter := range []string{``, `userName`, `userName eq`, `userName zz "a"`, `(userName eq "a"`, `userName eq "a" extra`, `userName eq "a`, `userName eq [1]`} {
		if _, err := ParseScimFilter(filter); !errors.Is(err, ErrInvalidScimFilter) {
			t.Errorf("ParseScimFilter(%q) err = %v, want ErrInvalidScimFilter", filter, err)
		}
	}
}

func TestParseScimFilter_ParsesLiterals(t *testing.T) {
	got, err := ParseScimFilter(`a eq "q\"x" and b gt 3 and c eq null`)
	if err != nil {
		t.Fatalf("ParseScimFilter: %v", err)
	}
	want := ScimFilter{Op: "and", Children: []ScimFilter{
		{Op: "eq", AttrPath: "a", Value: `q"x`},
		{Op: "gt", AttrPath: "b", Value: float64(3)},
		{Op: "eq", AttrPath: "c", Value: nil},
	}}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("got %+v", got)
	}
}

func TestOrgTreeIDs_CoversRootAndSubOrganizations(t *testing.T) {
	want := `(SELECT "id" FROM "organizations" WHERE "id" = (SELECT COALESCE("rootOrgId", "id") FROM "organizations" WHERE "id" = @orgId)` +
		` OR "rootOrgId" = (SELECT COALESCE("rootOrgId", "id") FROM "organizations" WHERE "id" = @orgId))`
	if got := OrgTreeIDs("@orgId"); got != want {
		t.Errorf("got %s", got)
	}
}

func TestActivityWindow_DailyUpToThirtyDays(t *testing.T) {
	now := time.Date(2026, 3, 2, 15, 4, 0, 0, time.UTC)
	window := NewActivityWindow(now, 3)
	if !window.UseDaily || !window.Start.Equal(time.Date(2026, 2, 27, 0, 0, 0, 0, time.UTC)) {
		t.Fatalf("window = %+v", window)
	}
	want := []string{"2026-02-27", "2026-02-28", "2026-03-01", "2026-03-02"}
	if got := window.Periods(); !reflect.DeepEqual(got, want) {
		t.Errorf("periods = %v", got)
	}
	if got := window.SelectPeriod("certificates", "createdAt"); got != `to_char(date_trunc('day', "certificates"."createdAt"), 'YYYY-MM-DD') as period` {
		t.Errorf("select = %s", got)
	}
}

func TestActivityWindow_MonthlyBeyondThirtyDays(t *testing.T) {
	now := time.Date(2026, 3, 31, 15, 4, 0, 0, time.UTC)
	window := NewActivityWindow(now, 90)
	if window.UseDaily || !window.Start.Equal(time.Date(2025, 12, 1, 0, 0, 0, 0, time.UTC)) {
		t.Fatalf("window = %+v", window)
	}
	want := []string{"2025-12", "2026-01", "2026-02", "2026-03"}
	if got := window.Periods(); !reflect.DeepEqual(got, want) {
		t.Errorf("periods = %v", got)
	}
	if got := window.SelectPeriod("certificates", "createdAt"); got != `to_char(date_trunc('month', "certificates"."createdAt"), 'YYYY-MM') as period` {
		t.Errorf("select = %s", got)
	}
}
