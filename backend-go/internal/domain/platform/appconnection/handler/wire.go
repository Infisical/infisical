package handler

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/platform/errutil"
)

// connectionJSON is a connection as the API returns it. Credentials hold only the fields the
// provider marks as safe to show.
type connectionJSON struct {
	ID                           uuid.UUID       `json:"id"`
	Name                         string          `json:"name"`
	Description                  *string         `json:"description"`
	Version                      int             `json:"version"`
	OrgID                        uuid.UUID       `json:"orgId"`
	CreatedAt                    time.Time       `json:"createdAt"`
	UpdatedAt                    time.Time       `json:"updatedAt"`
	IsPlatformManagedCredentials *bool           `json:"isPlatformManagedCredentials"`
	GatewayID                    *uuid.UUID      `json:"gatewayId"`
	ProjectID                    *string         `json:"projectId"`
	IsAutoRotationEnabled        bool            `json:"isAutoRotationEnabled"`
	GatewayPoolID                *uuid.UUID      `json:"gatewayPoolId"`
	Rotation                     *rotationJSON   `json:"rotation,omitempty"`
	CredentialsHash              string          `json:"credentialsHash,omitempty"`
	Project                      *projectJSON    `json:"project,omitempty"`
	App                          models.Provider `json:"app"`
	Method                       string          `json:"method"`
	Credentials                  map[string]any  `json:"credentials"`
}

type rotationJSON struct {
	LastRotationMessage *string               `json:"lastRotationMessage"`
	RotationInterval    int                   `json:"rotationInterval"`
	NextRotationAt      *time.Time            `json:"nextRotationAt"`
	RotationStatus      models.RotationStatus `json:"rotationStatus"`
	RotateAtUTC         rotateAtJSON          `json:"rotateAtUtc"`
}

type rotateAtJSON struct {
	Hours   int `json:"hours"`
	Minutes int `json:"minutes"`
}

type projectJSON struct {
	Name string `json:"name"`
	ID   string `json:"id"`
	Type string `json:"type"`
	Slug string `json:"slug"`
}

func toConnectionJSON(c *models.Revealed) connectionJSON {
	out := connectionJSON{
		ID: c.ID, Name: c.Name, Description: c.Description, Version: c.Version, OrgID: c.OrgID,
		CreatedAt: c.CreatedAt, UpdatedAt: c.UpdatedAt, IsPlatformManagedCredentials: c.IsPlatformManagedCredentials,
		GatewayID: c.GatewayID, IsAutoRotationEnabled: c.IsAutoRotationEnabled, GatewayPoolID: c.GatewayPoolID,
		CredentialsHash: c.CredentialsHash, App: c.App, Method: c.Method, Credentials: map[string]any{},
	}
	if c.ProjectID != "" {
		out.ProjectID = &c.ProjectID
	}
	if definition, ok := registry.Get(c.App); ok {
		out.Credentials = definition.Sanitize(c.Method, c.Credentials)
		if federated, ok := c.Credentials["federatedCredential"]; ok {
			out.Credentials["federatedCredential"] = federated
		}
	}
	if r := c.Rotation; r != nil {
		out.Rotation = &rotationJSON{
			LastRotationMessage: r.LastRotationMessage, RotationInterval: r.RotationInterval, NextRotationAt: r.NextRotationAt,
			RotationStatus: r.RotationStatus, RotateAtUTC: rotateAtJSON{Hours: r.RotateAtUTCHours, Minutes: r.RotateAtUTCMinutes},
		}
	}
	if p := c.Project; p != nil {
		out.Project = &projectJSON{Name: p.Name, ID: p.ID, Type: p.Type, Slug: p.Slug}
	}
	return out
}

func toConnectionsJSON(connections []*models.Revealed) ([]connectionJSON, []string) {
	out, ids := make([]connectionJSON, len(connections)), make([]string, len(connections))
	for i, c := range connections {
		out[i], ids[i] = toConnectionJSON(c), c.ID.String()
	}
	return out, ids
}

