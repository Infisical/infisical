package store

import (
	"encoding/json"
	"fmt"

	"github.com/infisical/api/internal/domain/certificates/pkialert/models"
)

type filterJSON struct {
	Field    string          `json:"field"`
	Operator string          `json:"operator"`
	Value    json.RawMessage `json:"value"`
}

// DecodeFilters reads the filters jsonb column. A null column is no filters.
func DecodeFilters(raw []byte) ([]models.FilterRule, error) {
	if len(raw) == 0 || string(raw) == "null" {
		return []models.FilterRule{}, nil
	}
	var in []filterJSON
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, fmt.Errorf("decode filters: %w", err)
	}
	out := make([]models.FilterRule, 0, len(in))
	for _, f := range in {
		rule := models.FilterRule{Field: models.FilterField(f.Field), Operator: models.FilterOperator(f.Operator)}
		var s string
		var list []string
		var b bool
		switch {
		case json.Unmarshal(f.Value, &s) == nil:
			rule.Value.Str = &s
		case json.Unmarshal(f.Value, &list) == nil && list != nil:
			rule.Value.List = list
		case json.Unmarshal(f.Value, &b) == nil:
			rule.Value.Bool = &b
		}
		out = append(out, rule)
	}
	return out, nil
}
