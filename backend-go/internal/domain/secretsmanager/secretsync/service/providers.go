package service

import (
	"encoding/json"
	"fmt"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/provider"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/registry"
)

// lookupProvider finds a destination's configuration rules in either registry: the config-only
// registry, or the provider registry of destinations that can run syncs.
func lookupProvider(d models.Destination) (registry.Provider, bool) {
	if p, ok := registry.Lookup(d); ok {
		return p, true
	}
	def, ok := provider.Get(provider.Slug(d))
	if !ok || def.Deferred() {
		return registry.Provider{}, false
	}
	return fromDefinition(d, def), true
}

func fromDefinition(d models.Destination, def *provider.Definition) registry.Provider {
	p := registry.Provider{
		Destination: d,
		ParseConfig: func(config map[string]any) (map[string]any, error) {
			raw, err := json.Marshal(config)
			if err != nil {
				return nil, fmt.Errorf("secretsync: encoding destination config: %w", err)
			}
			parsed, err := def.ParseConfig(raw)
			if err != nil {
				return nil, err
			}
			return decodeObject(parsed)
		},
	}
	if def.ParseSyncOptions != nil {
		p.ParseOptions = func(options map[string]any) (map[string]any, error) {
			raw, err := json.Marshal(options)
			if err != nil {
				return nil, fmt.Errorf("secretsync: encoding sync options: %w", err)
			}
			if err := def.ParseSyncOptions(raw); err != nil {
				return nil, err
			}
			return options, nil
		}
	}
	if def.DuplicateKey != nil {
		p.DuplicateKey = func(config map[string]any) map[string]any {
			raw, err := json.Marshal(config)
			if err != nil {
				return config
			}
			key, err := decodeObject(marshalKey(def.DuplicateKey(raw)))
			if err != nil {
				return def.DuplicateKey(raw)
			}
			return key
		}
	}
	return p
}

// decodeObject normalizes JSON numbers and nested values the same way a request body decodes.
func decodeObject(raw json.RawMessage) (map[string]any, error) {
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, fmt.Errorf("secretsync: decoding destination config: %w", err)
	}
	return out, nil
}

func marshalKey(v any) json.RawMessage {
	raw, _ := json.Marshal(v)
	return raw
}
