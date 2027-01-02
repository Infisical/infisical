package models

import (
	"math"
	"regexp"
	"slices"
	"strings"
	"time"
)

// TODO(port): pam-core. The policy registry (backend/src/ee/services/pam/pam-policies.ts) belongs to
// pam-core; this is the part a session reads, until that unit lands on the base branch.

const (
	policyRequiresApproval   = "requires-approval"
	policyAllowAutoApproval  = "allow-auto-approval"
	policyAllowBreakGlass    = "allow-break-glass"
	policyRequireMFA         = "require-mfa"
	policyRequireReason      = "require-reason"
	policyMaxSessionDuration = "max-session-duration"
	policyCommandBlocking    = "command-blocking"
	policyOutputMasking      = "output-masking"
	policyMaxRowsReturned    = "max-rows-returned"
	policyDevicePosture      = "device-posture"
	settingSessionLogMasking = "session-log-masking"

	maxRowsReturnedLimit = 1_000_000
)

// DefaultSessionDuration is how long a session lasts when the caller asks for no duration.
const DefaultSessionDuration = time.Hour

// AccessControls are the launch rules an account's template sets.
type AccessControls struct {
	RequiresApproval  bool
	AllowAutoApproval bool
	AllowBreakGlass   bool
	RequireReason     bool
	RequireMFA        bool
	// MaxSessionDuration is zero when the template sets none.
	MaxSessionDuration time.Duration
	// RequiresDevicePosture is true whenever the template stores a device posture policy, even one that
	// no longer parses, so the check fails closed.
	RequiresDevicePosture bool
}

// ResolveAccessControls reads the launch rules from a template's policy map. A value that does not
// parse counts as unset, as in TS.
func ResolveAccessControls(policies map[string]any) AccessControls {
	requiresApproval := policies[policyRequiresApproval] == true
	c := AccessControls{
		RequiresApproval:      requiresApproval,
		AllowAutoApproval:     requiresApproval && policies[policyAllowAutoApproval] == true,
		AllowBreakGlass:       requiresApproval && policies[policyAllowBreakGlass] == true,
		RequireReason:         policies[policyRequireReason] == true,
		RequireMFA:            policies[policyRequireMFA] == true,
		RequiresDevicePosture: policies[policyDevicePosture] != nil,
	}
	if seconds, ok := intInRange(policies[policyMaxSessionDuration], 60, 86400); ok {
		c.MaxSessionDuration = time.Duration(seconds) * time.Second
	}
	return c
}

// MaxSessionDurationOrDefault is the longest session the template allows.
func (c AccessControls) MaxSessionDurationOrDefault() time.Duration {
	if c.MaxSessionDuration > 0 {
		return c.MaxSessionDuration
	}
	return DefaultSessionDuration
}

func intInRange(v any, lo, hi float64) (int64, bool) {
	n, ok := v.(float64)
	if !ok || n != math.Trunc(n) || n < lo || n > hi {
		return 0, false
	}
	return int64(n), true
}

var policyAccountTypes = map[string][]string{
	policyCommandBlocking: {"ssh", "snowflake", "clickhouse"},
	policyOutputMasking:   {"ssh", "postgres", "snowflake", "mongodb"},
	policyMaxRowsReturned: {"postgres", "snowflake", "mongodb"},
}

func policyAppliesTo(policy, accountType string) bool {
	return slices.Contains(policyAccountTypes[policy], accountType)
}

// columnRuleAccountTypes are the types whose output masking can name columns.
var columnRuleAccountTypes = []string{"postgres", "snowflake", "mongodb"}

const (
	presetAccountCredentials = "account-credentials"
	presetCreditCard         = "credit-card"
)

// outputMaskingPresetPatterns is in the order TS emits them.
var outputMaskingPresetPatterns = []struct{ preset, pattern string }{
	{"jwt", `\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*`},
	{"connection-string", `[A-Za-z][A-Za-z0-9+.-]*://[^\s:/@]*:[^\s/"]*@`},
	{"ssn", `\b\d{3}-\d{2}-\d{4}\b`},
	{"email", `[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}`},
	{"ip-address", `\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b`},
	{"phone-number", `(?:\+\d{1,3}[ .-]?)?(?:\(\d{2,4}\)|\b\d{2,4})[ .-]\d{3,4}[ .-]\d{3,4}\b|\+\d{10,15}\b`},
}

func knownPreset(p string) bool {
	if p == presetAccountCredentials || p == presetCreditCard {
		return true
	}
	return slices.ContainsFunc(outputMaskingPresetPatterns, func(e struct{ preset, pattern string }) bool { return e.preset == p })
}

var patternLineSplit = regexp.MustCompile(`\r?\n`)

