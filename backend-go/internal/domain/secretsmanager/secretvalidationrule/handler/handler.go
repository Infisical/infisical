// Package handler serves /api/v1/secret-validation-rules: a list across every rule type, and the
// same five routes for each type under /static-secrets, /dynamic-secrets and /secret-rotations.
package handler

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	telemetrymodels "github.com/infisical/api/internal/domain/platform/telemetry/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretvalidationrule/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretvalidationrule/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/fn"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Audit interface {
	RecordOrFail(context.Context, *auth.Identity, *audit.RecordInput) error
}

type Telemetry interface {
	Record(ctx context.Context, actor *auth.Identity, event telemetrymodels.Event, properties map[string]any)
}

type Handler struct {
	svc       *service.Service
	audit     Audit
	telemetry Telemetry
}

func New(svc *service.Service, a Audit, t Telemetry) *Handler {
	return &Handler{svc: svc, audit: a, telemetry: t}
}

var tags = []string{"Secret Validation Rules"}

type Constraints struct {
	MinLength                *int    `json:"minLength,omitempty"`
	MaxLength                *int    `json:"maxLength,omitempty"`
	RegexPattern             *string `json:"regexPattern,omitempty"`
	RequiredPrefix           *string `json:"requiredPrefix,omitempty"`
	RequiredSuffix           *string `json:"requiredSuffix,omitempty"`
	UniqueAcrossLastVersions *int    `json:"uniqueAcrossLastVersions,omitempty"`
	UniqueWithinScope        *bool   `json:"uniqueWithinScope,omitempty"`
}

type Environment struct {
	ID   uuid.UUID `json:"id"`
	Name string    `json:"name"`
	Slug string    `json:"slug"`
}

type Rule struct {
	ID                  uuid.UUID    `json:"id"`
	Name                string       `json:"name"`
	Description         *string      `json:"description"`
	ProjectID           string       `json:"projectId"`
	SecretPath          string       `json:"secretPath"`
	IsActive            bool         `json:"isActive"`
	CreatedAt           time.Time    `json:"createdAt"`
	UpdatedAt           time.Time    `json:"updatedAt"`
	Environment         *Environment `json:"environment"`
	Type                string       `json:"type"`
	KeyConstraints      *Constraints `json:"keyConstraints,omitempty"`
	ValueConstraints    *Constraints `json:"valueConstraints,omitempty"`
	Providers           []string     `json:"providers,omitempty"`
	PasswordConstraints *Constraints `json:"passwordConstraints,omitempty"`
}

func toConstraints(c *models.Constraints) *Constraints {
	if c == nil {
		return nil
	}
	return &Constraints{MinLength: c.MinLength, MaxLength: c.MaxLength, RegexPattern: c.RegexPattern, RequiredPrefix: c.RequiredPrefix,
		RequiredSuffix: c.RequiredSuffix, UniqueAcrossLastVersions: c.UniqueAcrossLastVersions, UniqueWithinScope: c.UniqueWithinScope}
}

func toRule(open models.OpenRule) Rule {
	rec := open.Rule.Record()
	out := Rule{ID: rec.ID, Name: rec.Name, Description: rec.Description, ProjectID: rec.ProjectID, SecretPath: rec.SecretPath,
		IsActive: rec.IsActive, CreatedAt: rec.CreatedAt, UpdatedAt: rec.UpdatedAt, Type: string(rec.Type),
		KeyConstraints: toConstraints(open.Config.KeyConstraints), ValueConstraints: toConstraints(open.Config.ValueConstraints),
		PasswordConstraints: toConstraints(open.Config.PasswordConstraints)}
	if env := rec.Environment; env != nil {
		out.Environment = &Environment{ID: env.ID, Name: env.Name, Slug: env.Slug}
	}
	for _, p := range open.Config.Providers {
		out.Providers = append(out.Providers, string(p))
	}
	return out
}

func toRules(open []models.OpenRule) []Rule {
	out := make([]Rule, 0, len(open))
	for _, o := range open {
		out = append(out, toRule(o))
	}
	return out
}

type listReq struct {
	ProjectID string `query:"projectId" doc:"The ID of the project to list Secret Validation Rules for."`
}

type listRes struct {
	SecretValidationRules []Rule `json:"secretValidationRules"`
}

