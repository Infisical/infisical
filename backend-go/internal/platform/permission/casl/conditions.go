package casl

import (
	"fmt"
	"reflect"
	"strings"
	"sync"

	"github.com/dlclark/regexp2"

	"github.com/infisical/api/internal/platform/permission/picomatch"
)

// Condition operators a stored permission rule may use.
const (
	OpIn        = "$in"
	OpAll       = "$all"
	OpEq        = "$eq"
	OpNe        = "$ne"
	OpGlob      = "$glob"
	OpElemMatch = "$elemMatch"
)

// MaxCachedGlobMatchers bounds the compiled-pattern cache: patterns come from customer roles. The
// oldest entry is evicted first.
const MaxCachedGlobMatchers = 1000

var globCache = struct {
	sync.Mutex
	matchers map[string]*picomatch.Matcher
	order    []string
}{matchers: map[string]*picomatch.Matcher{}}

// GlobMatcher returns the compiled matcher for a pattern, or nil when picomatch would reject it.
func GlobMatcher(pattern string) *picomatch.Matcher {
	globCache.Lock()
	defer globCache.Unlock()
	if matcher, ok := globCache.matchers[pattern]; ok {
		return matcher
	}
	matcher, err := picomatch.Compile(pattern, picomatch.Options{})
	if err != nil {
		return nil
	}
	if len(globCache.order) >= MaxCachedGlobMatchers {
		delete(globCache.matchers, globCache.order[0])
		globCache.order = globCache.order[1:]
	}
	globCache.matchers[pattern] = matcher
	globCache.order = append(globCache.order, pattern)
	return matcher
}

// CanonicalizeSecretPath names a folder by its canonical path: one leading slash, no repeated or
// trailing slashes.
func CanonicalizeSecretPath(secretPath string) string {
	var segments []string
	for _, segment := range strings.Split(secretPath, "/") {
		if segment != "" {
			segments = append(segments, segment)
		}
	}
	return "/" + strings.Join(segments, "/")
}

// CanonicalizeSecretPathCondition canonicalizes the plain path values of a secretPath condition. Rules
// saved before paths were canonicalized can name a folder as "//prod". Glob patterns are left alone.
func CanonicalizeSecretPathCondition(condition any) any {
	operators, ok := condition.(map[string]any)
	if !ok {
		return canonicalizePathValue(condition)
	}
	operators = copyMap(operators)
	if value, ok := operators[OpEq]; ok {
		operators[OpEq] = canonicalizePathValue(value)
	}
	if value, ok := operators[OpNe]; ok {
		operators[OpNe] = canonicalizePathValue(value)
	}
	if list, ok := normalizeValue(operators[OpIn]).([]any); ok {
		canonical := make([]any, len(list))
		for i, value := range list {
			canonical[i] = canonicalizePathValue(value)
		}
		operators[OpIn] = canonical
	}
	return operators
}

func canonicalizePathValue(value any) any {
	if path, ok := value.(string); ok {
		return CanonicalizeSecretPath(path)
	}
	return value
}

var compoundOperators = map[string]bool{"$and": true, "$or": true, "$nor": true, "$not": true}

var fieldOperators = map[string]bool{
	OpEq: true, OpNe: true, OpIn: true, "$nin": true, OpAll: true, OpElemMatch: true, OpGlob: true,
	"$gt": true, "$gte": true, "$lt": true, "$lte": true, "$exists": true, "$size": true, "$regex": true,
	"$options": true, "$not": true,
}

func validateConditions(conditions map[string]any) error {
	for key, value := range conditions {
		value = normalizeValue(value)
		if strings.HasPrefix(key, "$") {
			if !compoundOperators[key] {
				return fmt.Errorf("unsupported operator %q", key)
			}
			for _, nested := range nestedConditions(value) {
				if err := validateConditions(nested); err != nil {
					return err
				}
			}
			continue
		}
		operators, ok := operatorMap(value)
		if !ok {
			continue
		}
		for operator, constraint := range operators {
			if !fieldOperators[operator] {
				return fmt.Errorf("unsupported operator %q", operator)
			}
			if operator == OpGlob {
				if _, isString := constraint.(string); !isString {
					return fmt.Errorf("%q expects value to be a string", OpGlob)
				}
			}
			if operator == OpElemMatch || operator == "$not" {
				if nested, isMap := normalizeValue(constraint).(map[string]any); isMap {
					if _, isOperators := operatorMap(nested); !isOperators {
						if err := validateConditions(nested); err != nil {
							return err
						}
					}
				}
			}
		}
	}
	return nil
}

