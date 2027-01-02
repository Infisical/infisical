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
		{"required", Required("string", "name"), `{"code":"invalid_type","message":"Required","path":["name"],"expected":"string","received":"undefined"}`},
		{"uuid", InvalidString("uuid", "poolId"), `{"code":"invalid_string","message":"Invalid uuid","path":["poolId"],"validation":"uuid"}`},
		{"too small array", TooSmall(SizeArray, 1, "At least one credential is required", "credentials"),
			`{"code":"too_small","message":"At least one credential is required","path":["credentials"],"minimum":1,"type":"array","inclusive":true,"exact":false}`},
		{"too big default message", TooBig(SizeString, 255, "", "host"),
			`{"code":"too_big","message":"String must contain at most 255 character(s)","path":["host"],"maximum":255,"type":"string","inclusive":true,"exact":false}`},
		{"discriminator", InvalidDiscriminator([]string{"aws", "token"}, "method"),
			`{"code":"invalid_union_discriminator","message":"Invalid discriminator value. Expected 'aws' | 'token'","path":["method"],"options":["aws","token"]}`},
		{"enum", InvalidEnum([]string{"gce", "iam"}, "x", "type"),
			`{"code":"invalid_enum_value","message":"Invalid enum value. Expected 'gce' | 'iam', received 'x'","path":["type"],"received":"x","options":["gce","iam"]}`},
		{"union", InvalidUnion([][]Issue{{Required("object", "authMethod")}}, "authMethod"),
			`{"code":"invalid_union","message":"Invalid input","path":["authMethod"],"unionErrors":[{"issues":[{"code":"invalid_type","message":"Required","path":["authMethod"],"expected":"object","received":"undefined"}],"name":"ZodError"}]}`},
		{"root custom", Custom("Either relayName or directAddress is required"), `{"code":"custom","message":"Either relayName or directAddress is required","path":[]}`},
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
