package models

import (
	"regexp"
	"slices"
)

// PlanMaxBytes bounds an uploaded plan.
const PlanMaxBytes = 64 * 1024 * 1024

// RedactedValue replaces every sensitive value a plan review shows.
const RedactedValue = "(sensitive value)"

// The engine's reason codes are short snake_case words; anything else is not shown to a reviewer.
var actionReasonPattern = regexp.MustCompile(`^[a-z_]{1,64}$`)

const (
	maxReplacePaths     = 50
	maxReplacePathSteps = 16
)

// PlanDocument is the engine's `show -json` of a saved plan. It holds sensitive values, the prior state and the
// variables in clear text, so nothing outside a run reads it whole.
type PlanDocument struct {
	plan *JSONObject
}

// ParsePlanDocument reads raw after checking its density.
func ParsePlanDocument(raw []byte) (*PlanDocument, error) {
	if err := AssertEngineDocumentDensity(raw, "plan"); err != nil {
		return nil, err
	}
	parsed, err := ParseJSON(raw)
	if err != nil {
		return nil, ruleViolation("The plan is not valid JSON")
	}
	obj, ok := parsed.(*JSONObject)
	if !ok {
		return nil, ruleViolation("The plan is not a plan document")
	}
	return &PlanDocument{plan: obj}, nil
}

func (d *PlanDocument) resourceChanges() []*JSONObject {
	list, ok := d.plan.values["resource_changes"].([]any)
	if !ok {
		return nil
	}
	out := make([]*JSONObject, 0, len(list))
	for _, item := range list {
		if o, ok := item.(*JSONObject); ok {
			out = append(out, o)
		} else {
			out = append(out, NewJSONObject())
		}
	}
	return out
}

func changeOf(resource *JSONObject) *JSONObject {
	if c, ok := getObject(resource, "change"); ok {
		return c
	}
	return NewJSONObject()
}

func actionsOf(change *JSONObject) []string {
	list, ok := change.values["actions"].([]any)
	if !ok {
		return nil
	}
	actions := make([]string, 0, len(list))
	for _, a := range list {
		s, isString := a.(string)
		if !isString {
			continue
		}
		actions = append(actions, s)
	}
	return actions
}

func hasChangeAction(actions []string) bool {
	return slices.ContainsFunc(actions, func(a string) bool { return a != "no-op" })
}

// truthy is JavaScript's Boolean(value).
func truthy(v any) bool {
	switch t := v.(type) {
	case nil:
		return false
	case bool:
		return t
	case string:
		return t != ""
	case float64:
		return t != 0 && t == t
	default:
		return true
	}
}

// AssertWithinStateLimit refuses a plan before the apply rather than when it writes state, when the infrastructure
// would already exist. Count and for_each must be known when planning, so the count is exact: every managed instance
// the plan keeps, which leaves out data sources, deposed objects (always destroyed) and what it deletes or forgets.
func (d *PlanDocument) AssertWithinStateLimit() error {
	count := 0
	for _, resource := range d.resourceChanges() {
		actions := actionsOf(changeOf(resource))
		removed := len(actions) == 1 && (actions[0] == "delete" || actions[0] == "forget")
		if resource.values["mode"] == "managed" && !truthy(resource.values["deposed"]) && !removed {
			count++
		}
	}
	if count > StateMaxResources {
		return ruleViolation("This plan would leave %s resources in the project's state, more than the %s a project can hold. Split the configuration across smaller projects.", jsLocaleCount(count), jsLocaleCount(StateMaxResources))
	}
	return nil
}

// Changes counts the plan's changes. A replacement is ["delete","create"] or ["create","delete"]: one resource
// destroyed and one added.
func (d *PlanDocument) Changes() PlanChanges {
	var c PlanChanges
	for _, resource := range d.resourceChanges() {
		actions := actionsOf(changeOf(resource))
		if slices.Contains(actions, "create") {
			c.Add++
		}
		if slices.Contains(actions, "update") {
			c.Change++
		}
		if slices.Contains(actions, "delete") {
			c.Destroy++
		}
	}
	return c
}

