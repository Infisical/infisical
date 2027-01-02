package models_test

import (
	"testing"

	"github.com/infisical/api/internal/domain/platform/identityauth/models"
)

func TestOCISignerUserOCID(t *testing.T) {
	for header, want := range map[string]string{
		`Signature version="1",keyId="tenancy/user/fp",algorithm="rsa-sha256"`: "user",
		`  signature keyId = "tenancy/user/fp" , version="1"`:                  "user",
		`SIGNATURE KEYID="tenancy/user/fp"`:                                    "user",
		`Signature keyId="ST$token"`:                                           "",
		`Signature keyId="tenancy//fp"`:                                        "",
		`Signature keyId="tenancy/user/fp/extra"`:                              "",
		`Signature keyId="tenancy/user/fp",keyId="tenancy/other/fp"`:           "",
		`Signature keyId=tenancy/user/fp`:                                      "",
		`Signature version="1"`:                                                "",
		`Bearer keyId="tenancy/user/fp"`:                                       "",
		``:                                                                     "",
	} {
		if got := models.OCISignerUserOCID(header); got != want {
			t.Errorf("OCISignerUserOCID(%q) = %q, want %q", header, got, want)
		}
	}
}

func TestIsOCIIdentityHost(t *testing.T) {
	for host, want := range map[string]bool{
		"identity.us-ashburn-1.oraclecloud.com":          true,
		"identity.eu-frankfurt-1.oraclecloud.com":        true,
		"identity.us-ashburn-1.oraclecloud.com.evil.com": false,
		"evil.com/identity.us-ashburn-1.oraclecloud.com": false,
		"identity.us-ashburn-0.oraclecloud.com":          false,
		"objectstorage.us-ashburn-1.oraclecloud.com":     false,
		"identity.us-ashburn-1.oraclecloud.com:8443":     false,
		"": false,
	} {
		if got := models.IsOCIIdentityHost(host); got != want {
			t.Errorf("IsOCIIdentityHost(%q) = %v, want %v", host, got, want)
		}
	}
}
