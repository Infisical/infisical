package providers

import (
	"context"
	"strings"
	"testing"
)

func TestAwsIamValidateInputs(t *testing.T) {
	ctx := context.Background()
	out, err := AwsIam{}.ValidateInputs(ctx, Inputs{"accessKey": "AK", "secretAccessKey": "SK", "region": "us-east-1"}, ValidateMeta{})
	if err != nil || out["method"] != "access-key" || out["credentialType"] != "iam-user" {
		t.Fatalf("got %+v, %v", out, err)
	}
	cases := map[string]Inputs{
		"Role ARN required": {"method": "assume-role", "region": "us-east-1"},
		"Session policy ARNs only apply to the Temporary Credentials credential type": {"method": "assume-role", "roleArn": "arn", "region": "r", "sessionPolicyArns": "a"},
		"AWS allows at most 10 managed policy ARNs as session policies":               {"method": "assume-role", "roleArn": "arn", "region": "r", "credentialType": "temporary-credentials", "sessionPolicyArns": strings.Repeat("a,", 11)},
	}
	for want, in := range cases {
		if _, err := (AwsIam{}).ValidateInputs(ctx, in, ValidateMeta{}); err == nil || !strings.Contains(errText(err), want) {
			t.Errorf("want %q, got %v", want, err)
		}
	}
}

func TestAwsIamIRSARequiresServiceAccountTokens(t *testing.T) {
	_, err := AwsIam{}.Create(context.Background(), CreateRequest{Inputs: Inputs{"method": "irsa", "region": "us-east-1"}})
	if err == nil || errText(err) != "Failed to get AWS credentials via IRSA: KUBERNETES_AUTO_FETCH_SERVICE_ACCOUNT_TOKEN is not enabled." {
		t.Fatalf("got %v", err)
	}
}
