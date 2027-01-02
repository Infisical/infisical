package service

import (
	"slices"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/provider"
)

// SourceSecret is one secret a sync reads: its value decrypted and its references expanded.
type SourceSecret struct {
	Key                   string
	Path                  string
	Value                 string
	ID                    string
	Comment               string
	SkipMultilineEncoding *bool
}

// Payload is the set of secrets one sync run sends to its destination.
type Payload struct {
	secrets        []SourceSecret
	environment    string
	keySchema      string
	allowConflicts bool
}

func NewPayload(secrets []SourceSecret, environment, keySchema string) *Payload {
	return &Payload{secrets: secrets, environment: environment, keySchema: keySchema}
}

// Secrets returns the secrets keyed by their name in Infisical, as an import compares them.
func (p *Payload) Secrets() []SourceSecret { return p.secrets }

// TolerateConflicts returns the payload with duplicate destination names allowed, the first secret
// winning, so a sync that drifted into a duplicate-name state can still have its secrets removed.
func (p *Payload) TolerateConflicts() *Payload {
	tolerant := *p
	tolerant.allowConflicts = true
	return &tolerant
}

// Flatten keys the secrets by their name at the destination. Two secrets landing on one name is
// refused unless the payload tolerates conflicts.
func (p *Payload) Flatten(disableKeySchema bool) (provider.SecretMap, error) {
	schema := p.keySchema
	if disableKeySchema {
		schema = ""
	}
	var order []string
	groups := map[string][]SourceSecret{}
	for _, secret := range p.secrets {
		key := models.KeyWithSchema(secret.Key, p.environment, schema)
		if _, seen := groups[key]; !seen {
			order = append(order, key)
		}
		groups[key] = append(groups[key], secret)
	}

	var conflicts []Conflict
	out := make(provider.SecretMap, len(groups))
	for _, key := range order {
		group := groups[key]
		if len(group) > 1 {
			paths := make([]string, len(group))
			for i, secret := range group {
				paths[i] = secret.Path
			}
			slices.Sort(paths)
			conflicts = append(conflicts, Conflict{Key: key, Paths: paths})
		}
		first := group[0]
		out[key] = provider.SecretEntry{Value: first.Value, ID: first.ID, Comment: first.Comment, SkipMultilineEncoding: first.SkipMultilineEncoding}
	}
	if len(conflicts) > 0 && !p.allowConflicts {
		return nil, &provider.Error{
			Message: "This destination stores secrets in a single flat list, so each name can be used only once. These names are used in more than one folder: " +
				describeConflicts(conflicts) + ". Rename or move one secret in each pair, or point the sync at a narrower secret path.",
			Permanent: true,
		}
	}
	return out, nil
}
