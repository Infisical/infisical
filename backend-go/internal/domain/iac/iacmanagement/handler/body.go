package handler

import (
	"encoding/json"
	"strings"
	"unicode/utf16"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/iac/iacmanagement/models"
	"github.com/infisical/api/internal/domain/iac/iacmanagement/service"
	"github.com/infisical/api/internal/platform/errutil"
)

// stackBody is StackBody in iac-router.ts. The nullable fields are raw so that null (clear) and absent (keep) differ.
type stackBody struct {
	Name             *string         `json:"name,omitempty"`
	Description      *string         `json:"description,omitempty"`
	Engine           *string         `json:"engine,omitempty" enum:"opentofu,terraform,custom"`
	EngineVersion    *string         `json:"engineVersion,omitempty"`
	CustomImage      json.RawMessage `json:"customImage,omitempty" swaggertype:"string"`
	CustomCommand    json.RawMessage `json:"customCommand,omitempty" swaggertype:"string"`
	WorkingDirectory *string         `json:"workingDirectory,omitempty"`
	AutoApply        *bool           `json:"autoApply,omitempty"`
	Branch           json.RawMessage `json:"branch,omitempty" swaggertype:"string"`
	TriggerPaths     *[]string       `json:"triggerPaths,omitempty"`
}

var engines = []string{string(models.EngineOpenTofu), string(models.EngineTerraform), string(models.EngineCustom)}

func jsLen(s string) int { return len(utf16.Encode([]rune(s))) }

// fieldCheck collects Zod issues in the schema's key order, as Zod reports them.
type fieldCheck struct{ issues []errutil.Issue }

func (c *fieldCheck) text(value *string, field string, minimum, maximum int) *string {
	if value == nil {
		return nil
	}
	trimmed := strings.TrimSpace(*value)
	if jsLen(trimmed) < minimum {
		c.issues = append(c.issues, errutil.TooSmall(errutil.SizeString, minimum, "", field))
	}
	if jsLen(trimmed) > maximum {
		c.issues = append(c.issues, errutil.TooBig(errutil.SizeString, maximum, "", field))
	}
	return &trimmed
}

func (c *fieldCheck) nullableText(raw json.RawMessage, field string, maximum int) **string {
	if len(raw) == 0 {
		return nil
	}
	var value *string
	if err := json.Unmarshal(raw, &value); err != nil {
		c.issues = append(c.issues, errutil.InvalidType("string", receivedType(raw), field))
		return nil
	}
	value = c.text(value, field, 0, maximum)
	return &value
}

func (c *fieldCheck) err() error {
	if len(c.issues) == 0 {
		return nil
	}
	return errutil.Issues(c.issues...)
}

func receivedType(raw json.RawMessage) string {
	switch strings.TrimSpace(string(raw))[0] {
	case '"':
		return "string"
	case '{':
		return "object"
	case '[':
		return "array"
	case 't', 'f':
		return "boolean"
	case 'n':
		return "null"
	default:
		return "number"
	}
}

// attributes validates the body and splits it as toStackAttributes does: execution settings and source are nil when
// the body sets none of their fields.
func (b *stackBody) attributes(nameRequired bool) (service.StackAttributes, error) {
	var c fieldCheck
	attrs := service.StackAttributes{Description: c.text(b.Description, "description", 0, 512)}
	settings := models.SettingsChange{}
	hasSettings := false
	if b.Engine != nil {
		if !containsString(engines, *b.Engine) {
			c.issues = append(c.issues, errutil.InvalidEnum(engines, *b.Engine, "engine"))
		}
		engine := models.Engine(*b.Engine)
		settings.Engine, hasSettings = &engine, true
	}
	if v := c.text(b.EngineVersion, "engineVersion", 0, 32); v != nil {
		settings.EngineVersion, hasSettings = v, true
	}
	if v := c.nullableText(b.CustomImage, "customImage", 512); v != nil {
		settings.CustomImage, hasSettings = v, true
	}
	if v := c.nullableText(b.CustomCommand, "customCommand", 2048); v != nil {
		settings.CustomCommand, hasSettings = v, true
	}
	if v := c.text(b.WorkingDirectory, "workingDirectory", 0, 1024); v != nil {
		settings.WorkingDir, hasSettings = v, true
	}
	if b.AutoApply != nil {
		settings.AutoApply, hasSettings = b.AutoApply, true
	}
	source := models.SourceChange{Branch: c.nullableText(b.Branch, "branch", 255)}
	if b.TriggerPaths != nil {
		paths := make([]string, len(*b.TriggerPaths))
		for i, path := range *b.TriggerPaths {
			field := []any{"triggerPaths", i}
			trimmed := strings.TrimSpace(path)
			if jsLen(trimmed) < 1 {
				c.issues = append(c.issues, errutil.TooSmall(errutil.SizeString, 1, "", field...))
			}
			if jsLen(trimmed) > 1024 {
				c.issues = append(c.issues, errutil.TooBig(errutil.SizeString, 1024, "", field...))
			}
			paths[i] = trimmed
		}
		if len(paths) > 50 {
			c.issues = append(c.issues, errutil.TooBig(errutil.SizeArray, 50, "", "triggerPaths"))
		}
		source.TriggerPaths = &paths
	}
	if b.Name == nil && nameRequired {
		c.issues = append(c.issues, errutil.Required("string", "name"))
	}
	attrs.Name = c.text(b.Name, "name", 1, 64)
	if err := c.err(); err != nil {
		return service.StackAttributes{}, err
	}
	if hasSettings {
		attrs.Settings = &settings
	}
	if source.Branch != nil || source.TriggerPaths != nil {
		attrs.Source = &source
	}
	return attrs, nil
}

func containsString(values []string, value string) bool {
	for _, v := range values {
		if v == value {
			return true
		}
	}
	return false
}

// settingsBody is the PATCH settings body: set one executor and null the other to switch.
type settingsBody struct {
	GatewayID     json.RawMessage `json:"gatewayId,omitempty" swaggertype:"string"`
	GatewayPoolID json.RawMessage `json:"gatewayPoolId,omitempty" swaggertype:"string"`
}

func (b *settingsBody) executor() (models.Executor, error) {
	var c fieldCheck
	gatewayID := c.nullableUUID(b.GatewayID, "gatewayId")
	poolID := c.nullableUUID(b.GatewayPoolID, "gatewayPoolId")
	if err := c.err(); err != nil {
		return models.Executor{}, err
	}
	var executor models.Executor
	if gatewayID != nil {
		executor.GatewayID = *gatewayID
	}
	if poolID != nil {
		executor.GatewayPoolID = *poolID
	}
	// Zod runs refinements only on a body that passed the schema, and stops at the first that fails.
	if executor.GatewayID != nil && executor.GatewayPoolID != nil {
		return models.Executor{}, errutil.Invalid("Choose either a gateway or a gateway pool, not both")
	}
	if gatewayID == nil && poolID == nil {
		return models.Executor{}, errutil.Invalid("Send gatewayId or gatewayPoolId")
	}
	return executor, nil
}

func (c *fieldCheck) nullableUUID(raw json.RawMessage, field string) **string {
	if len(raw) == 0 {
		return nil
	}
	var value *string
	if err := json.Unmarshal(raw, &value); err != nil {
		c.issues = append(c.issues, errutil.InvalidType("string", receivedType(raw), field))
		return nil
	}
	if value != nil {
		if _, err := uuid.Parse(*value); err != nil || len(*value) != 36 {
			c.issues = append(c.issues, errutil.InvalidString("uuid", field))
			return nil
		}
	}
	return &value
}
