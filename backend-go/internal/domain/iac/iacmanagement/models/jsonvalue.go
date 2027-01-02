package models

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"
)

// Engine documents (state, plan) are free-form JSON whose values reviewers are shown as the engine wrote them, so
// they are decoded into values that keep what JSON.parse keeps: an object's key order, and numbers as doubles.
// JSONObject is an object in that form; arrays are []any, numbers float64, strings string, plus bool and nil.
type JSONObject struct {
	keys   []string
	values map[string]any
}

// NewJSONObject returns an empty object.
func NewJSONObject() *JSONObject { return &JSONObject{values: map[string]any{}} }

// Keys returns the keys in the order JSON.stringify writes them.
func (o *JSONObject) Keys() []string { return slices.Clone(o.keys) }

// Get returns the value of key and whether it is set.
func (o *JSONObject) Get(key string) (any, bool) {
	v, ok := o.values[key]
	return v, ok
}

// Has reports whether key is set.
func (o *JSONObject) Has(key string) bool {
	_, ok := o.values[key]
	return ok
}

// Len is the number of keys.
func (o *JSONObject) Len() int { return len(o.keys) }

// Set sets key, keeping its place when it is already set. JavaScript lists integer-like keys first, ascending,
// whatever the order they were written in.
func (o *JSONObject) Set(key string, value any) {
	if _, ok := o.values[key]; !ok {
		o.keys = insertKey(o.keys, key)
	}
	o.values[key] = value
}

func insertKey(keys []string, key string) []string {
	index, isIndex := arrayIndex(key)
	if !isIndex {
		return append(keys, key)
	}
	at := 0
	for at < len(keys) {
		other, otherIsIndex := arrayIndex(keys[at])
		if !otherIsIndex || other > index {
			break
		}
		at++
	}
	return slices.Insert(keys, at, key)
}

// arrayIndex reports whether key is a canonical array index (0 to 2^32-2), which JavaScript orders first.
func arrayIndex(key string) (uint64, bool) {
	if key == "" || len(key) > 10 || (len(key) > 1 && key[0] == '0') {
		return 0, false
	}
	n, err := strconv.ParseUint(key, 10, 64)
	if err != nil || n > math.MaxUint32-1 {
		return 0, false
	}
	return n, true
}

// ParseJSON decodes data the way JSON.parse does. A duplicate key keeps its first place and its last value.
func ParseJSON(data []byte) (any, error) {
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	v, err := decodeJSONValue(dec)
	if err != nil {
		return nil, err
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return nil, errors.New("unexpected data after the JSON value")
	}
	return v, nil
}

func decodeJSONValue(dec *json.Decoder) (any, error) {
	tok, err := dec.Token()
	if err != nil {
		return nil, err
	}
	switch t := tok.(type) {
	case json.Delim:
		switch t {
		case '{':
			obj := NewJSONObject()
			for dec.More() {
				keyTok, err := dec.Token()
				if err != nil {
					return nil, err
				}
				key, ok := keyTok.(string)
				if !ok {
					return nil, errors.New("object key is not a string")
				}
				v, err := decodeJSONValue(dec)
				if err != nil {
					return nil, err
				}
				obj.Set(key, v)
			}
			if _, err := dec.Token(); err != nil {
				return nil, err
			}
			return obj, nil
		case '[':
			arr := []any{}
			for dec.More() {
				v, err := decodeJSONValue(dec)
				if err != nil {
					return nil, err
				}
				arr = append(arr, v)
			}
			if _, err := dec.Token(); err != nil {
				return nil, err
			}
			return arr, nil
		default:
			return nil, fmt.Errorf("unexpected %q", t)
		}
	case json.Number:
		f, err := strconv.ParseFloat(t.String(), 64)
		if err != nil && !errors.Is(err, strconv.ErrRange) {
			return nil, err
		}
		return f, nil
	default:
		return t, nil
	}
}

// StringifyJSON encodes v the way JSON.stringify does: no HTML escaping, numbers in JavaScript's shortest form, and
// non-finite numbers as null.
func StringifyJSON(v any) []byte {
	var buf bytes.Buffer
	writeJSON(&buf, v)
	return buf.Bytes()
}

