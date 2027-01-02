package route

import (
	"encoding/json"
	"net/http"
	"reflect"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"
)

// Spec collects every registered route and renders an OpenAPI 3.0 document,
// replacing fastify-swagger. Schemas come from the Req/Res types by reflection:
// json tags name properties, pointer or omitempty fields are optional,
// `doc:"..."` is the description and `enum:"a,b"` lists allowed values.
type Spec struct {
	mu  sync.Mutex
	ops []operation

	Title, Version, Description string
	// Full documents hidden routes and hidden fields too, and keeps projectId on
	// cert-manager responses: the spec a client is generated from outside
	// production (OPENAPI_FULL_SPEC in the TS backend).
	Full bool
	// DocumentHiddenRoutes publishes hidden routes while their hidden fields
	// stay out, as the TS server does in development mode.
	DocumentHiddenRoutes bool
}

type operation struct {
	method, path, id, summary, description string
	tags                                   []string
	hidden, deprecated                     bool
	auth                                   AuthSpec
	status                                 int
	req, res                               reflect.Type
}

func NewSpec() *Spec {
	return &Spec{Title: "Infisical API", Version: "0.0.1", Description: "List of all available APIs that can be consumed"}
}

func (s *Spec) add(op *operation) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ops = append(s.ops, *op)
}

type obj = map[string]any

// Document builds the OpenAPI document as a JSON-serialisable map.
func (s *Spec) Document() map[string]any {
	s.mu.Lock()
	defer s.mu.Unlock()
	paths := obj{}
	for i := range s.ops {
		op := &s.ops[i]
		if op.hidden && !s.Full && !s.DocumentHiddenRoutes {
			continue
		}
		item, ok := paths[op.path].(obj)
		if !ok {
			item = obj{}
			paths[op.path] = item
		}
		responses := obj{}
		if documentsDefaultErrors(op.path) {
			for status, withDetails := range defaultErrorStatuses {
				responses[statusKey(status)] = defaultErrorResponse(status, withDetails)
			}
		}
		responses[statusKey(op.status)] = s.responseFor(op)
		o := obj{"responses": responses}
		if op.id != "" {
			o["operationId"] = op.id
		}
		if op.summary != "" {
			o["summary"] = op.summary
		}
		if op.description != "" {
			o["description"] = op.description
		}
		if len(op.tags) > 0 {
			o["tags"] = op.tags
		}
		if op.deprecated {
			o["deprecated"] = true
		}
		if len(op.auth.Modes) > 0 {
			o["security"] = []obj{{"bearerAuth": []string{}}}
		}
		params, body := s.requestParts(op.req)
		if len(params) > 0 {
			o["parameters"] = params
		}
		if body != nil {
			o["requestBody"] = obj{"required": true, "content": obj{"application/json": obj{"schema": body}}}
		}
		item[strings.ToLower(op.method)] = o
	}
	return obj{
		"openapi": "3.0.3",
		"info":    obj{"title": s.Title, "version": s.Version, "description": s.Description},
		"servers": []obj{
			{"url": "https://us.infisical.com", "description": "Production server (US)"},
			{"url": "https://eu.infisical.com", "description": "Production server (EU)"},
			{"url": "http://localhost:8080", "description": "Local server"},
		},
		"paths": paths,
		"components": obj{"securitySchemes": obj{
			"bearerAuth": obj{"type": "http", "scheme": "bearer", "bearerFormat": "JWT", "description": "An access token in Infisical"},
		}},
	}
}

// defaultErrorStatuses are the error responses every route documents
// (DefaultResponseErrorsSchema in the TS backend); the value says whether the
// body carries the optional details field.
var defaultErrorStatuses = map[int]bool{400: true, 401: false, 403: true, 404: false, 422: false, 500: false}

// documentsDefaultErrors excludes the routes whose error bodies follow another
// protocol's shape (SCIM, ACME, OAuth), as response-schema-hooks.ts does.
func documentsDefaultErrors(path string) bool {
	return !strings.HasPrefix(path, "/api/v1/scim/Users") && !strings.HasPrefix(path, "/api/v1/scim/Groups") &&
		!strings.HasPrefix(path, "/api/v1/cert-manager/acme/") && path != "/api/v1/oauth/token"
}

