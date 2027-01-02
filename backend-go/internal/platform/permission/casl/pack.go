package casl

import (
	"encoding/json"
	"fmt"
	"strings"
)

// Roles and privileges are stored as CASL "packed" rules: one JSON array per rule,
// [actions, subjects, conditions, inverted, fields, reason], where lists are comma-joined strings,
// an unset position is 0 and trailing unset positions are dropped.

// UnpackRules reads stored packed rules. Empty or null input is no rules.
func UnpackRules(packed []byte) ([]Rule, error) {
	if len(packed) == 0 || string(packed) == "null" {
		return nil, nil
	}
	var rows [][]json.RawMessage
	if err := json.Unmarshal(packed, &rows); err != nil {
		return nil, fmt.Errorf("unpack permission rules: %w", err)
	}

	rules := make([]Rule, 0, len(rows))
	for i, row := range rows {
		if len(row) == 0 {
			return nil, fmt.Errorf("unpack permission rules: rule %d is empty", i)
		}
		// CASL unpacks actions and subjects as lists, even a single one.
		rule := Rule{ActionIsList: true, SubjectIsList: true}
		var actions string
		if err := json.Unmarshal(row[0], &actions); err != nil {
			return nil, fmt.Errorf("unpack permission rules: rule %d action: %w", i, err)
		}
		rule.Action = strings.Split(actions, ",")

		if len(row) > 1 {
			var subjects string
			if err := json.Unmarshal(row[1], &subjects); err == nil {
				rule.Subject = strings.Split(subjects, ",")
			} else if err := json.Unmarshal(row[1], (*[]string)(&rule.Subject)); err != nil {
				return nil, fmt.Errorf("unpack permission rules: rule %d subject: %w", i, err)
			}
		}
		if len(row) > 2 {
			var conditions map[string]any
			if err := json.Unmarshal(row[2], &conditions); err == nil {
				rule.Conditions = conditions
			}
		}
		if len(row) > 3 {
			rule.Inverted = jsonTruthy(row[3])
		}
		if len(row) > 4 {
			var fields string
			if err := json.Unmarshal(row[4], &fields); err == nil && fields != "" {
				rule.Fields = strings.Split(fields, ",")
			}
		}
		if len(row) > 5 {
			_ = json.Unmarshal(row[5], &rule.Reason)
		}
		rules = append(rules, rule)
	}
	return rules, nil
}

func jsonTruthy(raw json.RawMessage) bool {
	switch strings.TrimSpace(string(raw)) {
	case "0", "false", "null", `""`:
		return false
	}
	return true
}

// PackRules writes rules in the stored packed form.
func PackRules(rules []Rule) ([]byte, error) {
	rows := make([][]any, 0, len(rules))
	for _, rule := range rules {
		row := []any{strings.Join(rule.Action, ","), strings.Join(rule.Subject, ","), 0, 0, 0, ""}
		if len(rule.Conditions) > 0 {
			row[2] = rule.Conditions
		}
		if rule.Inverted {
			row[3] = 1
		}
		if len(rule.Fields) > 0 {
			row[4] = strings.Join(rule.Fields, ",")
		}
		row[5] = rule.Reason

		for len(row) > 0 && isUnsetPosition(row[len(row)-1]) {
			row = row[:len(row)-1]
		}
		rows = append(rows, row)
	}
	return json.Marshal(rows)
}

func isUnsetPosition(value any) bool {
	switch typed := value.(type) {
	case int:
		return typed == 0
	case string:
		return typed == ""
	}
	return false
}
