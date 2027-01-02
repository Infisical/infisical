package models_test

import (
	"reflect"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/pam/pamsession/models"
)

func TestResolveAccessControls(t *testing.T) {
	c := models.ResolveAccessControls(map[string]any{
		"requires-approval": true, "allow-auto-approval": true, "require-reason": true,
		"max-session-duration": float64(120), "device-posture": map[string]any{"bad": 1},
	})
	if !c.RequiresApproval || !c.AllowAutoApproval || !c.RequireReason || c.RequireMFA || !c.RequiresDevicePosture {
		t.Fatalf("%+v", c)
	}
	if c.MaxSessionDurationOrDefault() != 2*time.Minute {
		t.Fatal(c.MaxSessionDuration)
	}

	c = models.ResolveAccessControls(map[string]any{"allow-auto-approval": true, "max-session-duration": float64(30)})
	if c.AllowAutoApproval || c.MaxSessionDurationOrDefault() != models.DefaultSessionDuration {
		t.Fatalf("auto approval needs approval and 30s is below the minimum: %+v", c)
	}
}

func TestSessionPolicyRulesEmpty(t *testing.T) {
	if r := models.SessionPolicyRules("windows", map[string]any{"command-blocking": "x"}, map[string]any{"sessionLogMaskingBuiltInDetection": true}); r != nil {
		t.Fatalf("windows has no applicable rules, got %+v", r)
	}
}

func TestOutputMaskingColumnsAndCapabilities(t *testing.T) {
	policies := map[string]any{"output-masking": map[string]any{"presets": []any{}, "patterns": "", "columns": map[string]any{"mode": "allow", "rules": []any{}}}}
	if got := models.ResultPolicyCapabilities("postgres", policies); !reflect.DeepEqual(got, []string{"columnMasking"}) {
		t.Fatal(got)
	}
	if got := models.ResultPolicyCapabilities("ssh", policies); got != nil {
		t.Fatalf("ssh ignores column rules and nothing else is masked: %v", got)
	}
	invalid := map[string]any{"output-masking": map[string]any{"presets": []any{"nope"}}}
	if got := models.ResultPolicyCapabilities("postgres", invalid); got != nil {
		t.Fatalf("an unparseable policy is unset: %v", got)
	}
	if got := models.ResultPolicyNames([]string{"outputMasking", "maxRowsReturned"}); got != "output masking and row limit" {
		t.Fatal(got)
	}
}

func TestSplitPatterns(t *testing.T) {
	if got := models.SplitPatterns(" a \r\n\n b"); !reflect.DeepEqual(got, []string{"a", "b"}) {
		t.Fatal(got)
	}
	if got := models.SplitPatterns(nil); len(got) != 0 {
		t.Fatal(got)
	}
}

func TestQualifyUsernameWithDomain(t *testing.T) {
	for in, want := range map[string]string{"bob": `CORP\bob`, `X\bob`: `X\bob`, "bob@corp.com": "bob@corp.com"} {
		if got := models.QualifyUsernameWithDomain(in, "corp.example.com"); got != want {
			t.Fatalf("%s: %s", in, got)
		}
	}
}
