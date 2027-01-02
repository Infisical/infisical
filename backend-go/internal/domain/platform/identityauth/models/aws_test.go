package models

import (
	"testing"
	"time"

	"github.com/google/uuid"

	mi "github.com/infisical/api/internal/domain/platform/machineidentity/models"
)

func awsAuth(t *testing.T, accounts, arns string) *AWSAuth {
	t.Helper()
	policy, err := mi.NewAccessTokenPolicy(mi.AccessTokenPolicyRecord{TTL: 60, MaxTTL: 120})
	if err != nil {
		t.Fatalf("NewAccessTokenPolicy: %v", err)
	}
	auth, err := NewAWSAuth(uuid.NewString(), policy, AWSSettings{AllowedAccountIDs: accounts, AllowedPrincipalARNs: arns}, time.Now())
	if err != nil {
		t.Fatalf("NewAWSAuth: %v", err)
	}
	return auth
}

func TestNewAWSAuth_RequiresATrustBinding(t *testing.T) {
	policy, _ := mi.NewAccessTokenPolicy(mi.AccessTokenPolicyRecord{})
	for _, s := range []AWSSettings{{}, {AllowedAccountIDs: "  ", AllowedPrincipalARNs: " "}} {
		if _, err := NewAWSAuth(uuid.NewString(), policy, s, time.Now()); err == nil {
			t.Fatalf("NewAWSAuth(%+v) accepted an empty binding", s)
		}
	}
}

func TestAWSAuth_CallerRefusal(t *testing.T) {
	session := "arn:aws:sts::123456789012:assumed-role/app/i-0abc"
	cases := []struct {
		name     string
		accounts string
		arns     string
		caller   AWSCaller
		reason   string
	}{
		{"account allowed", "111111111111, 123456789012", "", AWSCaller{AccountID: "123456789012", ARN: session}, ""},
		{"account not allowed", "111111111111", "", AWSCaller{AccountID: "123456789012", ARN: session}, "account_id_not_allowed"},
		{"role ARN matches its sessions", "", "arn:aws:iam::123456789012:role/app", AWSCaller{AccountID: "123456789012", ARN: session}, ""},
		{"assumed-role ARN matches without the session", "", "arn:aws:sts::123456789012:assumed-role/app", AWSCaller{ARN: session}, ""},
		{"account wildcard", "", "arn:aws:iam::123456789012:*", AWSCaller{ARN: session}, ""},
		{"role wildcard", "", "arn:aws:iam::123456789012:role/a*", AWSCaller{ARN: session}, ""},
		{"user with a path matches by name", "", "arn:aws:iam::123456789012:user/alice", AWSCaller{ARN: "arn:aws:iam::123456789012:user/team/alice"}, ""},
		{"another role", "", "arn:aws:iam::123456789012:role/other", AWSCaller{ARN: session}, "principal_arn_not_allowed"},
		{"the pattern is literal apart from the wildcard", "", "arn:aws:iam::123456789012:role/a.p", AWSCaller{ARN: session}, "principal_arn_not_allowed"},
		{"account is checked before the principal", "111111111111", "arn:aws:iam::123456789012:role/app", AWSCaller{AccountID: "123456789012", ARN: session}, "account_id_not_allowed"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			refusal, err := awsAuth(t, tc.accounts, tc.arns).CallerRefusal(tc.caller)
			if err != nil {
				t.Fatalf("CallerRefusal: %v", err)
			}
			got := ""
			if refusal != nil {
				got = refusal.ReasonCode
			}
			if got != tc.reason {
				t.Fatalf("reason = %q, want %q", got, tc.reason)
			}
		})
	}
}

func TestParseAWSPrincipalARN(t *testing.T) {
	for _, arn := range []string{"", "arn:aws:s3:::bucket/key", "arn:aws:iam::123456789012:root", "arn:aws:iam::123456789012:group/devs", "arn:aws:sts::123456789012:assumed-role/app"} {
		if _, err := ParseAWSPrincipalARN(arn); err == nil {
			t.Fatalf("ParseAWSPrincipalARN(%q) succeeded", arn)
		}
	}
	principal, err := ParseAWSPrincipalARN("arn:aws-us-gov:sts::123456789012:assumed-role/app/session")
	if err != nil || principal.PrincipalARN(true) != "arn:aws-us-gov:iam::123456789012:role/app" ||
		principal.PrincipalARN(false) != "arn:aws-us-gov:sts::123456789012:assumed-role/app" {
		t.Fatalf("principal = %+v, %v", principal, err)
	}
}
