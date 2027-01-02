package service

import (
	"slices"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/permission/project"
)

var grantActions = []string{project.IdentityActionAssignAdditionalPrivileges.Name(), project.IdentityActionGrantPrivileges.Name()}

func assertGrant(actor, target *casl.Ability, newSystem bool, identityID string, rules []casl.Rule, message string) error {
	subject := project.SubIdentity
	if !newSystem {
		missing := casl.ValidatePermissionBoundary(actor, target)
		if len(missing) != 0 {
			return boundaryError(casl.BoundsMessage(message, false, grantActions[0], subject), missing)
		}
		return nil
	}

	detailed, actionConditions := false, false
	for _, rule := range actor.Rules() {
		if rule.Inverted || !slices.Contains(rule.Subject, subject) || !slices.ContainsFunc(grantActions, func(action string) bool { return slices.Contains(rule.Action, action) }) {
			continue
		}
		_, hasSubject := rule.Conditions["assignableSubject"]
		_, hasAction := rule.Conditions["assignableAction"]
		detailed = detailed || hasSubject || hasAction
		actionConditions = actionConditions || hasAction
	}

	fields := func() map[string]any { return map[string]any{"identityId": identityID} }
	allowed := func(fields map[string]any) bool {
		if fields != nil {
			for _, action := range grantActions {
				for _, rule := range actor.RulesFor(action, subject) {
					inverted := rule.Inverted
					rule.Inverted = false
					single, err := casl.NewAbility([]casl.Rule{rule})
					if err == nil && single.Can(action, subject, fields) {
						if inverted && len(rule.Conditions) > 0 {
							return false
						}
						break
					}
				}
			}
		}
		return slices.ContainsFunc(grantActions, func(action string) bool { return actor.Can(action, subject, fields) })
	}
	deny := func(message string) error {
		return boundaryError(message, []casl.MissingPermission{{Action: grantActions[0], Subject: subject}})
	}
	check := fields()
	if detailed {
		check = nil
	}
	if !allowed(check) {
		return deny(casl.BoundsMessage(message, true, grantActions[0], subject))
	}
	for _, rule := range rules {
		for _, assignedSubject := range rule.Subject {
			check := fields()
			check["assignableSubject"] = assignedSubject
			if !actionConditions && !allowed(check) {
				return deny("You do not have permission to grant privileges on \"" + assignedSubject + "\" subject")
			}
			for _, assignedAction := range rule.Action {
				check["assignableAction"] = assignedSubject + ":" + assignedAction
				if !allowed(check) {
					return deny("You do not have permission to grant \"" + assignedAction + "\" action on \"" + assignedSubject + "\" subject")
				}
			}
		}
	}
	return nil
}

func boundaryError(message string, missing []casl.MissingPermission) error {
	return errutil.Forbidden("%s", message).WithName(casl.PermissionBoundaryErrorName).WithDetails(map[string]any{"missingPermissions": missing})
}