// NeedsApply reports whether an apply is needed. It can be with no resource to add, change or destroy: an output
// changed, or a resource was moved, imported or forgotten, all of which only an apply writes to state.
func (d *PlanDocument) NeedsApply() bool {
	c := d.Changes()
	if c.Add+c.Change+c.Destroy > 0 {
		return true
	}
	if outputs, ok := getObject(d.plan, "output_changes"); ok {
		for _, name := range outputs.keys {
			if o, ok := outputs.values[name].(*JSONObject); ok && hasChangeAction(actionsOf(o)) {
				return true
			}
		}
	}
	for _, resource := range d.resourceChanges() {
		change := changeOf(resource)
		if truthy(resource.values["previous_address"]) || truthy(change.values["importing"]) || slices.Contains(actionsOf(change), "forget") {
			return true
		}
	}
	return false
}

// redact replaces what marks, which mirrors the shape of value, marks true.
func redact(value, marks any) any {
	if marks == true {
		if value == nil {
			return nil
		}
		return RedactedValue
	}
	if arr, ok := value.([]any); ok {
		markArr, ok := marks.([]any)
		if !ok {
			return value
		}
		out := make([]any, len(arr))
		for i, item := range arr {
			var mark any
			if i < len(markArr) {
				mark = markArr[i]
			}
			out[i] = redact(item, mark)
		}
		return out
	}
	if obj, ok := value.(*JSONObject); ok {
		if marks == nil || marks == false {
			return value
		}
		out := NewJSONObject()
		for _, key := range obj.keys {
			mark := jsIndex(marks, key)
			out.Set(key, redact(obj.values[key], mark))
		}
		return out
	}
	return value
}

// jsIndex reads value[step] the way JavaScript does for an object or an array, with a string or number step.
func jsIndex(value, step any) any {
	key := ""
	switch s := step.(type) {
	case string:
		key = s
	case float64:
		key = JSNumberString(s)
	}
	switch v := value.(type) {
	case *JSONObject:
		found, _ := v.Get(key)
		return found
	case []any:
		if i, ok := arrayIndex(key); ok && int(i) < len(v) {
			return v[i]
		}
	}
	return nil
}

// toReplacePaths keeps each path: the attribute, then the keys and indexes into it, that forces the replacement.
func toReplacePaths(paths any) []any {
	list, ok := paths.([]any)
	if !ok {
		return nil
	}
	var kept []any
	for _, p := range list {
		steps, ok := p.([]any)
		if !ok || len(steps) == 0 {
			continue
		}
		if len(kept) >= maxReplacePaths {
			break
		}
		if len(steps) > maxReplacePathSteps {
			steps = steps[:maxReplacePathSteps]
		}
		path := []any{}
		for _, step := range steps {
			switch step.(type) {
			case string, float64:
				path = append(path, step)
			}
		}
		kept = append(kept, path)
	}
	return kept
}

// withoutSensitiveSteps ends a path at a value the engine marked sensitive: a step below it is a key or an index
// inside that value.
func withoutSensitiveSteps(path, marks []any) []any {
	cursors := slices.Clone(marks)
	kept := []any{}
	for _, step := range path {
		kept = append(kept, step)
		hit := false
		for i, mark := range cursors {
			next := jsIndex(mark, step)
			cursors[i] = next
			if next == true {
				hit = true
			}
		}
		if hit {
			break
		}
	}
	return kept
}

