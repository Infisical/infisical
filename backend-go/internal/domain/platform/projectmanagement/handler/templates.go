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
	"unicode/utf16"

	"github.com/google/uuid"

	pmservice "github.com/infisical/api/internal/domain/platform/projectmanagement/service"
	projectmodels "github.com/infisical/api/internal/domain/platform/projects/models"
	tmplmodels "github.com/infisical/api/internal/domain/platform/projecttemplate/models"
	tmplservice "github.com/infisical/api/internal/domain/platform/projecttemplate/service"
	telemetrymodels "github.com/infisical/api/internal/domain/platform/telemetry/models"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/permission/casl"
)

// Spec: backend/src/domains/platform/project-management/ee/router/project-template-router.ts,
// mounted at /api/v1/project-templates.

const maxTemplateJSONBytes = 32_768

var templateTags = []string{"Project Templates"}

// TemplateRoutes serves the org's project templates.
type TemplateRoutes struct {
	svc       *tmplservice.Service
	audit     Audit
	telemetry RoleTelemetry
}

func NewTemplateRoutes(svc *tmplservice.Service, audit Audit, telemetry RoleTelemetry) *TemplateRoutes {
	return &TemplateRoutes{svc: svc, audit: audit, telemetry: telemetry}
}

type templateRole struct {
	Name        string          `json:"name"`
	Slug        string          `json:"slug"`
	Permissions json.RawMessage `json:"permissions"`
}

type templateEnvironment struct {
	Name     string `json:"name"`
	Slug     string `json:"slug"`
	Position int    `json:"position"`
}

type templateUser struct {
	Username string   `json:"username"`
	Roles    []string `json:"roles"`
}

type templateGroup struct {
	GroupSlug string   `json:"groupSlug"`
	Roles     []string `json:"roles"`
}

type templateIdentity struct {
	IdentityID   uuid.UUID `json:"identityId"`
	IdentityName string    `json:"identityName"`
	Roles        []string  `json:"roles"`
}

type templateManagedIdentity struct {
	Name  string   `json:"name"`
	Roles []string `json:"roles"`
}

// projectTemplate is SanitizedProjectTemplateSchema.
type projectTemplate struct {
	ID                       uuid.UUID                 `json:"id"`
	Name                     string                    `json:"name"`
	Description              *string                   `json:"description"`
	Roles                    []templateRole            `json:"roles"`
	Environments             []templateEnvironment     `json:"environments"`
	OrgID                    uuid.UUID                 `json:"orgId"`
	CreatedAt                time.Time                 `json:"createdAt"`
	UpdatedAt                time.Time                 `json:"updatedAt"`
	Type                     string                    `json:"type"`
	ProjectManagedIdentities []templateManagedIdentity `json:"projectManagedIdentities"`
	Users                    []templateUser            `json:"users"`
	Groups                   []templateGroup           `json:"groups"`
	Identities               []templateIdentity        `json:"identities"`
}

func roleList(roles []string) []string {
	if roles == nil {
		return []string{}
	}
	return roles
}

func toProjectTemplate(v *tmplservice.View) (projectTemplate, error) {
	t := v.Template
	out := projectTemplate{ID: t.ID(), Name: t.Name(), Description: t.Description(), OrgID: t.OrgID(),
		CreatedAt: t.CreatedAt(), UpdatedAt: t.UpdatedAt(), Type: string(t.Type()), Roles: []templateRole{}}
	builtIn, err := pmservice.TemplateBuiltInRoles(t.Type())
	if err != nil {
		return out, err
	}
	for _, r := range builtIn {
		permissions, err := templateRuleShape(r.Permissions)
		if err != nil {
			return out, err
		}
		out.Roles = append(out.Roles, templateRole{Name: r.Name, Slug: r.Slug, Permissions: permissions})
	}
	for _, r := range t.Roles() {
		rules, err := casl.UnpackRules(r.Permissions)
		if err != nil {
			return out, errutil.InternalServer("Failed to read project template role").WithErrf("toProjectTemplate(%s): %w", t.ID(), err)
		}
		marshaled, err := json.Marshal(rules)
		if err != nil {
			return out, err
		}
		permissions, err := unpackedRuleShape(marshaled)
		if err != nil {
			return out, err
		}
		out.Roles = append(out.Roles, templateRole{Name: r.Name, Slug: r.Slug, Permissions: permissions})
	}
	if envs := t.Environments(); envs != nil {
		out.Environments = []templateEnvironment{}
		for _, e := range envs {
			out.Environments = append(out.Environments, templateEnvironment(e))
		}
	}
	if identities := t.ManagedIdentities(); identities != nil {
		out.ProjectManagedIdentities = []templateManagedIdentity{}
		for _, i := range identities {
			out.ProjectManagedIdentities = append(out.ProjectManagedIdentities, templateManagedIdentity{Name: i.Name, Roles: roleList(i.Roles)})
		}
	}
	if v.Members != nil {
		out.Users, out.Groups, out.Identities = []templateUser{}, []templateGroup{}, []templateIdentity{}
		for _, u := range v.Members.Users {
			out.Users = append(out.Users, templateUser{Username: u.Username, Roles: roleList(u.Roles)})
		}
		for _, g := range v.Members.Groups {
			out.Groups = append(out.Groups, templateGroup{GroupSlug: g.GroupSlug, Roles: roleList(g.Roles)})
		}
		for _, i := range v.Members.Identities {
			out.Identities = append(out.Identities, templateIdentity{IdentityID: i.IdentityID, IdentityName: i.IdentityName, Roles: roleList(i.Roles)})
		}
	}
	return out, nil
}

