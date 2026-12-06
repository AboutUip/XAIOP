package xaiop

import "testing"

func TestProtocolVersion(t *testing.T) {
	if ProtocolVersion != "0.8.0" {
		t.Fatalf("ProtocolVersion = %q, want 0.8.0", ProtocolVersion)
	}
}

func TestSDKVersion(t *testing.T) {
	if SDKVersion != "0.19.0" {
		t.Fatalf("SDKVersion = %q, want 0.19.0", SDKVersion)
	}
}
