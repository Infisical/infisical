package models

import (
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/picomatch"
)

type Type string

const (
	TypeStaticSecrets   Type = "static-secrets"
	TypeDynamicSecrets  Type = "dynamic-secrets"
	TypeSecretRotations Type = "secret-rotations"
)

var Types = []Type{TypeStaticSecrets, TypeDynamicSecrets, TypeSecretRotations}

func (t Type) Name() string {
	switch t {
	case TypeStaticSecrets:
		return "Static Secrets"
	case TypeDynamicSecrets:
		return "Dynamic Secrets"
	case TypeSecretRotations:
		return "Secret Rotations"
	}
	return string(t)
}

// OperationName is the type as it appears in operation ids: "static-secrets" -> "StaticSecrets".
func (t Type) OperationName() string {
	var b strings.Builder
	for _, word := range strings.Split(string(t), "-") {
		if word != "" {
			b.WriteString(strings.ToUpper(word[:1]) + word[1:])
		}
	}
	return b.String()
}

func (t Type) generatesCredentials() bool { return t != TypeStaticSecrets }

// Provider is a credential generator a dynamic secret or rotation rule can cover.
type Provider string

var (
	DynamicSecretProviders  = []Provider{"sql-database", "milvus"}
	SecretRotationProviders = []Provider{"postgres-credentials", "mysql-credentials", "mssql-credentials",
		"oracledb-credentials", "unix-linux-local-account", "ldap-password"}
)

func (t Type) Providers() []Provider {
	switch t {
	case TypeDynamicSecrets:
		return DynamicSecretProviders
	case TypeSecretRotations:
		return SecretRotationProviders
	}
	return nil
}

// Config is what a rule enforces. Static-secret rules use the key and value constraints; the others
// use the providers and password constraints.
type Config struct {
	KeyConstraints      *Constraints
	ValueConstraints    *Constraints
	Providers           []Provider
	PasswordConstraints *Constraints
}

func (c Config) byTarget(t Type) map[Target]*Constraints {
	if t.generatesCredentials() {
		return map[Target]*Constraints{TargetPassword: c.PasswordConstraints}
	}
	return map[Target]*Constraints{TargetKey: c.KeyConstraints, TargetValue: c.ValueConstraints}
}

func (c Config) setFields(t Type) []string {
	var out []string
	for _, target := range []Target{TargetKey, TargetValue, TargetPassword} {
		out = append(out, c.byTarget(t)[target].setFields(target)...)
	}
	return out
}

// PreventsReuseAcrossSecrets reports whether the rule asks for a value no other secret already holds.
func (c Config) PreventsReuseAcrossSecrets() bool {
	return c.ValueConstraints != nil && c.ValueConstraints.UniqueWithinScope != nil && *c.ValueConstraints.UniqueWithinScope
}

// Validate checks the config is whole for its type and can be enforced.
func (c Config) Validate(t Type) error {
	constrains := false
	for _, constraints := range c.byTarget(t) {
		if constraints != nil && constraints.constrainsAnything() {
			constrains = true
		}
	}
	if !constrains {
		return errutil.BadRequest("A secret validation rule must set at least one constraint")
	}
	if !t.generatesCredentials() {
		return nil
	}
	password := Constraints{}
	if c.PasswordConstraints != nil {
		password = *c.PasswordConstraints
	}
	for range dryRunIterations {
		if _, err := GeneratePassword(password); err != nil {
			return err
		}
	}
	return nil
}

func (c Config) Covers(p Provider) bool {
	for _, own := range c.Providers {
		if own == p {
			return true
		}
	}
	return false
}

func (c Config) sharesProvider(t Type, other Config) bool {
	if !t.generatesCredentials() {
		return true
	}
	for _, p := range c.Providers {
		if other.Covers(p) {
			return true
		}
	}
	return false
}

type Environment struct {
	ID   uuid.UUID
	Name string
	Slug string
}

type RuleRecord struct {
	ID              uuid.UUID
	Name            string
	Description     *string
	ProjectID       string
	Environment     *Environment
	SecretPath      string
	Type            Type
	EncryptedInputs []byte
	IsActive        bool
	CreatedAt       time.Time
	UpdatedAt       time.Time
}

// Rule is a stored rule; its config stays encrypted with the project key until the service opens it.
type Rule struct{ rec RuleRecord }

func RestoreRule(rec RuleRecord) *Rule { return &Rule{rec: rec} }

func (r *Rule) Record() RuleRecord { return r.rec }
func (r *Rule) ID() uuid.UUID      { return r.rec.ID }
func (r *Rule) ProjectID() string  { return r.rec.ProjectID }
func (r *Rule) Name() string       { return r.rec.Name }
func (r *Rule) Type() Type         { return r.rec.Type }

func (r *Rule) EnvID() *uuid.UUID {
	if r.rec.Environment == nil {
		return nil
	}
	return &r.rec.Environment.ID
}

// AssertType refuses a rule addressed through another type's routes.
func (r *Rule) AssertType(t Type) error {
	if r.rec.Type != t {
		return errutil.BadRequest("Secret validation rule with ID '%s' is a %s rule, not a %s rule", r.rec.ID, r.rec.Type.Name(), t.Name())
	}
	return nil
}