// availableJSON is a connection the actor may connect with: enough to pick one, no credentials.
type availableJSON struct {
	App           models.Provider `json:"app"`
	Name          string          `json:"name"`
	ID            uuid.UUID       `json:"id"`
	ProjectID     *string         `json:"projectId"`
	OrgID         uuid.UUID       `json:"orgId"`
	GatewayID     *uuid.UUID      `json:"gatewayId"`
	GatewayPoolID *uuid.UUID      `json:"gatewayPoolId"`
}

type connectionRes struct {
	AppConnection connectionJSON `json:"appConnection"`
}

type connectionsRes struct {
	AppConnections []connectionJSON `json:"appConnections"`
}

type availableRes struct {
	AppConnections []availableJSON `json:"appConnections"`
}

// writeBody is the body of a create or update request. Fields are raw because the rules differ by
// provider and method, and because an update tells a field set to null from one left out.
type writeBody struct {
	Name                         json.RawMessage `json:"name"`
	Method                       json.RawMessage `json:"method"`
	Credentials                  json.RawMessage `json:"credentials"`
	Description                  json.RawMessage `json:"description"`
	IsPlatformManagedCredentials json.RawMessage `json:"isPlatformManagedCredentials"`
	GatewayID                    json.RawMessage `json:"gatewayId"`
	GatewayPoolID                json.RawMessage `json:"gatewayPoolId"`
	ProjectID                    json.RawMessage `json:"projectId"`
	IsAutoRotationEnabled        json.RawMessage `json:"isAutoRotationEnabled"`
	Rotation                     json.RawMessage `json:"rotation"`
	Configuration                json.RawMessage `json:"configuration"`
}

func absent(raw json.RawMessage) bool { return len(bytes.TrimSpace(raw)) == 0 }
func isNull(raw json.RawMessage) bool { return string(bytes.TrimSpace(raw)) == "null" }

// issues collects Zod-shaped validation issues in the order the TS schema reports them.
type issues []errutil.Issue

func (i *issues) add(code, message string, path ...any) {
	*i = append(*i, errutil.Issue{Code: code, Message: message, Path: path})
}

func (i issues) err() error {
	if len(i) == 0 {
		return nil
	}
	return &errutil.ValidationError{Issues: i}
}

var slugPattern = regexp.MustCompile(`^[a-z0-9]+(?:-[a-z0-9]+)*$`)

// parsed is a write request after validation.
type parsed struct {
	name                  *string
	method                string
	credentials           models.Credentials
	setDescription        bool
	description           *string
	isPlatformManaged     *bool
	route                 models.RequestedRoute
	projectID             string
	isAutoRotationEnabled *bool
	rotation              *models.RotationScheduleChange
	setConfiguration      bool
	configuration         map[string]any
}

func (i *issues) str(raw json.RawMessage, field string) (string, bool) {
	var value string
	if err := json.Unmarshal(raw, &value); err != nil {
		i.add("invalid_type", "Expected string", field)
		return "", false
	}
	return value, true
}

func (i *issues) name(raw json.RawMessage, required bool) *string {
	if absent(raw) {
		if required {
			i.add("invalid_type", "Required", "name")
		}
		return nil
	}
	name, ok := i.str(raw, "name")
	if !ok {
		return nil
	}
	name = strings.TrimSpace(name)
	switch {
	case name == "":
		i.add("too_small", "name field must be at least 1 lowercase character", "name")
	case utf8.RuneCountInString(name) > 64:
		i.add("too_big", "name field must be at most 64 lowercase characters", "name")
	case !slugPattern.MatchString(name):
		i.add("custom", "name field can only contain lowercase letters, numbers, and hyphens", "name")
	}
	return &name
}

func (i *issues) optionalID(raw json.RawMessage, field string, supported bool, appName string) models.OptionalID {
	if absent(raw) {
		return models.OptionalID{}
	}
	if isNull(raw) {
		return models.OptionalID{Set: true}
	}
	if !supported {
		i.add("invalid_type", "Not supported for "+appName+" Connections", field)
		return models.OptionalID{}
	}
	text, ok := i.str(raw, field)
	if !ok {
		return models.OptionalID{}
	}
	id, err := uuid.Parse(text)
	if err != nil {
		i.add("invalid_string", "Invalid uuid", field)
		return models.OptionalID{}
	}
	return models.OptionalID{Set: true, ID: &id}
}