// templateRuleShape writes built-in rules as the TS role builder leaves them: subject first, actions always a list.
func templateRuleShape(listed json.RawMessage) (json.RawMessage, error) {
	var rules []map[string]json.RawMessage
	if err := json.Unmarshal(listed, &rules); err != nil {
		return nil, err
	}
	var buf bytes.Buffer
	buf.WriteByte('[')
	for i, rule := range rules {
		if i > 0 {
			buf.WriteByte(',')
		}
		action := rule["action"]
		if len(action) > 0 && action[0] != '[' {
			action = append(append([]byte{'['}, action...), ']')
		}
		buf.WriteString(`{"subject":`)
		buf.Write(rule["subject"])
		buf.WriteString(`,"action":`)
		buf.Write(action)
		for _, key := range []string{"inverted", "conditions", "fields", "reason"} {
			if v, ok := rule[key]; ok {
				buf.WriteString(`,"` + key + `":`)
				buf.Write(v)
			}
		}
		buf.WriteByte('}')
	}
	buf.WriteByte(']')
	return buf.Bytes(), nil
}

// unpackedRuleShape writes stored rules as the TS unpackRules returns them:
// {subject, action[], conditions?, inverted}, the subject a single string.
func unpackedRuleShape(marshaled json.RawMessage) (json.RawMessage, error) {
	var rules []map[string]json.RawMessage
	if err := json.Unmarshal(marshaled, &rules); err != nil {
		return nil, err
	}
	var buf bytes.Buffer
	buf.WriteByte('[')
	for i, rule := range rules {
		if i > 0 {
			buf.WriteByte(',')
		}
		subject := rule["subject"]
		var subjects []json.RawMessage
		if json.Unmarshal(subject, &subjects) == nil && len(subjects) == 1 {
			subject = subjects[0]
		}
		action := rule["action"]
		if len(action) > 0 && action[0] != '[' {
			action = append(append([]byte{'['}, action...), ']')
		}
		buf.WriteString(`{"subject":`)
		buf.Write(subject)
		buf.WriteString(`,"action":`)
		buf.Write(action)
		if v, ok := rule["conditions"]; ok && string(v) != "null" {
			buf.WriteString(`,"conditions":`)
			buf.Write(v)
		}
		inverted := rule["inverted"]
		if len(inverted) == 0 {
			inverted = json.RawMessage("false")
		}
		buf.WriteString(`,"inverted":`)
		buf.Write(inverted)
		buf.WriteByte('}')
	}
	buf.WriteByte(']')
	return buf.Bytes(), nil
}

type listTemplatesReq struct {
	Type *string `query:"type" doc:"The type of project template to list."`
}

type listTemplatesRes struct {
	ProjectTemplates []projectTemplate `json:"projectTemplates"`
}

type templateIDReq struct {
	TemplateID string `path:"templateId" doc:"The ID of the project template."`
}

type templateRes struct {
	ProjectTemplate projectTemplate `json:"projectTemplate"`
}

// templateBody keeps each list raw so an absent key, null and [] stay distinct, as the TS schema treats them.
type templateBody struct {
	Name                     *string         `json:"name,omitempty" doc:"The name of the project template."`
	Description              *string         `json:"description,omitempty" doc:"An optional description of the project template."`
	Type                     *string         `json:"type,omitempty" doc:"The type of project template."`
	Roles                    json.RawMessage `json:"roles,omitempty" doc:"The roles to be created when the template is applied to a project."`
	Environments             json.RawMessage `json:"environments,omitempty" doc:"The environments to be created when the template is applied to a project."`
	Users                    json.RawMessage `json:"users,omitempty" doc:"The users to add to the project when the template is applied."`
	Groups                   json.RawMessage `json:"groups,omitempty" doc:"The groups to add to the project when the template is applied."`
	Identities               json.RawMessage `json:"identities,omitempty" doc:"The machine identities to add to the project when the template is applied."`
	ProjectManagedIdentities json.RawMessage `json:"projectManagedIdentities,omitempty" doc:"The project-managed identities to create when the template is applied."`
}

