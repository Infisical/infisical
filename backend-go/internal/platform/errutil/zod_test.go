package errutil

import (
	"encoding/json"
	"testing"
)

func TestIssuesRenderZodShapes(t *testing.T) {
	cases := []struct {
		name  string
		issue Issue
		want  string
	}{
		{"required", Required("string", "name"), `{"code":"invalid_type","expected":"string","received":"undefined","path":["name"],"message":"Required"}`},
		{"uuid", InvalidString("uuid", "poolId"), `{"code":"invalid_string","validation":"uuid","path":["poolId"],"message":"Invalid uuid"}`},
		{"too small array", TooSmall(SizeArray, 1, "At least one credential is required", "credentials"),
			`{"code":"too_small","minimum":1,"type":"array","inclusive":true,"exact":false,"path":["credentials"],"message":"At least one credential is required"}`},
		{"too big default message", TooBig(SizeString, 255, "", "host"),
			`{"code":"too_big","maximum":255,"type":"string","inclusive":true,"exact":false,"path":["host"],"message":"String must contain at most 255 character(s)"}`},
		{"discriminator", InvalidDiscriminator([]string{"aws", "token"}, "method"),
			`{"code":"invalid_union_discriminator","options":["aws","token"],"path":["method"],"message":"Invalid discriminator value. Expected 'aws' | 'token'"}`},
		{"enum", InvalidEnum([]string{"gce", "iam"}, "x", "type"),
			`{"code":"invalid_enum_value","received":"x","options":["gce","iam"],"path":["type"],"message":"Invalid enum value. Expected 'gce' | 'iam', received 'x'"}`},
		{"union", InvalidUnion([][]Issue{{Required("object", "authMethod")}}, "authMethod"),
			`{"code":"invalid_union","unionErrors":[{"issues":[{"code":"invalid_type","expected":"object","received":"undefined","path":["authMethod"],"message":"Required"}],"name":"ZodError"}],"path":["authMethod"],"message":"Invalid input"}`},
		{"root custom", Custom("Either relayName or directAddress is required"), `{"code":"custom","path":[],"message":"Either relayName or directAddress is required"}`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := json.Marshal(tc.issue)
			if err != nil {
				t.Fatal(err)
			}
			if string(got) != tc.want {
				t.Fatalf("got  %s\nwant %s", got, tc.want)
			}
		})
	}
}

func TestIssuesIsNilWithoutIssues(t *testing.T) {
	if err := Issues(); err != nil {
		t.Fatalf("Issues() = %v, want nil", err)
	}
}