func defaultErrorResponse(status int, withDetails bool) obj {
	props := obj{
		"reqId":      obj{"type": "string"},
		"statusCode": obj{"type": "number", "enum": []int{status}},
		"message":    obj{"type": "string"},
		"error":      obj{"type": "string"},
	}
	if status == http.StatusUnprocessableEntity {
		props["message"] = obj{}
	}
	if withDetails {
		props["details"] = obj{}
	}
	schema := obj{
		"type": "object", "properties": props, "additionalProperties": false,
		"required": []string{"reqId", "statusCode", "message", "error"},
	}
	if status == http.StatusUnprocessableEntity {
		schema["required"] = []string{"reqId", "statusCode", "error"}
	}
	return obj{"description": "Default Response", "content": obj{"application/json": obj{"schema": schema}}}
}

func statusKey(status int) string {
	return string([]byte{byte('0' + status/100), byte('0' + status/10%10), byte('0' + status%10)})
}

// schemaKind says which side of the wire a schema describes: the two differ in
// which properties are required.
type schemaKind int

const (
	requestSchema schemaKind = iota
	responseSchema
)

// schemaBuilder renders Go types as OpenAPI schemas.
type schemaBuilder struct {
	kind schemaKind
	// full keeps fields tagged `hidden:"true"`.
	full bool
	// seen stops a recursive type from expanding forever.
	seen map[reflect.Type]bool
}

func (s *Spec) builder(kind schemaKind) *schemaBuilder {
	return &schemaBuilder{kind: kind, full: s.Full, seen: map[reflect.Type]bool{}}
}

func isCertManagerPath(path string) bool { return strings.HasPrefix(path, "/api/v1/cert-manager/") }

// stripProperty removes a property from every object in the schema, as
// fastify-zod.ts does for the projectId that cert-manager routes resolve by
// themselves: the field stays in the response and leaves the published spec.
func stripProperty(schema obj, name string) {
	if props, ok := schema["properties"].(obj); ok {
		delete(props, name)
		for _, prop := range props {
			if nested, ok := prop.(obj); ok {
				stripProperty(nested, name)
			}
		}
		if required, ok := schema["required"].([]string); ok {
			if required = slices.DeleteFunc(required, func(r string) bool { return r == name }); len(required) == 0 {
				delete(schema, "required")
			} else {
				schema["required"] = required
			}
		}
	}
	for _, key := range []string{"items", "additionalProperties"} {
		if nested, ok := schema[key].(obj); ok {
			stripProperty(nested, name)
		}
	}
}

func (s *Spec) responseFor(op *operation) obj {
	res := obj{"description": "Default Response"}
	if op.res == reflect.TypeFor[Empty]() || op.status == http.StatusNoContent || op.res.Implements(reflect.TypeFor[Responder]()) ||
		reflect.PointerTo(op.res).Implements(reflect.TypeFor[Responder]()) {
		return res
	}
	schema := s.builder(responseSchema).schemaOf(op.res)
	if !s.Full && isCertManagerPath(op.path) {
		stripProperty(schema, "projectId")
	}
	res["content"] = obj{"application/json": obj{"schema": schema}}
	return res
}

func (s *Spec) requestParts(t reflect.Type) (params []obj, body obj) {
	b := s.builder(requestSchema)
	for f := range t.Fields() {
		if !f.IsExported() {
			continue
		}
		if _, ok := f.Tag.Lookup("body"); ok || f.Name == "Body" {
			body = b.schemaOf(f.Type)
			continue
		}
		in, name := "", ""
		for _, src := range []string{"path", "query", "header"} {
			if v := f.Tag.Get(src); v != "" {
				in, name = src, v
			}
		}
		if in == "" || (isHiddenField(&f) && !s.Full) {
			continue
		}
		sch := b.schemaOf(f.Type)
		decorate(sch, &f)
		p := obj{"name": name, "in": in, "schema": sch, "required": in == "path" || strings.Contains(f.Tag.Get("validate"), "required")}
		if d := f.Tag.Get("doc"); d != "" {
			p["description"] = d
		}
		params = append(params, p)
	}
	return params, body
}