func (i *issues) flag(raw json.RawMessage, field string, supported, nullable bool, appName string) *bool {
	if absent(raw) || (nullable && supported && isNull(raw)) {
		return nil
	}
	var value bool
	if err := json.Unmarshal(raw, &value); err != nil || isNull(raw) {
		if supported {
			i.add("invalid_type", "Expected boolean", field)
		} else {
			i.add("invalid_literal", "Not supported for "+appName+" Connections", field)
		}
		return nil
	}
	if value && !supported {
		i.add("invalid_literal", "Not supported for "+appName+" Connections", field)
		return nil
	}
	return &value
}

type rotationBody struct {
	RotationInterval json.RawMessage `json:"rotationInterval"`
	RotateAtUTC      json.RawMessage `json:"rotateAtUtc"`
}

func (i *issues) rotationInteger(raw json.RawMessage, optional bool, lo, hi int, path ...any) *int {
	if absent(raw) {
		if !optional {
			i.add("invalid_type", "Required", path...)
		}
		return nil
	}
	var parsed any
	if err := json.Unmarshal(raw, &parsed); err != nil {
		i.add("invalid_type", "Expected number", path...)
		return nil
	}
	number, ok := parsed.(float64)
	if !ok {
		i.add("invalid_type", "Expected number, received "+zodJSONType(parsed), path...)
		return nil
	}
	if number != math.Trunc(number) {
		i.add("invalid_type", "Expected integer, received float", path...)
	}
	if number < float64(lo) {
		i.add("too_small", fmt.Sprintf("Number must be greater than or equal to %d", lo), path...)
	}
	if number > float64(hi) {
		i.add("too_big", fmt.Sprintf("Number must be less than or equal to %d", hi), path...)
	}
	if number != math.Trunc(number) || number < float64(lo) || number > float64(hi) {
		return nil
	}
	n := int(number)
	return &n
}

func zodJSONType(value any) string {
	switch value.(type) {
	case nil:
		return "null"
	case bool:
		return "boolean"
	case float64:
		return "number"
	case string:
		return "string"
	case []any:
		return "array"
	default:
		return "object"
	}
}

func (i *issues) rotationObject(raw json.RawMessage, out any, path ...any) bool {
	if bytes.HasPrefix(bytes.TrimSpace(raw), []byte("{")) && json.Unmarshal(raw, out) == nil {
		return true
	}
	var value any
	if err := json.Unmarshal(raw, &value); err != nil {
		i.add("invalid_type", "Expected object", path...)
	} else {
		i.add("invalid_type", "Expected object, received "+zodJSONType(value), path...)
	}
	return false
}

// rotation reads a rotation schedule. An update may send only the parts it changes.
func (i *issues) rotation(raw json.RawMessage, supported, partial bool, appName string) *models.RotationScheduleChange {
	if absent(raw) || (!supported && isNull(raw)) {
		return nil
	}
	if !supported {
		i.add("invalid_type", "Not supported for "+appName+" Connections", "rotation")
		return nil
	}
	var body rotationBody
	if !i.rotationObject(raw, &body, "rotation") {
		return nil
	}
	in := &models.RotationScheduleChange{
		Interval: i.rotationInteger(body.RotationInterval, partial, 1, 365, "rotation", "rotationInterval"),
	}
	if absent(body.RotateAtUTC) {
		if !partial {
			i.add("invalid_type", "Required", "rotation", "rotateAtUtc")
		}
		return in
	}
	var at struct{ Hours, Minutes json.RawMessage }
	if i.rotationObject(body.RotateAtUTC, &at, "rotation", "rotateAtUtc") {
		hour := i.rotationInteger(at.Hours, false, 0, 23, "rotation", "rotateAtUtc", "hours")
		minute := i.rotationInteger(at.Minutes, false, 0, 59, "rotation", "rotateAtUtc", "minutes")
		if hour != nil && minute != nil {
			in.At = &models.RotateAtUTC{Hours: *hour, Minutes: *minute}
		}
	}
	return in
}