type ruleIDReq struct {
	RuleID string `path:"ruleId" validate:"uuid" doc:"The ID of the Secret Validation Rule."`
}

type ruleRes struct {
	SecretValidationRule Rule `json:"secretValidationRule"`
}

type createBody struct {
	Name                string       `json:"name"`
	ProjectID           string       `json:"projectId"`
	Description         *string      `json:"description"`
	Environment         *string      `json:"environment"`
	SecretPath          string       `json:"secretPath"`
	IsActive            *bool        `json:"isActive"`
	KeyConstraints      *Constraints `json:"keyConstraints"`
	ValueConstraints    *Constraints `json:"valueConstraints"`
	Providers           *[]string    `json:"providers"`
	PasswordConstraints *Constraints `json:"passwordConstraints"`
}

type createReq struct {
	Body createBody
}

// Description, Environment and the static-secret constraints tell an explicit null (clear it) from
// an absent key (leave it), so they are kept raw until validated.
type updateBody struct {
	Name                *string         `json:"name"`
	Description         json.RawMessage `json:"description"`
	Environment         json.RawMessage `json:"environment"`
	SecretPath          *string         `json:"secretPath"`
	IsActive            *bool           `json:"isActive"`
	KeyConstraints      json.RawMessage `json:"keyConstraints"`
	ValueConstraints    json.RawMessage `json:"valueConstraints"`
	Providers           *[]string       `json:"providers"`
	PasswordConstraints *Constraints    `json:"passwordConstraints"`
}

type updateReq struct {
	RuleID string `path:"ruleId" validate:"uuid" doc:"The ID of the Secret Validation Rule to update."`
	Body   updateBody
}

func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[listReq, listRes]{
		Method: http.MethodGet, Path: "/", OperationID: "listSecretValidationRules", Tags: tags,
		Description: "List every Secret Validation Rule in the specified project, of any type.",
		RateLimit:   route.ReadLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Validate: validateList,
		Handler: func(ctx context.Context, req *listReq) (*listRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			rules, err := h.svc.List(ctx, actor, strings.TrimSpace(req.ProjectID), nil)
			if err != nil {
				return nil, err
			}
			return &listRes{SecretValidationRules: toRules(rules)}, nil
		},
	})
	for _, kind := range models.Types {
		r.Route("/"+string(kind), func(r *route.Router) { h.registerType(r, kind) })
	}
}

