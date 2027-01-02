package casl

import (
	"encoding/json"
	"os"
	"reflect"
	"testing"
)

// testdata/boundary.json holds every case of the TS suite (lib/casl/boundary.test.ts) with the result
// the TS validatePermissionBoundary returned for it.
func TestValidatePermissionBoundary_AgreesWithTS(t *testing.T) {
	raw, err := os.ReadFile("testdata/boundary.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Title              string `json:"title"`
		Parent             []Rule `json:"parent"`
		Child              []Rule `json:"child"`
		IsValid            bool   `json:"isValid"`
		MissingPermissions []struct {
			Action     string         `json:"action"`
			Subject    string         `json:"subject"`
			Conditions map[string]any `json:"conditions"`
		} `json:"missingPermissions"`
	}
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	if len(cases) == 0 {
		t.Fatal("no cases loaded")
	}

	for _, c := range cases {
		parent, err := NewAbility(c.Parent)
		if err != nil {
			t.Fatalf("%s: parent: %v", c.Title, err)
		}
		child, err := NewAbility(c.Child)
		if err != nil {
			t.Fatalf("%s: child: %v", c.Title, err)
		}

		missing := ValidatePermissionBoundary(parent, child)
		if (len(missing) == 0) != c.IsValid {
			t.Errorf("%s: valid = %v, TS says %v (missing %v)", c.Title, len(missing) == 0, c.IsValid, missing)
			continue
		}
		if len(missing) != len(c.MissingPermissions) {
			t.Errorf("%s: %d missing permissions, TS reports %d", c.Title, len(missing), len(c.MissingPermissions))
			continue
		}
		for i, want := range c.MissingPermissions {
			got := missing[i]
			if got.Action != want.Action || got.Subject != want.Subject || !reflect.DeepEqual(got.Conditions, want.Conditions) {
				t.Errorf("%s: missing[%d] = %+v, TS reports %+v", c.Title, i, got, want)
			}
		}
	}
}