func writeJSON(buf *bytes.Buffer, v any) {
	switch t := v.(type) {
	case nil:
		buf.WriteString("null")
	case bool:
		if t {
			buf.WriteString("true")
		} else {
			buf.WriteString("false")
		}
	case float64:
		if math.IsNaN(t) || math.IsInf(t, 0) {
			buf.WriteString("null")
		} else {
			buf.WriteString(JSNumberString(t))
		}
	case int:
		buf.WriteString(strconv.Itoa(t))
	case string:
		writeJSONString(buf, t)
	case []any:
		buf.WriteByte('[')
		for i, item := range t {
			if i > 0 {
				buf.WriteByte(',')
			}
			writeJSON(buf, item)
		}
		buf.WriteByte(']')
	case []string:
		buf.WriteByte('[')
		for i, item := range t {
			if i > 0 {
				buf.WriteByte(',')
			}
			writeJSONString(buf, item)
		}
		buf.WriteByte(']')
	case *JSONObject:
		buf.WriteByte('{')
		for i, key := range t.keys {
			if i > 0 {
				buf.WriteByte(',')
			}
			writeJSONString(buf, key)
			buf.WriteByte(':')
			writeJSON(buf, t.values[key])
		}
		buf.WriteByte('}')
	default:
		// Only the types above are built by this package; anything else is a programming error surfaced as null.
		buf.WriteString("null")
	}
}

func writeJSONString(buf *bytes.Buffer, s string) {
	buf.WriteByte('"')
	for i := 0; i < len(s); {
		c := s[i]
		if c < utf8.RuneSelf {
			switch c {
			case '"':
				buf.WriteString(`\"`)
			case '\\':
				buf.WriteString(`\\`)
			case '\b':
				buf.WriteString(`\b`)
			case '\f':
				buf.WriteString(`\f`)
			case '\n':
				buf.WriteString(`\n`)
			case '\r':
				buf.WriteString(`\r`)
			case '\t':
				buf.WriteString(`\t`)
			default:
				if c < 0x20 {
					fmt.Fprintf(buf, `\u%04x`, c)
				} else {
					buf.WriteByte(c)
				}
			}
			i++
			continue
		}
		r, size := utf8.DecodeRuneInString(s[i:])
		if r == utf8.RuneError && size == 1 {
			buf.WriteString(`\ufffd`)
		} else {
			buf.WriteString(s[i : i+size])
		}
		i += size
	}
	buf.WriteByte('"')
}

// JSNumberString formats f as JavaScript's String(number) does.
func JSNumberString(f float64) string {
	if f == 0 {
		return "0"
	}
	if math.IsNaN(f) {
		return "NaN"
	}
	if math.IsInf(f, 1) {
		return "Infinity"
	}
	if math.IsInf(f, -1) {
		return "-Infinity"
	}
	abs := math.Abs(f)
	if abs >= 1e-6 && abs < 1e21 {
		return strconv.FormatFloat(f, 'f', -1, 64)
	}
	s := strconv.FormatFloat(f, 'e', -1, 64)
	mantissa, exponent, _ := strings.Cut(s, "e")
	sign := exponent[0]
	digits := strings.TrimLeft(exponent[1:], "0")
	return mantissa + "e" + string(sign) + digits
}

// MarshalJSON writes the object with its keys in the order JavaScript would, so a response matches the TS one.
func (o *JSONObject) MarshalJSON() ([]byte, error) {
	var buf bytes.Buffer
	writeJSON(&buf, o)
	return buf.Bytes(), nil
}

// stringOrEmpty reads a JSON string, treating any other value as empty.
func stringOrEmpty(v any) string {
	if s, ok := v.(string); ok {
		return s
	}
	return ""
}

// objectOrNil reads a JSON object, treating any other value as absent.
func objectOrNil(v any) *JSONObject {
	if o, ok := v.(*JSONObject); ok {
		return o
	}
	return nil
}
