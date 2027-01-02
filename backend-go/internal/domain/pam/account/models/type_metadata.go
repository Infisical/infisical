package models

import (
	_ "embed"
	"encoding/json"
)

// type_metadata.json is the output of the TS buildPamAccountTypeMetadata (pam-account-schemas.ts) for the
// session-handler types plus aws-iam: the form metadata the frontend renders account forms from.
//
//go:embed type_metadata.json
var typeMetadataJSON []byte

var typeMetadata = mustParseTypeMetadata()

func mustParseTypeMetadata() []json.RawMessage {
	var doc struct {
		AccountTypes []json.RawMessage `json:"accountTypes"`
	}
	if err := json.Unmarshal(typeMetadataJSON, &doc); err != nil || len(doc.AccountTypes) == 0 {
		panic("pam account type metadata is not valid JSON")
	}
	return doc.AccountTypes
}

// TypeMetadata returns the form metadata of every account type, in the TS order.
func TypeMetadata() []json.RawMessage { return typeMetadata }
