package models

import (
	"encoding/json"
	"fmt"
	"reflect"
	"regexp"
	"strconv"
	"strings"
)

// PatchOperation is one operation of a SCIM PATCH request (RFC 7644 section 3.5.2).
type PatchOperation struct {
	Op    string
	Path  string
	Value any
	// HasValue tells an explicit null value from an absent one.
	HasValue bool
}

// PatchError is a patch the resource cannot take. ScimType is the RFC 7644 error type identity providers read.
type PatchError struct {
	Message  string
	ScimType string
}

func (e *PatchError) Error() string { return e.Message }

func invalidPatch(format string, args ...any) error {
	return &PatchError{Message: fmt.Sprintf(format, args...), ScimType: "invalidSyntax"}
}

func noTarget(path string) error {
	return &PatchError{
		Message:  fmt.Sprintf("Target location is a multi-valued attribute for which a value selection filter (%s) has been supplied and no record match was made.", path),
		ScimType: "noTarget",
	}
}

const (
	coreSchemaUser  = "urn:ietf:params:scim:schemas:core:2.0:User"
	coreSchemaGroup = "urn:ietf:params:scim:schemas:core:2.0:Group"
)

var (
	arraySearch = regexp.MustCompile(`^(.+)\[(.+)\]$`)
	forbidden   = map[string]bool{"__proto__": true, "constructor": true, "prototype": true}
)

// ApplyPatch applies the operations in order to a resource held as decoded JSON, with the semantics of the
// scim-patch library the TypeScript backend used, so identity providers see the same outcome for the same request.
func ApplyPatch(resource map[string]any, operations []PatchOperation) error {
	for _, op := range operations {
		var err error
		switch strings.ToLower(op.Op) {
		case "remove":
			err = applyRemove(resource, op)
		case "add", "replace":
			err = applyAddOrReplace(resource, op, true)
		default:
			err = invalidPatch("The SCIM patch request is invalid: Invalid op \"%s\" in the request.", op.Op)
		}
		if err != nil {
			return err
		}
	}
	return nil
}

func isAdd(op string) bool     { return strings.EqualFold(op, "add") }
func isReplace(op string) bool { return strings.EqualFold(op, "replace") }

func validateOperation(op PatchOperation) error {
	if strings.EqualFold(op.Op, "remove") && op.Path == "" {
		return &PatchError{Message: `Missing path in "remove" patch operation`, ScimType: "noTarget"}
	}
	if !strings.EqualFold(op.Op, "remove") && !op.HasValue {
		return invalidPatch(`The SCIM patch request is invalid: The operation %s MUST contain a "value" member whose content specifies the value to be added`, op.Op)
	}
	return nil
}

// splitPath splits on periods that are not inside a quoted filter value.
func splitPath(path string) []string {
	var parts []string
	var current strings.Builder
	depth, quoted := 0, false
	for _, r := range path {
		switch {
		case r == '"':
			quoted = !quoted
		case r == '[' && !quoted:
			depth++
		case r == ']' && !quoted:
			depth--
		case r == '.' && !quoted && depth == 0:
			parts = append(parts, current.String())
			current.Reset()
			continue
		}
		current.WriteRune(r)
	}
	return append(parts, current.String())
}

func resolvePaths(path string) ([]string, error) {
	var paths []string
	if i := strings.LastIndex(path, ":"); i < 0 {
		paths = splitPath(path)
	} else {
		schema := path[:i]
		paths = splitPath(path[i+1:])
		if schema != coreSchemaUser && schema != coreSchemaGroup {
			paths = append([]string{schema}, paths...)
		}
	}
	for _, segment := range paths {
		if forbidden[segment] {
			return nil, invalidPatch("Forbidden key in patch path: %s", segment)
		}
	}
	return paths, nil
}

func isArraySearch(segment string) bool { return strings.ContainsAny(segment, "[]") }

type arraySelection struct {
	attr, filter string
	items        []any
}

