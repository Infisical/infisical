package models_test

import (
	"regexp"
	"strings"
	"testing"

	"github.com/infisical/api/internal/domain/secretsmanager/secretvalidationrule/models"
)

func ptr[T any](v T) *T { return &v }

func TestGeneratePassword_HonoursBoundsAndAffixes(t *testing.T) {
	for range 50 {
		p, err := models.GeneratePassword(models.Constraints{MinLength: ptr(20), MaxLength: ptr(24), RequiredPrefix: ptr("pre"), RequiredSuffix: ptr("_s")})
		if err != nil {
			t.Fatal(err)
		}
		if len(p) < 20 || len(p) > 24 || !strings.HasPrefix(p, "pre") || !strings.HasSuffix(p, "_s") {
			t.Fatalf("bad password %q", p)
		}
	}
}

func TestGeneratePassword_FollowsRegex(t *testing.T) {
	re := regexp.MustCompile(`^[A-Z]{4}-[0-9]{3,5}x?$`)
	for range 50 {
		p, err := models.GeneratePassword(models.Constraints{RegexPattern: ptr(`[A-Z]{4}-[0-9]{3,5}x?`)})
		if err != nil || !re.MatchString(p) {
			t.Fatalf("%q %v", p, err)
		}
	}
}

func TestGeneratePassword_Rejections(t *testing.T) {
	cases := map[string]models.Constraints{
		"min above max":      {MinLength: ptr(10), MaxLength: ptr(5)},
		"affixes too long":   {MaxLength: ptr(16), RequiredPrefix: ptr("0123456789"), RequiredSuffix: ptr("0123456789")},
		"unsafe regex chars": {RegexPattern: ptr(`[$#]{10}`)},
	}
	for name, c := range cases {
		if _, err := models.GeneratePassword(c); err == nil {
			t.Errorf("%s: want error", name)
		}
	}
}

func TestConstraints_Check(t *testing.T) {
	c := models.Constraints{MinLength: ptr(9), MaxLength: ptr(3), RegexPattern: ptr("(")}
	issues := c.Check(models.TargetKey)
	var messages []string
	for _, i := range issues {
		messages = append(messages, i.Message)
	}
	joined := strings.Join(messages, "|")
	if !strings.Contains(joined, "Minimum length (9) cannot be greater than maximum length (3)") || !strings.Contains(joined, "Must be a valid regular expression") {
		t.Fatalf("issues: %v", messages)
	}
}

func TestEvaluateStatic(t *testing.T) {
	c := models.Config{KeyConstraints: &models.Constraints{RequiredPrefix: ptr("APP_")},
		ValueConstraints: &models.Constraints{MinLength: ptr(4), UniqueAcrossLastVersions: ptr(2)}}
	v := c.EvaluateStatic(models.SecretToValidate{Key: "DB", Value: ptr("abc"), PreviousValues: []string{"x", "abc"}})
	if len(v) != 3 {
		t.Fatalf("want 3 violations, got %+v", v)
	}
}

func TestPathCovers(t *testing.T) {
	if !models.PathCovers("/app/**", "/app/api/v1") || models.PathCovers("/app", "/app/api") || !models.PathCovers("/", "/") {
		t.Fatal("path coverage mismatch")
	}
}
