// Package models holds IaC management's entities: stacks, their runs and run jobs, variables, state versions,
// the project's executor settings and repository connection, and the engine documents (state, plan) read from runs.
// Spec: backend/src/domains/iac/iac-management/ee/models.
//
// A stack's methods assume the caller holds the stack's advisory lock (see the service's lock helpers), which is
// what makes "check the holder, then write" atomic.
package models

import (
	"fmt"

	"github.com/infisical/api/internal/platform/errutil"
)

// ruleViolation is a request the caller can fix by asking for something else (TS RuleViolationError, 400).
func ruleViolation(format string, args ...any) *errutil.Error {
	return errutil.BadRequest("%s", fmt.Sprintf(format, args...))
}

// stateConflict is a valid request the current state blocks (TS StateConflictError, 409).
func stateConflict(format string, args ...any) *errutil.Error {
	return errutil.Conflict("%s", fmt.Sprintf(format, args...))
}

// jsLength is a string's length as JavaScript counts it (UTF-16 code units), which is how the TS spec bounds text.
func jsLength(s string) int {
	n := 0
	for _, r := range s {
		if r >= 0x10000 {
			n += 2
		} else {
			n++
		}
	}
	return n
}
