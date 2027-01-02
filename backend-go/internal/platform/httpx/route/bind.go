package route

import (
	"encoding"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"reflect"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/go-playground/validator/v10"

	"github.com/infisical/api/internal/platform/errutil"
)

// Request struct tags:
//
//	path:"projectId"            chi URL parameter (always required)
//	query:"limit" default:"20"  query parameter; slices accept repeated keys and comma lists
//	header:"If-None-Match"      request header
//	Body  T                     field named Body (or tagged body:""): the JSON body
//	validate:"required,max=64"  go-playground/validator rules, reported with the wire name
//
// Pointer fields are optional and stay nil when absent.

type source int

const (
	srcPath source = iota
	srcQuery
	srcHeader
)

type fieldPlan struct {
	index []int
	src   source
	name  string
	def   string
	hasDf bool
}

type bindPlan struct {
	fields []fieldPlan
	body   []int // nil when the request has no body field
}

var textUnmarshaler = reflect.TypeFor[encoding.TextUnmarshaler]()

func mustPlan(t reflect.Type, where string) *bindPlan {
	if t.Kind() != reflect.Struct {
		panic("route: request type must be a struct: " + where)
	}
	p := &bindPlan{}
	for f := range t.Fields() {
		if !f.IsExported() {
			continue
		}
		if _, ok := f.Tag.Lookup("body"); ok || f.Name == "Body" {
			p.body = f.Index
			continue
		}
		fp := fieldPlan{index: f.Index}
		fp.def, fp.hasDf = f.Tag.Lookup("default")
		switch {
		case f.Tag.Get("path") != "":
			fp.src, fp.name = srcPath, f.Tag.Get("path")
		case f.Tag.Get("query") != "":
			fp.src, fp.name = srcQuery, f.Tag.Get("query")
		case f.Tag.Get("header") != "":
			fp.src, fp.name = srcHeader, f.Tag.Get("header")
		default:
			panic(fmt.Sprintf("route: field %s.%s needs a path, query, header or body tag: %s", t.Name(), f.Name, where))
		}
		p.fields = append(p.fields, fp)
	}
	return p
}

func (p *bindPlan) bind(r *http.Request, w http.ResponseWriter, maxBody int64, dst reflect.Value) error {
	query := r.URL.Query()
	for _, f := range p.fields {
		var vals []string
		switch f.src {
		case srcPath:
			vals = []string{chi.URLParam(r, f.name)}
		case srcQuery:
			vals = query[f.name]
			if len(vals) == 0 {
				vals = query[f.name+"[]"]
			}
		case srcHeader:
			vals = r.Header.Values(f.name)
		}
		if len(vals) == 0 && f.hasDf {
			vals = []string{f.def}
		}
		if len(vals) == 0 {
			continue
		}
		if err := setValue(dst.FieldByIndex(f.index), vals); err != nil {
			return &errutil.ValidationError{Issues: []errutil.Issue{{Code: "invalid_type", Message: err.Error(), Path: []any{f.name}}}}
		}
	}
	if p.body == nil {
		return nil
	}
	return decodeBody(r, w, maxBody, dst.FieldByIndex(p.body).Addr().Interface())
}

// formToJSON renders an urlencoded body as the object @fastify/formbody
// produces: a key sent once is a string, a repeated key an array of strings.
func formToJSON(raw []byte) ([]byte, error) {
	values, err := url.ParseQuery(string(raw))
	if err != nil {
		return nil, err
	}
	object := make(map[string]any, len(values))
	for key, vals := range values {
		if len(vals) == 1 {
			object[key] = vals[0]
		} else {
			object[key] = vals
		}
	}
	return json.Marshal(object)
}

