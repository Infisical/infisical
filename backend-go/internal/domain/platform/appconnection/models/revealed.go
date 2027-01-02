package models

import "time"

// Revealed is a connection with its credentials decrypted. Only the service builds one, after the
// caller's permission was checked or for a worker that did its own checks.
type Revealed struct {
	Record
	Credentials Credentials
	// Configuration is nil when the connection stores none.
	Configuration map[string]any
	// CredentialsHash identifies the stored credentials without revealing them.
	CredentialsHash string
	// Rotation and Project are filled by the list only.
	Rotation *RevealedRotation
	Project  *ProjectSummary
	// ProjectType is filled when a connection is handed out to be used (Connect).
	ProjectType ProjectType
}

// RevealedRotation is a rotation schedule with the message of its last attempt decrypted.
type RevealedRotation struct {
	RotationInterval    int
	RotateAtUTCHours    int
	RotateAtUTCMinutes  int
	RotationStatus      RotationStatus
	NextRotationAt      *time.Time
	LastRotationMessage *string
}

// Summary is a connection without anything encrypted, for callers that only need to know it exists
// and where it lives.
type Summary struct {
	Record
}

// Summarize drops the ciphertext from a connection.
func Summarize(c *AppConnection) Summary {
	rec := c.Record()
	rec.EncryptedCredentials, rec.EncryptedConfiguration = nil, nil
	return Summary{Record: rec}
}