type createTemplateReq struct {
	Body templateBody
}

type updateTemplateReq struct {
	TemplateID string `path:"templateId" doc:"The ID of the project template to update."`
	Body       templateBody
}

func (tr *TemplateRoutes) Register(r *route.Router) {
	read := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	write := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	route.Register(r, route.Route[listTemplatesReq, listTemplatesRes]{
		Method: http.MethodGet, Path: "/", OperationID: "listProjectTemplates", Tags: templateTags,
		Description: "List project templates for the current organization.",
		RateLimit:   route.ReadLimit, Auth: read, Validate: validateListTemplates, Handler: tr.list,
	})
	route.Register(r, route.Route[templateIDReq, templateRes]{
		Method: http.MethodGet, Path: "/{templateId}", OperationID: "getProjectTemplateById", Tags: templateTags,
		Description: "Get a project template by ID.",
		RateLimit:   route.ReadLimit, Auth: read, Handler: tr.get,
	})
	route.Register(r, route.Route[createTemplateReq, templateRes]{
		Method: http.MethodPost, Path: "/", OperationID: "createProjectTemplate", Tags: templateTags,
		Description: "Create a project template.",
		RateLimit:   route.WriteLimit, Auth: write, Handler: tr.create,
	})
	route.Register(r, route.Route[updateTemplateReq, templateRes]{
		Method: http.MethodPatch, Path: "/{templateId}", OperationID: "updateProjectTemplate", Tags: templateTags,
		Description: "Update a project template.",
		RateLimit:   route.WriteLimit, Auth: write, Handler: tr.update,
	})
	route.Register(r, route.Route[templateIDReq, templateRes]{
		Method: http.MethodDelete, Path: "/{templateId}", OperationID: "deleteProjectTemplate", Tags: templateTags,
		Description: "Delete a project template.",
		RateLimit:   route.WriteLimit, Auth: write, Handler: tr.delete,
	})
}

func projectTypeIssue(value, path string) error {
	quoted := make([]string, 0, len(tmplservice.AllTypes))
	for _, t := range tmplservice.AllTypes {
		quoted = append(quoted, "'"+string(t)+"'")
	}
	return roleIssue("invalid_enum_value",
		fmt.Sprintf("Invalid enum value. Expected %s, received '%s'", strings.Join(quoted, " | "), value), path)
}

func parseProjectType(value, path string) (projectmodels.Type, error) {
	if !slices.Contains(tmplservice.AllTypes, projectmodels.Type(value)) {
		return "", projectTypeIssue(value, path)
	}
	return projectmodels.Type(value), nil
}

func validateListTemplates(_ context.Context, req *listTemplatesReq) error {
	if req.Type == nil {
		return nil
	}
	_, err := parseProjectType(*req.Type, "type")
	return err
}

func parseTemplateID(raw, path string) (uuid.UUID, error) {
	id, err := uuid.Parse(raw)
	if err != nil || len(raw) != 36 {
		return uuid.Nil, roleIssue("invalid_string", "Invalid uuid", path)
	}
	return id, nil
}

func (tr *TemplateRoutes) record(ctx context.Context, actor *auth.Identity, kind auditlog.EventType, metadata any) {
	tr.audit.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{Type: kind, Metadata: metadata}})
}

func (tr *TemplateRoutes) recordTelemetry(ctx context.Context, actor *auth.Identity, event telemetrymodels.Event, t projectTemplate) {
	tr.telemetry.RecordRoleChange(ctx, actor, event, map[string]any{"templateId": t.ID.String(), "name": t.Name})
}

func (tr *TemplateRoutes) list(ctx context.Context, req *listTemplatesReq) (*listTemplatesRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	var typ projectmodels.Type
	if req.Type != nil {
		typ = projectmodels.Type(*req.Type)
	}
	views, err := tr.svc.List(ctx, actor, typ)
	if err != nil {
		return nil, err
	}
	res := &listTemplatesRes{ProjectTemplates: make([]projectTemplate, 0, len(views))}
	templateIDs := []string{}
	for i := range views {
		t, err := toProjectTemplate(&views[i])
		if err != nil {
			return nil, err
		}
		res.ProjectTemplates = append(res.ProjectTemplates, t)
		if !tmplmodels.IsReservedName(t.Name) {
			templateIDs = append(templateIDs, t.ID.String())
		}
	}
	tr.record(ctx, actor, auditlog.EventTypeGetProjectTemplates, map[string]any{"count": len(templateIDs), "templateIds": templateIDs})
	return res, nil
}