// decodeBody accepts application/json, application/scim+json and
// application/x-www-form-urlencoded, and treats an empty body as {} the way
// the Fastify content-type parsers in app.ts do.
func decodeBody(r *http.Request, w http.ResponseWriter, maxBody int64, dst any) error {
	isForm := false
	if ct := r.Header.Get("Content-Type"); ct != "" {
		mt, _, err := mime.ParseMediaType(ct)
		isForm = err == nil && mt == "application/x-www-form-urlencoded"
		if err != nil || (!isForm && mt != "application/json" && mt != "application/scim+json" && !strings.HasSuffix(mt, "+json")) {
			return errutil.UnsupportedMediaType("Unsupported Media Type: %s", ct)
		}
	}
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxBody))
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			return errutil.PayloadTooLarge("Request body is too large")
		}
		return errutil.BadRequest("Failed to read request body").WithErr(err)
	}
	if isForm {
		if raw, err = formToJSON(raw); err != nil {
			return errutil.BadRequest("Body is not a valid urlencoded form").WithErr(err)
		}
	}
	if strings.TrimSpace(string(raw)) == "" {
		raw = []byte("{}")
	}
	if err := json.Unmarshal(raw, dst); err != nil {
		var typeErr *json.UnmarshalTypeError
		if errors.As(err, &typeErr) {
			return &errutil.ValidationError{Issues: []errutil.Issue{
				errutil.InvalidType(jsonTypeName(typeErr.Type), zodTypeName(typeErr.Value), splitPath(typeErr.Field)...),
			}}
		}
		return errutil.BadRequest("Body is not valid JSON").WithErr(err)
	}
	return nil
}

func setValue(v reflect.Value, vals []string) error {
	if v.Kind() == reflect.Pointer {
		v.Set(reflect.New(v.Type().Elem()))
		return setValue(v.Elem(), vals)
	}
	if v.CanAddr() && v.Addr().Type().Implements(textUnmarshaler) {
		unmarshaler, ok := v.Addr().Interface().(encoding.TextUnmarshaler)
		if !ok {
			return fmt.Errorf("%s does not implement encoding.TextUnmarshaler", v.Type())
		}
		return unmarshaler.UnmarshalText([]byte(vals[0]))
	}
	if v.Kind() == reflect.Slice && v.Type().Elem().Kind() != reflect.Uint8 {
		var parts []string
		for _, s := range vals {
			for p := range strings.SplitSeq(s, ",") {
				if p = strings.TrimSpace(p); p != "" {
					parts = append(parts, p)
				}
			}
		}
		out := reflect.MakeSlice(v.Type(), len(parts), len(parts))
		for i, p := range parts {
			if err := setValue(out.Index(i), []string{p}); err != nil {
				return err
			}
		}
		v.Set(out)
		return nil
	}
	s := vals[0]
	switch v.Kind() {
	case reflect.String:
		v.SetString(s)
	case reflect.Bool:
		b, err := strconv.ParseBool(s)
		if err != nil {
			return errors.New("expected a boolean")
		}
		v.SetBool(b)
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		if v.Type() == reflect.TypeFor[time.Duration]() {
			d, err := time.ParseDuration(s)
			if err != nil {
				return errors.New("expected a duration")
			}
			v.SetInt(int64(d))
			return nil
		}
		n, err := strconv.ParseInt(s, 10, v.Type().Bits())
		if err != nil {
			return errors.New("expected an integer")
		}
		v.SetInt(n)
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
		n, err := strconv.ParseUint(s, 10, v.Type().Bits())
		if err != nil {
			return errors.New("expected a non-negative integer")
		}
		v.SetUint(n)
	case reflect.Float32, reflect.Float64:
		n, err := strconv.ParseFloat(s, v.Type().Bits())
		if err != nil {
			return errors.New("expected a number")
		}
		v.SetFloat(n)
	default:
		return fmt.Errorf("unsupported parameter type %s", v.Type())
	}
	return nil
}

var validate = func() *validator.Validate {
	v := validator.New(validator.WithRequiredStructEnabled())
	v.RegisterTagNameFunc(func(f reflect.StructField) string {
		for _, tag := range []string{"json", "path", "query", "header"} {
			if name := strings.SplitN(f.Tag.Get(tag), ",", 2)[0]; name != "" && name != "-" {
				return name
			}
		}
		if f.Name == "Body" {
			return "body"
		}
		return f.Name
	})
	return v
}()

// Validator exposes the shared validator so domains can register custom rules at init.
func Validator() *validator.Validate { return validate }