// errFilterTarget is a filter that selects nothing, or a filter on a value that is not an array.
type errFilterTarget struct {
	attr, filter string
	parent       map[string]any
	message      string
}

func (e *errFilterTarget) Error() string { return e.message }

func extractArray(segment string, parent map[string]any) (*arraySelection, error) {
	match := arraySearch.FindStringSubmatch(segment)
	if match == nil {
		return nil, invalidPatch("This part of the path %s is invalid for SCIM patch request.", segment)
	}
	items, ok := parent[match[1]].([]any)
	if !ok {
		return nil, &errFilterTarget{attr: match[1], filter: match[2], parent: parent, message: "Impossible to search on a mono valued attribute."}
	}
	return &arraySelection{attr: match[1], filter: match[2], items: items}, nil
}

func navigate(resource map[string]any, paths []string, isRemove bool) ([]map[string]any, error) {
	scoped := []map[string]any{resource}
	for _, segment := range paths[:len(paths)-1] {
		var next []map[string]any
		for _, parent := range scoped {
			if isArraySearch(segment) {
				selection, err := extractArray(segment, parent)
				if err != nil {
					return nil, err
				}
				matched, err := filterItems(selection.items, selection.filter, false)
				if err != nil {
					return nil, err
				}
				if len(matched) == 0 {
					return nil, &errFilterTarget{attr: selection.attr, filter: selection.filter, parent: parent, message: "A matching array entry was not found using the supplied filter."}
				}
				for _, item := range matched {
					if object, ok := item.(map[string]any); ok {
						next = append(next, object)
					}
				}
				continue
			}
			existing, ok := parent[segment].(map[string]any)
			if !ok || existing == nil {
				if isRemove {
					return nil, errRemovePathMissing
				}
				existing = map[string]any{}
				parent[segment] = existing
			}
			next = append(next, existing)
		}
		scoped = next
	}
	return scoped, nil
}

var errRemovePathMissing = invalidPatch("Path specified in 'remove' operation doesn't exist")

func applyRemove(resource map[string]any, op PatchOperation) error {
	if err := validateOperation(op); err != nil {
		return err
	}
	paths, err := resolvePaths(op.Path)
	if err != nil {
		return err
	}
	scoped, err := navigate(resource, paths, true)
	if err == errRemovePathMissing {
		return nil
	}
	if err != nil {
		return filterTargetError(err)
	}
	last := paths[len(paths)-1]
	if !isArraySearch(last) {
		for _, parent := range scoped {
			if op.Value == nil {
				delete(parent, last)
				continue
			}
			remaining, err := removeByValue(parent[last], op.Value)
			if err != nil {
				return err
			}
			parent[last] = remaining
		}
		return nil
	}
	for _, parent := range scoped {
		selection, err := extractArray(last, parent)
		if err != nil {
			return filterTargetError(err)
		}
		kept, err := filterItems(selection.items, selection.filter, true)
		if err != nil {
			return err
		}
		if len(kept) == 0 {
			delete(parent, selection.attr)
		} else {
			parent[selection.attr] = kept
		}
	}
	return nil
}

func filterTargetError(err error) error {
	if target, ok := err.(*errFilterTarget); ok {
		return invalidPatch("%s", target.message)
	}
	return err
}