func (tr *TemplateRoutes) get(ctx context.Context, req *templateIDReq) (*templateRes, error) {
	id, err := parseTemplateID(req.TemplateID, "templateId")
	if err != nil {
		return nil, err
	}
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	v, err := tr.svc.GetByID(ctx, actor, id)
	if err != nil {
		return nil, err
	}
	t, err := toProjectTemplate(v)
	if err != nil {
		return nil, err
	}
	tr.record(ctx, actor, auditlog.EventTypeGetProjectTemplate, map[string]any{"templateId": req.TemplateID, "templateName": t.Name})
	return &templateRes{ProjectTemplate: t}, nil
}

func (tr *TemplateRoutes) delete(ctx context.Context, req *templateIDReq) (*templateRes, error) {
	id, err := parseTemplateID(req.TemplateID, "templateId")
	if err != nil {
		return nil, err
	}
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	v, err := tr.svc.Delete(ctx, actor, id)
	if err != nil {
		return nil, err
	}
	t, err := toProjectTemplate(v)
	if err != nil {
		return nil, err
	}
	tr.record(ctx, actor, auditlog.EventTypeDeleteProjectTemplate, map[string]any{"templateId": req.TemplateID})
	tr.recordTelemetry(ctx, actor, telemetrymodels.EventProjectTemplateDeleted, t)
	return &templateRes{ProjectTemplate: t}, nil
}

func (tr *TemplateRoutes) create(ctx context.Context, req *createTemplateReq) (*templateRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	body, err := parseTemplateBody(&req.Body, true)
	if err != nil {
		return nil, err
	}
	v, err := tr.svc.Create(ctx, actor, body.create())
	if err != nil {
		return nil, err
	}
	t, err := toProjectTemplate(v)
	if err != nil {
		return nil, err
	}
	tr.record(ctx, actor, auditlog.EventTypeCreateProjectTemplate, body.metadata)
	tr.recordTelemetry(ctx, actor, telemetrymodels.EventProjectTemplateCreated, t)
	return &templateRes{ProjectTemplate: t}, nil
}

func (tr *TemplateRoutes) update(ctx context.Context, req *updateTemplateReq) (*templateRes, error) {
	id, err := parseTemplateID(req.TemplateID, "templateId")
	if err != nil {
		return nil, err
	}
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	body, err := parseTemplateBody(&req.Body, false)
	if err != nil {
		return nil, err
	}
	v, err := tr.svc.Update(ctx, actor, id, body.update())
	if err != nil {
		return nil, err
	}
	t, err := toProjectTemplate(v)
	if err != nil {
		return nil, err
	}
	metadata := map[string]any{"templateId": req.TemplateID}
	for k, val := range body.metadata {
		metadata[k] = val
	}
	tr.record(ctx, actor, auditlog.EventTypeUpdateProjectTemplate, metadata)
	tr.recordTelemetry(ctx, actor, telemetrymodels.EventProjectTemplateUpdated, t)
	return &templateRes{ProjectTemplate: t}, nil
}

// parsedTemplate is a template body after the TS schema's checks and transforms; metadata is that
// parsed body, which the TS routes log as the audit event's metadata.
type parsedTemplate struct {
	name                 *string
	description          *string
	typ                  projectmodels.Type
	rolesSet             bool
	roles                []tmplservice.RoleInput
	environmentsSet      bool
	environments         []tmplmodels.Environment
	members              tmplservice.MembersInput
	managedIdentitiesSet bool
	managedIdentities    []tmplmodels.ManagedIdentity
	metadata             map[string]any
}

func (p *parsedTemplate) create() tmplservice.CreateInput {
	return tmplservice.CreateInput{Name: *p.name, Description: p.description, Type: p.typ, Roles: p.roles,
		EnvironmentsSet: p.environmentsSet, Environments: p.environments, Members: p.members,
		ManagedIdentities: p.managedIdentities}
}

func (p *parsedTemplate) update() tmplservice.UpdateInput {
	return tmplservice.UpdateInput{Name: p.name, Description: p.description, RolesSet: p.rolesSet, Roles: p.roles,
		EnvironmentsSet: p.environmentsSet, Environments: p.environments, Members: p.members,
		ManagedIdentitiesSet: p.managedIdentitiesSet, ManagedIdentities: p.managedIdentities}
}

