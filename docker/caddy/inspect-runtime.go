// Native qualification mounts this diagnostic executable into the candidate.
package main

import (
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"log"
	"net"
	"os"
	"strings"
	"syscall"
	"time"
)

func read(path string) string {
	data, err := os.ReadFile(path)
	if err != nil {
		log.Fatal(err)
	}
	return strings.TrimSpace(string(data))
}

type probeResult struct {
	Version      string `json:"version"`
	Group        string `json:"group"`
	Verification string `json:"verification"`
}

func fixtureConfig(mode string, ca []byte) (*tls.Config, error) {
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(ca) {
		return nil, errors.New("invalid fixture CA")
	}
	config := &tls.Config{ServerName: "fixture.local", RootCAs: roots}
	switch mode {
	case "--hybrid":
		config.MinVersion, config.MaxVersion = tls.VersionTLS13, tls.VersionTLS13
		config.CurvePreferences = []tls.CurveID{tls.X25519MLKEM768}
	case "--tls12":
		config.MinVersion, config.MaxVersion = tls.VersionTLS12, tls.VersionTLS12
	default:
		return nil, errors.New("unknown qualification mode")
	}
	return config, nil
}

func verifiedResult(state tls.ConnectionState, version uint16) (probeResult, error) {
	if !state.HandshakeComplete || state.DidResume || state.Version != version || len(state.VerifiedChains) == 0 {
		return probeResult{}, errors.New("expected fresh authenticated fixture handshake")
	}
	if version == tls.VersionTLS13 && state.CurveID != tls.X25519MLKEM768 {
		return probeResult{}, errors.New("unexpected fixture key exchange")
	}
	return probeResult{tls.VersionName(state.Version), state.CurveID.String(), "verified"}, nil
}

// Go exposes peer TLS alerts over TCP as a remote net.OpError. Only the
// exact protocol_version alert (70) is evidence for the negative control.
func protocolRefusal(err error) bool {
	var remote *net.OpError
	return errors.As(err, &remote) && remote.Op == "remote error" && remote.Err.Error() == tls.AlertError(70).Error()
}

func probe(mode string) (probeResult, error) {
	ca, err := os.ReadFile("/data/caddy/pki/authorities/local/root.crt")
	if err != nil {
		return probeResult{}, errors.New("missing fixture CA")
	}
	config, err := fixtureConfig(mode, ca)
	if err != nil {
		return probeResult{}, err
	}
	dialer := &net.Dialer{Timeout: 5 * time.Second}
	conn, err := tls.DialWithDialer(dialer, "tcp", "127.0.0.1:443", config)
	if err != nil {
		if mode == "--tls12" && protocolRefusal(err) {
			return probeResult{Version: "TLS 1.2", Verification: "protocol_version"}, nil
		}
		return probeResult{}, errors.New("fixture TLS handshake failed")
	}
	defer conn.Close()
	return verifiedResult(conn.ConnectionState(), config.MinVersion)
}

func main() {
	if len(os.Args) > 2 {
		log.Fatal("expected at most one qualification mode")
	}
	if len(os.Args) == 2 {
		result, err := probe(os.Args[1])
		if err != nil {
			log.Fatal(err)
		}
		if err := json.NewEncoder(os.Stdout).Encode(result); err != nil {
			log.Fatal(err)
		}
		return
	}
	type metadata struct {
		UID, GID, Mode uint32
		Links          uint64
	}
	paths := map[string]metadata{}
	for _, path := range []string{"/usr/bin/caddy", "/data", "/data/caddy", "/config", "/config/caddy"} {
		var stat syscall.Stat_t
		if err := syscall.Lstat(path, &stat); err != nil {
			log.Fatal(err)
		}
		paths[path] = metadata{stat.Uid, stat.Gid, uint32(stat.Mode), uint64(stat.Nlink)}
	}
	if err := json.NewEncoder(os.Stdout).Encode(map[string]any{
		"status":    read("/proc/1/status"),
		"portStart": read("/proc/sys/net/ipv4/ip_unprivileged_port_start"),
		"paths":     paths,
	}); err != nil {
		log.Fatal(err)
	}
}