// Covers reports whether the rule applies to a secret in the environment at the path. A rule with no
// environment applies to all of them.
func (r *Rule) Covers(envID uuid.UUID, secretPath string) bool {
	env := r.EnvID()
	return (env == nil || *env == envID) && PathCovers(r.rec.SecretPath, secretPath)
}

// PathCovers reports whether a rule scoped to rulePath reaches a secret at secretPath.
func PathCovers(rulePath, secretPath string) bool {
	return picomatch.IsMatch(secretPath, rulePath)
}

// Scope is where a rule being saved applies.
type Scope struct {
	EnvID      *uuid.UUID
	SecretPath string
}

// OpenRule is a stored rule with its config decrypted.
type OpenRule struct {
	Rule   *Rule
	Config Config
}

// AssertNoOverlap refuses a rule that constrains a field another rule of its type already constrains
// over the same secrets; both bounds would apply and one would silently win.
func AssertNoOverlap(t Type, scope Scope, config Config, existing []OpenRule, excludeID *uuid.UUID) error {
	incoming := config.setFields(t)
	for _, other := range existing {
		if excludeID != nil && other.Rule.ID() == *excludeID || other.Rule.Type() != t {
			continue
		}
		if !envsOverlap(scope.EnvID, other.Rule.EnvID()) || !pathsOverlap(scope.SecretPath, other.Rule.rec.SecretPath) {
			continue
		}
		if !config.sharesProvider(t, other.Config) {
			continue
		}
		if conflicts := containsAny(incoming, other.Config.setFields(t)); len(conflicts) > 0 {
			return errutil.BadRequest("Rule \"%s\" already constrains %s over the same secrets. Change the environment, the secret path, or the constraints so the two rules do not overlap.",
				other.Rule.Name(), strings.Join(conflicts, ", "))
		}
	}
	return nil
}

func envsOverlap(a, b *uuid.UUID) bool { return a == nil || b == nil || *a == *b }

func pathsOverlap(a, b string) bool {
	if picomatch.IsMatch(a, b) || picomatch.IsMatch(b, a) {
		return true
	}
	if !picomatch.IsGlob(a) || !picomatch.IsGlob(b) {
		return false
	}
	return picomatch.IsMatch(globBase(a), b) || picomatch.IsMatch(globBase(b), a)
}

// globBase ports picomatch.scan(pattern).base: the leading path segments that hold no glob.
func globBase(pattern string) string {
	segments := strings.Split(pattern, "/")
	var base []string
	for i, segment := range segments {
		if picomatch.ContainsGlobPatterns(segment) || i == len(segments)-1 {
			break
		}
		base = append(base, segment)
	}
	if joined := strings.Join(base, "/"); joined != "" {
		return joined
	}
	return "/"
}

// SecretToValidate is a secret about to be written, with what the service found out about its value.
type SecretToValidate struct {
	Key            string
	Value          *string
	PreviousValues []string
	DuplicateOf    *DuplicateSecret
}

type Failure struct {
	SecretKey string
	RuleName  string
	Violation Violation
}

// EvaluateStatic returns every way secret breaks a static-secret rule.
func (c Config) EvaluateStatic(secret SecretToValidate) []Violation {
	var out []Violation
	if c.KeyConstraints != nil {
		out = append(out, c.KeyConstraints.Evaluate(TargetKey, secret.Key)...)
	}
	v := c.ValueConstraints
	if v == nil || secret.Value == nil {
		return out
	}
	out = append(out, v.Evaluate(TargetValue, *secret.Value)...)
	if v.UniqueAcrossLastVersions != nil {
		previous := secret.PreviousValues
		if len(previous) > *v.UniqueAcrossLastVersions {
			previous = previous[:*v.UniqueAcrossLastVersions]
		}
		for _, p := range previous {
			if p == *secret.Value {
				out = append(out, Violation{Kind: KindReuseVersions, Message: fmt.Sprintf("value cannot reuse any of the last %d values", *v.UniqueAcrossLastVersions)})
				break
			}
		}
	}
	if c.PreventsReuseAcrossSecrets() && secret.DuplicateOf != nil {
		out = append(out, Violation{Kind: KindReuseInScope, Message: "value is already used by another secret in this project", DuplicateOf: secret.DuplicateOf})
	}
	return out
}

// DescribeFailures renders the 400 message a rejected write returns. canDescribe says whether the
// writer may learn where a duplicate value lives.
func DescribeFailures(failures []Failure, canDescribe func(environment, secretPath string) bool) string {
	described := make([]string, 0, len(failures))
	for _, f := range failures {
		message := f.Violation.Message
		if d := f.Violation.DuplicateOf; d != nil && canDescribe != nil && canDescribe(d.Environment, d.SecretPath) {
			message = fmt.Sprintf("value is already used by secret \"%s\" in environment \"%s\" at path \"%s\"", d.Key, d.Environment, d.SecretPath)
		}
		described = append(described, fmt.Sprintf("Secret \"%s\": %s (rule: \"%s\", constraint: %s)", f.SecretKey, message, f.RuleName, f.Violation.Kind.Label()))
	}
	return "Secret validation failed:\n" + strings.Join(described, "\n\n")
}