func isJSONNull(raw json.RawMessage) bool { return bytes.Equal(bytes.TrimSpace(raw), []byte("null")) }

func utf16Len(s string) int { return len(utf16.Encode([]rune(s))) }

var slugPattern = regexp.MustCompile(`^[a-z0-9]+(?:-[a-z0-9]+)*$`)

// templateSlug is slugSchema: trimmed, 1 to 64 characters, lowercase letters, numbers and hyphens.
func templateSlug(value, field string, path ...any) (string, error) {
	value = strings.TrimSpace(value)
	switch {
	case utf16Len(value) < 1:
		return "", roleIssue("too_small", field+" field must be at least 1 lowercase character", path...)
	case utf16Len(value) > 64:
		return "", roleIssue("too_big", field+" field must be at most 64 lowercase characters", path...)
	case !slugPattern.MatchString(value):
		return "", roleIssue("custom", field+" field can only contain lowercase letters, numbers, and hyphens", path...)
	}
	return value, nil
}

func requiredText(value string, path ...any) (string, error) {
	value = strings.TrimSpace(value)
	if utf16Len(value) < 1 {
		return "", roleIssue("too_small", "String must contain at least 1 character(s)", path...)
	}
	return value, nil
}

func memberRoles(roles []string, path ...any) ([]string, error) {
	if len(roles) < 1 {
		return nil, roleIssue("too_small", "Array must contain at least 1 element(s)", append(path, "roles")...)
	}
	out := make([]string, 0, len(roles))
	for i, r := range roles {
		trimmed, err := requiredText(r, append(slices.Clone(path), "roles", i)...)
		if err != nil {
			return nil, err
		}
		out = append(out, trimmed)
	}
	return out, nil
}

func sizeExceeded(value any) bool {
	b, _ := json.Marshal(value)
	return len(b) > maxTemplateJSONBytes
}

func decodeList(raw json.RawMessage, field string, target any) error {
	if err := json.Unmarshal(raw, target); err != nil {
		return roleIssue("invalid_type", "Expected array, received "+jsonKind(raw), field)
	}
	return nil
}

func jsonKind(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return "undefined"
	}
	switch trimmed[0] {
	case '{':
		return "object"
	case '"':
		return "string"
	case 't', 'f':
		return "boolean"
	case 'n':
		return "null"
	case '[':
		return "array"
	default:
		return "number"
	}
}

func isReservedRoleName(name string) bool {
	return slices.Contains([]string{"custom", "admin", "viewer", "member", "no access"}, strings.ToLower(name))
}

// parseTemplateBody applies the create (creating) or update body schema of the TS router.
func parseTemplateBody(b *templateBody, creating bool) (*parsedTemplate, error) {
	p := &parsedTemplate{metadata: map[string]any{}}
	if b.Name != nil || creating {
		if b.Name == nil {
			return nil, roleIssue("invalid_type", "Required", "name")
		}
		name, err := templateSlug(*b.Name, "name", "name")
		if err != nil {
			return nil, err
		}
		if tmplmodels.IsReservedName(name) {
			return nil, roleIssue("custom", "The requested project template name is reserved.", "name")
		}
		p.name = &name
		p.metadata["name"] = name
	}
	if b.Description != nil {
		if utf16Len(*b.Description) > 256 {
			return nil, roleIssue("too_big", "String must contain at most 256 character(s)", "description")
		}
		description := strings.TrimSpace(*b.Description)
		p.description = &description
		p.metadata["description"] = description
	}
	if creating {
		if b.Type == nil {
			return nil, roleIssue("invalid_type", "Required", "type")
		}
		typ, err := parseProjectType(*b.Type, "type")
		if err != nil {
			return nil, err
		}
		p.typ = typ
		p.metadata["type"] = string(typ)
	}
	if err := p.parseRoles(b.Roles, creating); err != nil {
		return nil, err
	}
	if err := p.parseEnvironments(b.Environments); err != nil {
		return nil, err
	}
	if err := p.parseUsers(b.Users, creating); err != nil {
		return nil, err
	}
	if err := p.parseGroups(b.Groups, creating); err != nil {
		return nil, err
	}
	if err := p.parseIdentities(b.Identities, creating); err != nil {
		return nil, err
	}
	if err := p.parseManagedIdentities(b.ProjectManagedIdentities, creating); err != nil {
		return nil, err
	}
	if creating || (p.rolesSet && p.members.Users != nil) {
		if err := p.assertUserRoles(); err != nil {
			return nil, err
		}
	}
	return p, nil
}