// Review builds what a reviewer is shown, with values the engine marked sensitive replaced and, since the engine
// marks a value only when the configuration declared its variable sensitive, secrets (the project's sensitive
// variable values) masked wherever they appear, keys and addresses included. Unchanged resources are left out before
// the review's limit is applied; changes past it are counted in ResourceChangesOmitted, and once their values pass
// PlanReviewValueBudgetChars the rest are listed without values.
func (d *PlanDocument) Review(secrets []string) *PlanReview {
	mask := func(v any) any { return MaskSecretsInValue(v, secrets, RedactedValue) }
	maskText := NewEscapedTextMasker(secrets, RedactedValue)
	budget := PlanReviewValueBudgetChars
	reviewValues := func(change *JSONObject) (before, after any, ok bool) {
		if budget <= 0 {
			return nil, nil, false
		}
		values := NewJSONObject()
		values.Set("before", mask(redact(change.values["before"], change.values["before_sensitive"])))
		values.Set("after", mask(redact(change.values["after"], change.values["after_sensitive"])))
		budget -= jsLength(string(StringifyJSON(values)))
		if budget < 0 {
			return nil, nil, false
		}
		return values.values["before"], values.values["after"], true
	}

	var resourceChanges []any
	omitted := 0
	for _, resource := range d.resourceChanges() {
		change := changeOf(resource)
		actions := actionsOf(change)
		if !hasChangeAction(actions) && !truthy(resource.values["previous_address"]) && !truthy(change.values["importing"]) {
			continue
		}
		if len(resourceChanges) >= PlanReviewMaxResourceChanges {
			omitted++
			continue
		}
		before, after, withValues := reviewValues(change)
		out := NewJSONObject()
		out.Set("address", maskText(stringOrEmpty(resource.values["address"])))
		if prev, present := resource.Get("previous_address"); present {
			out.Set("previous_address", maskText(stringOrEmpty(prev)))
		}
		out.Set("type", stringOr(resource, "type"))
		if provider, present := resource.Get("provider_name"); present {
			out.Set("provider_name", provider)
		}
		// Only that it is an import: the import's id can be a credential-bearing address.
		out.Set("importing", truthy(change.values["importing"]))
		if reason, ok := resource.values["action_reason"].(string); ok && actionReasonPattern.MatchString(reason) {
			out.Set("action_reason", reason)
		}
		if withValues {
			if paths := toReplacePaths(change.values["replace_paths"]); len(paths) > 0 {
				marks := []any{change.values["before_sensitive"], change.values["after_sensitive"]}
				trimmed := make([]any, len(paths))
				for i, p := range paths {
					trimmed[i] = p
					if path, ok := p.([]any); ok {
						trimmed[i] = withoutSensitiveSteps(path, marks)
					}
				}
				// Map keys can hold a secret the same way values do.
				out.Set("replace_paths", mask(trimmed))
			}
		} else {
			out.Set("values_omitted", true)
		}
		body := NewJSONObject()
		body.Set("actions", stringsToAny(actions))
		body.Set("before", before)
		body.Set("after", after)
		// The marks mirror the values' keys, so they are masked the same way to keep matching them.
		for _, key := range []string{"after_unknown", "before_sensitive", "after_sensitive"} {
			if !withValues {
				body.Set(key, nil)
			} else if v, present := change.Get(key); present {
				body.Set(key, mask(v))
			}
		}
		out.Set("change", body)
		resourceChanges = append(resourceChanges, out)
	}

	var outputChanges []any
	if outputs, ok := getObject(d.plan, "output_changes"); ok {
		for _, name := range outputs.keys {
			if len(outputChanges) >= PlanReviewMaxOutputChanges {
				break
			}
			change, ok := outputs.values[name].(*JSONObject)
			if !ok {
				change = NewJSONObject()
			}
			actions := actionsOf(change)
			if !hasChangeAction(actions) {
				continue
			}
			before, after, _ := reviewValues(change)
			out := NewJSONObject()
			out.Set("name", name)
			out.Set("actions", stringsToAny(actions))
			out.Set("before", before)
			out.Set("after", after)
			out.Set("after_unknown", change.values["after_unknown"] == true)
			out.Set("sensitive", change.values["before_sensitive"] == true || change.values["after_sensitive"] == true)
			outputChanges = append(outputChanges, out)
		}
	}
	return NewPlanReview(PlanReview{
		Changes: d.Changes(), NeedsApply: d.NeedsApply(), ResourceChanges: resourceChanges,
		ResourceChangesOmitted: omitted, OutputChanges: outputChanges,
	})
}

func stringsToAny(values []string) []any {
	out := make([]any, len(values))
	for i, v := range values {
		out[i] = v
	}
	return out
}
