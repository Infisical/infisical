package template

import (
	"reflect"
	"testing"
)

func TestRawValueByDot(t *testing.T) {
	obj := map[string]any{
		"a": map[string]any{"b": map[string]any{"c": "deep"}, "list": []any{"x", "y"}, "nil": nil, "no": false, "zero": 0, "empty": ""},
	}
	cases := []struct {
		path string
		want any
		ok   bool
	}{
		{"a.b.c", "deep", true},
		{"a.list", []any{"x", "y"}, true},
		{"a.b", map[string]any{"c": "deep"}, true},
		{"a.nil", nil, true},
		{"a.no", false, true},
		{"a.zero", 0, true},
		{"a.empty", "", true},
		{"a.missing", nil, false},
		{"a.b.c.d", nil, false},
		{"a.list.0", nil, false},
	}
	for _, tc := range cases {
		got, ok := RawValueByDot(obj, tc.path)
		if ok != tc.ok || !reflect.DeepEqual(got, tc.want) {
			t.Errorf("%s: got (%v, %v) want (%v, %v)", tc.path, got, ok, tc.want, tc.ok)
		}
	}
	if _, ok := RawValueByDot(nil, "a"); ok {
		t.Error("nil object must have no paths")
	}
}

func TestValueByDot(t *testing.T) {
	obj := map[string]any{"a": map[string]any{"s": "text", "n": 3, "b": false, "list": []any{1}, "nil": nil}}
	cases := []struct {
		path string
		want any
	}{
		{"a.s", "text"}, {"a.n", 3}, {"a.b", false}, {"a.list", "default"}, {"a.nil", "default"}, {"a", "default"}, {"a.x", "default"},
	}
	for _, tc := range cases {
		if got := ValueByDot(obj, tc.path, "default"); !reflect.DeepEqual(got, tc.want) {
			t.Errorf("%s: got %v want %v", tc.path, got, tc.want)
		}
	}
	if got := ValueByDot(nil, "a", nil); got != nil {
		t.Errorf("nil object: got %v", got)
	}
}