// present reports whether the key was sent; nullable says whether null is accepted (nullish) or refused.
func present(raw json.RawMessage, field string, nullable bool) (set, isNull bool, err error) {
	if raw == nil {
		return false, false, nil
	}
	if isJSONNull(raw) {
		if !nullable {
			return false, false, roleIssue("invalid_type", "Expected array, received null", field)
		}
		return true, true, nil
	}
	return true, false, nil
}

func (p *parsedTemplate) parseRoles(raw json.RawMessage, creating bool) error {
	set, _, err := present(raw, "roles", false)
	if err != nil {
		return err
	}
	if !set {
		if creating {
			p.rolesSet, p.roles = true, []tmplservice.RoleInput{}
			p.metadata["roles"] = []any{}
		}
		return nil
	}
	var roles []struct {
		Name        *string         `json:"name"`
		Slug        *string         `json:"slug"`
		Permissions json.RawMessage `json:"permissions"`
	}
	if err := decodeList(raw, "roles", &roles); err != nil {
		return err
	}
	p.rolesSet, p.roles = true, []tmplservice.RoleInput{}
	audit := make([]map[string]any, 0, len(roles))
	for i, r := range roles {
		if r.Name == nil {
			return roleIssue("invalid_type", "Required", "roles", i, "name")
		}
		if r.Slug == nil {
			return roleIssue("invalid_type", "Required", "roles", i, "slug")
		}
		if r.Permissions == nil {
			return roleIssue("invalid_type", "Required", "roles", i, "permissions")
		}
		name, err := requiredText(*r.Name, "roles", i, "name")
		if err != nil {
			return err
		}
		slug, err := templateSlug(*r.Slug, "Slug", "roles", i, "slug")
		if err != nil {
			return err
		}
		rules, err := parseRolePermissions(r.Permissions, false)
		if err != nil {
			return err
		}
		packedRules, err := casl.PackRules(rules)
		if err != nil {
			return err
		}
		var permissions any
		_ = json.Unmarshal(r.Permissions, &permissions)
		audit = append(audit, map[string]any{"name": name, "slug": slug, "permissions": permissions})
		p.roles = append(p.roles, tmplservice.RoleInput{
			Role:           tmplmodels.PackedRole{Name: name, Slug: slug, Permissions: packedRules},
			RawPermissions: string(r.Permissions),
		})
	}
	if len(p.roles) > 0 {
		if sizeExceeded(audit) {
			return roleIssue("custom", "Size limit exceeded", "roles")
		}
		slugs, names := map[string]bool{}, map[string]bool{}
		for _, r := range p.roles {
			slugs[r.Role.Slug], names[r.Role.Name] = true, true
		}
		if len(slugs) != len(p.roles) {
			return roleIssue("custom", "Role slugs must be unique", "roles")
		}
		if len(names) != len(p.roles) {
			return roleIssue("custom", "Role names must be unique", "roles")
		}
		for _, r := range p.roles {
			if pmservice.IsBuiltInRoleSlug(r.Role.Slug) {
				return roleIssue("custom", fmt.Sprintf("Role slug %q is reserved", r.Role.Slug), "roles")
			}
			if isReservedRoleName(r.Role.Name) {
				return roleIssue("custom", fmt.Sprintf("Role name %q is reserved", r.Role.Name), "roles")
			}
		}
	}
	p.metadata["roles"] = audit
	return nil
}

func (p *parsedTemplate) parseEnvironments(raw json.RawMessage) error {
	set, isNull, err := present(raw, "environments", true)
	if err != nil || !set {
		return err
	}
	p.environmentsSet = true
	if isNull {
		p.metadata["environments"] = nil
		return nil
	}
	var envs []struct {
		Name     *string  `json:"name"`
		Slug     *string  `json:"slug"`
		Position *float64 `json:"position"`
	}
	if err := decodeList(raw, "environments", &envs); err != nil {
		return err
	}
	p.environments = []tmplmodels.Environment{}
	for i, e := range envs {
		for _, f := range []struct {
			key     string
			missing bool
		}{{"name", e.Name == nil}, {"slug", e.Slug == nil}, {"position", e.Position == nil}} {
			if f.missing {
				return roleIssue("invalid_type", "Required", "environments", i, f.key)
			}
		}
		name, err := requiredText(*e.Name, "environments", i, "name")
		if err != nil {
			return err
		}
		slug, err := templateSlug(*e.Slug, "Slug", "environments", i, "slug")
		if err != nil {
			return err
		}
		if *e.Position < 1 {
			return roleIssue("too_small", "Number must be greater than or equal to 1", "environments", i, "position")
		}
		p.environments = append(p.environments, tmplmodels.Environment{Name: name, Slug: slug, Position: int(*e.Position)})
	}
	wire := make([]templateEnvironment, 0, len(p.environments))
	names, slugs, positions := map[string]bool{}, map[string]bool{}, map[int]bool{}
	invalidPosition := false
	for i, e := range p.environments {
		wire = append(wire, templateEnvironment(e))
		names[e.Name], slugs[e.Slug], positions[e.Position] = true, true, true
		if float64(e.Position) != *envs[i].Position || e.Position > len(p.environments) {
			invalidPosition = true
		}
	}
	switch {
	case sizeExceeded(wire):
		return roleIssue("custom", "Size limit exceeded", "environments")
	case len(names) != len(wire):
		return roleIssue("custom", "Environment names must be unique", "environments")
	case len(slugs) != len(wire):
		return roleIssue("custom", "Environment slugs must be unique", "environments")
	case invalidPosition || len(positions) != len(wire):
		return roleIssue("custom", "One or more of the positions specified is invalid. Positions must be sequential starting from 1.", "environments")
	}
	p.metadata["environments"] = wire
	return nil
}