// SplitPatterns turns a one-pattern-per-line string into its non-blank, trimmed lines.
func SplitPatterns(raw any) []string {
	s, ok := raw.(string)
	if !ok || strings.TrimSpace(s) == "" {
		return []string{}
	}
	out := []string{}
	for _, line := range patternLineSplit.Split(s, -1) {
		if line = strings.TrimSpace(line); line != "" {
			out = append(out, line)
		}
	}
	return out
}

// outputMasking resolves the template's output masking rule, or nil when it masks nothing or does not parse.
func outputMasking(policies map[string]any, accountType string) map[string]any {
	raw, ok := policies[policyOutputMasking].(map[string]any)
	if !ok {
		return nil
	}
	var presets []string
	if list, present := raw["presets"]; present && list != nil {
		items, ok := list.([]any)
		if !ok {
			return nil
		}
		for _, item := range items {
			p, ok := item.(string)
			if !ok || !knownPreset(p) {
				return nil
			}
			if !slices.Contains(presets, p) {
				presets = append(presets, p)
			}
		}
	}
	if p, present := raw["patterns"]; present && p != nil {
		if _, ok := p.(string); !ok {
			return nil
		}
	}

	patterns := []string{}
	for _, e := range outputMaskingPresetPatterns {
		if slices.Contains(presets, e.preset) {
			patterns = append(patterns, e.pattern)
		}
	}
	patterns = append(patterns, SplitPatterns(raw["patterns"])...)
	accountCredentials := slices.Contains(presets, presetAccountCredentials)
	creditCards := slices.Contains(presets, presetCreditCard)

	var columns map[string]any
	if cols, ok := raw["columns"].(map[string]any); ok && slices.Contains(columnRuleAccountTypes, accountType) {
		mode, _ := cols["mode"].(string)
		rules := []any{}
		if r, ok := cols["rules"].([]any); ok {
			rules = r
		}
		if (mode == "deny" || mode == "allow") && (mode == "allow" || len(rules) > 0) {
			columns = map[string]any{"mode": mode, "rules": rules}
		}
	}

	if len(patterns) == 0 && !accountCredentials && !creditCards && columns == nil {
		return nil
	}
	rule := map[string]any{"patterns": patterns, "accountCredentials": accountCredentials, "creditCards": creditCards}
	if columns != nil {
		rule["columns"] = columns
	}
	return rule
}

func maxRowsReturned(policies map[string]any) (int64, bool) {
	return intInRange(policies[policyMaxRowsReturned], 1, maxRowsReturnedLimit)
}

// SessionPolicyRules are the rules the gateway enforces during a session, or nil when there are none.
func SessionPolicyRules(accountType string, policies, settings map[string]any) map[string]any {
	rules := map[string]any{}
	if policyAppliesTo(policyCommandBlocking, accountType) {
		if patterns := SplitPatterns(policies[policyCommandBlocking]); len(patterns) > 0 {
			rules[policyCommandBlocking] = map[string]any{"patterns": patterns}
		}
	}
	if policyAppliesTo(policyOutputMasking, accountType) {
		if masking := outputMasking(policies, accountType); masking != nil {
			rules[policyOutputMasking] = masking
		}
	}
	if policyAppliesTo(policyMaxRowsReturned, accountType) {
		if n, ok := maxRowsReturned(policies); ok {
			rules[policyMaxRowsReturned] = map[string]any{"maxRows": n}
		}
	}
	maskingPatterns := SplitPatterns(settings["sessionLogMaskingPatterns"])
	builtIn := accountType != "windows" && accountType != "windows-ad" && settings["sessionLogMaskingBuiltInDetection"] == true
	if builtIn || len(maskingPatterns) > 0 {
		rules[settingSessionLogMasking] = map[string]any{"patterns": maskingPatterns, "builtInDetection": builtIn}
	}
	if len(rules) == 0 {
		return nil
	}
	return rules
}

// ResultPolicyCapabilities are the gateway capabilities an account's result rules need; an older
// gateway ignores rules it does not know and would show unmasked or unlimited results.
func ResultPolicyCapabilities(accountType string, policies map[string]any) []string {
	var required []string
	if policyAppliesTo(policyOutputMasking, accountType) {
		if masking := outputMasking(policies, accountType); masking != nil {
			if masking["columns"] != nil || accountType == "snowflake" || accountType == "mongodb" {
				required = append(required, "columnMasking")
			} else {
				required = append(required, "outputMasking")
			}
		}
	}
	if policyAppliesTo(policyMaxRowsReturned, accountType) {
		if _, ok := maxRowsReturned(policies); ok {
			required = append(required, "maxRowsReturned")
		}
	}
	return required
}

// ResultPolicyNames names the result policies an account uses, such as "output masking and row limit".
func ResultPolicyNames(required []string) string {
	var names []string
	if slices.ContainsFunc(required, func(c string) bool { return c != "maxRowsReturned" }) {
		names = append(names, "output masking")
	}
	if slices.Contains(required, "maxRowsReturned") {
		names = append(names, "row limit")
	}
	return strings.Join(names, " and ")
}
