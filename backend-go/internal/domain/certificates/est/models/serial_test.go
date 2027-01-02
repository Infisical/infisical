package models_test

import (
	"math/big"
	"reflect"
	"strings"
	"testing"

	"github.com/infisical/api/internal/domain/certificates/est/models"
)

func TestSerialSpellings(t *testing.T) {
	cases := []struct {
		hex  string
		want []string
	}{
		{"8f", []string{"008f", "8f", strings.Repeat("0", 38) + "8f"}},
		{"123", []string{"0123", "123", strings.Repeat("0", 37) + "123"}},
	}
	for _, c := range cases {
		serial, _ := new(big.Int).SetString(c.hex, 16)
		if got := models.SerialSpellings(serial); !reflect.DeepEqual(got, c.want) {
			t.Errorf("SerialSpellings(%s) = %v, want %v", c.hex, got, c.want)
		}
	}
}
