package api

import (
	"encoding/json"
	"testing"
)

// A union request body is an alias of its ...JSONBody type (templates/request-bodies.tmpl), so a typed
// ...WithResponse call sends the branch the caller set rather than {}.
func TestUnionRequestBodyMarshalsItsBranch(t *testing.T) {
	var body CreateHoneyTokenJSONRequestBody
	if err := body.FromCreateHoneyTokenJSONBody0(CreateHoneyTokenJSONBody0{
		Type:           "aws",
		Name:           "decoy",
		ProjectId:      "project-1",
		Environment:    "dev",
		SecretPath:     "/",
		SecretsMapping: map[string]string{"accessKeyId": "AWS_ACCESS_KEY_ID"},
	}); err != nil {
		t.Fatalf("setting the union branch: %v", err)
	}

	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatalf("marshalling the request body: %v", err)
	}

	var sent map[string]any
	if err := json.Unmarshal(raw, &sent); err != nil {
		t.Fatalf("reading the marshalled body: %v", err)
	}
	if sent["type"] != "aws" || sent["name"] != "decoy" {
		t.Fatalf("the request body lost the branch's fields: %s", raw)
	}
}
