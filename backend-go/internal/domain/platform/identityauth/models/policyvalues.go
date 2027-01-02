package models

import (
	"math"
	"sort"
	"strconv"
	"strings"

	"github.com/infisical/api/internal/platform/permission/picomatch"
)

// Bound claim and audience settings are comma separated lists of glob patterns, matched the way
// the TS backend does with picomatch's bash rules. Spec: ce/models/policy-values.ts.

// SplitPolicyValues splits a comma separated policy list. Commas inside a brace glob such as
// `{s,org/.github/}` do not separate entries.
func SplitPolicyValues(value string) []string {
	parts := []string{}
	var current strings.Builder
	braceDepth := 0
	flush := func() {
		if trimmed := strings.TrimSpace(current.String()); trimmed != "" {
			parts = append(parts, trimmed)
		}
		current.Reset()
	}
	for _, char := range value {
		switch {
		case char == '{':
			braceDepth++
		case char == '}' && braceDepth > 0:
			braceDepth--
		}
		if char == ',' && braceDepth == 0 {
			flush()
			continue
		}
		current.WriteRune(char)
	}
	flush()
	return parts
}

// FormatPolicyValues is the stored spelling of a policy list: its entries joined with ", ".
func FormatPolicyValues(value string) string {
	return strings.Join(SplitPolicyValues(value), ", ")
}

func stringMatchesPolicy(value, policyValue string) bool {
	if policyValue == value {
		return true
	}
	matcher, err := picomatch.Compile(policyValue, picomatch.Options{Bash: true})
	return err == nil && matcher.Match(value)
}

// jsNumberString spells a JSON number the way JavaScript's String(number) does.
func jsNumberString(n float64) string {
	if abs := math.Abs(n); abs != 0 && (abs >= 1e21 || abs < 1e-6) {
		mantissa, exponent, _ := strings.Cut(strconv.FormatFloat(n, 'e', -1, 64), "e")
		power, _ := strconv.Atoi(exponent) //nolint:errcheck // the pattern above only lets digits through
		sign := "+"
		if power < 0 {
			sign = ""
		}
		return mantissa + "e" + sign + strconv.Itoa(power)
	}
	return strconv.FormatFloat(n, 'f', -1, 64)
}

// scalarMatchesPolicy matches a string by glob. A boolean or number matches only its exact
// spelling, so false never satisfies "infisical" and 42 never matches "042".
func scalarMatchesPolicy(claimValue any, policyValue string) bool {
	switch value := claimValue.(type) {
	case string:
		return stringMatchesPolicy(value, policyValue)
	case bool:
		return (policyValue == "true" && value) || (policyValue == "false" && !value)
	case float64:
		return !math.IsInf(value, 0) && !math.IsNaN(value) && jsNumberString(value) == policyValue
	}
	return false
}

// AudienceMatchesPolicy takes the aud claim: a string or an array of strings (RFC 7519).
func AudienceMatchesPolicy(audience any, policyValue string) bool {
	switch value := audience.(type) {
	case string:
		return stringMatchesPolicy(value, policyValue)
	case []any:
		for _, entry := range value {
			if text, ok := entry.(string); ok && stringMatchesPolicy(text, policyValue) {
				return true
			}
		}
	}
	return false
}

// SingleClaimMatchesPolicy is for claims that hold one value: an array never matches.
func SingleClaimMatchesPolicy(claimValue any, policyValue string) bool {
	return scalarMatchesPolicy(claimValue, policyValue)
}

// ClaimMatchesPolicy also accepts a flat array when any scalar entry matches. Nested arrays are
// not walked.
func ClaimMatchesPolicy(claimValue any, policyValue string) bool {
	if entries, ok := claimValue.([]any); ok {
		for _, entry := range entries {
			if scalarMatchesPolicy(entry, policyValue) {
				return true
			}
		}
		return false
	}
	return scalarMatchesPolicy(claimValue, policyValue)
}

func boundClaimMatchesPolicy(claimKey string, claimValue any, policyValue string) bool {
	switch claimKey {
	case "sub", "iss", "jti":
		return SingleClaimMatchesPolicy(claimValue, policyValue)
	}
	return ClaimMatchesPolicy(claimValue, policyValue)
}

// ClaimByPath reads a dot separated path out of decoded token claims. Only objects are walked.
func ClaimByPath(claims map[string]any, path string) (any, bool) {
	var current any = claims
	for _, part := range strings.Split(path, ".") {
		object, ok := current.(map[string]any)
		if !ok {
			return nil, false
		}
		if current, ok = object[part]; !ok {
			return nil, false
		}
	}
	return current, true
}

// BoundClaimFailure names the first bound claim a token fails.
type BoundClaimFailure struct {
	ClaimKey string
	Missing  bool
}

// boundClaimKeys lists the keys in the order Postgres stores a jsonb object's keys (shorter
// first, then by bytes), which is the order the TS backend checks them in.
func boundClaimKeys(boundClaims map[string]string) []string {
	keys := make([]string, 0, len(boundClaims))
	for key := range boundClaims {
		keys = append(keys, key)
	}
	sort.Slice(keys, func(i, j int) bool {
		if len(keys[i]) != len(keys[j]) {
			return len(keys[i]) < len(keys[j])
		}
		return keys[i] < keys[j]
	})
	return keys
}

// FindBoundClaimFailure is nil when the token satisfies every bound claim. A claim is missing
// when the token has no value there (false, 0 and "" are values), and mismatched when none of
// the claim's policy values matches.
func FindBoundClaimFailure(claims map[string]any, boundClaims map[string]string) *BoundClaimFailure {
	for _, claimKey := range boundClaimKeys(boundClaims) {
		value, found := ClaimByPath(claims, claimKey)
		if !found || value == nil {
			return &BoundClaimFailure{ClaimKey: claimKey, Missing: true}
		}
		allowed := false
		for _, policyValue := range SplitPolicyValues(boundClaims[claimKey]) {
			if boundClaimMatchesPolicy(claimKey, value, policyValue) {
				allowed = true
				break
			}
		}
		if !allowed {
			return &BoundClaimFailure{ClaimKey: claimKey}
		}
	}
	return nil
}
