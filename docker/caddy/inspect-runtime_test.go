package main

import (
	"crypto/tls"
	"encoding/pem"
	"net"
	"net/http/httptest"
	"testing"
	"time"
)

func TestFixtureConfigRequiresCA(t *testing.T) {
	if _, err := fixtureConfig("--hybrid", nil); err == nil {
		t.Fatal("missing fixture CA accepted")
	}
}

type handshakeCase struct {
	name, mode string
	minimum    uint16
	group      tls.CurveID
	outcome    string
}

func TestFixtureHandshake(t *testing.T) {
	tests := []handshakeCase{
		{"default hybrid", "--hybrid", tls.VersionTLS12, tls.X25519MLKEM768, "verified"},
		{"default TLS 1.2", "--tls12", tls.VersionTLS12, tls.X25519, "verified"},
		{"strict hybrid", "--hybrid", tls.VersionTLS13, tls.X25519MLKEM768, "verified"},
		{"strict TLS 1.2", "--tls12", tls.VersionTLS13, tls.X25519, "protocol_version"},
		{"unsupported group", "--hybrid", tls.VersionTLS13, tls.X25519, "failure"},
	}
	for _, tc := range tests {
		t.Run(tc.name, tc.check)
	}
}

func (tc handshakeCase) check(t *testing.T) {
	server := httptest.NewUnstartedServer(nil)
	server.TLS = &tls.Config{MinVersion: tc.minimum, CurvePreferences: []tls.CurveID{tc.group}}
	server.StartTLS()
	defer server.Close()
	ca := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw})
	config, err := fixtureConfig(tc.mode, ca)
	if err != nil || config.ServerName != "fixture.local" {
		t.Fatal("unexpected fixture configuration", err)
	}
	// httptest's built-in certificate is issued for example.com.
	config.ServerName = "example.com"
	conn, err := tls.DialWithDialer(&net.Dialer{Timeout: 5 * time.Second}, "tcp", server.Listener.Addr().String(), config)
	if err != nil {
		if tc.outcome == "verified" || protocolRefusal(err) != (tc.outcome == "protocol_version") {
			t.Fatalf("unexpected handshake failure: %v", err)
		}
		return
	}
	defer conn.Close()
	state := conn.ConnectionState()
	result, err := verifiedResult(state, config.MinVersion)
	if err != nil || result.Verification != tc.outcome || result.Group != tc.group.String() {
		t.Fatalf("unexpected handshake: %+v, %v", result, err)
	}
	if tc.mode == "--hybrid" {
		state.CurveID = tls.X25519
		if _, err := verifiedResult(state, config.MinVersion); err == nil {
			t.Fatal("classical exchange accepted as hybrid")
		}
	}
}