func nestedConditions(value any) []map[string]any {
	switch typed := value.(type) {
	case map[string]any:
		return []map[string]any{typed}
	case []any:
		var nested []map[string]any
		for _, item := range typed {
			if condition, ok := item.(map[string]any); ok {
				nested = append(nested, condition)
			}
		}
		return nested
	}
	return nil
}

// operatorMap reports whether a condition value is an operator object such as {"$in": [...]}.
func operatorMap(value any) (map[string]any, bool) {
	operators, ok := value.(map[string]any)
	if !ok || len(operators) == 0 {
		return nil, false
	}
	for key := range operators {
		if !strings.HasPrefix(key, "$") {
			return nil, false
		}
	}
	return operators, true
}

func matchConditions(conditions map[string]any, object any) bool {
	for key, constraint := range conditions {
		constraint = normalizeValue(constraint)
		switch key {
		case "$and":
			for _, nested := range nestedConditions(constraint) {
				if !matchConditions(nested, object) {
					return false
				}
			}
		case "$or":
			matched := false
			for _, nested := range nestedConditions(constraint) {
				matched = matched || matchConditions(nested, object)
			}
			if !matched {
				return false
			}
		case "$nor":
			for _, nested := range nestedConditions(constraint) {
				if matchConditions(nested, object) {
					return false
				}
			}
		case "$not":
			for _, nested := range nestedConditions(constraint) {
				if matchConditions(nested, object) {
					return false
				}
			}
		default:
			if !matchField(fieldValue(object, key), constraint) {
				return false
			}
		}
	}
	return true
}

// fieldValue reads a possibly dotted path. Reading through a list collects the field from each item.
func fieldValue(object any, path string) any {
	current := object
	for _, segment := range strings.Split(path, ".") {
		switch typed := current.(type) {
		case map[string]any:
			current = typed[segment]
		case []any:
			var collected []any
			for _, item := range typed {
				if value := fieldValue(item, segment); value != nil {
					if list, ok := value.([]any); ok {
						collected = append(collected, list...)
					} else {
						collected = append(collected, value)
					}
				}
			}
			current = collected
		default:
			return nil
		}
	}
	return current
}

func matchField(value, constraint any) bool {
	operators, ok := operatorMap(constraint)
	if !ok {
		return matchOperator(OpEq, value, constraint, nil)
	}
	for operator, operand := range operators {
		if operator == "$options" {
			continue
		}
		if !matchOperator(operator, value, normalizeValue(operand), operators) {
			return false
		}
	}
	return true
}

func matchOperator(operator string, value, operand any, siblings map[string]any) bool {
	list, isList := value.([]any)
	switch operator {
	case OpEq:
		return equalsOrIncludes(value, operand)
	case OpNe:
		return !equalsOrIncludes(value, operand)
	case OpIn:
		return within(value, operand)
	case "$nin":
		return !within(value, operand)
	case OpAll:
		wanted, ok := operand.([]any)
		if !ok || !isList {
			return false
		}
		for _, item := range wanted {
			if !includes(list, item) {
				return false
			}
		}
		return true
	case OpElemMatch:
		nested, ok := operand.(map[string]any)
		if !ok || !isList {
			return false
		}
		for _, item := range list {
			if _, isOperators := operatorMap(nested); isOperators {
				if matchField(item, nested) {
					return true
				}
			} else if matchConditions(nested, item) {
				return true
			}
		}
		return false
	case OpGlob:
		pattern, _ := operand.(string)
		path, isString := value.(string)
		if strings.TrimSpace(pattern) == "" || !isString {
			return false
		}
		matcher := GlobMatcher(pattern)
		return matcher != nil && matcher.Match(path)
	case "$not":
		return !matchField(value, operand)
	case "$exists":
		wanted, _ := operand.(bool)
		return (value != nil) == wanted
	case "$size":
		size, ok := operand.(float64)
		return ok && isList && float64(len(list)) == size
	case "$regex":
		return someValue(value, func(item any) bool { return matchRegex(item, operand, siblings["$options"]) })
	case "$gt", "$gte", "$lt", "$lte":
		return someValue(value, func(item any) bool {
			order, comparable := compare(item, operand)
			if !comparable {
				return false
			}
			switch operator {
			case "$gt":
				return order > 0
			case "$gte":
				return order >= 0
			case "$lt":
				return order < 0
			default:
				return order <= 0
			}
		})
	}
	return false
}

