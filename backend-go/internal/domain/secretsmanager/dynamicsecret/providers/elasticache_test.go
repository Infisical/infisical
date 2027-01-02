package providers

import (
	"context"
	"strings"
	"testing"
)

func TestElastiCacheClusterUserGroupID(t *testing.T) {
	if got := elastiCacheClusterUserGroupID("My-Cluster"); got != elastiCacheClusterUserGroupID("my-cluster") || !strings.HasPrefix(got, "infisical-") || len(got) != len("infisical-")+16 {
		t.Fatalf("got %q", got)
	}
}

func TestElastiCacheValidateInputs(t *testing.T) {
	in := Inputs{
		"clusterName": "c", "accessKeyId": "AK", "secretAccessKey": "SK", "region": "us-east-1",
		"creationStatement":   `{"UserId":"{{username}}","UserName":"{{username}}","Engine":"redis","Passwords":["{{password}}"],"AccessString":"on ~* +@all"}`,
		"revocationStatement": `{"UserId":"{{username}}"}`,
	}
	if _, err := (AwsElastiCache{}).ValidateInputs(context.Background(), in, ValidateMeta{}); err != nil {
		t.Fatal(err)
	}
	in["revocationStatement"] = `{"UserId":"{{password}}"}`
	if _, err := (AwsElastiCache{}).ValidateInputs(context.Background(), in, ValidateMeta{}); err == nil {
		t.Fatal("revocation statement may only use username")
	}
	in["creationStatement"] = `{"UserId":"x","UserName":"x","Passwords":[],"AccessString":"on"}`
	if _, err := (AwsElastiCache{}).ValidateInputs(context.Background(), in, ValidateMeta{}); err == nil {
		t.Fatal("a creation statement needs exactly one password")
	}
}
