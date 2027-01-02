package providers

import (
	"context"
	"testing"
)

func TestGcpIamValidateInputs(t *testing.T) {
	provider := GcpIam{ProjectOrgID: func(context.Context, string) (string, error) {
		return "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d", nil
	}}
	ctx := context.Background()
	out, err := provider.ValidateInputs(ctx, Inputs{"serviceAccountEmail": "app-1a2b3c4d-5e6f@proj.iam.gserviceaccount.com"}, ValidateMeta{ProjectID: "p"})
	if err != nil {
		t.Fatal(err)
	}
	if scopes := out["tokenScopes"].([]any); len(scopes) != 2 {
		t.Fatalf("default scopes not applied: %v", scopes)
	}

	_, err = provider.ValidateInputs(ctx, Inputs{"serviceAccountEmail": "app@proj.iam.gserviceaccount.com"}, ValidateMeta{ProjectID: "p"})
	if err == nil || errText(err) != `GCP service account ID must have a suffix of "1a2b3c4d-5e6f"` {
		t.Fatalf("got %v", err)
	}
	if _, err := provider.ValidateInputs(ctx, Inputs{"serviceAccountEmail": "not-an-email"}, ValidateMeta{ProjectID: "p"}); err == nil {
		t.Fatal("invalid email accepted")
	}
	if _, err := provider.ValidateInputs(ctx, Inputs{"serviceAccountEmail": "a-1a2b3c4d-5e6f@x.com", "tokenScopes": []any{}}, ValidateMeta{ProjectID: "p"}); err == nil {
		t.Fatal("empty scopes accepted")
	}
}