func applyAddOrReplace(resource map[string]any, op PatchOperation, treatMissingAsAdd bool) error {
	if err := validateOperation(op); err != nil {
		return err
	}
	if op.Path == "" {
		_, err := addOrReplaceAttribute(resource, op, false)
		return err
	}
	paths, err := resolvePaths(op.Path)
	if err != nil {
		return err
	}
	last := paths[len(paths)-1]
	scoped, err := navigate(resource, paths, false)
	if target, ok := err.(*errFilterTarget); ok {
		attr, value, isEq := equalityFilter(target.filter)
		switch {
		case isAdd(op.Op) && isEq:
			created, err := addOrReplaceAttribute(nil, op, true)
			if err != nil {
				return err
			}
			existing, _ := target.parent[target.attr].([]any)
			target.parent[target.attr] = append(existing, map[string]any{attr: value, last: created})
			return nil
		case treatMissingAsAdd && isReplace(op.Op) && isEq:
			op.Op = "add"
			return applyAddOrReplace(resource, op, false)
		}
		return noTarget(op.Path)
	}
	if err != nil {
		return err
	}
	if !isArraySearch(last) {
		for _, parent := range scoped {
			updated, err := addOrReplaceAttribute(parent[last], op, false)
			if err != nil {
				return err
			}
			parent[last] = updated
		}
		return nil
	}
	for _, parent := range scoped {
		selection, err := extractArray(last, parent)
		if err != nil {
			return filterTargetError(err)
		}
		matched, err := filterItems(selection.items, selection.filter, false)
		if err != nil {
			return err
		}
		if isReplace(op.Op) && len(matched) == 0 {
			return noTarget(op.Path)
		}
		for i, item := range selection.items {
			if containsIdentical(matched, item) {
				updated, err := addOrReplaceAttribute(item, op, false)
				if err != nil {
					return err
				}
				selection.items[i] = updated
			}
		}
	}
	return nil
}

func addOrReplaceAttribute(property any, op PatchOperation, inFilter bool) (any, error) {
	switch current := property.(type) {
	case []any:
		if values, ok := op.Value.([]any); ok {
			if !isAdd(op.Op) {
				return values, nil
			}
			for _, value := range values {
				if !deepIncludes(current, value) {
					current = append(current, value)
				}
			}
			return current, nil
		}
		if isReplace(op.Op) {
			for i, item := range current {
				updated, err := addOrReplaceAttribute(item, op, inFilter)
				if err != nil {
					return nil, err
				}
				current[i] = updated
			}
			return current, nil
		}
		if !deepIncludes(current, op.Value) {
			current = append(current, op.Value)
		}
		return current, nil
	case map[string]any:
		values, ok := op.Value.(map[string]any)
		if !ok {
			if _, isArray := op.Value.([]any); isArray || op.Value == nil {
				return op.Value, nil
			}
			if isAdd(op.Op) && !inFilter {
				return nil, invalidPatch("Invalid patch query.")
			}
			return op.Value, nil
		}
		for key, value := range values {
			keyPath, err := resolvePaths(key)
			if err != nil {
				return nil, err
			}
			assign(current, keyPath, value, op.Op)
		}
		return current, nil
	}
	return op.Value, nil
}

func assign(object map[string]any, keyPath []string, value any, op string) {
	for _, key := range keyPath[:len(keyPath)-1] {
		next, ok := object[key].(map[string]any)
		if !ok {
			if _, exists := object[key]; exists {
				return
			}
			next = map[string]any{}
			object[key] = next
		}
		object = next
	}
	key := keyPath[len(keyPath)-1]
	if existing, ok := object[key].([]any); ok && isAdd(op) {
		if values, ok := value.([]any); ok {
			object[key] = append(append([]any{}, existing...), values...)
		} else {
			object[key] = append(append([]any{}, existing...), value)
		}
		return
	}
	object[key] = value
}

func removeByValue(property, toRemove any) (any, error) {
	items, ok := property.([]any)
	if !ok {
		return nil, invalidPatch("Remove with patch value is supported only for array properties.")
	}
	removals, ok := toRemove.([]any)
	if !ok {
		removals = []any{toRemove}
	}
	for _, removal := range removals {
		if _, nested := removal.([]any); nested {
			return nil, invalidPatch("Invalid patch value, remove does not support arrays inside arrays.")
		}
		kept := items[:0:0]
		for _, item := range items {
			if !deepEqual(removal, item) {
				kept = append(kept, item)
			}
		}
		items = kept
	}
	return items, nil
}

func deepEqual(a, b any) bool { return reflect.DeepEqual(normalize(a), normalize(b)) }