type rawMember struct {
	Username   *string  `json:"username"`
	GroupSlug  *string  `json:"groupSlug"`
	IdentityID *string  `json:"identityId"`
	Name       *string  `json:"name"`
	Roles      []string `json:"roles"`
	HasRoles   bool     `json:"-"`
}

func (m *rawMember) UnmarshalJSON(b []byte) error {
	type plain rawMember
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(b, &fields); err != nil {
		return err
	}
	if err := json.Unmarshal(b, (*plain)(m)); err != nil {
		return err
	}
	_, m.HasRoles = fields["roles"]
	return nil
}

// members decodes a member list and checks each entry's key field and roles.
func decodeMembers(raw json.RawMessage, field, key string, pick func(*rawMember) *string) ([]rawMember, error) {
	var list []rawMember
	if err := decodeList(raw, field, &list); err != nil {
		return nil, err
	}
	for i := range list {
		if pick(&list[i]) == nil {
			return nil, roleIssue("invalid_type", "Required", field, i, key)
		}
		if !list[i].HasRoles {
			return nil, roleIssue("invalid_type", "Required", field, i, "roles")
		}
		roles, err := memberRoles(list[i].Roles, field, i)
		if err != nil {
			return nil, err
		}
		list[i].Roles = roles
	}
	return list, nil
}

func (p *parsedTemplate) parseUsers(raw json.RawMessage, creating bool) error {
	set, isNull, err := present(raw, "users", !creating)
	if err != nil {
		return err
	}
	if !set {
		if creating {
			p.members.UsersSet, p.members.Users = true, []tmplservice.UserInput{}
			p.metadata["users"] = []any{}
		}
		return nil
	}
	p.members.UsersSet = true
	if isNull {
		p.metadata["users"] = nil
		return nil
	}
	list, err := decodeMembers(raw, "users", "username", func(m *rawMember) *string { return m.Username })
	if err != nil {
		return err
	}
	p.members.Users = []tmplservice.UserInput{}
	wire := []templateUser{}
	seen := map[string]bool{}
	for i, m := range list {
		username, err := requiredText(*m.Username, "users", i, "username")
		if err != nil {
			return err
		}
		username = strings.ToLower(username)
		seen[username] = true
		p.members.Users = append(p.members.Users, tmplservice.UserInput{Username: username, Roles: m.Roles})
		wire = append(wire, templateUser{Username: username, Roles: m.Roles})
	}
	if len(wire) > 0 {
		if sizeExceeded(wire) {
			return roleIssue("custom", "Size limit exceeded", "users")
		}
		if len(seen) != len(wire) {
			return roleIssue("custom", "Usernames must be unique", "users")
		}
	}
	p.metadata["users"] = wire
	return nil
}

