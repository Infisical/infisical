package models

import (
	"encoding/json"
	"fmt"
	"maps"
	"regexp"
	"strings"
	"testing"
)

func mustJSON(v any) []byte {
	raw, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return raw
}

func parsedState(t *testing.T, raw []byte) *StateDocument {
	t.Helper()
	d, err := ParseStateDocument(raw)
	if err != nil {
		t.Fatal(err)
	}
	return d
}

func singleInstanceState(t *testing.T, instance map[string]any) *StateDocument {
	return parsedState(t, mustJSON(map[string]any{"version": 4, "resources": []any{map[string]any{
		"mode": "managed", "type": "random_password", "name": "db",
		"provider": `provider["registry.opentofu.org/hashicorp/random"]`, "instances": []any{instance},
	}}}))
}

func TestStateSummary_SensitiveID(t *testing.T) {
	hidden := singleInstanceState(t, map[string]any{"attributes": map[string]any{"id": "s3cr3t-id"},
		"sensitive_attributes": []any{[]any{map[string]any{"type": "get_attr", "value": "id"}}}})
	if attrs := hidden.Summarize(nil).ListResources(nil)[0].Attributes; len(attrs) != 0 {
		t.Errorf("a sensitive id was kept: %v", attrs)
	}
	kept := singleInstanceState(t, map[string]any{"attributes": map[string]any{"id": "none", "result": "s3cr3t"},
		"sensitive_attributes": []any{[]any{map[string]any{"type": "get_attr", "value": "result"}}}})
	if attrs := kept.Summarize(nil).ListResources(nil)[0].Attributes; !maps.Equal(attrs, map[string]string{"id": "none"}) {
		t.Errorf("attributes = %v", attrs)
	}
}

func importableState(t *testing.T, overrides map[string]any) *StateDocument {
	doc := map[string]any{"version": 4, "serial": 1, "lineage": "5d0bb1a4-6a0c-4c1b-9d4e-2f1f3c7c9a10",
		"resources": []any{}, "outputs": map[string]any{}}
	for k, v := range overrides {
		if v == nil && k == "serial" {
			delete(doc, k)
			continue
		}
		doc[k] = v
	}
	return parsedState(t, mustJSON(doc))
}

func TestStateDocument_AssertImportable(t *testing.T) {
	if err := importableState(t, nil).AssertImportable(); err != nil {
		t.Fatal(err)
	}
	for name, overrides := range map[string]map[string]any{
		"an older format version":           {"version": 3},
		"no serial":                         {"serial": nil},
		"a lineage longer than its column":  {"lineage": strings.Repeat("a", 65)},
		"a lineage with control characters": {"lineage": "abc\u001b[2K"},
		"a resource that is not an object":  {"resources": []any{nil}},
		"instances that are not a list": {"resources": []any{map[string]any{"mode": "managed", "type": "t", "name": "n",
			"instances": "abc"}}},
		"an output that is not an object": {"outputs": map[string]any{"url": nil}},
	} {
		if err := importableState(t, overrides).AssertImportable(); err == nil {
			t.Errorf("imported a state with %s", name)
		}
	}
}

func TestStateDocument_SummarizesWhatItAccepted(t *testing.T) {
	d := importableState(t, map[string]any{
		"resources": []any{map[string]any{"mode": "managed", "type": "t", "name": "n", "instances": []any{map[string]any{"attributes": nil}}}},
		"outputs":   map[string]any{"url": map[string]any{"value": map[string]any{"a": 1}}},
	})
	if err := d.AssertImportable(); err != nil {
		t.Fatal(err)
	}
	s := d.Summarize(nil)
	outputs := s.ListOutputs(nil)
	if len(s.ListResources(nil)) != 1 || len(outputs) != 1 ||
		outputs[0] != (StateOutput{Name: "url", Type: "string", Value: `{"a":1}`}) {
		t.Fatalf("summary = %+v", outputs)
	}
}

func TestStateDocument_RefusesDenseState(t *testing.T) {
	instances := strings.TrimSuffix(strings.Repeat("{},", 200_000), ",")
	_, err := ParseStateDocument([]byte(`{"version":4,"resources":[{"mode":"managed","type":"t","name":"n","instances":[` + instances + `]}]}`))
	wantErr(t, err, "far more objects and arrays")
}

func bucketInstances(n, pad int) []any {
	out := make([]any, n)
	for i := range out {
		out[i] = map[string]any{"index_key": i, "attributes": map[string]any{"id": fmt.Sprintf("bucket-%d-%s", i, strings.Repeat("x", pad))}}
	}
	return out
}

