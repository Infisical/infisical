package handler

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/inventoryview/models"
	"github.com/infisical/api/internal/platform/errutil"
)

// jsDate is a filter date: accepted as anything JavaScript's Date parses that clients send (an ISO timestamp,
// a date, or epoch milliseconds) and stored the way JSON.stringify writes a Date.
type jsDate time.Time

func (d *jsDate) UnmarshalJSON(b []byte) error {
	var ms float64
	if err := json.Unmarshal(b, &ms); err == nil {
		*d = jsDate(time.UnixMilli(int64(ms)))
		return nil
	}
	var s string
	if err := json.Unmarshal(b, &s); err != nil {
		return err
	}
	for _, layout := range []string{time.RFC3339Nano, "2006-01-02T15:04:05", "2006-01-02"} {
		if t, err := time.Parse(layout, s); err == nil {
			*d = jsDate(t)
			return nil
		}
	}
	return fmt.Errorf("invalid date %q", s)
}

func (d jsDate) MarshalJSON() ([]byte, error) {
	return json.Marshal(time.Time(d).UTC().Format("2006-01-02T15:04:05.000Z"))
}

// stringOrList is a filter that takes one value or a list of them.
type stringOrList struct {
	one  *string
	many []string
}

func (v *stringOrList) UnmarshalJSON(b []byte) error {
	if bytes.HasPrefix(bytes.TrimSpace(b), []byte("[")) {
		return json.Unmarshal(b, &v.many)
	}
	return json.Unmarshal(b, &v.one)
}

func (v stringOrList) MarshalJSON() ([]byte, error) {
	if v.one != nil {
		return json.Marshal(*v.one)
	}
	return json.Marshal(v.many)
}

type metadataFilter struct {
	Key   string  `json:"key"`
	Value *string `json:"value,omitempty"`
}

type filters struct {
	Status              *string           `json:"status,omitempty"`
	NotAfterTo          *jsDate           `json:"notAfterTo,omitempty"`
	NotAfterFrom        *jsDate           `json:"notAfterFrom,omitempty"`
	NotBeforeTo         *jsDate           `json:"notBeforeTo,omitempty"`
	NotBeforeFrom       *jsDate           `json:"notBeforeFrom,omitempty"`
	EnrollmentTypes     *[]string         `json:"enrollmentTypes,omitempty"`
	KeyAlgorithm        *stringOrList     `json:"keyAlgorithm,omitempty"`
	ExcludeKeyAlgorithm *[]string         `json:"excludeKeyAlgorithm,omitempty"`
	KeySizes            *[]int            `json:"keySizes,omitempty"`
	CAIDs               *[]string         `json:"caIds,omitempty"`
	ProfileIDs          *[]string         `json:"profileIds,omitempty"`
	ApplicationIDs      *[]string         `json:"applicationIds,omitempty"`
	Source              *stringOrList     `json:"source,omitempty"`
	Metadata            *[]metadataFilter `json:"metadata,omitempty"`
	IncludeDeleted      *bool             `json:"includeDeleted,omitempty"`
}

type issues []errutil.Issue

func (is *issues) maxLen(field string, n, limit int, kind errutil.SizeKind, path ...any) {
	if n > limit {
		*is = append(*is, errutil.TooBig(kind, limit, "", append([]any{"filters", field}, path...)...))
	}
}

func (is *issues) strings(field string, vals []string, count, length int) {
	is.maxLen(field, len(vals), count, errutil.SizeArray)
	for i, s := range vals {
		is.maxLen(field, len(s), length, errutil.SizeString, i)
	}
}

func (is *issues) uuids(field string, vals *[]string) {
	if vals == nil {
		return
	}
	is.maxLen(field, len(*vals), 50, errutil.SizeArray)
	for i, s := range *vals {
		if _, err := uuid.Parse(s); err != nil {
			*is = append(*is, errutil.InvalidString("uuid", "filters", field, i))
		}
	}
}

func (is *issues) stringOrList(field string, v *stringOrList, count int) {
	if v == nil {
		return
	}
	if v.one != nil {
		is.maxLen(field, len(*v.one), 64, errutil.SizeString)
		return
	}
	is.strings(field, v.many, count, 64)
}

// parseFilters applies the strict filter schema of the inventory view routes and returns the document to
// store, normalized as the TS backend stores it (dates as ISO strings, metadata trimmed).
func parseFilters(raw json.RawMessage) (models.Filters, json.RawMessage, error) {
	var f filters
	if len(bytes.TrimSpace(raw)) > 0 && !bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
		dec := json.NewDecoder(bytes.NewReader(raw))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&f); err != nil {
			if key, ok := strings.CutPrefix(err.Error(), "json: unknown field "); ok {
				return models.Filters{}, nil, errutil.Issues(errutil.Issue{
					Code: "unrecognized_keys", Path: []any{"filters"},
					Message: fmt.Sprintf("Unrecognized key(s) in object: '%s'", strings.Trim(key, `"`)),
				})
			}
			return models.Filters{}, nil, errutil.Invalid("Invalid filters: "+err.Error(), "filters")
		}
	}

	var is issues
	if f.Status != nil {
		is.maxLen("status", len(*f.Status), 100, errutil.SizeString)
	}
	if f.EnrollmentTypes != nil {
		is.strings("enrollmentTypes", *f.EnrollmentTypes, 10, 64)
	}
	is.stringOrList("keyAlgorithm", f.KeyAlgorithm, 50)
	if f.ExcludeKeyAlgorithm != nil {
		is.strings("excludeKeyAlgorithm", *f.ExcludeKeyAlgorithm, 50, 64)
	}
	if f.KeySizes != nil {
		is.maxLen("keySizes", len(*f.KeySizes), 10, errutil.SizeArray)
		for i, n := range *f.KeySizes {
			if n <= 0 {
				is = append(is, errutil.TooSmall(errutil.SizeNumber, 0, "Number must be greater than 0", "filters", "keySizes", i))
			}
		}
	}
	is.uuids("caIds", f.CAIDs)
	is.uuids("profileIds", f.ProfileIDs)
	is.uuids("applicationIds", f.ApplicationIDs)
	is.stringOrList("source", f.Source, 10)
	if f.Metadata != nil {
		is.maxLen("metadata", len(*f.Metadata), 20, errutil.SizeArray)
		for i := range *f.Metadata {
			m := &(*f.Metadata)[i]
			m.Key = strings.TrimSpace(m.Key)
			if m.Key == "" {
				is = append(is, errutil.TooSmall(errutil.SizeString, 1, "", "filters", "metadata", i, "key"))
			}
			is.maxLen("metadata", len(m.Key), 255, errutil.SizeString, i, "key")
			if m.Value != nil {
				v := strings.TrimSpace(*m.Value)
				m.Value = &v
				is.maxLen("metadata", len(v), 1020, errutil.SizeString, i, "value")
			}
		}
	}
	if err := errutil.Issues(is...); err != nil {
		return models.Filters{}, nil, err
	}

	doc, err := json.Marshal(f)
	if err != nil {
		return models.Filters{}, nil, err
	}
	return models.Filters{JSON: doc, FiltersApplications: f.ApplicationIDs != nil && len(*f.ApplicationIDs) > 0}, doc, nil
}
