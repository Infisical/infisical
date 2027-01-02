package service

import (
	"encoding/json"
	"fmt"

	"github.com/infisical/api/internal/domain/secretsmanager/secretvalidationrule/models"
)

// The config is stored as JSON encrypted with the project key, in the shape the TS backend writes.
type constraintsJSON struct {
	MinLength                *int    `json:"minLength,omitempty"`
	MaxLength                *int    `json:"maxLength,omitempty"`
	RegexPattern             *string `json:"regexPattern,omitempty"`
	RequiredPrefix           *string `json:"requiredPrefix,omitempty"`
	RequiredSuffix           *string `json:"requiredSuffix,omitempty"`
	UniqueAcrossLastVersions *int    `json:"uniqueAcrossLastVersions,omitempty"`
	UniqueWithinScope        *bool   `json:"uniqueWithinScope,omitempty"`
}

type configJSON struct {
	KeyConstraints      *constraintsJSON  `json:"keyConstraints,omitempty"`
	ValueConstraints    *constraintsJSON  `json:"valueConstraints,omitempty"`
	Providers           []models.Provider `json:"providers,omitempty"`
	PasswordConstraints *constraintsJSON  `json:"passwordConstraints,omitempty"`
}

func toJSON(c *models.Constraints, withReuse bool) *constraintsJSON {
	if c == nil {
		return nil
	}
	out := &constraintsJSON{MinLength: c.MinLength, MaxLength: c.MaxLength, RegexPattern: c.RegexPattern,
		RequiredPrefix: c.RequiredPrefix, RequiredSuffix: c.RequiredSuffix}
	if withReuse {
		out.UniqueAcrossLastVersions, out.UniqueWithinScope = c.UniqueAcrossLastVersions, c.UniqueWithinScope
	}
	return out
}

func fromJSON(c *constraintsJSON, withReuse bool) *models.Constraints {
	if c == nil {
		return nil
	}
	out := &models.Constraints{MinLength: c.MinLength, MaxLength: c.MaxLength, RegexPattern: c.RegexPattern,
		RequiredPrefix: c.RequiredPrefix, RequiredSuffix: c.RequiredSuffix}
	if withReuse {
		out.UniqueAcrossLastVersions, out.UniqueWithinScope = c.UniqueAcrossLastVersions, c.UniqueWithinScope
	}
	return out
}

// shapeFor keeps only the fields the rule type has, as the TS config schema does when it parses.
func shapeFor(t models.Type, c models.Config) models.Config {
	if t == models.TypeStaticSecrets {
		return models.Config{KeyConstraints: fromJSON(toJSON(c.KeyConstraints, false), false), ValueConstraints: c.ValueConstraints}
	}
	password := c.PasswordConstraints
	if password != nil {
		password = fromJSON(toJSON(password, false), false)
	} else {
		password = &models.Constraints{}
	}
	return models.Config{Providers: c.Providers, PasswordConstraints: password}
}

func encodeConfig(t models.Type, c models.Config) ([]byte, error) {
	c = shapeFor(t, c)
	return json.Marshal(configJSON{KeyConstraints: toJSON(c.KeyConstraints, false), ValueConstraints: toJSON(c.ValueConstraints, true),
		Providers: c.Providers, PasswordConstraints: toJSON(c.PasswordConstraints, false)})
}

func decodeConfig(t models.Type, raw []byte) (models.Config, error) {
	var stored configJSON
	if err := json.Unmarshal(raw, &stored); err != nil {
		return models.Config{}, fmt.Errorf("decode secret validation rule config: %w", err)
	}
	return shapeFor(t, models.Config{KeyConstraints: fromJSON(stored.KeyConstraints, false),
		ValueConstraints: fromJSON(stored.ValueConstraints, true), Providers: stored.Providers,
		PasswordConstraints: fromJSON(stored.PasswordConstraints, false)}), nil
}
