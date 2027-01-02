// Package models holds the KMS Core domain types and their invariants: the root
// key, internal and external KMS keys, org and project data keys, and the root
// key rotation state. Spec: backend/src/domains/platform/kms-core.
//
// The wire formats here are frozen, because TypeScript pods read and write the
// same rows during a rolling deploy: AES-GCM blobs are iv(12)||ct||tag(16);
// internal key blobs end in "v01", or [u32BE version]"v02" once the key was
// rotated; data-key blobs always end in "v01"; root-key blobs have no trailer.
package models

import "github.com/infisical/api/internal/platform/errutil"

// The TS domain errors and the HTTP answer each one maps to
// (backend/src/server/lib/domain-errors.ts).

func ruleViolation(format string, args ...any) *errutil.Error {
	return errutil.BadRequest(format, args...)
}

func entityNotFound(format string, args ...any) *errutil.Error {
	return errutil.NotFound(format, args...)
}

func stateConflict(format string, args ...any) *errutil.Error {
	return errutil.Conflict(format, args...)
}

func externalSystem(format string, args ...any) *errutil.Error {
	return errutil.InternalServer(format, args...)
}
