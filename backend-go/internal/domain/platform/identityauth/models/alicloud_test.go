package models_test

import (
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	mi "github.com/infisical/api/internal/domain/platform/machineidentity/models"
)

func TestAliCloudCallerRefusal(t *testing.T) {
	const role, user = "acs:ram::1234567890123456:role/app", "acs:ram::1234567890123456:user/dev"
	cases := []struct {
		name    string
		allowed string
		arn     string
		reason  string
	}{
		{"the only allowed ARN", role, role, ""},
		{"an ARN later in the list, after a space", user + ", " + role, role, ""},
		{"an ARN off the list", role, user, "arn_not_allowed"},
		{"a prefix of an allowed ARN", role, "acs:ram::1234567890123456:role/ap", "arn_not_allowed"},
		{"an empty list allows anyone", "", user, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			policy, err := mi.NewAccessTokenPolicy(mi.AccessTokenPolicyRecord{})
			if err != nil {
				t.Fatalf("NewAccessTokenPolicy: %v", err)
			}
			config := models.NewAliCloudAuth(uuid.NewString(), policy, tc.allowed, time.Now())
			refusal := config.CallerRefusal(models.AliCloudCaller{ARN: tc.arn})
			if tc.reason == "" {
				if refusal != nil {
					t.Fatalf("refused: %+v", refusal)
				}
				return
			}
			if refusal == nil || refusal.ReasonCode != tc.reason || refusal.Message != "Access denied: Alibaba Cloud account ARN not allowed." {
				t.Fatalf("refusal = %+v", refusal)
			}
		})
	}
}