// normalize makes numbers comparable whichever way they were decoded.
func normalize(v any) any {
	switch t := v.(type) {
	case json.Number:
		f, _ := t.Float64()
		return f
	case int:
		return float64(t)
	case map[string]any:
		out := make(map[string]any, len(t))
		for k, val := range t {
			out[k] = normalize(val)
		}
		return out
	case []any:
		out := make([]any, len(t))
		for i, val := range t {
			out[i] = normalize(val)
		}
		return out
	}
	return v
}

func deepIncludes(items []any, item any) bool {
	for _, existing := range items {
		if deepEqual(item, existing) {
			return true
		}
	}
	return false
}

func containsIdentical(items []any, item any) bool {
	for _, existing := range items {
		if reflect.ValueOf(existing).Kind() == reflect.Map && reflect.ValueOf(item).Kind() == reflect.Map {
			if reflect.ValueOf(existing).Pointer() == reflect.ValueOf(item).Pointer() {
				return true
			}
			continue
		}
		if deepEqual(existing, item) {
			return true
		}
	}
	return false
}

// equalityFilter reports whether a value filter is a single `attr eq value`, with its operands.
func equalityFilter(filter string) (string, any, bool) {
	expr, err := parseFilter(filter)
	if err != nil || expr.op != "eq" || expr.left != nil {
		return "", nil, false
	}
	return expr.attr, expr.value, true
}

func filterItems(items []any, filter string, exclude bool) ([]any, error) {
	expr, err := parseFilter(filter)
	if err != nil {
		return nil, invalidPatch("%s", err.Error())
	}
	var out []any
	for _, item := range items {
		if expr.matches(item) != exclude {
			out = append(out, item)
		}
	}
	return out, nil
}

// filterExpr is a value filter: a comparison, or two filters joined by and/or.
type filterExpr struct {
	logic       string
	left, right *filterExpr
	attr, op    string
	value       any
}

func (f *filterExpr) matches(item any) bool {
	if f.left != nil {
		if f.logic == "and" {
			return f.left.matches(item) && f.right.matches(item)
		}
		return f.left.matches(item) || f.right.matches(item)
	}
	object, ok := item.(map[string]any)
	if !ok {
		return false
	}
	var actual any = object
	for _, part := range strings.Split(f.attr, ".") {
		parent, ok := actual.(map[string]any)
		if !ok {
			actual = nil
			break
		}
		actual = lookupFold(parent, part)
	}
	if f.op == "pr" {
		return actual != nil
	}
	return compare(f.op, actual, f.value)
}

func lookupFold(object map[string]any, key string) any {
	if value, ok := object[key]; ok {
		return value
	}
	for k, value := range object {
		if strings.EqualFold(k, key) {
			return value
		}
	}
	return nil
}

func compare(op string, actual, expected any) bool {
	actualText, actualIsText := actual.(string)
	expectedText, expectedIsText := expected.(string)
	if actualIsText && expectedIsText {
		a, e := strings.ToLower(actualText), strings.ToLower(expectedText)
		switch op {
		case "eq":
			return a == e
		case "ne":
			return a != e
		case "co":
			return strings.Contains(a, e)
		case "sw":
			return strings.HasPrefix(a, e)
		case "ew":
			return strings.HasSuffix(a, e)
		case "gt":
			return a > e
		case "ge":
			return a >= e
		case "lt":
			return a < e
		case "le":
			return a <= e
		}
		return false
	}
	switch op {
	case "eq":
		return deepEqual(actual, expected)
	case "ne":
		return !deepEqual(actual, expected)
	}
	a, aok := normalize(actual).(float64)
	e, eok := normalize(expected).(float64)
	if !aok || !eok {
		return false
	}
	switch op {
	case "gt":
		return a > e
	case "ge":
		return a >= e
	case "lt":
		return a < e
	case "le":
		return a <= e
	}
	return false
}

var comparisonOps = map[string]bool{"eq": true, "ne": true, "co": true, "sw": true, "ew": true, "gt": true, "ge": true, "lt": true, "le": true}

