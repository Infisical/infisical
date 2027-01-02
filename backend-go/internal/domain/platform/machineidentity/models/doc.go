// Package models holds the machine identity entities and their rules: the
// identity, the access token policy every auth method configures, the access
// token row and the claims its JWT carries, revocation markers, and the
// Universal Auth and Token Auth configurations.
//
// Verification and issuance are split: an auth method only verifies a login and
// hands the shared login pipeline an AccessTokenPolicy; the pipeline issues the
// token. A max TTL of 0 means "no limit" everywhere.
package models
