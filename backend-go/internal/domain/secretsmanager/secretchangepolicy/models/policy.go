// Package models holds the secret change policy: the legacy secret approval policy shape read from a
// secret-change policy of the shared approvals domain and its per-environment secret paths.
package models

import (
	"encoding/json"
	"path"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/permission/picomatch"
)

type ApproverType string

const (
	ApproverUser  ApproverType = "user"
	ApproverGroup ApproverType = "group"
)

type Approver struct {
	Type     ApproverType
	ID       string
	Username *string
}

type Environment struct {
	ID   uuid.UUID
	Name string
	Slug string
}

// GovernedEnvironment is one environment a policy governs and the secret path pattern it governs there.
type GovernedEnvironment struct {
	Environment
	SecretPath string
}

type PolicyRecord struct {
	ID                         uuid.UUID
	Name                       string
	ProjectID                  string
	OrganizationID             uuid.UUID
	EnforcementLevel           string
	BypassForMachineIdentities *bool
	Constraints                json.RawMessage
	CreatedAt                  time.Time
	UpdatedAt                  time.Time
	Environments               []GovernedEnvironment
	RequiredApprovals          *int
	Approvers                  []Approver
	Bypassers                  []Approver
	UserApproverIDs            []string
}

// Policy always governs at least one live environment; the store drops policies whose environments were all deleted.
type Policy struct{ rec PolicyRecord }

func Restore(rec PolicyRecord) *Policy {
	if len(rec.Environments) == 0 {
		panic("secret change policy without an environment")
	}
	return &Policy{rec: rec}
}

func (p *Policy) Record() PolicyRecord     { return p.rec }
func (p *Policy) ID() uuid.UUID            { return p.rec.ID }
func (p *Policy) ProjectID() string        { return p.rec.ProjectID }
func (p *Policy) CreatedAt() time.Time     { return p.rec.CreatedAt }
func (p *Policy) Environment() Environment { return p.rec.Environments[0].Environment }

// SecretPath is the pattern stored for the first environment, which is what the legacy single-path policy shows.
func (p *Policy) SecretPath() string { return p.rec.Environments[0].SecretPath }

func (p *Policy) Environments() []Environment {
	out := make([]Environment, len(p.rec.Environments))
	for i, env := range p.rec.Environments {
		out[i] = env.Environment
	}
	return out
}

func (p *Policy) Approvals() int {
	if p.rec.RequiredApprovals == nil {
		return 1
	}
	return *p.rec.RequiredApprovals
}

func (p *Policy) BypassForMachineIdentities() bool {
	return p.rec.BypassForMachineIdentities != nil && *p.rec.BypassForMachineIdentities
}

type storedConstraints struct {
	Constraints map[string]json.RawMessage `json:"constraints"`
}

// constraint reads one boolean from the stored envelope; a missing or malformed key falls back alone.
func (p *Policy) constraint(key string, fallback bool) bool {
	var stored storedConstraints
	if json.Unmarshal(p.rec.Constraints, &stored) != nil {
		return fallback
	}
	var value bool
	if raw, ok := stored.Constraints[key]; !ok || json.Unmarshal(raw, &value) != nil {
		return fallback
	}
	return value
}

func (p *Policy) AllowedSelfApprovals() bool   { return p.constraint("allowedSelfApprovals", true) }
func (p *Policy) EnforceOnSecretImports() bool { return p.constraint("enforceOnSecretImports", false) }

var startsWithFolderName = regexp.MustCompile(`^[\w-]`)

// CanonicalizePattern removes repeated and trailing slashes from a path pattern and adds a leading slash
// only when it starts with a folder name, since a glob can start with a glob character.
func CanonicalizePattern(pattern string) string {
	normalized := path.Clean(pattern)
	if startsWithFolderName.MatchString(normalized) {
		return "/" + normalized
	}
	return normalized
}

func score(secretPath string) int {
	switch {
	case secretPath == "":
		return 0
	case picomatch.ContainsGlobPatterns(secretPath):
		return 1
	default:
		return 2
	}
}

// ResolveForPath picks the policy governing a folder: exact path before glob before environment-wide, older
// first. A policy matching only once its pattern is canonicalized ranks below every policy matching as stored.
func ResolveForPath(policies []*Policy, secretPath string) *Policy {
	canonical := casl.CanonicalizeSecretPath(secretPath)
	type candidate struct {
		policy          *Policy
		matchesAsStored bool
	}
	var candidates []candidate
	for _, policy := range policies {
		stored := policy.SecretPath()
		asStored := stored == "" || picomatch.IsMatch(canonical, stored)
		if asStored || picomatch.IsMatch(canonical, CanonicalizePattern(stored)) {
			candidates = append(candidates, candidate{policy, asStored})
		}
	}
	if len(candidates) == 0 {
		return nil
	}
	slices.SortStableFunc(candidates, func(a, b candidate) int {
		if a.matchesAsStored != b.matchesAsStored {
			if a.matchesAsStored {
				return -1
			}
			return 1
		}
		if d := score(b.policy.SecretPath()) - score(a.policy.SecretPath()); d != 0 {
			return d
		}
		if c := a.policy.CreatedAt().Compare(b.policy.CreatedAt()); c != 0 {
			return c
		}
		return strings.Compare(a.policy.ID().String(), b.policy.ID().String())
	})
	return candidates[0].policy
}
