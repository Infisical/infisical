// Package registry is where each destination provider declares how its configuration is
// validated. Provider packages register themselves from init, and the composition root imports
// them, so adding a destination touches only its own package and the import list.
package registry

import (
	"context"
	"encoding/json"
	"fmt"
	"sync"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/models"
)

// Provider describes one destination. ParseConfig and ParseOptions receive the decoded JSON
// object from the request and return the value to store, or an *errutil.Error (422) naming the
// offending field the way the TS Zod schema does.
type Provider struct {
	Destination models.Destination
	ParseConfig func(config map[string]any) (map[string]any, error)
	// ParseOptions validates the destination-specific sync options; nil when there are none.
	ParseOptions func(options map[string]any) (map[string]any, error)
	// CheckRequest validates a request's config against its sync options; an update runs it only
	// when the request carries both.
	CheckRequest func(config, options map[string]any) error
	// DuplicateSkipFields are config fields that do not change where secrets land.
	DuplicateSkipFields []string
	// PreserveFolderStructureProblem returns why this config cannot keep folder structure, or "".
	// Nil means the destination never can.
	PreserveFolderStructureProblem func(config map[string]any) string
	// IsDuplicate decides whether two syncs whose configs match (apart from DuplicateSkipFields)
	// write to the same place. Nil means they always do.
	IsDuplicate func(ctx context.Context, existing, candidate Candidate) (bool, error)
	// DuplicateKey returns the normalized fields that identify where a config writes. When set, two
	// configs are the same destination exactly when their keys are equal.
	DuplicateKey func(config map[string]any) map[string]any
}

// Candidate is one side of a duplicate-destination comparison.
type Candidate struct {
	ConnectionID      *uuid.UUID
	DestinationConfig map[string]any
}

var (
	mu        sync.RWMutex
	providers = map[models.Destination]Provider{}
)

// Register adds a provider; registering a destination twice is a programming error.
func Register(p Provider) {
	mu.Lock()
	defer mu.Unlock()
	if _, ok := providers[p.Destination]; ok {
		panic(fmt.Sprintf("secretsync/registry: %s registered twice", p.Destination))
	}
	if p.ParseConfig == nil {
		panic(fmt.Sprintf("secretsync/registry: %s has no ParseConfig", p.Destination))
	}
	providers[p.Destination] = p
}

// Lookup returns the provider for a destination.
func Lookup(d models.Destination) (Provider, bool) {
	mu.RLock()
	defer mu.RUnlock()
	p, ok := providers[d]
	return p, ok
}

// ParseRaw adapts a destination's registered ParseConfig to the raw-JSON form a runnable
// provider.Definition takes, so a destination keeps one config parser.
func ParseRaw(d models.Destination) func(json.RawMessage) (json.RawMessage, error) {
	return func(raw json.RawMessage) (json.RawMessage, error) {
		p, ok := Lookup(d)
		if !ok {
			return nil, fmt.Errorf("secretsync/registry: %s has no config parser", d)
		}
		config := map[string]any{}
		if len(raw) > 0 {
			if err := json.Unmarshal(raw, &config); err != nil {
				return nil, err
			}
		}
		parsed, err := p.ParseConfig(config)
		if err != nil {
			return nil, err
		}
		return json.Marshal(parsed)
	}
}