// isHiddenField reports a field kept out of the published spec while still
// bound and validated (.describe(JSON.stringify({ "x-hidden": true })) in TS).
func isHiddenField(f *reflect.StructField) bool { return f.Tag.Get("hidden") == "true" }

func decorate(sch obj, f *reflect.StructField) {
	if d := f.Tag.Get("doc"); d != "" {
		sch["description"] = d
	}
	if e := f.Tag.Get("enum"); e != "" {
		sch["enum"] = strings.Split(e, ",")
	}
	if d, ok := f.Tag.Lookup("default"); ok {
		sch["default"] = d
	}
}

func (b *schemaBuilder) schemaOf(t reflect.Type) obj {
	nullable := false
	for t.Kind() == reflect.Pointer {
		t, nullable = t.Elem(), true
	}
	sch := b.baseSchema(t)
	if nullable {
		sch["nullable"] = true
	}
	return sch
}

func (b *schemaBuilder) baseSchema(t reflect.Type) obj {
	switch {
	case t == reflect.TypeFor[time.Time]():
		return obj{"type": "string", "format": "date-time"}
	case t == reflect.TypeFor[json.RawMessage]() || t.Kind() == reflect.Interface:
		return obj{}
	case t.Kind() == reflect.Array && t.Len() == 16 && t.Elem().Kind() == reflect.Uint8:
		return obj{"type": "string", "format": "uuid"}
	case t.Implements(reflect.TypeFor[json.Marshaler]()) || reflect.PointerTo(t).Implements(reflect.TypeFor[json.Marshaler]()):
		return obj{"type": "string"}
	}
	switch t.Kind() {
	case reflect.String:
		return obj{"type": "string"}
	case reflect.Bool:
		return obj{"type": "boolean"}
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64,
		reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
		return obj{"type": "integer"}
	case reflect.Float32, reflect.Float64:
		return obj{"type": "number"}
	case reflect.Slice, reflect.Array:
		if t.Elem().Kind() == reflect.Uint8 {
			return obj{"type": "string", "format": "byte"}
		}
		return obj{"type": "array", "items": b.schemaOf(t.Elem())}
	case reflect.Map:
		return obj{"type": "object", "additionalProperties": b.schemaOf(t.Elem())}
	case reflect.Struct:
		if b.seen[t] {
			return obj{"type": "object"}
		}
		b.seen[t] = true
		defer delete(b.seen, t)
		props, required := obj{}, []string{}
		b.collectProps(t, props, &required)
		// Zod objects reject (requests) or strip (responses) undeclared keys.
		sch := obj{"type": "object", "properties": props, "additionalProperties": false}
		if len(required) > 0 {
			sort.Strings(required)
			sch["required"] = required
		}
		return sch
	default:
		return obj{}
	}
}

func (b *schemaBuilder) collectProps(t reflect.Type, props obj, required *[]string) {
	for f := range t.Fields() {
		tag := f.Tag.Get("json")
		name, opts, _ := strings.Cut(tag, ",")
		if name == "-" || !f.IsExported() {
			continue
		}
		if f.Anonymous && name == "" {
			et := f.Type
			for et.Kind() == reflect.Pointer {
				et = et.Elem()
			}
			if et.Kind() == reflect.Struct {
				b.collectProps(et, props, required)
				continue
			}
		}
		if isHiddenField(&f) && !b.full {
			continue
		}
		if name == "" {
			name = f.Name
		}
		sch := b.schemaOf(f.Type)
		decorate(sch, &f)
		props[name] = sch
		if b.requires(&f, opts) {
			*required = append(*required, name)
		}
	}
}

// requires reports whether a property is always present. A response always
// carries a field without omitempty, a nullable one as null; a request may
// leave out any pointer field.
func (b *schemaBuilder) requires(f *reflect.StructField, jsonOpts string) bool {
	if strings.Contains(jsonOpts, "omitempty") || strings.Contains(jsonOpts, "omitzero") {
		return false
	}
	return b.kind == responseSchema || f.Type.Kind() != reflect.Pointer
}