func TestStateDocument_ListsAtMostTheSummaryLimit(t *testing.T) {
	raw := mustJSON(map[string]any{"version": 4, "resources": []any{map[string]any{"mode": "managed", "type": "t", "name": "n",
		"instances": bucketInstances(StateSummaryMaxResources+5, 64)}}})
	stored, err := ReadStateForStorage(raw, false, nil)
	if err != nil {
		t.Fatal(err)
	}
	if stored.ResourceCount != StateSummaryMaxResources+5 || len(stored.Summary.ListResources(nil)) != StateSummaryMaxResources {
		t.Fatalf("count %d, listed %d", stored.ResourceCount, len(stored.Summary.ListResources(nil)))
	}
}

func TestStateDocument_ImportResourceLimit(t *testing.T) {
	raw := mustJSON(map[string]any{"version": 4, "serial": 1, "lineage": "5d0bb1a4-6a0c-4c1b-9d4e-2f1f3c7c9a10",
		"resources": []any{map[string]any{"mode": "managed", "type": "t", "name": "n", "instances": bucketInstances(StateMaxResources+1, 32)}}})
	_, err := ReadStateForStorage(raw, true, nil)
	wantErr(t, err, "20,001 resources, more than the 20,000 a project can hold")
	stored, err := ReadStateForStorage(raw, false, nil)
	if err != nil || stored.ResourceCount != StateMaxResources+1 {
		t.Fatalf("from an apply: %v", err)
	}
}

func TestStateSummary_CutsLongNamesAndHidesLongIDs(t *testing.T) {
	d := parsedState(t, mustJSON(map[string]any{"version": 4, "resources": []any{map[string]any{"mode": "managed", "type": "t",
		"name":      strings.Repeat("n", StateSummaryMaxFieldChars+500),
		"instances": []any{map[string]any{"attributes": map[string]any{"id": strings.Repeat("i", StateSummaryMaxFieldChars+1)}}}}}}))
	r := d.Summarize(nil).ListResources(nil)[0]
	if r.Name != strings.Repeat("n", StateSummaryMaxFieldChars)+"..." || len(r.Address) != StateSummaryMaxFieldChars+3 ||
		!strings.Contains(r.Attributes["id"], "too large to show") {
		t.Fatalf("resource = name %d, address %d, id %q", len(r.Name), len(r.Address), r.Attributes["id"])
	}
}

func TestStateSummary_ResourceTextBudget(t *testing.T) {
	instances := make([]any, 3000)
	for i := range instances {
		instances[i] = map[string]any{"index_key": fmt.Sprintf("%d-%s", i, strings.Repeat("k", 2*StateSummaryMaxFieldChars)),
			"attributes": map[string]any{"id": fmt.Sprintf("%d-%s", i, strings.Repeat("i", StateSummaryMaxFieldChars-8))}}
	}
	stored, err := ReadStateForStorage(mustJSON(map[string]any{"version": 4, "resources": []any{map[string]any{
		"mode": "managed", "type": "t", "name": "n", "instances": instances}}}), false, nil)
	if err != nil {
		t.Fatal(err)
	}
	if stored.ResourceCount != 3000 || len(stored.Summary.ListResources(nil)) >= 3000 ||
		len(stored.Summary.Serialize()) >= StateSummaryResourceBudgetChar+512*1024 {
		t.Fatalf("count %d, listed %d", stored.ResourceCount, len(stored.Summary.ListResources(nil)))
	}
}

func TestStateSummary_Outputs(t *testing.T) {
	if outputs := singleInstanceState(t, map[string]any{}).Summarize(nil).ListOutputs(nil); len(outputs) != 0 {
		t.Errorf("outputs = %v", outputs)
	}
	s := parsedState(t, mustJSON(map[string]any{"version": 4, "outputs": map[string]any{
		"token": map[string]any{"value": "s3cr3t-token", "sensitive": true},
		"blob":  map[string]any{"value": strings.Repeat("y", StateSummaryMaxOutputChars+1)},
	}})).Summarize(nil)
	if strings.Contains(string(s.Serialize()), "s3cr3t-token") {
		t.Error("a sensitive output value was kept")
	}
	for _, o := range s.ListOutputs(nil) {
		if o.Name == "blob" && !strings.Contains(o.Value, "too large to show") {
			t.Errorf("blob = %q", o.Value[:40])
		}
	}
}