func (h *Handler) registerType(r *route.Router, kind models.Type) {
	read := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	write := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	op := kind.OperationName()
	name := kind.Name()

	route.Register(r, route.Route[listReq, listRes]{
		Method: http.MethodGet, Path: "/", OperationID: "list" + op + "ValidationRules", Tags: tags,
		Description: fmt.Sprintf("List the %s Validation Rules in the specified project.", name),
		RateLimit:   route.ReadLimit, Auth: read, Validate: validateList,
		Handler: func(ctx context.Context, req *listReq) (*listRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			rules, err := h.svc.List(ctx, actor, strings.TrimSpace(req.ProjectID), &kind)
			if err != nil {
				return nil, err
			}
			return &listRes{SecretValidationRules: toRules(rules)}, nil
		},
	})

	route.Register(r, route.Route[ruleIDReq, ruleRes]{
		Method: http.MethodGet, Path: "/{ruleId}", OperationID: "get" + op + "ValidationRule", Tags: tags,
		Description: fmt.Sprintf("Get the specified %s Validation Rule by ID.", name),
		RateLimit:   route.ReadLimit, Auth: read,
		Handler: func(ctx context.Context, req *ruleIDReq) (*ruleRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			rule, err := h.svc.Get(ctx, actor, kind, uuid.MustParse(req.RuleID))
			if err != nil {
				return nil, err
			}
			return &ruleRes{SecretValidationRule: toRule(*rule)}, nil
		},
	})

	route.Register(r, route.Route[createReq, ruleRes]{
		Method: http.MethodPost, Path: "/", OperationID: "create" + op + "ValidationRule", Tags: tags, Status: http.StatusCreated,
		Description: fmt.Sprintf("Create a %s Validation Rule for the specified project.", name),
		RateLimit:   route.WriteLimit, Auth: write,
		Validate: func(_ context.Context, req *createReq) error {
			_, err := createInput(kind, req.Body)
			return err
		},
		Handler: func(ctx context.Context, req *createReq) (*ruleRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			in, err := createInput(kind, req.Body)
			if err != nil {
				return nil, err
			}
			rule, err := h.svc.Create(ctx, actor, *in)
			if err != nil {
				return nil, err
			}
			wire := toRule(*rule)
			var env *string
			if wire.Environment != nil {
				env = &wire.Environment.Slug
			}
			if err := h.record(ctx, actor, wire, audit.EventTypeSecretValidationRuleCreate, audit.SecretValidationRuleCreateEventMetadata{
				RuleID: wire.ID.String(), Name: wire.Name, Type: string(kind), Environment: env, SecretPath: wire.SecretPath, IsActive: wire.IsActive,
			}); err != nil {
				return nil, err
			}
			h.track(ctx, actor, telemetrymodels.EventSecretValidationRuleCreated, wire)
			return &ruleRes{SecretValidationRule: wire}, nil
		},
	})

	route.Register(r, route.Route[updateReq, ruleRes]{
		Method: http.MethodPatch, Path: "/{ruleId}", OperationID: "update" + op + "ValidationRule", Tags: tags,
		Description: fmt.Sprintf("Update the specified %s Validation Rule.", name),
		RateLimit:   route.WriteLimit, Auth: write,
		Validate: func(_ context.Context, req *updateReq) error {
			_, err := updateInput(kind, uuid.MustParse(req.RuleID), req.Body)
			return err
		},
		Handler: func(ctx context.Context, req *updateReq) (*ruleRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			in, err := updateInput(kind, uuid.MustParse(req.RuleID), req.Body)
			if err != nil {
				return nil, err
			}
			rule, err := h.svc.Update(ctx, actor, *in)
			if err != nil {
				return nil, err
			}
			wire := toRule(*rule)
			kindName := string(kind)
			var env *string
			if wire.Environment != nil {
				env = &wire.Environment.Slug
			}
			if err := h.record(ctx, actor, wire, audit.EventTypeSecretValidationRuleUpdate, audit.SecretValidationRuleUpdateEventMetadata{
				RuleID: wire.ID.String(), Name: &wire.Name, Type: &kindName, EnvironmentSlug: env, SecretPath: &wire.SecretPath, IsActive: &wire.IsActive,
			}); err != nil {
				return nil, err
			}
			h.track(ctx, actor, telemetrymodels.EventSecretValidationRuleUpdated, wire)
			return &ruleRes{SecretValidationRule: wire}, nil
		},
	})

	route.Register(r, route.Route[ruleIDReq, ruleRes]{
		Method: http.MethodDelete, Path: "/{ruleId}", OperationID: "delete" + op + "ValidationRule", Tags: tags,
		Description: fmt.Sprintf("Delete the specified %s Validation Rule.", name),
		RateLimit:   route.WriteLimit, Auth: write,
		Handler: func(ctx context.Context, req *ruleIDReq) (*ruleRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			rule, err := h.svc.Delete(ctx, actor, kind, uuid.MustParse(req.RuleID))
			if err != nil {
				return nil, err
			}
			wire := toRule(*rule)
			if err := h.record(ctx, actor, wire, audit.EventTypeSecretValidationRuleDelete, audit.SecretValidationRuleDeleteEventMetadata{
				RuleID: wire.ID.String(), Name: wire.Name, Type: string(kind),
			}); err != nil {
				return nil, err
			}
			h.track(ctx, actor, telemetrymodels.EventSecretValidationRuleDeleted, wire)
			return &ruleRes{SecretValidationRule: wire}, nil
		},
	})
}

func (h *Handler) record(ctx context.Context, actor *auth.Identity, wire Rule, kind audit.EventType, metadata any) error {
	return h.audit.RecordOrFail(ctx, actor, &audit.RecordInput{ProjectID: wire.ProjectID, Event: audit.Event{Type: kind, Metadata: metadata}})
}

func (h *Handler) track(ctx context.Context, actor *auth.Identity, event telemetrymodels.Event, wire Rule) {
	h.telemetry.Record(ctx, actor, event, map[string]any{"ruleId": wire.ID.String(), "projectId": wire.ProjectID, "type": wire.Type})
}

