package casl

import (
	"fmt"

	"github.com/infisical/api/internal/platform/errutil"
)

// Error names clients and the audit log match on.
const (
	PermissionDeniedErrorName   = "PermissionDenied"
	PermissionBoundaryErrorName = "PermissionBoundaryError"
)

// Denial is a refused permission check. It travels as the cause of the 403 error so the
// permission-denied audit log can read it with errors.As.
type Denial struct {
	Action       string
	Subject      string
	Fields       map[string]any
	MatchedRules []Rule
}

func (d *Denial) Error() string {
	return fmt.Sprintf("permission denied: %s on %s", d.Action, d.Subject)
}

// matchedRule is how a rule appears in the details of a 403 response.
type matchedRule struct {
	Action     any            `json:"action"`
	Inverted   bool           `json:"inverted"`
	Subject    any            `json:"subject,omitempty"`
	Conditions map[string]any `json:"conditions,omitempty"`
}

// Assert returns nil when the check is allowed, and otherwise the 403 error the API answers with: its
// details list the rules that apply to the action and subject, and its cause is a *Denial.
func (a *Ability) Assert(action, subject string, fields map[string]any) error {
	if a.Can(action, subject, fields) {
		return nil
	}
	rules := a.RulesFor(action, subject)
	details := make([]matchedRule, len(rules))
	for i, rule := range rules {
		details[i] = matchedRule{
			Action:     stringOrList(rule.Action, rule.ActionIsList),
			Inverted:   rule.Inverted,
			Conditions: rule.Conditions,
		}
		if len(rule.Subject) > 0 {
			details[i].Subject = stringOrList(rule.Subject, rule.SubjectIsList)
		}
	}
	return errutil.Forbidden("You are not allowed to %s on %s", action, subject).
		WithName(PermissionDeniedErrorName).
		WithDetails(details).
		WithErr(&Denial{Action: action, Subject: subject, Fields: fields, MatchedRules: rules})
}

// ActorPermission is the requesting actor's permission. It knows which privilege system the actor's
// organization uses, which decides how a change to someone else's roles or privileges is bounded:
//   - new system: the actor needs the permission for the change itself (any of the actions);
//   - old system: the actor must hold everything each role of the target holds.
type ActorPermission struct {
	*Ability
	usesNewPrivilegeSystem bool
}

func NewActorPermission(ability *Ability, usesNewPrivilegeSystem bool) *ActorPermission {
	return &ActorPermission{Ability: ability, usesNewPrivilegeSystem: usesNewPrivilegeSystem}
}

func (p *ActorPermission) UsesNewPrivilegeSystem() bool { return p.usesNewPrivilegeSystem }

// RolePermission is what one role of the actor being changed grants. RoleSlug, when set, is matched
// against an `assignableRole` condition on the acting rule.
type RolePermission struct {
	Permission *Ability
	RoleSlug   string
}

// BoundsCheck is a change to another actor's roles or privileges.
type BoundsCheck struct {
	// Actions that each allow the change; the first is the one reported when none is held.
	Actions []string
	Subject string
	Fields  map[string]any
	// Message says what was refused; the reason is appended to it.
	Message string
}

var noPermission = MustAbility(nil)

// BoundsViolations returns what the actor lacks to make the change against the given roles. No roles
// counts as a target that holds nothing, which under the new system still needs the change permission.
func (p *ActorPermission) BoundsViolations(check BoundsCheck, targets []RolePermission) []MissingPermission {
	if len(targets) == 0 {
		targets = []RolePermission{{Permission: noPermission}}
	}
	for _, target := range targets {
		var missing []MissingPermission
		if p.usesNewPrivilegeSystem {
			missing = p.missingChangePermission(check, target.RoleSlug)
		} else {
			missing = ValidatePermissionBoundary(p.Ability, target.Permission)
		}
		if len(missing) > 0 {
			return missing
		}
	}
	return nil
}

func (p *ActorPermission) missingChangePermission(check BoundsCheck, roleSlug string) []MissingPermission {
	fields := check.Fields
	if roleSlug != "" {
		fields = copyMap(check.Fields)
		fields["assignableRole"] = roleSlug
	}
	for _, action := range check.Actions {
		if p.Can(action, check.Subject, fields) {
			return nil
		}
	}
	return []MissingPermission{{Action: check.Actions[0], Subject: check.Subject}}
}

// AssertOutranks checks a change to or removal of an actor holding the given roles.
func (p *ActorPermission) AssertOutranks(check BoundsCheck, held []RolePermission) error {
	missing := p.BoundsViolations(check, held)
	if len(missing) == 0 {
		return nil
	}
	return p.boundaryError(check, missing)
}

// AssertCanGrant checks each role being given, one at a time. Giving none checks nothing.
func (p *ActorPermission) AssertCanGrant(check BoundsCheck, roles []RolePermission) error {
	for _, role := range roles {
		if err := p.AssertOutranks(check, []RolePermission{role}); err != nil {
			return err
		}
	}
	return nil
}

func (p *ActorPermission) boundaryError(check BoundsCheck, missing []MissingPermission) error {
	return errutil.Forbidden("%s", BoundsMessage(check.Message, p.usesNewPrivilegeSystem, check.Actions[0], check.Subject)).
		WithName(PermissionBoundaryErrorName).
		WithDetails(map[string]any{"missingPermissions": missing})
}

// BoundsMessage is the text of a refused privilege change.
func BoundsMessage(message string, usesNewPrivilegeSystem bool, action, subject string) string {
	if usesNewPrivilegeSystem {
		return fmt.Sprintf("%s. Permission denied: %s on %s. Check that the actor's role grants this permission and that all permission conditions are met.", message, action, subject)
	}
	return message + ". Actor privilege level is not high enough to perform this action"
}