func someValue(value any, test func(any) bool) bool {
	if list, ok := value.([]any); ok {
		for _, item := range list {
			if test(item) {
				return true
			}
		}
		return false
	}
	return test(value)
}

func equalsOrIncludes(value, operand any) bool {
	if list, ok := value.([]any); ok {
		if _, operandIsList := operand.([]any); !operandIsList {
			return includes(list, operand)
		}
		return false
	}
	return scalarEqual(value, operand)
}

func within(value, operand any) bool {
	allowed, ok := operand.([]any)
	if !ok {
		return false
	}
	return someValue(value, func(item any) bool { return includes(allowed, item) })
}

func includes(list []any, wanted any) bool {
	for _, item := range list {
		if scalarEqual(item, wanted) {
			return true
		}
	}
	return false
}

// scalarEqual is JavaScript's ===: lists and objects are never equal to another value.
func scalarEqual(a, b any) bool {
	switch left := a.(type) {
	case string:
		right, ok := b.(string)
		return ok && left == right
	case bool:
		right, ok := b.(bool)
		return ok && left == right
	case float64:
		right, ok := b.(float64)
		return ok && left == right
	}
	return false
}

func compare(a, b any) (int, bool) {
	switch left := a.(type) {
	case string:
		if right, ok := b.(string); ok {
			return strings.Compare(left, right), true
		}
	case float64:
		if right, ok := b.(float64); ok {
			switch {
			case left < right:
				return -1, true
			case left > right:
				return 1, true
			}
			return 0, true
		}
	}
	return 0, false
}

func matchRegex(value, pattern, options any) bool {
	text, isString := value.(string)
	source, isPattern := pattern.(string)
	if !isString || !isPattern {
		return false
	}
	flags := regexp2.RegexOptions(regexp2.ECMAScript)
	if opts, ok := options.(string); ok && strings.Contains(opts, "i") {
		flags |= regexp2.IgnoreCase
	}
	regex, err := regexp2.Compile(source, flags)
	if err != nil {
		return false
	}
	matched, err := regex.MatchString(text)
	return err == nil && matched
}

func normalizeObject(fields map[string]any) map[string]any {
	object := make(map[string]any, len(fields))
	for key, value := range fields {
		object[key] = normalizeValue(value)
	}
	return object
}

// normalizeValue turns Go values into the JSON shapes the matcher compares: float64 numbers, []any
// lists and map[string]any objects. Callers can pass typed slices and maps as subject fields.
func normalizeValue(value any) any {
	switch typed := value.(type) {
	case nil, string, bool, float64:
		return typed
	case []any:
		list := make([]any, len(typed))
		for i, item := range typed {
			list[i] = normalizeValue(item)
		}
		return list
	case map[string]any:
		return normalizeObject(typed)
	}

	reflected := reflect.ValueOf(value)
	switch reflected.Kind() {
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		return float64(reflected.Int())
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
		return float64(reflected.Uint())
	case reflect.Float32:
		return reflected.Float()
	case reflect.String:
		return reflected.String()
	case reflect.Bool:
		return reflected.Bool()
	case reflect.Slice, reflect.Array:
		list := make([]any, reflected.Len())
		for i := range list {
			list[i] = normalizeValue(reflected.Index(i).Interface())
		}
		return list
	case reflect.Map:
		if reflected.Type().Key().Kind() != reflect.String {
			return nil
		}
		object := make(map[string]any, reflected.Len())
		for _, key := range reflected.MapKeys() {
			object[key.String()] = normalizeValue(reflected.MapIndex(key).Interface())
		}
		return object
	case reflect.Pointer:
		if reflected.IsNil() {
			return nil
		}
		return normalizeValue(reflected.Elem().Interface())
	}
	return nil
}