type issues []errutil.Issue

func (is *issues) add(message string, path ...any) {
	*is = append(*is, errutil.Custom(message, path...))
}

func (is issues) err() error {
	if len(is) == 0 {
		return nil
	}
	return &errutil.ValidationError{Issues: is}
}

func validateList(_ context.Context, req *listReq) error {
	var is issues
	checkLength(&is, strings.TrimSpace(req.ProjectID), 1, 36, "", "projectId")
	return is.err()
}

func checkLength(is *issues, v string, minLength, maxLength int, minMessage string, path ...any) {
	n := utf8.RuneCountInString(v)
	switch {
	case n < minLength && minMessage != "":
		is.add(minMessage, path...)
	case n < minLength:
		is.add(fmt.Sprintf("String must contain at least %d character(s)", minLength), path...)
	case n > maxLength:
		is.add(fmt.Sprintf("String must contain at most %d character(s)", maxLength), path...)
	}
}

var (
	resourceNamePattern = regexp.MustCompile(`^[A-Za-z0-9\-_ ]*$`)
	slugPattern         = regexp.MustCompile(`^[a-z0-9]+(?:-[a-z0-9]+)*$`)
)

func checkName(is *issues, name string) string {
	name = strings.TrimSpace(name)
	switch n := utf8.RuneCountInString(name); {
	case n < 1:
		is.add("Name must be at least 1 character", "name")
	case n > 64:
		is.add("Name must be 64 or fewer characters", "name")
	}
	if !resourceNamePattern.MatchString(name) {
		is.add("Name can only contain alphanumeric characters, dashes, underscores, and spaces", "name")
	}
	return name
}

func checkEnvironment(is *issues, slug string) string {
	slug = strings.TrimSpace(slug)
	switch n := utf8.RuneCountInString(slug); {
	case n < 1:
		is.add("environment field must be at least 1 lowercase character", "environment")
	case n > 64:
		is.add("environment field must be at most 64 lowercase characters", "environment")
	}
	if !slugPattern.MatchString(slug) {
		is.add("environment field can only contain lowercase letters, numbers, and hyphens", "environment")
	}
	return slug
}

func checkSecretPath(is *issues, path string) string {
	path = strings.TrimSpace(path)
	switch n := utf8.RuneCountInString(path); {
	case n < 1:
		is.add("Secret path required", "secretPath")
	case n > 1024:
		is.add("String must contain at most 1024 character(s)", "secretPath")
	}
	return fn.RemoveTrailingSlash(path)
}

func checkDescription(is *issues, description *string) *string {
	if description == nil {
		return nil
	}
	trimmed := strings.TrimSpace(*description)
	if utf8.RuneCountInString(trimmed) > 500 {
		is.add("String must contain at most 500 character(s)", "description")
	}
	return &trimmed
}

func checkConstraints(is *issues, c *Constraints, target models.Target, field string) *models.Constraints {
	if c == nil {
		return nil
	}
	out := &models.Constraints{MinLength: c.MinLength, MaxLength: c.MaxLength, RegexPattern: c.RegexPattern,
		RequiredPrefix: c.RequiredPrefix, RequiredSuffix: c.RequiredSuffix}
	if target == models.TargetValue {
		out.UniqueAcrossLastVersions, out.UniqueWithinScope = c.UniqueAcrossLastVersions, c.UniqueWithinScope
	}
	for _, issue := range out.Check(target) {
		is.add(issue.Message, field, issue.Field)
	}
	return out
}

func checkProviders(is *issues, kind models.Type, raw []string) []models.Provider {
	if len(raw) == 0 {
		is.add("Select at least one provider", "providers")
		return nil
	}
	allowed := kind.Providers()
	out := make([]models.Provider, 0, len(raw))
	for i, p := range raw {
		if !slices.Contains(allowed, models.Provider(p)) {
			options := make([]string, len(allowed))
			for j, a := range allowed {
				options[j] = string(a)
			}
			*is = append(*is, errutil.InvalidEnum(options, p, "providers", i))
			continue
		}
		out = append(out, models.Provider(p))
	}
	return out
}

func constrainsAnything(c *Constraints) bool {
	return c != nil && *c != Constraints{}
}

