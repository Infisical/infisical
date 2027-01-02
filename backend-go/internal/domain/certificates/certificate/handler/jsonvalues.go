package handler

import (
	"encoding/json"
	"time"
)

// Time encodes as JavaScript's Date#toJSON does (UTC, milliseconds), the timestamp format clients of
// the TS backend parse.
type Time time.Time

func (t Time) MarshalJSON() ([]byte, error) {
	return json.Marshal(time.Time(t).UTC().Format("2006-01-02T15:04:05.000Z"))
}

func jsTime(t time.Time) Time { return Time(t) }

func jsTimePtr(t *time.Time) *Time {
	if t == nil {
		return nil
	}
	v := Time(*t)
	return &v
}

// Buffer encodes bytes the way Node serializes a Buffer: {"type":"Buffer","data":[...]}, or null.
type Buffer []byte

func (b Buffer) MarshalJSON() ([]byte, error) {
	if b == nil {
		return []byte("null"), nil
	}
	data := make([]int, len(b))
	for i, v := range b {
		data[i] = int(v)
	}
	return json.Marshal(struct {
		Type string `json:"type"`
		Data []int  `json:"data"`
	}{"Buffer", data})
}
