package models

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"regexp"
)

// StateMaxBytes bounds a stored state.
const StateMaxBytes = 64 * 1024 * 1024

// StateMaxResources is how many resource instances a project's state may hold. Only imports and plans are refused
// past it: a state the engine writes during an apply records infrastructure that already exists, and refusing it
// would lose track of that.
const StateMaxResources = 20_000

const supportedStateVersion = 4

var stateLineagePattern = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,64}$`)

// StateForStorage is everything stored beside a state.
type StateForStorage struct {
	Checksum      string
	Lineage       string
	ResourceCount int
	SizeBytes     int
	Summary       *StateSummary
}

// StateDocument is a Terraform/OpenTofu state file (format version 4), read only as far as the product shows it. The
// bytes are stored and returned to the engine untouched.
type StateDocument struct {
	raw   []byte
	state *JSONObject
}

// ParseStateDocument reads raw after checking its size and density.
func ParseStateDocument(raw []byte) (*StateDocument, error) {
	if len(raw) == 0 {
		return nil, ruleViolation("The state is empty")
	}
	if len(raw) > StateMaxBytes {
		return nil, ruleViolation("The state is larger than the %d MB limit", StateMaxBytes/(1024*1024))
	}
	if err := AssertEngineDocumentDensity(raw, "state"); err != nil {
		return nil, err
	}
	parsed, err := ParseJSON(raw)
	if err != nil {
		return nil, ruleViolation("The state is not valid JSON")
	}
	obj, ok := parsed.(*JSONObject)
	if !ok {
		return nil, ruleViolation("The state is not a state file")
	}
	return &StateDocument{raw: raw, state: obj}, nil
}

// ReadStateForStorage reads everything stored beside a state in one call, so the parsed document is garbage once it
// returns. secrets are the project's sensitive variable values, masked in the summary before it is stored.
func ReadStateForStorage(raw []byte, importing bool, secrets []string) (*StateForStorage, error) {
	doc, err := ParseStateDocument(raw)
	if err != nil {
		return nil, err
	}
	if importing {
		if err := doc.AssertImportable(); err != nil {
			return nil, err
		}
	}
	return &StateForStorage{
		Checksum: doc.Checksum(), Lineage: doc.Lineage(), ResourceCount: doc.ResourceCount(),
		SizeBytes: doc.SizeBytes(), Summary: doc.Summarize(secrets),
	}, nil
}

// Raw returns the bytes as uploaded.
func (d *StateDocument) Raw() []byte { return d.raw }

// AssertImportable checks what an upload must be before it replaces a project's state. The engine's own writes are
// not held to this: it would refuse to read back a state it could not use.
func (d *StateDocument) AssertImportable() error {
	if v, _ := d.state.Get("version"); v != float64(supportedStateVersion) {
		return ruleViolation("Only state files in format version %d can be imported. Open the state with a current Terraform or OpenTofu release to upgrade it, then export it again.", supportedStateVersion)
	}
	if path, ok := importableShapeIssue(d.state); !ok {
		where := ""
		if path != "" {
			where = fmt.Sprintf(": '%s' is missing or malformed", path)
		}
		return ruleViolation("The file is not a complete state file%s", where)
	}
	if count := d.ResourceCount(); count > StateMaxResources {
		return ruleViolation("The state holds %s resources, more than the %s a project can hold. Split it across smaller projects before importing it.", jsLocaleCount(count), jsLocaleCount(StateMaxResources))
	}
	return nil
}

// importableShapeIssue checks the parts of an imported state the product reads later, and returns the path of the
// first part that is missing or malformed (in the TS schema's order). A file that passed without them would be
// stored and then fail every time its summary is shown.
func importableShapeIssue(state *JSONObject) (string, bool) {
	serial, present := state.Get("serial")
	if f, ok := serial.(float64); !present || !ok || !isInteger(f) || f < 0 {
		return "serial", false
	}
	if lineage, ok := getString(state, "lineage"); !ok || !stateLineagePattern.MatchString(lineage) {
		return "lineage", false
	}
	if resources, present := state.Get("resources"); present {
		list, ok := resources.([]any)
		if !ok {
			return "resources", false
		}
		for i, item := range list {
			if path, ok := importableResourceIssue(item); !ok {
				return fmt.Sprintf("resources.%d%s", i, path), false
			}
		}
	}
	if outputs, present := state.Get("outputs"); present {
		obj, ok := outputs.(*JSONObject)
		if !ok {
			return "outputs", false
		}
		for _, name := range obj.Keys() {
			v, _ := obj.Get(name)
			output, ok := v.(*JSONObject)
			if !ok {
				return "outputs." + name, false
			}
			if s, present := output.Get("sensitive"); present {
				if _, ok := s.(bool); !ok {
					return "outputs." + name + ".sensitive", false
				}
			}
		}
	}
	return "", true
}

func importableResourceIssue(item any) (string, bool) {
	resource, ok := item.(*JSONObject)
	if !ok {
		return "", false
	}
	for _, key := range []string{"mode", "type", "name"} {
		if _, ok := getString(resource, key); !ok {
			return "." + key, false
		}
	}
	for _, key := range []string{"provider", "module"} {
		if v, present := resource.Get(key); present {
			if _, ok := v.(string); !ok {
				return "." + key, false
			}
		}
	}
	instances, present := resource.Get("instances")
	if !present {
		return "", true
	}
	list, ok := instances.([]any)
	if !ok {
		return ".instances", false
	}
	for i, inst := range list {
		instance, ok := inst.(*JSONObject)
		if !ok {
			return fmt.Sprintf(".instances.%d", i), false
		}
		if v, present := instance.Get("index_key"); present {
			switch v.(type) {
			case string, float64:
			default:
				return fmt.Sprintf(".instances.%d.index_key", i), false
			}
		}
		if v, present := instance.Get("attributes"); present && v != nil {
			if _, ok := v.(*JSONObject); !ok {
				return fmt.Sprintf(".instances.%d.attributes", i), false
			}
		}
		if v, present := instance.Get("sensitive_attributes"); present && v != nil {
			if _, ok := v.([]any); !ok {
				return fmt.Sprintf(".instances.%d.sensitive_attributes", i), false
			}
		}
	}
	return "", true
}

// Lineage is the state's lineage, empty when it has none.
func (d *StateDocument) Lineage() string {
	s, _ := getString(d.state, "lineage")
	return s
}

func (d *StateDocument) SizeBytes() int { return len(d.raw) }

// Checksum is the SHA-256 of the bytes, in hex.
func (d *StateDocument) Checksum() string {
	sum := sha256.Sum256(d.raw)
	return hex.EncodeToString(sum[:])
}

// ResourceCount counts managed resource instances.
func (d *StateDocument) ResourceCount() int {
	count := 0
	for _, r := range d.managedResources() {
		count += len(instancesOf(r))
	}
	return count
}

// Summarize builds what the State page shows. Only the id is kept of a resource, and not when the provider marked
// it sensitive: a state file is full of secrets, and the summary is readable without the permission to download the
// state. Listing stops at the summary's limit instead of building every row first.
func (d *StateDocument) Summarize(secrets []string) *StateSummary {
	mask := NewEscapedTextMasker(secrets, SensitiveOutputPlaceholder)
	var resources []StateResource
	budget := StateSummaryResourceBudgetChar
resourcesLoop:
	for _, resource := range d.managedResources() {
		for _, instance := range instancesOf(resource) {
			if len(resources) >= StateSummaryMaxResources {
				break resourcesLoop
			}
			module := ""
			if v, present := resource.Get("module"); present && v != nil {
				module = jsTemplate(v, true)
			}
			index := ""
			if key, present := instance.Get("index_key"); present {
				index = "[" + string(StringifyJSON(MaskSecretsInValue(key, secrets, SensitiveOutputPlaceholder))) + "]"
			}
			prefix := ""
			if module != "" {
				prefix = module + "."
			}
			typ, typPresent := resource.Get("type")
			name, namePresent := resource.Get("name")
			shownModule := mask(module)
			if shownModule == "" {
				shownModule = "root"
			}
			listed := StateResource{
				Address:    clipped(mask(prefix + jsTemplate(typ, typPresent) + "." + jsTemplate(name, namePresent) + index)),
				Type:       clipped(stringOr(resource, "type")),
				Name:       clipped(stringOr(resource, "name")),
				Provider:   clipped(providerName(stringOr(resource, "provider"))),
				Module:     clipped(shownModule),
				Attributes: map[string]string{},
			}
			if attributes, ok := getObject(instance, "attributes"); ok {
				if id, ok := getString(attributes, "id"); ok && !isIDSensitive(instance) {
					listed.Attributes["id"] = shown(mask(id), true, StateSummaryMaxFieldChars)
				}
			}
			budget -= jsLength(listed.Address) + jsLength(listed.Type) + jsLength(listed.Name) +
				jsLength(listed.Provider) + jsLength(listed.Module) + jsLength(listed.Attributes["id"])
			if budget < 0 {
				break resourcesLoop
			}
			resources = append(resources, listed)
		}
	}

	var outputs []StateOutput
	if rawOutputs, ok := getObject(d.state, "outputs"); ok {
		for i, name := range rawOutputs.Keys() {
			if i >= StateSummaryMaxOutputs {
				break
			}
			v, _ := rawOutputs.Get(name)
			output := objectOrNil(v)
			sensitive := false
			var typ, value any = "string", nil
			valuePresent := false
			if output != nil {
				sensitive = output.values["sensitive"] == true
				if t, present := output.Get("type"); present && t != nil {
					typ = t
				}
				value, valuePresent = output.Get("value")
			}
			listed := StateOutput{Name: clipped(mask(name)), Sensitive: sensitive}
			if sensitive {
				listed.Type = SensitiveOutputTypeKind(clipped(jsDisplay(typ, true)))
				listed.Value = SensitiveOutputPlaceholder
			} else {
				listed.Type = clipped(jsDisplay(MaskSecretsInValue(typ, secrets, SensitiveOutputPlaceholder), true))
				// Masked before it becomes text: JSON escapes in a structured output would hide a secret from the match.
				listed.Value = shown(MaskSecretsInValue(value, secrets, SensitiveOutputPlaceholder), valuePresent, StateSummaryMaxOutputChars)
			}
			outputs = append(outputs, listed)
		}
	}
	return NewStateSummary(resources, outputs)
}

func (d *StateDocument) managedResources() []*JSONObject {
	v, _ := d.state.Get("resources")
	list, ok := v.([]any)
	if !ok {
		return nil
	}
	var managed []*JSONObject
	for _, item := range list {
		if r, ok := item.(*JSONObject); ok && r.values["mode"] == "managed" {
			managed = append(managed, r)
		}
	}
	return managed
}

// instancesOf reads a resource's instances. The engine's own writes are not checked against the import shape, so a
// malformed list is read as empty.
func instancesOf(resource *JSONObject) []*JSONObject {
	v, _ := resource.Get("instances")
	list, ok := v.([]any)
	if !ok {
		return nil
	}
	var instances []*JSONObject
	for _, item := range list {
		if i, ok := item.(*JSONObject); ok {
			instances = append(instances, i)
		}
	}
	return instances
}

// isIDSensitive reads sensitive_attributes, which holds attribute paths; a path whose first step is the id marks it,
// or part of it, sensitive.
func isIDSensitive(instance *JSONObject) bool {
	v, _ := instance.Get("sensitive_attributes")
	paths, ok := v.([]any)
	if !ok {
		return false
	}
	for _, p := range paths {
		steps, ok := p.([]any)
		if !ok || len(steps) == 0 {
			continue
		}
		if first, ok := steps[0].(*JSONObject); ok && first.values["type"] == "get_attr" && first.values["value"] == "id" {
			return true
		}
	}
	return false
}

// shown shows a value whole or not at all: a cut could end partway through a sensitive value, which masking would
// then no longer recognize.
func shown(value any, present bool, maxChars int) string {
	text := jsDisplay(value, present)
	if n := jsLength(text); n > maxChars {
		return "(" + jsLocaleCount(n) + " characters, too large to show)"
	}
	return text
}

// clipped cuts names and addresses, which hold no values, so a cut one still says which resource it is.
func clipped(text string) string {
	if jsLength(text) > StateSummaryMaxFieldChars {
		return jsSliceUnits(text, StateSummaryMaxFieldChars) + "..."
	}
	return text
}

func getString(o *JSONObject, key string) (string, bool) {
	v, _ := o.Get(key)
	s, ok := v.(string)
	return s, ok
}

func getObject(o *JSONObject, key string) (*JSONObject, bool) {
	v, _ := o.Get(key)
	obj, ok := v.(*JSONObject)
	return obj, ok
}

// stringOr reads key as `value ?? ""` does in the TS spec: a string as it is, a missing or null value as empty.
func stringOr(o *JSONObject, key string) string {
	v, present := o.Get(key)
	if !present || v == nil {
		return ""
	}
	return jsTemplate(v, true)
}