func createInput(kind models.Type, b createBody) (*service.CreateInput, error) {
	var is issues
	in := &service.CreateInput{Type: kind, Name: checkName(&is, b.Name), IsActive: true,
		Description: checkDescription(&is, b.Description), SecretPath: checkSecretPath(&is, b.SecretPath)}
	in.ProjectID = strings.TrimSpace(b.ProjectID)
	checkLength(&is, in.ProjectID, 1, 36, "Project ID required", "projectId")
	if b.Environment != nil {
		env := checkEnvironment(&is, *b.Environment)
		in.Environment = &env
	}
	if b.IsActive != nil {
		in.IsActive = *b.IsActive
	}
	if kind == models.TypeStaticSecrets {
		in.Config.KeyConstraints = checkConstraints(&is, b.KeyConstraints, models.TargetKey, "keyConstraints")
		in.Config.ValueConstraints = checkConstraints(&is, b.ValueConstraints, models.TargetValue, "valueConstraints")
		if !constrainsAnything(b.KeyConstraints) && !constrainsAnything(b.ValueConstraints) {
			is.add("A rule must set at least one key or value constraint", "keyConstraints")
		}
		return in, is.err()
	}
	if b.Providers == nil {
		is = append(is, errutil.InvalidType("array", "undefined", "providers"))
	} else {
		in.Config.Providers = checkProviders(&is, kind, *b.Providers)
	}
	if b.PasswordConstraints == nil {
		is = append(is, errutil.InvalidType("object", "undefined", "passwordConstraints"))
	}
	in.Config.PasswordConstraints = checkConstraints(&is, b.PasswordConstraints, models.TargetPassword, "passwordConstraints")
	return in, is.err()
}

var null = []byte("null")

func isNull(raw json.RawMessage) bool { return bytes.Equal(bytes.TrimSpace(raw), null) }

func decodeRaw(is *issues, raw json.RawMessage, into any, expected, field string) bool {
	if err := json.Unmarshal(raw, into); err != nil {
		*is = append(*is, errutil.InvalidType(expected, "unknown", field))
		return false
	}
	return true
}

func updateInput(kind models.Type, ruleID uuid.UUID, b updateBody) (*service.UpdateInput, error) {
	var is issues
	in := &service.UpdateInput{RuleID: ruleID, Type: kind, IsActive: b.IsActive}
	if b.Name != nil {
		name := checkName(&is, *b.Name)
		in.Name = &name
	}
	if len(b.Description) > 0 {
		var description *string
		if !isNull(b.Description) {
			var v string
			if decodeRaw(&is, b.Description, &v, "string", "description") {
				description = checkDescription(&is, &v)
			}
		}
		in.Description = &description
	}
	if len(b.Environment) > 0 {
		var env *string
		if !isNull(b.Environment) {
			var v string
			if decodeRaw(&is, b.Environment, &v, "string", "environment") {
				slug := checkEnvironment(&is, v)
				env = &slug
			}
		}
		in.Environment = &env
	}
	if b.SecretPath != nil {
		path := checkSecretPath(&is, *b.SecretPath)
		in.SecretPath = &path
	}
	if kind == models.TypeStaticSecrets {
		in.Key = constraintsPatch(&is, b.KeyConstraints, models.TargetKey, "keyConstraints")
		in.Value = constraintsPatch(&is, b.ValueConstraints, models.TargetValue, "valueConstraints")
		return in, is.err()
	}
	if b.Providers != nil {
		in.Providers = checkProviders(&is, kind, *b.Providers)
	}
	if b.PasswordConstraints != nil {
		in.Password = service.ConstraintsPatch{Set: true, Value: checkConstraints(&is, b.PasswordConstraints, models.TargetPassword, "passwordConstraints")}
	}
	return in, is.err()
}

func constraintsPatch(is *issues, raw json.RawMessage, target models.Target, field string) service.ConstraintsPatch {
	if len(raw) == 0 {
		return service.ConstraintsPatch{}
	}
	if isNull(raw) {
		return service.ConstraintsPatch{Set: true}
	}
	var c Constraints
	if !decodeRaw(is, raw, &c, "object", field) {
		return service.ConstraintsPatch{}
	}
	return service.ConstraintsPatch{Set: true, Value: checkConstraints(is, &c, target, field)}
}
