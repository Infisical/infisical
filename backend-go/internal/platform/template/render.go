package template

import (
	"fmt"
	"math"
	"reflect"
	"sort"
	"strconv"
	"strings"
)

// SafeString is helper output that is written without HTML escaping.
type SafeString string

// Helper is a Handlebars helper. It returns the value to write (or to pass on, in a sub-expression).
type Helper func(call *HelperCall) (any, error)

// HelperCall is one invocation of a helper.
type HelperCall struct {
	Args []any
	Hash map[string]any
	// Context is the value `this` refers to where the helper was called.
	Context any

	renderer *renderer
	scope    *scope
	block    *program
	inverse  *program
}

// Options change how a template renders.
type Options struct {
	// NoEscape writes {{expr}} without HTML escaping, like handlebars.compile(src, { noEscape: true }).
	NoEscape bool
	// Helpers are available in addition to the built-in if, unless, each, with, lookup and log.
	Helpers map[string]Helper
}

// Render parses and executes source, like handlebars.compile(source)(data).
func Render(source string, data any, opts Options) (string, error) {
	tmpl, err := Parse(source)
	if err != nil {
		return "", err
	}
	return tmpl.Execute(data, opts)
}

// Execute renders the template with data: maps with string keys, slices, strings, numbers, booleans
// and nil, the shapes JSON decodes into.
func (t *Template) Execute(data any, opts Options) (string, error) {
	r := &renderer{opts: opts, root: data}
	var out strings.Builder
	if err := r.program(&out, t.root, &scope{context: data}); err != nil {
		return "", err
	}
	return out.String(), nil
}

// scope is what paths resolve against inside one program.
type scope struct {
	context any
	parent  *scope
	// data holds @index, @key, @first and @last.
	data map[string]any
	// locals holds block parameters (as |item index|).
	locals map[string]any
}

type renderer struct {
	opts Options
	root any
}

func (r *renderer) program(out *strings.Builder, p *program, sc *scope) error {
	if p == nil {
		return nil
	}
	for _, stmt := range p.body {
		switch node := stmt.(type) {
		case *contentStatement:
			out.WriteString(node.value)
		case *commentStatement:
		case *partialStatement:
			return fmt.Errorf("The partial %s could not be found", node.name) //nolint:staticcheck // mirrors the Handlebars message
		case *mustacheStatement:
			value, err := r.call(node.expr, sc, nil, nil)
			if err != nil {
				return err
			}
			if safe, ok := value.(SafeString); ok {
				out.WriteString(string(safe))
			} else if node.escaped && !r.opts.NoEscape {
				out.WriteString(escapeHTML(jsString(value)))
			} else {
				out.WriteString(jsString(value))
			}
		case *blockStatement:
			value, err := r.call(node.expr, sc, node.program, node.inverse)
			if err != nil {
				return err
			}
			out.WriteString(jsString(value))
		}
	}
	return nil
}

func (r *renderer) helper(name string) Helper {
	if h, ok := r.opts.Helpers[name]; ok {
		return h
	}
	return builtinHelpers[name]
}

// call evaluates a mustache, block or sub-expression. block and inverse are nil outside a block.
func (r *renderer) call(c *callExpr, sc *scope, block, inverse *program) (any, error) {
	isBlock := block != nil || inverse != nil
	path, isPath := c.callee.(*pathExpr)
	helperName := ""
	if isPath && !path.data && !path.scoped && path.depth == 0 && len(path.parts) == 1 {
		helperName = path.parts[0]
	}
	hasArgs := len(c.params) > 0 || len(c.hash) > 0

	if helperName != "" {
		if _, isLocal := lookupLocal(sc, helperName); !isLocal {
			if h := r.helper(helperName); h != nil {
				hc := &HelperCall{Hash: map[string]any{}, Context: sc.context, renderer: r, scope: sc, block: block, inverse: inverse}
				for _, param := range c.params {
					value, err := r.eval(param, sc)
					if err != nil {
						return nil, err
					}
					hc.Args = append(hc.Args, value)
				}
				for _, pair := range c.hash {
					value, err := r.eval(pair.value, sc)
					if err != nil {
						return nil, err
					}
					hc.Hash[pair.key] = value
				}
				return h(hc)
			}
		}
	}
	if hasArgs {
		return nil, fmt.Errorf("Missing helper: %q", calleeName(c)) //nolint:staticcheck // mirrors the Handlebars message
	}

	var value any
	if lit, ok := c.callee.(*literalExpr); ok {
		// {{"key"}} and {{1}} look the literal up as a key of the context.
		value = property(sc.context, jsString(lit.value))
	} else {
		value = r.path(path, sc)
	}
	if !isBlock {
		return value, nil
	}
	return r.blockWithoutHelper(value, sc, block, inverse)
}

