package models

import "github.com/infisical/api/internal/platform/errutil"

// StaleSaveError refuses a save whose row moved past the version the request
// read: writing it would undo the other change.
func StaleSaveError(subject string) *errutil.Error {
	return errutil.Conflict("%s was changed by another request while this one was in progress. Try again.", subject)
}

// GoneSaveError refuses a save whose row another request deleted after this one
// read it, the same 404 a later read gives.
func GoneSaveError(subject string) *errutil.Error {
	return errutil.NotFound("%s was deleted by another request while this one was in progress.", subject)
}
