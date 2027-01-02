package service

import (
	"context"
	"encoding/json"
	"slices"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/domain/platform/approvals/store"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
)

type profileCondition struct {
	ProfileNames []string `json:"profileNames"`
}

type signingLimits struct {
	MaxSignings *int    `json:"maxSignings"`
	MaxWindow   *string `json:"maxWindowDuration"`
}

type pamLimits struct {
	AccessDuration struct {
		Min string `json:"min"`
		Max string `json:"max"`
	} `json:"accessDuration"`
}

func ProductPolicyValidation(kind models.PolicyType, conditions, constraints json.RawMessage) error {
	if conditions != nil {
		var objects []map[string]json.RawMessage
		if json.Unmarshal(conditions, &objects) != nil || objects == nil {
			return errutil.Invalid("Expected array", "conditions")
		}
		action := kind == models.PolicyTypeCertRevocation || kind == models.PolicyTypeCertDeletion
		if action && (len(objects) < 1 || len(objects) > 50) {
			return errutil.Invalid("Expected between 1 and 50 conditions", "conditions")
		}
		for i, object := range objects {
			if object == nil {
				return errutil.Invalid("Expected object", "conditions", i)
			}
			if !action && kind != models.PolicyTypeCertRequest {
				continue
			}
			var names []*string
			if json.Unmarshal(object["profileNames"], &names) != nil || names == nil {
				return errutil.Invalid("Expected array", "conditions", i, "profileNames")
			}
			if action && (len(names) < 1 || len(names) > 100) {
				return errutil.Invalid("Expected between 1 and 100 profile names", "conditions", i, "profileNames")
			}
			for j, name := range names {
				if name == nil {
					return errutil.Invalid("Expected string", "conditions", i, "profileNames", j)
				}
				if action {
					n := len(utf16.Encode([]rune(strings.TrimSpace(*name))))
					if n < 1 || n > 255 {
						return errutil.Invalid("Expected between 1 and 255 characters", "conditions", i, "profileNames", j)
					}
				}
			}
		}
	}
	if constraints == nil {
		return nil
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(constraints, &fields) != nil || fields == nil {
		return errutil.Invalid("Expected object", "constraints")
	}
	switch kind {
	case models.PolicyTypeCertRequest:
		if raw, ok := fields["operation"]; ok {
			var operation string
			if json.Unmarshal(raw, &operation) != nil || (operation != "issuance" && operation != "renewal") {
				return errutil.Invalid("Invalid enum value", "constraints", "operation")
			}
		}
	case models.PolicyTypePamAccess:
		var limits pamLimits
		if json.Unmarshal(constraints, &limits) != nil {
			return errutil.Invalid("Expected object with string min and max", "constraints", "accessDuration")
		}
		if !durationWithin(limits.AccessDuration.Min, 30*time.Second, 7*24*time.Hour) {
			return errutil.Invalid("Duration must be between 30 seconds and 7 days", "constraints", "accessDuration", "min")
		}
		if !durationWithin(limits.AccessDuration.Max, 30*time.Second, 7*24*time.Hour) {
			return errutil.Invalid("Duration must be between 30 seconds and 7 days", "constraints", "accessDuration", "max")
		}
	case models.PolicyTypeCertCodeSigning:
		var limits signingLimits
		if json.Unmarshal(constraints, &limits) != nil {
			return errutil.Invalid("Invalid signing constraints", "constraints")
		}
		if _, ok := fields["maxSignings"]; ok && (limits.MaxSignings == nil || *limits.MaxSignings < 1) {
			return errutil.Invalid("Expected a positive integer", "constraints", "maxSignings")
		}
		if _, ok := fields["maxWindowDuration"]; ok && (limits.MaxWindow == nil || !durationWithin(*limits.MaxWindow, time.Minute, 30*24*time.Hour)) {
			return errutil.Invalid("Window duration must be between 1 minute and 30 days", "constraints", "maxWindowDuration")
		}
		if limits.MaxWindow == nil && limits.MaxSignings == nil {
			return errutil.Invalid("At least one constraint (maxWindowDuration or maxSignings) is required", "constraints")
		}
	case models.PolicyTypeCertRevocation, models.PolicyTypeCertDeletion, models.PolicyTypeSecretAccess, models.PolicyTypeSecretChange:
	}
	return nil
}

func durationWithin(value string, minimum, maximum time.Duration) bool {
	d, ok := models.ParseDuration(value)
	return ok && d >= minimum && d <= maximum
}

func certificateOperation(constraints json.RawMessage) string {
	var value struct {
		Operation string `json:"operation"`
	}
	if err := json.Unmarshal(constraints, &value); err == nil && value.Operation == "renewal" {
		return "renewal"
	}
	return "issuance"
}

func MergeCertificateRequestConstraints(stored, update json.RawMessage) (json.RawMessage, error) {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(update, &fields); err != nil {
		return nil, err
	}
	if _, ok := fields["operation"]; !ok {
		return stored, nil
	}
	previous, next := certificateOperation(stored), certificateOperation(update)
	if previous != next {
		article := "a"
		if previous == "issuance" {
			article = "an"
		}
		return nil, errutil.BadRequest("This is %s %s policy, and constraints.operation can't be changed after a policy is created. Leave constraints.operation out of the update, or create a new %s policy.", article, previous, next)
	}
	return json.Marshal(fields)
}

type policyMatchInput struct {
	FolderID  string `json:"folderId"`
	PolicyID  string `json:"approvalPolicyId"`
	AppID     string `json:"applicationId"`
	Profile   string `json:"profileName"`
	Operation string `json:"operation"`
}

type SecretAccessPolicyPath struct {
	Policy *models.Policy
	Path   string
}

func MatchSecretAccessPath(paths []SecretAccessPolicyPath, requested string) *models.Policy {
	var best *SecretAccessPolicyPath
	for i := range paths {
		next := &paths[i]
		if !casl.IsGlobSubsetOfGlob(next.Path, requested) {
			continue
		}
		if best == nil || preferredSecretPath(next, best, requested) {
			best = next
		}
	}
	if best == nil {
		return nil
	}
	return best.Policy
}

func preferredSecretPath(a, b *SecretAccessPolicyPath, requested string) bool {
	if (a.Path == requested) != (b.Path == requested) {
		return a.Path == requested
	}
	aPrefix, bPrefix := len(casl.LiteralPrefix(a.Path)), len(casl.LiteralPrefix(b.Path))
	if aPrefix != bPrefix {
		return aPrefix > bPrefix
	}
	aCoversB, bCoversA := casl.IsGlobSubsetOfGlob(a.Path, b.Path), casl.IsGlobSubsetOfGlob(b.Path, a.Path)
	if aCoversB != bCoversA {
		return bCoversA
	}
	aCreated, bCreated := a.Policy.Record().CreatedAt, b.Policy.Record().CreatedAt
	if !aCreated.Equal(bCreated) {
		return aCreated.Before(bCreated)
	}
	return a.Policy.ID() < b.Policy.ID()
}

func MatchProductPolicy(ctx context.Context, policies store.PolicyStore, kind models.PolicyType, projectID string, raw json.RawMessage) (*models.Policy, error) {
	var input policyMatchInput
	if err := json.Unmarshal(raw, &input); err != nil {
		return nil, errutil.BadRequest("Invalid approval policy inputs")
	}
	filter := store.PolicyFilter{Type: string(kind), ProjectID: projectID}
	switch kind {
	case models.PolicyTypePamAccess:
		if input.FolderID == "" {
			return nil, nil
		}
		scope := string(models.PolicyScopePamFolder)
		filter.Scope = store.ScopeFilter{Type: &scope, ID: &input.FolderID}
	case models.PolicyTypeCertCodeSigning:
		if input.PolicyID == "" {
			return nil, nil
		}
		policy, err := policies.FindByID(ctx, input.PolicyID)
		if err != nil || policy == nil {
			return nil, err
		}
		if policy.IsActive() && policy.ProjectID() == projectID && policy.IsOfType(string(kind)) {
			return policy, nil
		}
		return nil, nil
	case models.PolicyTypeCertRequest, models.PolicyTypeCertRevocation, models.PolicyTypeCertDeletion:
		filter.Primary = kind != models.PolicyTypeCertRequest
		if input.AppID != "" {
			scope := string(models.PolicyScopePkiApplication)
			filter.Scope = store.ScopeFilter{Type: &scope, ID: &input.AppID}
		} else if filter.Primary {
			return nil, nil
		}
	case models.PolicyTypeSecretAccess, models.PolicyTypeSecretChange:
		return nil, errutil.NotImplemented("Policy matching for %s is not available on this route", kind)
	}
	list, err := policies.ListByScope(ctx, filter)
	if err != nil {
		return nil, err
	}
	var first *models.Policy
	for _, policy := range list {
		if kind == models.PolicyTypePamAccess {
			return policy, nil
		}
		if !policy.IsActive() || !policyCoversProfile(policy, input.Profile) {
			continue
		}
		if kind != models.PolicyTypeCertRequest {
			return policy, nil
		}
		if certificateOperation(policy.Constraints()) == "renewal" {
			if input.Operation == "renewal" {
				return policy, nil
			}
			continue
		}
		if first == nil {
			first = policy
		}
	}
	return first, nil
}

func policyCoversProfile(policy *models.Policy, profile string) bool {
	var conditions []profileCondition
	if json.Unmarshal(policy.Conditions(), &conditions) != nil {
		return false
	}
	return slices.ContainsFunc(conditions, func(condition profileCondition) bool {
		return slices.Contains(condition.ProfileNames, profile)
	})
}