// blockWithoutHelper renders {{#name}}...{{/name}} where name is a value: a list repeats the block,
// a truthy value renders it with the value as context, anything else renders the inverse.
func (r *renderer) blockWithoutHelper(value any, sc *scope, block, inverse *program) (any, error) {
	var out strings.Builder
	switch { //nolint:staticcheck // cases mix == and kind checks, like the Handlebars source
	case value == true:
		err := r.program(&out, block, sc)
		return SafeString(out.String()), err
	case value == false || value == nil:
		err := r.program(&out, inverse, sc)
		return SafeString(out.String()), err
	}
	if items, ok := asSlice(value); ok {
		if len(items) == 0 {
			err := r.program(&out, inverse, sc)
			return SafeString(out.String()), err
		}
		err := r.each(&out, items, nil, sc, block)
		return SafeString(out.String()), err
	}
	err := r.program(&out, block, &scope{context: value, parent: sc})
	return SafeString(out.String()), err
}

func (r *renderer) eval(e expr, sc *scope) (any, error) {
	switch node := e.(type) {
	case *literalExpr:
		return node.value, nil
	case *pathExpr:
		return r.path(node, sc), nil
	case *callExpr:
		return r.call(node, sc, nil, nil)
	}
	return nil, fmt.Errorf("template: unknown expression %T", e)
}

func lookupLocal(sc *scope, name string) (any, bool) {
	for s := sc; s != nil; s = s.parent {
		if value, ok := s.locals[name]; ok {
			return value, true
		}
	}
	return nil, false
}

func (r *renderer) path(p *pathExpr, sc *scope) any {
	parts := p.parts
	var current any
	switch {
	case p.data:
		if len(parts) == 0 {
			return nil
		}
		if parts[0] == "root" {
			current = r.root
		} else {
			for s := sc; s != nil; s = s.parent {
				if value, ok := s.data[parts[0]]; ok {
					current = value
					break
				}
			}
		}
		parts = parts[1:]
	default:
		target := sc
		for i := 0; i < p.depth && target != nil; i++ {
			// Only a program that changed the context counts as a level, as in Handlebars.
			target = target.parent
		}
		if target == nil {
			return nil
		}
		current = target.context
		if !p.scoped && p.depth == 0 && len(parts) > 0 {
			if value, ok := lookupLocal(sc, parts[0]); ok {
				current, parts = value, parts[1:]
			}
		}
	}
	for _, part := range parts {
		current = property(current, part)
		if current == nil {
			return nil
		}
	}
	return current
}

// property reads one key of a map, one index of a list, or the length of a list or string.
func property(value any, key string) any {
	switch v := value.(type) {
	case nil:
		return nil
	case map[string]any:
		return v[key]
	case string:
		if key == "length" {
			return float64(len([]rune(v)))
		}
		return nil
	}
	rv := reflect.ValueOf(value)
	switch rv.Kind() { //nolint:exhaustive // other kinds fall through to the default
	case reflect.Map:
		if rv.Type().Key().Kind() != reflect.String {
			return nil
		}
		item := rv.MapIndex(reflect.ValueOf(key).Convert(rv.Type().Key()))
		if !item.IsValid() {
			return nil
		}
		return item.Interface()
	case reflect.Slice, reflect.Array:
		if key == "length" {
			return float64(rv.Len())
		}
		index, err := strconv.Atoi(key)
		if err != nil || index < 0 || index >= rv.Len() {
			return nil
		}
		return rv.Index(index).Interface()
	}
	return nil
}

