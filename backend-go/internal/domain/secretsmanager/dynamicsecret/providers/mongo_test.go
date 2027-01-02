package providers

import (
	"context"
	"testing"
)

func TestMongoValidateInputs(t *testing.T) {
	valid := func() Inputs {
		return Inputs{"host": " Mongo.Example.com ", "username": "admin", "password": randomString(alphaNumeric, 12), "database": "app", "roles": []any{"readWrite"}}
	}
	out, err := MongoDB{}.ValidateInputs(context.Background(), valid(), ValidateMeta{})
	if err != nil || out["host"] != "mongo.example.com" || out["sslRejectUnauthorized"] != true {
		t.Fatalf("got %+v, %v", out, err)
	}

	noRoles := valid()
	noRoles["roles"] = []any{}
	if _, err := (MongoDB{}).ValidateInputs(context.Background(), noRoles, ValidateMeta{}); err == nil {
		t.Fatal("roles are required")
	}
	noDatabase := valid()
	noDatabase["database"] = " "
	if _, err := (MongoDB{}).ValidateInputs(context.Background(), noDatabase, ValidateMeta{}); err == nil {
		t.Fatal("database is required")
	}
}