func TestStateSummary_SensitiveOutputTypes(t *testing.T) {
	s := parsedState(t, []byte(`{"version":4,"outputs":{
		"keyed":{"value":{"private-api-token-4829137":"enabled"},"type":["object",{"private-api-token-4829137":"string"}],"sensitive":true},
		"plain":{"value":"x","type":"string","sensitive":true},
		"listed":{"value":{"tenant-4829-key":"x"},"type":["object",{"tenant-4829-key":"string"}]}}}`)).Summarize([]string{"tenant-4829-key"})
	if regexp.MustCompile(`private-api-token|tenant-4829-key`).Match(s.Serialize()) {
		t.Errorf("summary leaks a key: %s", s.Serialize())
	}
	var got []string
	for _, o := range s.ListOutputs(nil) {
		got = append(got, o.Name+"="+o.Type)
	}
	if want := `keyed=object plain=string listed=["object",{"(sensitive)":"string"}]`; strings.Join(got, " ") != want {
		t.Errorf("types = %s", strings.Join(got, " "))
	}

	stored := NewStateSummary(nil, []StateOutput{
		{Name: "keyed", Type: `["object",{"private-api-token-4829137":"string"}]`, Value: "(sensitive)", Sensitive: true},
		{Name: "listed", Type: `["object",{"tenant-4829-key":"string"}]`, Value: "{}"},
	})
	parsed, err := ParseStateSummary(stored.Serialize())
	if err != nil {
		t.Fatal(err)
	}
	outputs := parsed.ListOutputs([]string{"tenant-4829-key"})
	if outputs[0] != (StateOutput{Name: "keyed", Type: "object", Value: "(sensitive)", Sensitive: true}) ||
		outputs[1] != (StateOutput{Name: "listed", Type: `["object",{"(sensitive)":"string"}]`, Value: "{}"}) {
		t.Errorf("outputs = %+v", outputs)
	}
}

func TestStateSummary_MasksVariablesWhenRead(t *testing.T) {
	s := parsedState(t, []byte(`{"version":4,"outputs":{"conn":{"value":"user=app password=hunter2-canary"}}}`)).Summarize(nil)
	if got := s.ListOutputs([]string{"hunter2-canary"}); got[0] != (StateOutput{Name: "conn", Type: "string", Value: "user=app password=(sensitive)"}) {
		t.Errorf("output = %+v", got[0])
	}
	parsed, _ := ParseStateSummary(s.Serialize())
	if !strings.Contains(parsed.ListOutputs(nil)[0].Value, "hunter2-canary") {
		t.Error("masked at write instead of read")
	}
	r := singleInstanceState(t, map[string]any{"attributes": map[string]any{"id": "bucket-tenant-4829-key"}}).Summarize(nil)
	if attrs := r.ListResources([]string{"tenant-4829-key"})[0].Attributes; attrs["id"] != "bucket-(sensitive)" {
		t.Errorf("id = %q", attrs["id"])
	}
}

func TestStateSummary_MasksVariablesWhenBuilt(t *testing.T) {
	secret := "line one\nwith \"quotes\""
	raw := mustJSON(map[string]any{"version": 4,
		"resources": []any{map[string]any{"mode": "managed", "type": "aws_s3_bucket", "name": "b",
			"instances": []any{map[string]any{"index_key": "tenant-4829-key", "attributes": map[string]any{"id": "bucket-tenant-4829-key"}}}}},
		"outputs": map[string]any{"config": map[string]any{"value": map[string]any{"password": secret, "pin": 4829137}}}})
	stored, err := ReadStateForStorage(raw, false, []string{secret, "tenant-4829-key", "4829137"})
	if err != nil {
		t.Fatal(err)
	}
	if regexp.MustCompile(`tenant-4829-key|4829137|line one`).Match(stored.Summary.Serialize()) {
		t.Errorf("summary leaks: %s", stored.Summary.Serialize())
	}
	r := stored.Summary.ListResources(nil)[0]
	if r.Address != `aws_s3_bucket.b["(sensitive)"]` || r.Attributes["id"] != "bucket-(sensitive)" {
		t.Errorf("resource = %+v", r)
	}
	if v := stored.Summary.ListOutputs(nil)[0].Value; v != `{"password":"(sensitive)","pin":"(sensitive)"}` {
		t.Errorf("output = %s", v)
	}

	secret = "pa\"ss\\word\nline"
	raw = mustJSON(map[string]any{"version": 4, "resources": []any{map[string]any{"mode": "managed",
		"module": "module.m[" + string(mustJSON(secret)) + "]", "type": "aws_s3_bucket", "name": "b",
		"instances": []any{map[string]any{"index_key": secret, "attributes": map[string]any{"id": "bucket"}}}}}})
	stored, err = ReadStateForStorage(raw, false, []string{secret})
	if err != nil {
		t.Fatal(err)
	}
	r = stored.Summary.ListResources(nil)[0]
	if regexp.MustCompile(`pa|word|line`).Match(mustJSON(r)) || r.Address != `module.m["(sensitive)"].aws_s3_bucket.b["(sensitive)"]` {
		t.Errorf("resource = %+v", r)
	}
}

func TestStateDocument_RefusesImportWithResourcesNotAList(t *testing.T) {
	_, err := ReadStateForStorage([]byte(`{"version":4,"serial":1,"lineage":"l","resources":{}}`), true, nil)
	wantErr(t, err, "'resources' is missing or malformed")
}