func asSlice(value any) ([]any, bool) {
	if items, ok := value.([]any); ok {
		return items, true
	}
	rv := reflect.ValueOf(value)
	if !rv.IsValid() || (rv.Kind() != reflect.Slice && rv.Kind() != reflect.Array) {
		return nil, false
	}
	items := make([]any, rv.Len())
	for i := range items {
		items[i] = rv.Index(i).Interface()
	}
	return items, true
}

// asMap returns the entries of a string-keyed map with keys sorted: Go maps have no insertion order,
// which is what JavaScript would iterate in.
func asMap(value any) (keys []string, get func(string) any, ok bool) {
	rv := reflect.ValueOf(value)
	if !rv.IsValid() || rv.Kind() != reflect.Map || rv.Type().Key().Kind() != reflect.String {
		return nil, nil, false
	}
	for _, key := range rv.MapKeys() {
		keys = append(keys, key.String())
	}
	sort.Strings(keys)
	return keys, func(key string) any { return property(value, key) }, true
}

func (r *renderer) each(out *strings.Builder, items []any, keys []string, sc *scope, block *program) error {
	if block == nil {
		return nil
	}
	for i, item := range items {
		inner := &scope{context: item, parent: sc, data: map[string]any{
			"index": float64(i), "first": i == 0, "last": i == len(items)-1,
		}}
		var key any = float64(i)
		if keys != nil {
			inner.data["key"], key = keys[i], keys[i]
		} else {
			inner.data["key"] = float64(i)
		}
		inner.locals = blockLocals(block, item, key)
		if err := r.program(out, block, inner); err != nil {
			return err
		}
	}
	return nil
}

func blockLocals(block *program, values ...any) map[string]any {
	if len(block.blockParams) == 0 {
		return nil
	}
	locals := map[string]any{}
	for i, name := range block.blockParams {
		if i < len(values) {
			locals[name] = values[i]
		}
	}
	return locals
}

// Block renders the helper's block with `this` unchanged.
func (c *HelperCall) Block() (string, error) { return c.render(c.block, c.scope) }

// BlockWith renders the helper's block with context as `this`.
func (c *HelperCall) BlockWith(context any) (string, error) {
	if c.block == nil {
		return "", nil
	}
	return c.render(c.block, &scope{context: context, parent: c.scope, locals: blockLocals(c.block, context)})
}

// Inverse renders the {{else}} branch.
func (c *HelperCall) Inverse() (string, error) { return c.render(c.inverse, c.scope) }

func (c *HelperCall) render(p *program, sc *scope) (string, error) {
	var out strings.Builder
	err := c.renderer.program(&out, p, sc)
	return out.String(), err
}

func (c *HelperCall) arg(i int) any {
	if i < len(c.Args) {
		return c.Args[i]
	}
	return nil
}

var builtinHelpers map[string]Helper