func (p *parsedTemplate) parseGroups(raw json.RawMessage, creating bool) error {
	set, isNull, err := present(raw, "groups", !creating)
	if err != nil {
		return err
	}
	if !set {
		if creating {
			p.members.GroupsSet, p.members.Groups = true, []tmplservice.GroupInput{}
			p.metadata["groups"] = []any{}
		}
		return nil
	}
	p.members.GroupsSet = true
	if isNull {
		p.metadata["groups"] = nil
		return nil
	}
	list, err := decodeMembers(raw, "groups", "groupSlug", func(m *rawMember) *string { return m.GroupSlug })
	if err != nil {
		return err
	}
	p.members.Groups = []tmplservice.GroupInput{}
	wire := []templateGroup{}
	seen := map[string]bool{}
	for i, m := range list {
		slug, err := requiredText(*m.GroupSlug, "groups", i, "groupSlug")
		if err != nil {
			return err
		}
		slug = strings.ToLower(slug)
		seen[slug] = true
		p.members.Groups = append(p.members.Groups, tmplservice.GroupInput{GroupSlug: slug, Roles: m.Roles})
		wire = append(wire, templateGroup{GroupSlug: slug, Roles: m.Roles})
	}
	switch {
	case sizeExceeded(wire):
		return roleIssue("custom", "Size limit exceeded", "groups")
	case len(seen) != len(wire):
		return roleIssue("custom", "Group slugs must be unique", "groups")
	}
	p.metadata["groups"] = wire
	return nil
}

func (p *parsedTemplate) parseIdentities(raw json.RawMessage, creating bool) error {
	set, isNull, err := present(raw, "identities", !creating)
	if err != nil {
		return err
	}
	if !set {
		if creating {
			p.members.IdentitiesSet, p.members.Identities = true, []tmplservice.IdentityInput{}
			p.metadata["identities"] = []any{}
		}
		return nil
	}
	p.members.IdentitiesSet = true
	if isNull {
		p.metadata["identities"] = nil
		return nil
	}
	list, err := decodeMembers(raw, "identities", "identityId", func(m *rawMember) *string { return m.IdentityID })
	if err != nil {
		return err
	}
	p.members.Identities = []tmplservice.IdentityInput{}
	wire := []map[string]any{}
	seen := map[uuid.UUID]bool{}
	for i, m := range list {
		id, err := parseTemplateID(*m.IdentityID, "")
		if err != nil {
			return roleIssue("invalid_string", "Invalid uuid", "identities", i, "identityId")
		}
		seen[id] = true
		p.members.Identities = append(p.members.Identities, tmplservice.IdentityInput{IdentityID: id, Roles: m.Roles})
		wire = append(wire, map[string]any{"identityId": *m.IdentityID, "roles": m.Roles})
	}
	switch {
	case sizeExceeded(wire):
		return roleIssue("custom", "Size limit exceeded", "identities")
	case len(seen) != len(wire):
		return roleIssue("custom", "Identity IDs must be unique", "identities")
	}
	p.metadata["identities"] = wire
	return nil
}

func (p *parsedTemplate) parseManagedIdentities(raw json.RawMessage, creating bool) error {
	set, isNull, err := present(raw, "projectManagedIdentities", !creating)
	if err != nil {
		return err
	}
	if !set {
		if creating {
			p.managedIdentitiesSet, p.managedIdentities = true, []tmplmodels.ManagedIdentity{}
			p.metadata["projectManagedIdentities"] = []any{}
		}
		return nil
	}
	p.managedIdentitiesSet = true
	if isNull {
		p.metadata["projectManagedIdentities"] = nil
		return nil
	}
	list, err := decodeMembers(raw, "projectManagedIdentities", "name", func(m *rawMember) *string { return m.Name })
	if err != nil {
		return err
	}
	p.managedIdentities = []tmplmodels.ManagedIdentity{}
	wire := []templateManagedIdentity{}
	seen := map[string]bool{}
	for i, m := range list {
		name, err := requiredText(*m.Name, "projectManagedIdentities", i, "name")
		if err != nil {
			return err
		}
		seen[name] = true
		p.managedIdentities = append(p.managedIdentities, tmplmodels.ManagedIdentity{Name: name, Roles: m.Roles})
		wire = append(wire, templateManagedIdentity{Name: name, Roles: m.Roles})
	}
	switch {
	case sizeExceeded(wire):
		return roleIssue("custom", "Size limit exceeded", "projectManagedIdentities")
	case len(seen) != len(wire):
		return roleIssue("custom", "Identity names must be unique", "projectManagedIdentities")
	}
	p.metadata["projectManagedIdentities"] = wire
	return nil
}

// assertUserRoles is validateUserRoles: each user role is predefined or one of the body's roles.
func (p *parsedTemplate) assertUserRoles() error {
	var templateSlugs []string
	for _, r := range p.roles {
		templateSlugs = append(templateSlugs, r.Role.Slug)
	}
	for _, u := range p.members.Users {
		for _, slug := range u.Roles {
			if !pmservice.IsBuiltInRoleSlug(slug) && !slices.Contains(templateSlugs, slug) {
				return roleIssue("custom", fmt.Sprintf("User %q references invalid role slug %q. Role must be a predefined role or defined in the template roles.", u.Username, slug))
			}
		}
	}
	return nil
}
