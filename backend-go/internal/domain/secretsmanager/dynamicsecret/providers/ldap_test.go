package providers

import (
	"context"
	"testing"
)

func TestParseLDIFAddModifyDelete(t *testing.T) {
	entries, err := parseLDIF(`dn: cn=alice,ou=users,dc=example,dc=com
changetype: add
objectClass: top
objectClass: person
cn: alice
userPassword:: c2VjcmV0

dn: cn=bob,dc=example,dc=com
changetype: modify
replace: userPassword
userPassword: one
-
add: mail
mail: bob@example.com
-

dn: cn=carol,dc=example,dc=com
changetype: delete
`)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 3 {
		t.Fatalf("got %d entries", len(entries))
	}
	add := entries[0]
	if add.changeType != "add" || add.add["objectClass"] != "person" || add.add["userPassword"] != "secret" || len(add.addOrder) != 3 {
		t.Fatalf("add entry %+v", add)
	}
	modify := entries[1]
	if len(modify.changes) != 2 || modify.changes[0].op != "replace" || modify.changes[1].values[0] != "bob@example.com" {
		t.Fatalf("modify entry %+v", modify)
	}
	if entries[2].changeType != "delete" || entries[2].dn != "cn=carol,dc=example,dc=com" {
		t.Fatalf("delete entry %+v", entries[2])
	}
}

func TestParseLDIFRejectsGarbage(t *testing.T) {
	if _, err := parseLDIF("not ldif"); err == nil {
		t.Fatal("want an error")
	}
}

func TestEncodePasswordIsQuotedUTF16LE(t *testing.T) {
	if got := encodePassword("ab"); got != "IgBhAGIAIgA=" {
		t.Fatalf("got %s", got)
	}
}

func TestLDAPValidateInputs(t *testing.T) {
	valid := Inputs{"url": "ldaps://ldap.example.com", "binddn": "cn=admin", "bindpass": randomString(alphaNumeric, 10),
		"creationLdif": "dn: cn={{Username}}\nchangetype: add\nuserPassword: {{Password}}", "revocationLdif": "dn: cn={{Username}}\nchangetype: delete"}
	out, err := LDAP{}.ValidateInputs(context.Background(), valid, ValidateMeta{})
	if err != nil || out["credentialType"] != "dynamic" {
		t.Fatalf("got %+v, %v", out, err)
	}
	valid["revocationLdif"] = "dn: cn={{Password}}\nchangetype: delete"
	if _, err := (LDAP{}).ValidateInputs(context.Background(), valid, ValidateMeta{}); err == nil || errText(err) != "Template sanitization failed: LDAP revocation" {
		t.Fatalf("got %v", err)
	}
}