func init() {
	builtinHelpers = map[string]Helper{
		"if": func(c *HelperCall) (any, error) {
			if len(c.Args) != 1 {
				return nil, fmt.Errorf("#if requires exactly one argument")
			}
			return ifHelper(c, true)
		},
		"unless": func(c *HelperCall) (any, error) {
			if len(c.Args) != 1 {
				return nil, fmt.Errorf("#unless requires exactly one argument")
			}
			return ifHelper(c, false)
		},
		"with": func(c *HelperCall) (any, error) {
			if len(c.Args) != 1 {
				return nil, fmt.Errorf("#with requires exactly one argument")
			}
			if isEmpty(c.arg(0)) {
				out, err := c.Inverse()
				return SafeString(out), err
			}
			out, err := c.BlockWith(c.arg(0))
			return SafeString(out), err
		},
		"each": func(c *HelperCall) (any, error) {
			if len(c.Args) == 0 {
				return nil, fmt.Errorf("Must pass iterator to #each") //nolint:staticcheck // mirrors the Handlebars message
			}
			var out strings.Builder
			items, isSlice := asSlice(c.arg(0))
			var keys []string
			if !isSlice {
				var get func(string) any
				var isMap bool
				if keys, get, isMap = asMap(c.arg(0)); isMap {
					for _, key := range keys {
						items = append(items, get(key))
					}
				}
			}
			if len(items) == 0 {
				inverse, err := c.Inverse()
				return SafeString(inverse), err
			}
			err := c.renderer.each(&out, items, keys, c.scope, c.block)
			return SafeString(out.String()), err
		},
		"lookup": func(c *HelperCall) (any, error) {
			return property(c.arg(0), jsString(c.arg(1))), nil
		},
		"log": func(*HelperCall) (any, error) { return nil, nil },
	}
}

func ifHelper(c *HelperCall, want bool) (any, error) {
	condition := c.arg(0)
	truthy := isTruthy(condition) && !isEmpty(condition)
	if c.Hash["includeZero"] == true && isZero(condition) {
		truthy = true
	}
	render := c.Inverse
	if truthy == want {
		render = c.Block
	}
	out, err := render()
	return SafeString(out), err
}

func isZero(value any) bool {
	number, ok := toFloat(value)
	return ok && number == 0
}

// isTruthy follows JavaScript: nil, false, 0, NaN and "" are falsy.
func isTruthy(value any) bool {
	switch v := value.(type) {
	case nil:
		return false
	case bool:
		return v
	case string:
		return v != ""
	case SafeString:
		return v != ""
	}
	if number, ok := toFloat(value); ok {
		return number != 0 && !math.IsNaN(number)
	}
	return true
}

// isEmpty is Handlebars' Utils.isEmpty: falsy except 0, or an empty list.
func isEmpty(value any) bool {
	if items, ok := asSlice(value); ok {
		return len(items) == 0
	}
	return !isTruthy(value) && !isZero(value)
}

func toFloat(value any) (float64, bool) {
	rv := reflect.ValueOf(value)
	switch rv.Kind() { //nolint:exhaustive // other kinds are not numbers
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		return float64(rv.Int()), true
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
		return float64(rv.Uint()), true
	case reflect.Float32, reflect.Float64:
		return rv.Float(), true
	}
	return 0, false
}

// jsString converts a value the way JavaScript's string concatenation does.
func jsString(value any) string {
	switch v := value.(type) {
	case nil:
		return ""
	case string:
		return v
	case SafeString:
		return string(v)
	case bool:
		return strconv.FormatBool(v)
	case fmt.Stringer:
		return v.String()
	}
	if number, ok := toFloat(value); ok {
		switch {
		case math.IsNaN(number):
			return "NaN"
		case math.IsInf(number, 1):
			return "Infinity"
		case math.IsInf(number, -1):
			return "-Infinity"
		case math.Abs(number) >= 1e21 || (number != 0 && math.Abs(number) < 1e-6):
			return strconv.FormatFloat(number, 'g', -1, 64)
		}
		return strconv.FormatFloat(number, 'f', -1, 64)
	}
	if items, ok := asSlice(value); ok {
		parts := make([]string, len(items))
		for i, item := range items {
			parts[i] = jsString(item)
		}
		return strings.Join(parts, ",")
	}
	if rv := reflect.ValueOf(value); rv.Kind() == reflect.String {
		return rv.String()
	}
	return "[object Object]"
}

var htmlEscaper = strings.NewReplacer(
	"&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;", "'", "&#x27;", "`", "&#x60;", "=", "&#x3D;",
)

// escapeHTML escapes the characters Handlebars escapes.
func escapeHTML(s string) string { return htmlEscaper.Replace(s) }