// shared validates the fields create and update have in common.
func (i *issues) shared(body *writeBody, d *registry.Definition, update bool, p *parsed) {
	appName := d.App.Name()
	if !absent(body.Description) {
		p.setDescription = true
		if !isNull(body.Description) {
			if description, ok := i.str(body.Description, "description"); ok {
				description = strings.TrimSpace(description)
				if utf8.RuneCountInString(description) > 256 {
					i.add("too_big", "Description cannot exceed 256 characters", "description")
				}
				p.description = &description
			}
		}
	}
	p.isPlatformManaged = i.flag(body.IsPlatformManagedCredentials, "isPlatformManagedCredentials", d.SupportsPlatformManagedCredentials, false, appName)
	p.route.Gateway = i.optionalID(body.GatewayID, "gatewayId", d.SupportsGateways, appName)
	p.route.GatewayPool = i.optionalID(body.GatewayPoolID, "gatewayPoolId", d.SupportsGateways, appName)
	p.isAutoRotationEnabled = i.flag(body.IsAutoRotationEnabled, "isAutoRotationEnabled", d.SupportsCredentialRotation, true, appName)
	p.rotation = i.rotation(body.Rotation, d.SupportsCredentialRotation, update, appName)
	if !absent(body.Configuration) {
		if err := json.Unmarshal(body.Configuration, &p.configuration); err != nil || isNull(body.Configuration) {
			i.add("invalid_type", "Expected object", "configuration")
		} else {
			p.setConfiguration = true
		}
	}
}

func (i *issues) refine(p *parsed, create bool) {
	if len(*i) > 0 {
		return
	}
	if create && p.isAutoRotationEnabled != nil && *p.isAutoRotationEnabled && p.rotation == nil {
		i.add("custom", "Rotation details is required when auto rotation is enabled", "rotation")
	}
	if p.route.Gateway.ID != nil && p.route.GatewayPool.ID != nil {
		i.add("custom", "Cannot specify both a gateway and a gateway pool", "gatewayPoolId")
	}
}

func parseCreate(body *writeBody, d *registry.Definition) (*parsed, error) {
	var found issues
	p := &parsed{}
	methods := d.MethodNames()
	method := ""
	if absent(body.Method) {
		found.add("invalid_union_discriminator", "Invalid discriminator value. Expected "+quotedUnion(methods), "method")
	} else if err := json.Unmarshal(body.Method, &method); err != nil || !contains(methods, method) {
		found.add("invalid_union_discriminator", "Invalid discriminator value. Expected "+quotedUnion(methods), "method")
	}
	if len(found) > 0 {
		return nil, found.err()
	}
	p.method = method
	p.name = found.name(body.Name, true)
	credentials, credentialIssues := d.ParseCredentials(method, body.Credentials, "credentials")
	found = append(found, credentialIssues...)
	p.credentials = credentials
	found.shared(body, d, false, p)
	if !absent(body.ProjectID) {
		if projectID, ok := found.str(body.ProjectID, "projectId"); ok {
			p.projectID = projectID
		}
	}
	found.refine(p, true)
	if len(found) == 0 && p.isAutoRotationEnabled != nil && *p.isAutoRotationEnabled && d.RotatingMethod != "" && method != d.RotatingMethod {
		found.add("custom", "Credential rotation is only supported for the "+d.RotatingMethod+" method", "isAutoRotationEnabled")
	}
	return p, found.err()
}

func parseUpdate(body *writeBody, d *registry.Definition) (*parsed, error) {
	var found issues
	p := &parsed{}
	p.name = found.name(body.Name, false)
	if !absent(body.Credentials) {
		credentials, credentialIssues := d.ParseUpdateCredentials(body.Credentials, "credentials")
		found = append(found, credentialIssues...)
		p.credentials = credentials
	}
	found.shared(body, d, true, p)
	found.refine(p, false)
	return p, found.err()
}

func contains(values []string, value string) bool {
	for _, v := range values {
		if v == value {
			return true
		}
	}
	return false
}

func quotedUnion(values []string) string {
	quoted := make([]string, len(values))
	for i, v := range values {
		quoted[i] = "'" + v + "'"
	}
	return strings.Join(quoted, " | ")
}
