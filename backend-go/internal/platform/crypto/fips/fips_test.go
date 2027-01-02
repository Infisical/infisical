package fips

import (
	"context"
	"errors"
	"testing"

	"github.com/infisical/api/internal/platform/errutil"
)

func TestInitialize_DoesNotReadSettingWhenEnvDisabled(t *testing.T) {
	ResetForTest()
	t.Cleanup(ResetForTest)

	calls := 0
	enabled, err := Initialize(context.Background(), false, func(context.Context) (*bool, error) {
		calls++
		on := true
		return &on, nil
	})
	if err != nil || enabled {
		t.Fatalf("Initialize = %v, %v; want false, nil", enabled, err)
	}
	if calls != 0 {
		t.Fatalf("setting reader called %d times, want 0", calls)
	}
}

func TestInitialize_EnvEnabled(t *testing.T) {
	on, off := true, false
	cases := []struct {
		name      string
		persisted *bool
		want      bool
	}{
		{"fresh deployment enables FIPS", nil, true},
		{"persisted true", &on, true},
		{"persisted false wins over env", &off, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ResetForTest()
			t.Cleanup(ResetForTest)
			got, err := Initialize(context.Background(), true, func(context.Context) (*bool, error) { return tc.persisted, nil })
			if err != nil || got != tc.want {
				t.Fatalf("Initialize = %v, %v; want %v", got, err, tc.want)
			}
			if enabled, _ := Enabled(); enabled != tc.want {
				t.Fatalf("Enabled = %v, want %v", enabled, tc.want)
			}
		})
	}
}

func TestInitialize_SecondCallKeepsFirstDecision(t *testing.T) {
	ResetForTest()
	t.Cleanup(ResetForTest)

	if _, err := Initialize(context.Background(), false, nil); err != nil {
		t.Fatal(err)
	}
	got, err := Initialize(context.Background(), true, func(context.Context) (*bool, error) { return nil, nil })
	if err != nil || got {
		t.Fatalf("second Initialize = %v, %v; want false, nil", got, err)
	}
}

func TestInitialize_ReaderErrorLeavesUninitialized(t *testing.T) {
	ResetForTest()
	t.Cleanup(ResetForTest)

	boom := errors.New("db down")
	if _, err := Initialize(context.Background(), true, func(context.Context) (*bool, error) { return nil, boom }); !errors.Is(err, boom) {
		t.Fatalf("err = %v, want %v", err, boom)
	}
	if _, err := Enabled(); err == nil {
		t.Fatal("Enabled succeeded after a failed Initialize")
	}
}

func TestEnabled_RejectsBeforeInitialize(t *testing.T) {
	ResetForTest()
	_, err := Enabled()
	var appErr *errutil.Error
	if !errors.As(err, &appErr) {
		t.Fatalf("err = %v, want *errutil.Error", err)
	}
	if appErr.Name != "CryptographyError" || appErr.Status != 400 || appErr.Message != "Internal cryptography module is not initialized" {
		t.Fatalf("unexpected error %+v", appErr)
	}
}

func TestVerifyLicense(t *testing.T) {
	t.Cleanup(ResetForTest)

	SetForTest(true)
	err := VerifyLicense(false, false)
	var appErr *errutil.Error
	if !errors.As(err, &appErr) || appErr.Message != "FIPS mode is enabled but your license does not include FIPS support. Please contact support." {
		t.Fatalf("err = %v", err)
	}
	if err := VerifyLicense(true, false); err != nil {
		t.Fatalf("licensed: %v", err)
	}
	if err := VerifyLicense(false, true); err != nil {
		t.Fatalf("development mode: %v", err)
	}
	SetForTest(false)
	if err := VerifyLicense(false, false); err != nil {
		t.Fatalf("FIPS off: %v", err)
	}
}