func validateStruct(in any) error {
	err := validate.Struct(in)
	if err == nil {
		return nil
	}
	var verrs validator.ValidationErrors
	if !errors.As(err, &verrs) {
		return err
	}
	issues := make([]errutil.Issue, 0, len(verrs))
	for _, fe := range verrs {
		ns := fe.Namespace()
		if i := strings.Index(ns, "."); i >= 0 {
			ns = ns[i+1:]
		}
		ns = strings.TrimPrefix(ns, "body.")
		issues = append(issues, fieldIssue(fe, splitPath(ns), reflect.TypeOf(in)))
	}
	return &errutil.ValidationError{Issues: issues}
}

// splitPath turns "tags[0].name" into ["tags", 0, "name"].
func splitPath(s string) []any {
	path := []any{}
	for part := range strings.SplitSeq(s, ".") {
		name, rest, _ := strings.Cut(part, "[")
		if name != "" {
			path = append(path, name)
		}
		for rest != "" {
			idx, tail, _ := strings.Cut(rest, "]")
			if n, err := strconv.Atoi(idx); err == nil {
				path = append(path, n)
			} else {
				path = append(path, idx)
			}
			rest = strings.TrimPrefix(tail, "[")
		}
	}
	return path
}

// oneofValues returns the oneof= values declared on the field at a validator struct namespace, so a
// missing enum field reports the allowed values as Zod's nativeEnum does.
func oneofValues(t reflect.Type, structNS string) []string {
	parts := strings.Split(structNS, ".")
	var field reflect.StructField
	for _, part := range parts[1:] {
		name, _, _ := strings.Cut(part, "[")
		for t.Kind() == reflect.Pointer || t.Kind() == reflect.Slice || t.Kind() == reflect.Array {
			t = t.Elem()
		}
		if t.Kind() != reflect.Struct {
			return nil
		}
		f, ok := t.FieldByName(name)
		if !ok {
			return nil
		}
		field, t = f, f.Type
	}
	for rule := range strings.SplitSeq(field.Tag.Get("validate"), ",") {
		if values, ok := strings.CutPrefix(rule, "oneof="); ok {
			return strings.Fields(values)
		}
	}
	return nil
}

func jsonTypeName(t reflect.Type) string {
	for t.Kind() == reflect.Pointer {
		t = t.Elem()
	}
	switch t.Kind() {
	case reflect.String:
		return "string"
	case reflect.Bool:
		return "boolean"
	case reflect.Slice, reflect.Array:
		return "array"
	case reflect.Struct, reflect.Map:
		return "object"
	default:
		return "number"
	}
}

// fieldIssue renders a validator failure as the issue Zod reports for the equivalent schema.
func fieldIssue(fe validator.FieldError, path []any, root reflect.Type) errutil.Issue {
	kind := jsonTypeName(fe.Type())
	size := errutil.SizeKind(kind)
	if kind != "string" && kind != "array" {
		size = errutil.SizeNumber
	}
	bound, _ := strconv.Atoi(fe.Param())
	switch fe.Tag() {
	case "required":
		if values := oneofValues(root, fe.StructNamespace()); values != nil {
			kind = "'" + strings.Join(values, "' | '") + "'"
		}
		return errutil.Required(kind, path...)
	case "min", "gte":
		return errutil.TooSmall(size, bound, "", path...)
	case "max", "lte":
		return errutil.TooBig(size, bound, "", path...)
	case "gt":
		issue := errutil.TooSmall(size, bound, fmt.Sprintf("Number must be greater than %d", bound), path...)
		*issue.Inclusive = false
		return issue
	case "lt":
		issue := errutil.TooBig(size, bound, fmt.Sprintf("Number must be less than %d", bound), path...)
		*issue.Inclusive = false
		return issue
	case "oneof":
		return errutil.InvalidEnum(strings.Fields(fe.Param()), fmt.Sprint(fe.Value()), path...)
	case "uuid", "uuid4", "email", "url", "datetime":
		return errutil.InvalidString(strings.TrimSuffix(fe.Tag(), "4"), path...)
	}
	return errutil.Custom("Invalid value ("+fe.Tag()+")", path...)
}

// zodTypeName maps encoding/json's name for a JSON value type to Zod's.
func zodTypeName(jsonType string) string {
	if jsonType == "bool" {
		return "boolean"
	}
	return jsonType
}
