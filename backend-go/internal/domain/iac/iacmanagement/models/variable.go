package models

import (
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
)

// VariableCategory says how a run receives a variable.
type VariableCategory string

const (
	VariableCategoryTerraform   VariableCategory = "terraform"
	VariableCategoryEnvironment VariableCategory = "env"
)

// VariableMaxValueBytes bounds one variable's value, and the value budget of a scope is counted in the same unit.
const VariableMaxValueBytes = 256 * 1024

const (
	maxVariableKeyLength         = 255
	maxVariableDescriptionLength = 512
)

var (
	terraformKeyPattern   = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_-]*$`)
	environmentKeyPattern = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)
)

// VariableAttributes are the parts of a variable a user chooses, other than its value.
type VariableAttributes struct {
	Key         string
	Category    VariableCategory
	IsSensitive bool
	IsHcl       bool
	Description string
}

// VariableRecord is a variable as stored.
type VariableRecord struct {
	ID        string
	ProjectID string
	// Nil for a project variable, which every stack of the project inherits unless it sets its own.
	StackID        *string
	EncryptedValue []byte
	UpdatedAt      time.Time
	VariableAttributes
}

// Variable is a Terraform input variable or an environment variable given to a stack's runs.
type Variable struct {
	rec VariableRecord
}

// NewVariable validates attributes and returns a variable that has not been stored yet.
func NewVariable(projectID string, stackID *string, attributes VariableAttributes, encryptedValue []byte, now time.Time) (*Variable, error) {
	valid, err := validateVariable(attributes)
	if err != nil {
		return nil, err
	}
	return &Variable{rec: VariableRecord{
		ID: uuid.NewString(), ProjectID: projectID, StackID: stackID, EncryptedValue: encryptedValue,
		UpdatedAt: now, VariableAttributes: valid,
	}}, nil
}

// RestoreVariable rebuilds a variable from stored data. Only stores call it.
func RestoreVariable(rec VariableRecord) *Variable { return &Variable{rec: rec} }

// Record returns the variable as stores and handlers read it.
func (v *Variable) Record() VariableRecord { return v.rec }

func (v *Variable) ID() string                 { return v.rec.ID }
func (v *Variable) ProjectID() string          { return v.rec.ProjectID }
func (v *Variable) StackID() *string           { return v.rec.StackID }
func (v *Variable) Key() string                { return v.rec.Key }
func (v *Variable) Category() VariableCategory { return v.rec.Category }
func (v *Variable) IsSensitive() bool          { return v.rec.IsSensitive }
func (v *Variable) IsHcl() bool                { return v.rec.IsHcl }
func (v *Variable) EncryptedValue() []byte     { return v.rec.EncryptedValue }

// Overrides reports whether v, a stack's variable, replaces other, the project's variable of the same category and
// key.
func (v *Variable) Overrides(other *Variable) bool {
	return v.rec.Category == other.rec.Category && v.rec.Key == other.rec.Key
}

// EffectiveVariables is what a run of the stack receives: the project's variables, each replaced by the stack's own
// variable of the same category and key.
func EffectiveVariables(variables []*Variable) []*Variable {
	var own, out []*Variable
	for _, v := range variables {
		if v.rec.StackID != nil {
			own = append(own, v)
		}
	}
	for _, v := range variables {
		if v.rec.StackID != nil {
			continue
		}
		if !slices.ContainsFunc(own, func(stackVariable *Variable) bool { return stackVariable.Overrides(v) }) {
			out = append(out, v)
		}
	}
	return append(out, own...)
}

// VariableChange names what to change; nil fields keep their value.
type VariableChange struct {
	Key            *string
	Category       *VariableCategory
	IsSensitive    *bool
	IsHcl          *bool
	Description    *string
	EncryptedValue []byte
}

// Update applies change.
func (v *Variable) Update(change VariableChange, now time.Time) error {
	// Clearing the flag would let anyone who can edit variables read a value they were never shown.
	if v.rec.IsSensitive && change.IsSensitive != nil && !*change.IsSensitive && change.EncryptedValue == nil {
		return ruleViolation("A sensitive variable can only be made non-sensitive together with a new value")
	}
	next := v.rec.VariableAttributes
	if change.Key != nil {
		next.Key = *change.Key
	}
	if change.Category != nil {
		next.Category = *change.Category
	}
	if change.IsSensitive != nil {
		next.IsSensitive = *change.IsSensitive
	}
	if change.IsHcl != nil {
		next.IsHcl = *change.IsHcl
	}
	if change.Description != nil {
		next.Description = *change.Description
	}
	valid, err := validateVariable(next)
	if err != nil {
		return err
	}
	v.rec.VariableAttributes = valid
	if change.EncryptedValue != nil {
		v.rec.EncryptedValue = change.EncryptedValue
	}
	v.rec.UpdatedAt = now
	return nil
}

func validateVariable(a VariableAttributes) (VariableAttributes, error) {
	a.Key = strings.TrimSpace(a.Key)
	if a.Key == "" || jsLength(a.Key) > maxVariableKeyLength {
		return VariableAttributes{}, ruleViolation("Variable key must be between 1 and %d characters", maxVariableKeyLength)
	}
	if a.Category == VariableCategoryTerraform {
		if !terraformKeyPattern.MatchString(a.Key) {
			return VariableAttributes{}, ruleViolation("'%s' is not a valid Terraform variable name. Use letters, digits, underscores and hyphens, starting with a letter or underscore.", a.Key)
		}
	} else if !environmentKeyPattern.MatchString(a.Key) {
		return VariableAttributes{}, ruleViolation("'%s' is not a valid environment variable name. Use letters, digits and underscores, starting with a letter or underscore.", a.Key)
	}
	if a.IsHcl && a.Category != VariableCategoryTerraform {
		return VariableAttributes{}, ruleViolation("Only Terraform variables can hold an HCL value")
	}
	a.Description = strings.TrimSpace(a.Description)
	if jsLength(a.Description) > maxVariableDescriptionLength {
		return VariableAttributes{}, ruleViolation("Variable description cannot be longer than %d characters", maxVariableDescriptionLength)
	}
	return a, nil
}