func parseFilter(filter string) (*filterExpr, error) {
	tokens, err := tokenize(filter)
	if err != nil {
		return nil, err
	}
	p := &filterParser{tokens: tokens}
	expr, err := p.parseOr()
	if err != nil {
		return nil, err
	}
	if p.pos != len(p.tokens) {
		return nil, fmt.Errorf("Unexpected token %s in filter %s", p.tokens[p.pos].text, filter)
	}
	return expr, nil
}

type filterToken struct {
	text   string
	quoted bool
}

func tokenize(filter string) ([]filterToken, error) {
	var tokens []filterToken
	for i := 0; i < len(filter); {
		switch c := filter[i]; {
		case c == ' ' || c == '\t':
			i++
		case c == '(' || c == ')':
			tokens = append(tokens, filterToken{text: string(c)})
			i++
		case c == '"':
			end := i + 1
			for end < len(filter) && filter[end] != '"' {
				if filter[end] == '\\' {
					end++
				}
				end++
			}
			if end >= len(filter) {
				return nil, fmt.Errorf("Unterminated string in filter %s", filter)
			}
			text, err := strconv.Unquote(filter[i : end+1])
			if err != nil {
				text = filter[i+1 : end]
			}
			tokens = append(tokens, filterToken{text: text, quoted: true})
			i = end + 1
		default:
			end := i
			for end < len(filter) && !strings.ContainsRune(" \t()", rune(filter[end])) {
				end++
			}
			tokens = append(tokens, filterToken{text: filter[i:end]})
			i = end
		}
	}
	return tokens, nil
}

type filterParser struct {
	tokens []filterToken
	pos    int
}

func (p *filterParser) keyword(word string) bool {
	if p.pos < len(p.tokens) && !p.tokens[p.pos].quoted && strings.EqualFold(p.tokens[p.pos].text, word) {
		p.pos++
		return true
	}
	return false
}

func (p *filterParser) parseOr() (*filterExpr, error) {
	left, err := p.parseAnd()
	if err != nil {
		return nil, err
	}
	for p.keyword("or") {
		right, err := p.parseAnd()
		if err != nil {
			return nil, err
		}
		left = &filterExpr{logic: "or", left: left, right: right}
	}
	return left, nil
}

func (p *filterParser) parseAnd() (*filterExpr, error) {
	left, err := p.parseComparison()
	if err != nil {
		return nil, err
	}
	for p.keyword("and") {
		right, err := p.parseComparison()
		if err != nil {
			return nil, err
		}
		left = &filterExpr{logic: "and", left: left, right: right}
	}
	return left, nil
}

func (p *filterParser) parseComparison() (*filterExpr, error) {
	if p.keyword("(") {
		expr, err := p.parseOr()
		if err != nil {
			return nil, err
		}
		if !p.keyword(")") {
			return nil, fmt.Errorf("Missing closing parenthesis in filter")
		}
		return expr, nil
	}
	if p.pos+1 >= len(p.tokens) {
		return nil, fmt.Errorf("Incomplete filter expression")
	}
	attr, op := p.tokens[p.pos].text, strings.ToLower(p.tokens[p.pos+1].text)
	p.pos += 2
	if op == "pr" {
		return &filterExpr{attr: attr, op: op}, nil
	}
	if !comparisonOps[op] || p.pos >= len(p.tokens) {
		return nil, fmt.Errorf("Invalid filter operator %s", op)
	}
	operand := p.tokens[p.pos]
	p.pos++
	return &filterExpr{attr: attr, op: op, value: literal(operand)}, nil
}

func literal(token filterToken) any {
	if token.quoted {
		return token.text
	}
	switch strings.ToLower(token.text) {
	case "true":
		return true
	case "false":
		return false
	case "null":
		return nil
	}
	if number, err := strconv.ParseFloat(token.text, 64); err == nil {
		return number
	}
	return token.text
}
