#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
REMOTE_DEPLOY="${REPO_ROOT}/scripts/hosted-remote-deploy.sh"
TMP_ROOT="$(mktemp -d)"
FAKE_BIN="${TMP_ROOT}/bin"
DEPLOY_DIR="${TMP_ROOT}/remote-deploy"
REMOTE_LOG="${TMP_ROOT}/remote.log"
SSH_LOG="${TMP_ROOT}/ssh.log"
CURL_LOG="${TMP_ROOT}/curl.log"
KNOWN_HOSTS_FILE="${TMP_ROOT}/known_hosts"
FAKE_STATE_DIR="${TMP_ROOT}/state"
EXPECTED_HOSTED_ACTION="hosted action=update ref=codex/test-ref"

cleanup() {
  if [[ -n "${TMP_ROOT:-}" && -d "${TMP_ROOT}" && "${TMP_ROOT}" == "${TMPDIR:-/tmp}"* ]]; then
    rm -R "${TMP_ROOT}"
  fi
}
trap cleanup EXIT

log() {
  printf '[hosted-remote-deploy-test] %s\n' "$*"
}

fail() {
  printf '[hosted-remote-deploy-test] error: %s\n' "$*" >&2
  exit 1
}

assert_contains() {
  local file="$1"
  local expected="$2"
  if ! grep -Fq "${expected}" "${file}"; then
    printf '[hosted-remote-deploy-test] %s contents:\n' "${file}" >&2
    sed 's/^/[hosted-remote-deploy-test]   /' "${file}" >&2 || true
    fail "expected ${file} to contain: ${expected}"
  fi
}

assert_not_contains() {
  local file="$1"
  local unexpected="$2"
  if grep -Fq "${unexpected}" "${file}"; then
    fail "expected ${file} not to contain: ${unexpected}"
  fi
}

reset_fake_state() {
  rm -R "${FAKE_STATE_DIR}" 2>/dev/null || true
  mkdir -p "${FAKE_STATE_DIR}"
  : > "${REMOTE_LOG}"

  return 0
}

write_fake_commands() {
  mkdir -p "${FAKE_BIN}"
  : > "${REMOTE_LOG}"
  : > "${SSH_LOG}"
  : > "${CURL_LOG}"

  cat > "${FAKE_BIN}/ssh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

args=("$@")
printf 'ssh %s\n' "$*" >> "${DOLLHOUSE_FAKE_SSH_LOG:?}"

index=0
while (( index < ${#args[@]} )); do
  case "${args[$index]}" in
    -i|-o|-p)
      index=$((index + 2))
      ;;
    -*)
      index=$((index + 1))
      ;;
    *)
      break
      ;;
  esac
done

target="${args[$index]}"
index=$((index + 1))
printf 'target=%s\n' "${target}" >> "${DOLLHOUSE_FAKE_SSH_LOG:?}"
command_args=("${args[@]:$index}")
remote_command="${command_args[*]}"
if [[ "${DOLLHOUSE_FAKE_REMOTE_STALE_CADDY_ENV:-false}" == "true" ]]; then
  export DOLLHOUSE_TLS_MIN_VERSION=stale TLS_MIN_VERSION=stale
  export DOLLHOUSE_HOSTED_CADDY_ACCESS_LOG=stale
  export DOLLHOUSE_HOSTED_CADDY_TRUSTED_PROXIES=198.51.100.0/24
  export DOLLHOUSE_HOSTED_CADDY_IMAGE=stale DOLLHOUSE_HOSTED_CADDY_DATA_VOLUME=stale_data DOLLHOUSE_HOSTED_CADDY_CONFIG_VOLUME=stale_config
  export DOLLHOUSE_HOSTED_LEGACY_CHECKPOINT=/stale-checkpoint
fi
if [[ "${DOLLHOUSE_FAKE_REMOTE_STALE_REGISTRY_ENV:-false}" == true ]]; then
  export DOLLHOUSE_HOSTED_IMAGE_MODE=registry DOLLHOUSE_HOSTED_RUNTIME_IMAGE=stale DOLLHOUSE_HOSTED_MIGRATION_IMAGE=stale
fi
bash -c "${remote_command}"
EOF

  cat > "${FAKE_BIN}/ssh-keyscan" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

printf 'ssh-keyscan %s\n' "$*" >> "${DOLLHOUSE_FAKE_SSH_LOG:?}"

port=""
while (( $# > 0 )); do
  case "${1}" in
    -T|-p)
      if [[ "${1}" == "-p" ]]; then
        port="${2:?}"
      fi
      shift 2
      ;;
    -*)
      shift
      ;;
    *)
      host="${1}"
      shift
      ;;
  esac
done

if [[ "${DOLLHOUSE_FAKE_KEYSCAN_EMPTY:-false}" == "true" ]]; then
  exit 0
fi

if [[ -n "${port}" && "${port}" != "22" ]]; then
  printf '[%s]:%s ssh-ed25519 AAAATESTKEY\n' "${host:?}" "${port}"
else
  printf '%s ssh-ed25519 AAAATESTKEY\n' "${host:?}"
fi
EOF

  cat > "${FAKE_BIN}/ssh-keygen" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

printf 'ssh-keygen %s\n' "$*" >> "${DOLLHOUSE_FAKE_SSH_LOG:?}"

case "${1:-}" in
  -lf)
    printf '256 SHA256:fakefingerprint %s (ED25519)\n' "${2:?}"
    ;;
  -F)
    lookup="${2:?}"
    shift 2
    file=""
    while (( $# > 0 )); do
      case "${1}" in
        -f)
          file="${2:?}"
          shift 2
          ;;
        *)
          shift
          ;;
      esac
    done
    if [[ -n "${file}" && -f "${file}" ]] && grep -Fq "${lookup} " "${file}"; then
      grep -F "${lookup} " "${file}"
      exit 0
    fi
    exit 1
    ;;
esac
EOF

  cat > "${FAKE_BIN}/sleep" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

printf 'sleep %s\n' "$*" >> "${DOLLHOUSE_FAKE_REMOTE_LOG:?}"
EOF

  cat > "${FAKE_BIN}/git" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

printf 'git %s\n' "$*" >> "${DOLLHOUSE_FAKE_REMOTE_LOG:?}"

if [[ "${1:-}" == "clone" ]]; then
  ref=""
  dest=""
  while (( $# > 0 )); do
    case "${1}" in
      --branch)
        ref="${2:?}"
        shift 2
        ;;
      -*)
        shift
        ;;
      *)
        dest="${1}"
        shift
        ;;
    esac
  done
  if [[ -n "${DOLLHOUSE_FAKE_GIT_FAIL_REF:-}" && "${ref}" == "${DOLLHOUSE_FAKE_GIT_FAIL_REF}" ]]; then
    printf 'clone failed for ref=%s\n' "${ref}" >> "${DOLLHOUSE_FAKE_REMOTE_LOG:?}"
    exit 42
  fi
  mkdir -p "${dest}/scripts"
  cat > "${dest}/scripts/hosted-deploy.sh" <<'HELPER'
#!/usr/bin/env bash
set -euo pipefail

if [[ "${DOLLHOUSE_FAKE_VALIDATE_CADDY:-false}" == true ]]; then
  source "${DOLLHOUSE_FAKE_VALIDATION:?}"
  die() { printf '%s\n' "$*" >&2; exit 1; }
  env_file="${DOLLHOUSE_HOSTED_DEPLOY_DIR}/.env.production"
  persisted() { local key="$1"; if [[ -f "${env_file}" ]]; then sed -n "s/^${key}=//p" "${env_file}"; fi; }
  validate_caddy_selection "${DOLLHOUSE_HOSTED_CADDY_IMAGE:-$(persisted DOLLHOUSE_HOSTED_CADDY_IMAGE)}" \
    "${DOLLHOUSE_HOSTED_CADDY_DATA_VOLUME:-$(persisted DOLLHOUSE_HOSTED_CADDY_DATA_VOLUME)}" \
    "${DOLLHOUSE_HOSTED_CADDY_CONFIG_VOLUME:-$(persisted DOLLHOUSE_HOSTED_CADDY_CONFIG_VOLUME)}"
fi


if [[ "${DOLLHOUSE_FAKE_VALIDATE_REGISTRY:-false}" == true ]]; then
  source "${DOLLHOUSE_FAKE_VALIDATION:?}"
  die() { printf '%s\n' "$*" >&2; exit 1; }
  env_file="${DOLLHOUSE_HOSTED_DEPLOY_DIR}/.env.production"
  persisted() { local key="$1"; if [[ -f "${env_file}" ]]; then sed -n "s/^${key}=//p" "${env_file}"; fi; }
  IMAGE_MODE="${DOLLHOUSE_HOSTED_IMAGE_MODE:-$(persisted DOLLHOUSE_HOSTED_IMAGE_MODE)}"
  RUNTIME_IMAGE="${DOLLHOUSE_HOSTED_RUNTIME_IMAGE:-$(persisted DOLLHOUSE_HOSTED_RUNTIME_IMAGE)}"
  MIGRATION_IMAGE="${DOLLHOUSE_HOSTED_MIGRATION_IMAGE:-$(persisted DOLLHOUSE_HOSTED_MIGRATION_IMAGE)}"
  validate_registry_selection
fi

{
  printf 'hosted action=%s ref=%s source=%s deploy=%s ' \
    "${1:-}" "${DOLLHOUSE_HOSTED_GIT_REF:-}" "${DOLLHOUSE_HOSTED_SOURCE_DIR:-}" "${DOLLHOUSE_HOSTED_DEPLOY_DIR:-}"
  printf 'hostname_set=%s hostname=%s public_url_set=%s public_url=%s ' \
    "${DOLLHOUSE_HOSTED_HOSTNAME+x}" "${DOLLHOUSE_HOSTED_HOSTNAME:-}" "${DOLLHOUSE_PUBLIC_BASE_URL+x}" "${DOLLHOUSE_PUBLIC_BASE_URL:-}"
  printf 'instance_set=%s instance=%s mode_set=%s mode=%s http_port_set=%s http_port=%s ' \
    "${DOLLHOUSE_HOSTED_INSTANCE_NAME+x}" "${DOLLHOUSE_HOSTED_INSTANCE_NAME:-}" \
    "${DOLLHOUSE_HOSTED_MODE+x}" "${DOLLHOUSE_HOSTED_MODE:-}" \
    "${DOLLHOUSE_HOSTED_HTTP_BIND_PORT+x}" "${DOLLHOUSE_HOSTED_HTTP_BIND_PORT:-}"
  printf 'mcp_port_set=%s mcp_port=%s image_tag_set=%s image_tag=%s mem_set=%s mem=%s cpus_set=%s cpus=%s ' \
    "${DOLLHOUSE_HTTP_PORT+x}" "${DOLLHOUSE_HTTP_PORT:-}" \
    "${DOLLHOUSE_HOSTED_IMAGE_TAG+x}" "${DOLLHOUSE_HOSTED_IMAGE_TAG:-}" \
    "${DOLLHOUSE_HOSTED_MEM_LIMIT+x}" "${DOLLHOUSE_HOSTED_MEM_LIMIT:-}" \
    "${DOLLHOUSE_HOSTED_CPUS+x}" "${DOLLHOUSE_HOSTED_CPUS:-}"
  printf 'import_legacy_set=%s import_legacy=%s postgres_timeout_set=%s postgres_timeout=%s verify_timeout_set=%s verify_timeout=%s ' \
    "${DOLLHOUSE_HOSTED_IMPORT_LEGACY_ENV+x}" "${DOLLHOUSE_HOSTED_IMPORT_LEGACY_ENV:-}" \
    "${DOLLHOUSE_HOSTED_POSTGRES_READY_TIMEOUT+x}" "${DOLLHOUSE_HOSTED_POSTGRES_READY_TIMEOUT:-}" \
    "${DOLLHOUSE_HOSTED_VERIFY_READY_TIMEOUT+x}" "${DOLLHOUSE_HOSTED_VERIFY_READY_TIMEOUT:-}"
  printf 'allowed_hosts_set=%s allowed_hosts=%s trusted_proxies_set=%s trusted_proxies=%s ' \
    "${DOLLHOUSE_HTTP_ALLOWED_HOSTS+x}" "${DOLLHOUSE_HTTP_ALLOWED_HOSTS:-}" "${DOLLHOUSE_TRUSTED_PROXIES+x}" "${DOLLHOUSE_TRUSTED_PROXIES:-}"
  printf 'tls_min_set=%s tls_min=%s internal_tls_set=%s ' \
    "${DOLLHOUSE_TLS_MIN_VERSION+x}" "${DOLLHOUSE_TLS_MIN_VERSION:-}" "${TLS_MIN_VERSION+x}"
  printf 'caddy_access_log_set=%s caddy_access_log=%s caddy_trusted_proxies_set=%s caddy_trusted_proxies=%s ' \
    "${DOLLHOUSE_HOSTED_CADDY_ACCESS_LOG+x}" "${DOLLHOUSE_HOSTED_CADDY_ACCESS_LOG:-}" \
    "${DOLLHOUSE_HOSTED_CADDY_TRUSTED_PROXIES+x}" "${DOLLHOUSE_HOSTED_CADDY_TRUSTED_PROXIES:-}"
  printf 'caddy_image_set=%s caddy_image=%s caddy_data_set=%s caddy_data=%s caddy_config_set=%s caddy_config=%s ' \
    "${DOLLHOUSE_HOSTED_CADDY_IMAGE+x}" "${DOLLHOUSE_HOSTED_CADDY_IMAGE:-}" \
    "${DOLLHOUSE_HOSTED_CADDY_DATA_VOLUME+x}" "${DOLLHOUSE_HOSTED_CADDY_DATA_VOLUME:-}" \
    "${DOLLHOUSE_HOSTED_CADDY_CONFIG_VOLUME+x}" "${DOLLHOUSE_HOSTED_CADDY_CONFIG_VOLUME:-}"
  printf 'registry_mode_set=%s registry_mode=%s runtime_image_set=%s runtime_image=%s migration_image_set=%s migration_image=%s ' \
    "${DOLLHOUSE_HOSTED_IMAGE_MODE+x}" "${DOLLHOUSE_HOSTED_IMAGE_MODE:-}" \
    "${DOLLHOUSE_HOSTED_RUNTIME_IMAGE+x}" "${DOLLHOUSE_HOSTED_RUNTIME_IMAGE:-}" \
    "${DOLLHOUSE_HOSTED_MIGRATION_IMAGE+x}" "${DOLLHOUSE_HOSTED_MIGRATION_IMAGE:-}"
  printf 'legacy_checkpoint_set=%s legacy_checkpoint=%s ' \
    "${DOLLHOUSE_HOSTED_LEGACY_CHECKPOINT+x}" "${DOLLHOUSE_HOSTED_LEGACY_CHECKPOINT:-}"
  printf 'bootstrap_username_set=%s bootstrap_username=%s bootstrap_id_set=%s bootstrap_id=%s ' \
    "${DOLLHOUSE_BOOTSTRAP_GITHUB_USERNAME+x}" "${DOLLHOUSE_BOOTSTRAP_GITHUB_USERNAME:-}" "${DOLLHOUSE_BOOTSTRAP_GITHUB_ID+x}" "${DOLLHOUSE_BOOTSTRAP_GITHUB_ID:-}"
  printf 'auth_provider_set=%s auth_provider=%s auth_issuer_set=%s auth_issuer=%s auth_audience_set=%s auth_audience=%s ' \
    "${DOLLHOUSE_AUTH_PROVIDER+x}" "${DOLLHOUSE_AUTH_PROVIDER:-}" \
    "${DOLLHOUSE_AUTH_ISSUER+x}" "${DOLLHOUSE_AUTH_ISSUER:-}" \
    "${DOLLHOUSE_AUTH_AUDIENCE+x}" "${DOLLHOUSE_AUTH_AUDIENCE:-}"
  printf 'open_dcr_set=%s open_dcr=%s allowlist_required_set=%s allowlist_required=%s auth_generation_set=%s auth_generation=%s oidc_typ_set=%s oidc_typ=%s\n' \
    "${DOLLHOUSE_AUTH_OPEN_DCR+x}" "${DOLLHOUSE_AUTH_OPEN_DCR:-}" \
    "${DOLLHOUSE_AUTH_ALLOWLIST_REQUIRED+x}" "${DOLLHOUSE_AUTH_ALLOWLIST_REQUIRED:-}" \
    "${DOLLHOUSE_AUTH_GENERATION+x}" "${DOLLHOUSE_AUTH_GENERATION:-}" \
    "${DOLLHOUSE_AUTH_OIDC_REQUIRE_TYP+x}" "${DOLLHOUSE_AUTH_OIDC_REQUIRE_TYP:-}"
} >> "${DOLLHOUSE_FAKE_REMOTE_LOG:?}"
mkdir -p "${DOLLHOUSE_HOSTED_DEPLOY_DIR}/portfolio/personas"
printf '%s\n' "${DOLLHOUSE_HOSTED_GIT_REF:-unknown-ref}" > "${DOLLHOUSE_HOSTED_DEPLOY_DIR}/DEPLOYED_REVISION"
date -u +%Y-%m-%dT%H:%M:%SZ > "${DOLLHOUSE_HOSTED_DEPLOY_DIR}/DEPLOYED_AT"
HELPER
  chmod +x "${dest}/scripts/hosted-deploy.sh"
  printf 'cloned-ref=%s\n' "${ref}" >> "${DOLLHOUSE_FAKE_REMOTE_LOG:?}"
  exit 0
fi

exit 0
EOF

  cat > "${FAKE_BIN}/docker" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

printf 'docker %s\n' "$*" >> "${DOLLHOUSE_FAKE_REMOTE_LOG:?}"

if [[ "${1:-}" == "compose" && "${2:-}" == "version" ]]; then
  printf 'Docker Compose version fake\n'
  exit 0
fi

increment_counter() {
  local name="$1"
  local file count

  mkdir -p "${DOLLHOUSE_FAKE_STATE_DIR:?}"
  file="${DOLLHOUSE_FAKE_STATE_DIR}/${name}"
  count="0"
  if [[ -f "${file}" ]]; then
    count="$(cat "${file}")"
  fi
  count=$((count + 1))
  printf '%s\n' "${count}" > "${file}"
  printf '%s\n' "${count}"
}

if [[ "$*" == *"pg_isready"* ]]; then
  attempt="$(increment_counter pg_isready)"
  if [[ "${attempt}" -le "${DOLLHOUSE_FAKE_PG_ISREADY_FAILS:-0}" ]]; then
    exit 1
  fi
  exit 0
fi
if [[ "$*" == *"pg_dump"* ]]; then
  attempt="$(increment_counter pg_dump)"
  cat >/dev/null || true
  if [[ "${attempt}" -le "${DOLLHOUSE_FAKE_PG_DUMP_FAILS:-0}" ]]; then
    printf 'partial sql backup attempt %s\n' "${attempt}"
    exit 42
  fi
  printf 'fake sql backup\n'
  exit 0
fi
if [[ "${1:-}" == "ps" ]]; then
  printf '[hosted-remote] container: dollhousemcp Up 1 minute (healthy)\n'
  printf '[hosted-remote] container: dollhousemcp-postgres Up 1 minute (healthy)\n'
  exit 0
fi

exit 0
EOF

  cat > "${FAKE_BIN}/curl" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

printf 'curl %s\n' "$*" >> "${DOLLHOUSE_FAKE_CURL_LOG:?}"

for arg in "$@"; do
  if [[ "${arg}" == "-w" ]]; then
    printf '%s' "${DOLLHOUSE_FAKE_CURL_MCP_STATUS:-401}"
    exit 0
  fi
done

exit 0
EOF

  chmod +x "${FAKE_BIN}/ssh" "${FAKE_BIN}/ssh-keyscan" "${FAKE_BIN}/ssh-keygen" "${FAKE_BIN}/sleep" "${FAKE_BIN}/git" "${FAKE_BIN}/docker" "${FAKE_BIN}/curl"
}

prepare_existing_deploy() {
  mkdir -p "${DEPLOY_DIR}/portfolio/personas"
  printf 'persona' > "${DEPLOY_DIR}/portfolio/personas/example.md"
  printf 'compose' > "${DEPLOY_DIR}/compose.yml"
  printf 'POSTGRES_PASSWORD=existing\n' > "${DEPLOY_DIR}/.env.production"
  printf 'POSTGRES_PASSWORD=legacy\n' > "${DEPLOY_DIR}/.env"
  : > "${KNOWN_HOSTS_FILE}"

  return 0
}

run_remote() {
  PATH="${FAKE_BIN}:${PATH}" \
  DOLLHOUSE_FAKE_REMOTE_LOG="${REMOTE_LOG}" \
  DOLLHOUSE_FAKE_SSH_LOG="${SSH_LOG}" \
  DOLLHOUSE_FAKE_CURL_LOG="${CURL_LOG}" \
  DOLLHOUSE_FAKE_CURL_MCP_STATUS="${DOLLHOUSE_FAKE_CURL_MCP_STATUS:-401}" \
  DOLLHOUSE_FAKE_GIT_FAIL_REF="${DOLLHOUSE_FAKE_GIT_FAIL_REF:-}" \
  DOLLHOUSE_FAKE_KEYSCAN_EMPTY="${DOLLHOUSE_FAKE_KEYSCAN_EMPTY:-false}" \
  DOLLHOUSE_FAKE_REMOTE_STALE_CADDY_ENV="${DOLLHOUSE_FAKE_REMOTE_STALE_CADDY_ENV:-false}" \
  DOLLHOUSE_FAKE_STATE_DIR="${FAKE_STATE_DIR}" \
  DOLLHOUSE_FAKE_PG_ISREADY_FAILS="${DOLLHOUSE_FAKE_PG_ISREADY_FAILS:-0}" \
  DOLLHOUSE_FAKE_PG_DUMP_FAILS="${DOLLHOUSE_FAKE_PG_DUMP_FAILS:-0}" \
  DOLLHOUSE_REMOTE_SSH_TARGET=root@example.test \
  DOLLHOUSE_REMOTE_KNOWN_HOSTS_FILE="${DOLLHOUSE_TEST_KNOWN_HOSTS_FILE:-${KNOWN_HOSTS_FILE}}" \
  DOLLHOUSE_REMOTE_BACKUP_RETRIES="${DOLLHOUSE_TEST_BACKUP_RETRIES:-3}" \
  DOLLHOUSE_REMOTE_BACKUP_RETRY_DELAY="${DOLLHOUSE_TEST_BACKUP_RETRY_DELAY:-0}" \
  DOLLHOUSE_HOSTED_DEPLOY_DIR="${DOLLHOUSE_TEST_DEPLOY_DIR:-${DEPLOY_DIR}}" \
  DOLLHOUSE_HOSTED_INSTANCE_NAME="${DOLLHOUSE_TEST_INSTANCE_NAME:-${DOLLHOUSE_HOSTED_INSTANCE_NAME:-}}" \
  DOLLHOUSE_HOSTED_MODE="${DOLLHOUSE_TEST_HOSTED_MODE:-${DOLLHOUSE_HOSTED_MODE:-}}" \
  DOLLHOUSE_HOSTED_PROXY_MODE="${DOLLHOUSE_TEST_PROXY_MODE:-${DOLLHOUSE_HOSTED_PROXY_MODE:-}}" \
  DOLLHOUSE_HOSTED_BIND_ADDRESS="${DOLLHOUSE_TEST_BIND_ADDRESS:-${DOLLHOUSE_HOSTED_BIND_ADDRESS:-}}" \
  DOLLHOUSE_HOSTED_HTTP_BIND_PORT="${DOLLHOUSE_TEST_HTTP_BIND_PORT:-${DOLLHOUSE_HOSTED_HTTP_BIND_PORT:-}}" \
  DOLLHOUSE_HOSTED_HTTPS_BIND_PORT="${DOLLHOUSE_TEST_HTTPS_BIND_PORT:-${DOLLHOUSE_HOSTED_HTTPS_BIND_PORT:-}}" \
  DOLLHOUSE_AUTH_PROVIDER="${DOLLHOUSE_TEST_AUTH_PROVIDER:-${DOLLHOUSE_AUTH_PROVIDER:-}}" \
  DOLLHOUSE_AUTH_METHODS="${DOLLHOUSE_TEST_AUTH_METHODS:-${DOLLHOUSE_AUTH_METHODS:-}}" \
  DOLLHOUSE_AUTH_GENERATION="${DOLLHOUSE_TEST_AUTH_GENERATION:-${DOLLHOUSE_AUTH_GENERATION:-}}" \
  DOLLHOUSE_AUTH_OPEN_DCR="${DOLLHOUSE_TEST_AUTH_OPEN_DCR:-${DOLLHOUSE_AUTH_OPEN_DCR:-}}" \
  DOLLHOUSE_AUTH_ALLOWLIST_REQUIRED="${DOLLHOUSE_TEST_AUTH_ALLOWLIST_REQUIRED:-${DOLLHOUSE_AUTH_ALLOWLIST_REQUIRED:-}}" \
  DOLLHOUSE_AUTH_ISSUER="${DOLLHOUSE_TEST_AUTH_ISSUER:-${DOLLHOUSE_AUTH_ISSUER:-}}" \
  DOLLHOUSE_AUTH_AUDIENCE="${DOLLHOUSE_TEST_AUTH_AUDIENCE:-${DOLLHOUSE_AUTH_AUDIENCE:-}}" \
  DOLLHOUSE_AUTH_JWKS_URI="${DOLLHOUSE_TEST_AUTH_JWKS_URI:-${DOLLHOUSE_AUTH_JWKS_URI:-}}" \
  DOLLHOUSE_AUTH_OIDC_REQUIRE_TYP="${DOLLHOUSE_TEST_AUTH_OIDC_REQUIRE_TYP:-${DOLLHOUSE_AUTH_OIDC_REQUIRE_TYP:-}}" \
  DOLLHOUSE_AUTH_ALLOWLIST_SEED_FILE="${DOLLHOUSE_TEST_AUTH_ALLOWLIST_SEED_FILE:-${DOLLHOUSE_AUTH_ALLOWLIST_SEED_FILE:-}}" \
  DOLLHOUSE_HTTP_PORT="${DOLLHOUSE_TEST_MCP_PORT:-${DOLLHOUSE_HTTP_PORT:-}}" \
  DOLLHOUSE_HOSTED_IMAGE_TAG="${DOLLHOUSE_TEST_IMAGE_TAG:-${DOLLHOUSE_HOSTED_IMAGE_TAG:-}}" \
  DOLLHOUSE_HOSTED_MEM_LIMIT="${DOLLHOUSE_TEST_MEM_LIMIT:-${DOLLHOUSE_HOSTED_MEM_LIMIT:-}}" \
  DOLLHOUSE_HOSTED_CPUS="${DOLLHOUSE_TEST_CPUS:-${DOLLHOUSE_HOSTED_CPUS:-}}" \
  DOLLHOUSE_HOSTED_IMPORT_LEGACY_ENV="${DOLLHOUSE_TEST_IMPORT_LEGACY_ENV:-${DOLLHOUSE_HOSTED_IMPORT_LEGACY_ENV:-}}" \
  DOLLHOUSE_HOSTED_POSTGRES_READY_TIMEOUT="${DOLLHOUSE_TEST_POSTGRES_READY_TIMEOUT:-${DOLLHOUSE_HOSTED_POSTGRES_READY_TIMEOUT:-}}" \
  DOLLHOUSE_HOSTED_VERIFY_READY_TIMEOUT="${DOLLHOUSE_TEST_VERIFY_READY_TIMEOUT:-${DOLLHOUSE_HOSTED_VERIFY_READY_TIMEOUT:-}}" \
  DOLLHOUSE_HTTP_ALLOWED_HOSTS="${DOLLHOUSE_TEST_ALLOWED_HOSTS:-${DOLLHOUSE_HTTP_ALLOWED_HOSTS:-}}" \
  DOLLHOUSE_TRUSTED_PROXIES="${DOLLHOUSE_TEST_TRUSTED_PROXIES:-${DOLLHOUSE_TRUSTED_PROXIES:-}}" \
  DOLLHOUSE_BOOTSTRAP_GITHUB_USERNAME="${DOLLHOUSE_TEST_BOOTSTRAP_GITHUB_USERNAME:-${DOLLHOUSE_BOOTSTRAP_GITHUB_USERNAME:-}}" \
  DOLLHOUSE_BOOTSTRAP_GITHUB_ID="${DOLLHOUSE_TEST_BOOTSTRAP_GITHUB_ID:-${DOLLHOUSE_BOOTSTRAP_GITHUB_ID:-}}" \
  DOLLHOUSE_HOSTED_HOSTNAME=mcp.example.com \
  DOLLHOUSE_HOSTED_GIT_URL="${DOLLHOUSE_TEST_GIT_URL:-https://github.com/DollhouseMCP/mcp-server.git}" \
  DOLLHOUSE_HOSTED_GIT_REF="${DOLLHOUSE_TEST_GIT_REF:-codex/test-ref}" \
    bash "${REMOTE_DEPLOY}" "$@"
}

write_fake_commands
prepare_existing_deploy

unset DOLLHOUSE_TLS_MIN_VERSION
log "checking dry-run does not open ssh"
DRY_OUTPUT="${TMP_ROOT}/dry-run.out"
run_remote --dry-run update > "${DRY_OUTPUT}"
assert_contains "${DRY_OUTPUT}" "dry-run: would connect to root@example.test"
assert_contains "${DRY_OUTPUT}" "instance=remote-deploy"
[[ ! -s "${SSH_LOG}" ]] || fail "dry-run should not call ssh"

log "checking remote canary derives instance from deploy dir"
CANARY_DRY_OUTPUT="${TMP_ROOT}/canary-dry-run.out"
DOLLHOUSE_TEST_DEPLOY_DIR="${TMP_ROOT}/dollhousemcp-canary" \
DOLLHOUSE_TEST_HOSTED_MODE=lan \
DOLLHOUSE_TEST_HTTP_BIND_PORT=3100 \
  run_remote --dry-run update > "${CANARY_DRY_OUTPUT}"
assert_contains "${CANARY_DRY_OUTPUT}" "deploy_dir=${TMP_ROOT}/dollhousemcp-canary"
assert_contains "${CANARY_DRY_OUTPUT}" "instance=dollhousemcp-canary"
assert_contains "${CANARY_DRY_OUTPUT}" "hosted overrides mode=lan"
assert_contains "${CANARY_DRY_OUTPUT}" "would check http://mcp.example.com:3100/healthz"

log "checking host key enrollment dry-run"
ENROLL_DRY_OUTPUT="${TMP_ROOT}/enroll-dry-run.out"
run_remote --dry-run enroll-host > "${ENROLL_DRY_OUTPUT}"
assert_contains "${ENROLL_DRY_OUTPUT}" "dry-run: would scan SSH host keys for example.test"
assert_contains "${ENROLL_DRY_OUTPUT}" "dry-run: would not write without --accept-host-key"

log "checking host key enrollment preview"
: > "${SSH_LOG}"
: > "${KNOWN_HOSTS_FILE}"
ENROLL_PREVIEW_OUTPUT="${TMP_ROOT}/enroll-preview.out"
run_remote enroll-host > "${ENROLL_PREVIEW_OUTPUT}"
assert_contains "${SSH_LOG}" "ssh-keyscan -T 10 example.test"
assert_contains "${ENROLL_PREVIEW_OUTPUT}" "host key fingerprint(s) for example.test"
assert_contains "${ENROLL_PREVIEW_OUTPUT}" "not writing host key"
[[ ! -s "${KNOWN_HOSTS_FILE}" ]] || fail "enroll-host preview should not write known_hosts"

log "checking host key enrollment write"
: > "${SSH_LOG}"
ENROLL_WRITE_OUTPUT="${TMP_ROOT}/enroll-write.out"
run_remote --accept-host-key enroll-host > "${ENROLL_WRITE_OUTPUT}"
assert_contains "${ENROLL_WRITE_OUTPUT}" "wrote example.test to ${KNOWN_HOSTS_FILE}"
assert_contains "${KNOWN_HOSTS_FILE}" "example.test ssh-ed25519 AAAATESTKEY"

log "checking empty host key scan failure"
KEYSCAN_EMPTY_OUTPUT="${TMP_ROOT}/keyscan-empty.out"
if DOLLHOUSE_TEST_KNOWN_HOSTS_FILE="${TMP_ROOT}/empty-known-hosts" DOLLHOUSE_FAKE_KEYSCAN_EMPTY=true run_remote enroll-host > "${KEYSCAN_EMPTY_OUTPUT}" 2>&1; then
  fail "empty host key scan unexpectedly succeeded"
fi
assert_contains "${KEYSCAN_EMPTY_OUTPUT}" "ssh-keyscan returned no host keys for example.test"

log "checking host key enrollment with custom port"
PORT_KNOWN_HOSTS="${TMP_ROOT}/port-known-hosts"
PORT_ENROLL_OUTPUT="${TMP_ROOT}/port-enroll.out"
: > "${SSH_LOG}"
DOLLHOUSE_REMOTE_SSH_PORT=2222 DOLLHOUSE_TEST_KNOWN_HOSTS_FILE="${PORT_KNOWN_HOSTS}" run_remote --accept-host-key enroll-host > "${PORT_ENROLL_OUTPUT}"
assert_contains "${SSH_LOG}" "ssh-keyscan -T 10 -p 2222 example.test"
assert_contains "${PORT_ENROLL_OUTPUT}" "wrote [example.test]:2222 to ${PORT_KNOWN_HOSTS}"
assert_contains "${PORT_KNOWN_HOSTS}" "[example.test]:2222 ssh-ed25519 AAAATESTKEY"

log "checking remote update wrapper"
reset_fake_state
OUTPUT="${TMP_ROOT}/update.out"
run_remote update > "${OUTPUT}"
assert_contains "${SSH_LOG}" "target=root@example.test"
assert_contains "${SSH_LOG}" "StrictHostKeyChecking=yes"
assert_contains "${SSH_LOG}" "UserKnownHostsFile=${KNOWN_HOSTS_FILE}"
assert_not_contains "${SSH_LOG}" "StrictHostKeyChecking=accept-new"
assert_contains "${REMOTE_LOG}" "git clone --depth 1 --branch codex/test-ref"
assert_contains "${REMOTE_LOG}" "${EXPECTED_HOSTED_ACTION}"
assert_contains "${REMOTE_LOG}" "hostname_set=x hostname=mcp.example.com public_url_set= public_url= instance_set= instance= mode_set= mode= http_port_set= http_port="
assert_contains "${REMOTE_LOG}" "pg_dump"
assert_contains "${OUTPUT}" "backed up .env.production"
assert_contains "${OUTPUT}" "creating database backup"
assert_contains "${OUTPUT}" "remote deployment wrapper verification passed"
assert_contains "${CURL_LOG}" "https://mcp.example.com/healthz"
assert_contains "${CURL_LOG}" "https://mcp.example.com/readyz"
assert_contains "${CURL_LOG}" "https://mcp.example.com/mcp"
assert_contains "${DEPLOY_DIR}/DEPLOYED_REVISION" "codex/test-ref"

latest_db_backup="$(find "${DEPLOY_DIR}/backups" -name 'pre-remote-update-*.sql' -print | head -n 1)"
[[ -n "${latest_db_backup}" ]] || fail "expected database backup"
assert_contains "${latest_db_backup}" "fake sql backup"

log "checking remote effective public URL drives local verification"
reset_fake_state
: > "${CURL_LOG}"
cat > "${DEPLOY_DIR}/.env.production" <<'EOF'
POSTGRES_PASSWORD=existing
DOLLHOUSE_HOSTED_MODE=lan
DOLLHOUSE_HOSTED_HTTP_BIND_PORT=3000
DOLLHOUSE_PUBLIC_BASE_URL=http://mcp.example.com:3000
EOF
PERSISTED_URL_OUTPUT="${TMP_ROOT}/persisted-url.out"
run_remote --skip-backup update > "${PERSISTED_URL_OUTPUT}"
assert_contains "${PERSISTED_URL_OUTPUT}" "effective public URL: http://mcp.example.com:3000"
assert_contains "${PERSISTED_URL_OUTPUT}" "using remote effective public URL for verification: http://mcp.example.com:3000"
assert_contains "${CURL_LOG}" "http://mcp.example.com:3000/healthz"
assert_contains "${CURL_LOG}" "http://mcp.example.com:3000/readyz"
assert_contains "${CURL_LOG}" "http://mcp.example.com:3000/mcp"
assert_not_contains "${CURL_LOG}" "https://mcp.example.com/healthz"

log "checking remote canary overrides reach hosted helper"
reset_fake_state
CANARY_UPDATE_OUTPUT="${TMP_ROOT}/canary-update.out"
DOLLHOUSE_TEST_DEPLOY_DIR="${TMP_ROOT}/dollhousemcp-canary" \
DOLLHOUSE_TEST_HOSTED_MODE=lan \
DOLLHOUSE_TEST_HTTP_BIND_PORT=3100 \
  run_remote --skip-backup update > "${CANARY_UPDATE_OUTPUT}"
assert_contains "${REMOTE_LOG}" "deploy=${TMP_ROOT}/dollhousemcp-canary"
assert_contains "${REMOTE_LOG}" "instance_set= instance="
assert_contains "${REMOTE_LOG}" "mode_set=x mode=lan"
assert_contains "${REMOTE_LOG}" "http_port_set=x http_port=3100"
assert_contains "${CURL_LOG}" "http://mcp.example.com:3100/healthz"

log "checking remote host allowlist and proxy overrides reach hosted helper"
reset_fake_state
HOST_PROXY_OUTPUT="${TMP_ROOT}/host-proxy-overrides.out"
DOLLHOUSE_TEST_ALLOWED_HOSTS=localhost,127.0.0.1,mcp.example.com,alt.example.com \
DOLLHOUSE_TEST_TRUSTED_PROXIES=10.0.0.0/8,172.16.0.0/12 \
  DOLLHOUSE_TLS_MIN_VERSION=TLSv1.3 \
  DOLLHOUSE_HOSTED_CADDY_ACCESS_LOG=true \
  DOLLHOUSE_HOSTED_CADDY_TRUSTED_PROXIES=173.245.48.0/20,2606:4700::/32 \
  run_remote --skip-backup update > "${HOST_PROXY_OUTPUT}"
assert_contains "${REMOTE_LOG}" "allowed_hosts_set=x allowed_hosts=localhost,127.0.0.1,mcp.example.com,alt.example.com"
assert_contains "${REMOTE_LOG}" "trusted_proxies_set=x trusted_proxies=10.0.0.0/8,172.16.0.0/12"
assert_contains "${REMOTE_LOG}" "tls_min_set=x tls_min=TLSv1.3 internal_tls_set= "
assert_contains "${REMOTE_LOG}" "caddy_access_log_set=x caddy_access_log=true"
assert_contains "${REMOTE_LOG}" "caddy_trusted_proxies_set=x caddy_trusted_proxies=173.245.48.0/20,2606:4700::/32"

log "checking stale remote Caddy environment is cleared before hosted helper"
reset_fake_state
DOLLHOUSE_FAKE_REMOTE_STALE_CADDY_ENV=true \
  run_remote --skip-backup update > "${TMP_ROOT}/stale-caddy-env.out"
assert_contains "${REMOTE_LOG}" "caddy_access_log_set= caddy_access_log= caddy_trusted_proxies_set= caddy_trusted_proxies="
assert_not_contains "${REMOTE_LOG}" "caddy_access_log=stale"
assert_contains "${REMOTE_LOG}" "tls_min_set= tls_min= internal_tls_set= "
for invalid in '' TLSv1.0 tlsv1.3 $'TLSv1.2\n'; do
  if DOLLHOUSE_TLS_MIN_VERSION="${invalid}" run_remote --dry-run update > "${TMP_ROOT}/bad-floor" 2>&1; then
    fail "forwarded invalid TLS minimum"
  fi
  assert_contains "${TMP_ROOT}/bad-floor" 'DOLLHOUSE_TLS_MIN_VERSION must be'
done
if DOLLHOUSE_TLS_MIN_VERSION=TLSv1.3 run_remote --proxy-mode caddy-http --dry-run update > "${TMP_ROOT}/bad-floor" 2>&1; then
  fail "forwarded strict TLS for caddy-http"
fi
assert_contains "${TMP_ROOT}/bad-floor" 'TLSv1.3 requires caddy-tls'
assert_contains "${REMOTE_LOG}" "legacy_checkpoint_set= legacy_checkpoint="
assert_not_contains "${REMOTE_LOG}" "/stale-checkpoint"
assert_not_contains "${REMOTE_LOG}" "caddy_trusted_proxies=198.51.100.0/24"
assert_contains "${REMOTE_LOG}" "caddy_image_set= caddy_image= caddy_data_set= caddy_data= caddy_config_set= caddy_config="

log "checking remote Caddy image and volume selection"
CADDY_TEST_IMAGE="registry.example.test/team/caddy@sha256:$(printf 'a%.0s' {1..64})"
CADDY_OTHER_IMAGE="registry.example.test/team/caddy@sha256:$(printf 'b%.0s' {1..64})"
DOLLHOUSE_FAKE_VALIDATION="${REPO_ROOT}/scripts/hosted-deploy/validation.sh"
export DOLLHOUSE_FAKE_VALIDATION
reset_fake_state
DOLLHOUSE_FAKE_VALIDATE_CADDY=true \
DOLLHOUSE_TEST_DEPLOY_DIR="${TMP_ROOT}/fresh-caddy" \
DOLLHOUSE_HOSTED_CADDY_IMAGE="${CADDY_TEST_IMAGE}" \
DOLLHOUSE_HOSTED_CADDY_DATA_VOLUME=fixture_data \
DOLLHOUSE_HOSTED_CADDY_CONFIG_VOLUME=fixture_config \
  run_remote --skip-backup install > "${TMP_ROOT}/fresh-caddy.out"
assert_contains "${REMOTE_LOG}" "caddy_image_set=x caddy_image=${CADDY_TEST_IMAGE} caddy_data_set=x caddy_data=fixture_data caddy_config_set=x caddy_config=fixture_config"

cp "${DEPLOY_DIR}/.env.production" "${TMP_ROOT}/original.env"
printf 'DOLLHOUSE_HOSTED_CADDY_IMAGE=%s\nDOLLHOUSE_HOSTED_CADDY_DATA_VOLUME=persist_data\nDOLLHOUSE_HOSTED_CADDY_CONFIG_VOLUME=persist_config\n' "${CADDY_TEST_IMAGE}" >> "${DEPLOY_DIR}/.env.production"
cp "${DEPLOY_DIR}/.env.production" "${TMP_ROOT}/expected.env"
reset_fake_state
DOLLHOUSE_FAKE_VALIDATE_CADDY=true DOLLHOUSE_FAKE_REMOTE_STALE_CADDY_ENV=true \
  run_remote --skip-backup update > "${TMP_ROOT}/caddy-fallback.out"
assert_contains "${REMOTE_LOG}" "caddy_image_set= caddy_image= caddy_data_set= caddy_data= caddy_config_set= caddy_config="
cmp -s "${DEPLOY_DIR}/.env.production" "${TMP_ROOT}/expected.env" || fail "fallback changed persisted Caddy selection"
reset_fake_state
DOLLHOUSE_FAKE_VALIDATE_CADDY=true DOLLHOUSE_HOSTED_CADDY_IMAGE="${CADDY_OTHER_IMAGE}" \
  run_remote --skip-backup update > "${TMP_ROOT}/caddy-partial.out"
assert_contains "${REMOTE_LOG}" "caddy_image_set=x caddy_image=${CADDY_OTHER_IMAGE} caddy_data_set= caddy_data= caddy_config_set= caddy_config="
reset_fake_state
DOLLHOUSE_FAKE_VALIDATE_CADDY=true DOLLHOUSE_HOSTED_CADDY_IMAGE="${CADDY_OTHER_IMAGE}" \
DOLLHOUSE_HOSTED_CADDY_DATA_VOLUME=other_data DOLLHOUSE_HOSTED_CADDY_CONFIG_VOLUME=other_config \
  run_remote --skip-backup update > "${TMP_ROOT}/caddy-override.out"
assert_contains "${REMOTE_LOG}" "caddy_image_set=x caddy_image=${CADDY_OTHER_IMAGE} caddy_data_set=x caddy_data=other_data caddy_config_set=x caddy_config=other_config"

sentinel="${TMP_ROOT}/injection-sentinel"
for invalid in 'caddy:latest' "\$(touch ${sentinel})" "\`touch ${sentinel}\`" "registry.example.test/'quote" $'registry.example.test/team/caddy\ninvalid'; do
  reset_fake_state
  if DOLLHOUSE_FAKE_VALIDATE_CADDY=true DOLLHOUSE_HOSTED_CADDY_IMAGE="${invalid}" \
    DOLLHOUSE_HOSTED_CADDY_DATA_VOLUME=fixture_data DOLLHOUSE_HOSTED_CADDY_CONFIG_VOLUME=fixture_config \
      run_remote --skip-backup update > "${TMP_ROOT}/invalid-caddy.out" 2>&1; then
    fail "invalid remote Caddy image unexpectedly accepted"
  fi
  assert_contains "${TMP_ROOT}/invalid-caddy.out" 'DOLLHOUSE_HOSTED_CADDY_IMAGE must be a registry/repository@sha256 digest reference'
done
for invalid in 'bad/name' '-leading' $'bad\nname' 'other_config'; do
  reset_fake_state
  if DOLLHOUSE_FAKE_VALIDATE_CADDY=true DOLLHOUSE_HOSTED_CADDY_IMAGE="${CADDY_TEST_IMAGE}" \
    DOLLHOUSE_HOSTED_CADDY_DATA_VOLUME="${invalid}" DOLLHOUSE_HOSTED_CADDY_CONFIG_VOLUME=other_config \
      run_remote --skip-backup update > "${TMP_ROOT}/invalid-caddy-volume.out" 2>&1; then
    fail "invalid remote Caddy volume unexpectedly accepted"
  fi
done
[[ ! -e "${sentinel}" ]] || fail "remote Caddy input executed"
cp "${TMP_ROOT}/original.env" "${DEPLOY_DIR}/.env.production"

log "checking registry selection transport and persisted fallback"
REG_RUNTIME="registry.example.test/team/runtime@sha256:$(printf 'c%.0s' {1..64})"
REG_MIGRATION="registry.example.test/team/migration@sha256:$(printf 'd%.0s' {1..64})"
reset_fake_state
DOLLHOUSE_FAKE_VALIDATE_REGISTRY=true DOLLHOUSE_HOSTED_IMAGE_MODE=registry \
DOLLHOUSE_HOSTED_RUNTIME_IMAGE="${REG_RUNTIME}" DOLLHOUSE_HOSTED_MIGRATION_IMAGE="${REG_MIGRATION}" \
  run_remote --skip-backup update > "${TMP_ROOT}/registry-explicit.out"
assert_contains "${REMOTE_LOG}" "registry_mode_set=x registry_mode=registry runtime_image_set=x runtime_image=${REG_RUNTIME} migration_image_set=x migration_image=${REG_MIGRATION}"
cp "${DEPLOY_DIR}/.env.production" "${TMP_ROOT}/registry-original.env"
printf 'DOLLHOUSE_HOSTED_IMAGE_MODE=registry\nDOLLHOUSE_HOSTED_RUNTIME_IMAGE=%s\nDOLLHOUSE_HOSTED_MIGRATION_IMAGE=%s\n' "${REG_RUNTIME}" "${REG_MIGRATION}" >> "${DEPLOY_DIR}/.env.production"
cp "${DEPLOY_DIR}/.env.production" "${TMP_ROOT}/registry-expected.env"
reset_fake_state
DOLLHOUSE_FAKE_VALIDATE_REGISTRY=true DOLLHOUSE_FAKE_REMOTE_STALE_REGISTRY_ENV=true run_remote --skip-backup update > "${TMP_ROOT}/registry-fallback.out"
assert_contains "${REMOTE_LOG}" 'registry_mode_set= registry_mode= runtime_image_set= runtime_image= migration_image_set= migration_image='
cmp -s "${DEPLOY_DIR}/.env.production" "${TMP_ROOT}/registry-expected.env" || fail "registry fallback altered persisted selection"
reset_fake_state
if DOLLHOUSE_FAKE_VALIDATE_REGISTRY=true DOLLHOUSE_HOSTED_IMAGE_MODE=registry \
  DOLLHOUSE_HOSTED_RUNTIME_IMAGE='invalid:latest' DOLLHOUSE_HOSTED_MIGRATION_IMAGE="${REG_MIGRATION}" \
  run_remote --skip-backup update > "${TMP_ROOT}/registry-invalid.out" 2>&1; then
  fail "invalid registry selector accepted"
fi
for invalid in "\$(touch ${sentinel})" "registry.example.test/'quote" $'registry.example.test/team/runtime\ninvalid'; do
  reset_fake_state
  if DOLLHOUSE_FAKE_VALIDATE_REGISTRY=true DOLLHOUSE_HOSTED_IMAGE_MODE=registry \
    DOLLHOUSE_HOSTED_RUNTIME_IMAGE="${invalid}" DOLLHOUSE_HOSTED_MIGRATION_IMAGE="${REG_MIGRATION}" \
    run_remote --skip-backup update > "${TMP_ROOT}/registry-invalid.out" 2>&1; then
    fail "unsafe registry selector accepted"
  fi
done
[[ ! -e "${sentinel}" ]] || fail "registry selector executed"
cp "${TMP_ROOT}/registry-original.env" "${DEPLOY_DIR}/.env.production"

log "checking remote runtime overrides reach hosted helper"
reset_fake_state
RUNTIME_OVERRIDE_OUTPUT="${TMP_ROOT}/runtime-overrides.out"
DOLLHOUSE_TEST_MCP_PORT=3333 \
DOLLHOUSE_TEST_IMAGE_TAG=dollhousemcp/custom:alpha \
DOLLHOUSE_TEST_MEM_LIMIT=4g \
DOLLHOUSE_TEST_CPUS=1.5 \
DOLLHOUSE_TEST_IMPORT_LEGACY_ENV=false \
DOLLHOUSE_TEST_POSTGRES_READY_TIMEOUT=120 \
DOLLHOUSE_TEST_VERIFY_READY_TIMEOUT=90 \
  run_remote --skip-backup update > "${RUNTIME_OVERRIDE_OUTPUT}"
assert_contains "${REMOTE_LOG}" "mcp_port_set=x mcp_port=3333"
assert_contains "${REMOTE_LOG}" "image_tag_set=x image_tag=dollhousemcp/custom:alpha"
assert_contains "${REMOTE_LOG}" "mem_set=x mem=4g"
assert_contains "${REMOTE_LOG}" "cpus_set=x cpus=1.5"
assert_contains "${REMOTE_LOG}" "import_legacy_set=x import_legacy=false"
assert_contains "${REMOTE_LOG}" "postgres_timeout_set=x postgres_timeout=120"
assert_contains "${REMOTE_LOG}" "verify_timeout_set=x verify_timeout=90"

log "checking explicit remote instance override reaches hosted helper"
reset_fake_state
EXPLICIT_INSTANCE_OUTPUT="${TMP_ROOT}/explicit-instance.out"
DOLLHOUSE_TEST_INSTANCE_NAME=dollhousemcp-canary \
  run_remote --skip-backup update > "${EXPLICIT_INSTANCE_OUTPUT}"
assert_contains "${REMOTE_LOG}" "instance_set=x instance=dollhousemcp-canary"

log "checking remote bootstrap overrides reach hosted helper"
reset_fake_state
BOOTSTRAP_OUTPUT="${TMP_ROOT}/bootstrap-admin.out"
DOLLHOUSE_TEST_BOOTSTRAP_GITHUB_USERNAME=octocat \
DOLLHOUSE_TEST_BOOTSTRAP_GITHUB_ID=184286 \
  run_remote --skip-backup bootstrap-admin > "${BOOTSTRAP_OUTPUT}"
assert_contains "${REMOTE_LOG}" "hosted action=bootstrap-admin"
assert_contains "${REMOTE_LOG}" "bootstrap_username_set=x bootstrap_username=octocat"
assert_contains "${REMOTE_LOG}" "bootstrap_id_set=x bootstrap_id=184286"

log "checking remote enterprise OIDC auth overrides reach hosted helper"
reset_fake_state
OIDC_REMOTE_OUTPUT="${TMP_ROOT}/oidc-remote.out"
DOLLHOUSE_TEST_DEPLOY_DIR="${TMP_ROOT}/remote-oidc-deploy" \
DOLLHOUSE_TEST_HOSTED_MODE=enterprise \
DOLLHOUSE_TEST_AUTH_PROVIDER=oidc \
DOLLHOUSE_TEST_AUTH_ISSUER=https://login.example.test \
DOLLHOUSE_TEST_AUTH_AUDIENCE=dollhouse-enterprise \
DOLLHOUSE_TEST_AUTH_JWKS_URI=https://login.example.test/.well-known/jwks.json \
DOLLHOUSE_TEST_AUTH_OIDC_REQUIRE_TYP=true \
DOLLHOUSE_TEST_AUTH_OPEN_DCR=false \
DOLLHOUSE_TEST_AUTH_ALLOWLIST_REQUIRED=true \
DOLLHOUSE_TEST_AUTH_GENERATION=7 \
  run_remote --skip-backup update > "${OIDC_REMOTE_OUTPUT}"
assert_contains "${REMOTE_LOG}" "deploy=${TMP_ROOT}/remote-oidc-deploy"
assert_contains "${REMOTE_LOG}" "mode_set=x mode=enterprise"
assert_contains "${REMOTE_LOG}" "auth_provider_set=x auth_provider=oidc"
assert_contains "${REMOTE_LOG}" "auth_issuer_set=x auth_issuer=https://login.example.test"
assert_contains "${REMOTE_LOG}" "auth_audience_set=x auth_audience=dollhouse-enterprise"
assert_contains "${REMOTE_LOG}" "open_dcr_set=x open_dcr=false"
assert_contains "${REMOTE_LOG}" "allowlist_required_set=x allowlist_required=true"
assert_contains "${REMOTE_LOG}" "auth_generation_set=x auth_generation=7"
assert_contains "${REMOTE_LOG}" "oidc_typ_set=x oidc_typ=true"

log "checking postgres readiness retry"
reset_fake_state
READINESS_RETRY_OUTPUT="${TMP_ROOT}/readiness-retry.out"
DOLLHOUSE_FAKE_PG_ISREADY_FAILS=1
DOLLHOUSE_TEST_BACKUP_RETRIES=2
run_remote update > "${READINESS_RETRY_OUTPUT}" 2>&1
unset DOLLHOUSE_FAKE_PG_ISREADY_FAILS DOLLHOUSE_TEST_BACKUP_RETRIES
assert_contains "${READINESS_RETRY_OUTPUT}" "postgres not ready for backup attempt 1/2"
assert_contains "${READINESS_RETRY_OUTPUT}" "postgres ready for backup on attempt 2/2"
assert_contains "${REMOTE_LOG}" "${EXPECTED_HOSTED_ACTION}"

log "checking postgres readiness exponential backoff"
reset_fake_state
READINESS_BACKOFF_OUTPUT="${TMP_ROOT}/readiness-backoff.out"
DOLLHOUSE_FAKE_PG_ISREADY_FAILS=2
DOLLHOUSE_TEST_BACKUP_RETRIES=3
DOLLHOUSE_TEST_BACKUP_RETRY_DELAY=2
run_remote update > "${READINESS_BACKOFF_OUTPUT}" 2>&1
unset DOLLHOUSE_FAKE_PG_ISREADY_FAILS DOLLHOUSE_TEST_BACKUP_RETRIES DOLLHOUSE_TEST_BACKUP_RETRY_DELAY
assert_contains "${READINESS_BACKOFF_OUTPUT}" "postgres not ready for backup attempt 1/3; retrying in 2s"
assert_contains "${READINESS_BACKOFF_OUTPUT}" "postgres not ready for backup attempt 2/3; retrying in 4s"
assert_contains "${READINESS_BACKOFF_OUTPUT}" "postgres ready for backup on attempt 3/3"
assert_contains "${REMOTE_LOG}" "sleep 2"
assert_contains "${REMOTE_LOG}" "sleep 4"
assert_contains "${REMOTE_LOG}" "${EXPECTED_HOSTED_ACTION}"

log "checking pg_dump retry quarantines partial backup"
reset_fake_state
rm -R "${DEPLOY_DIR}/backups" 2>/dev/null || true
DUMP_RETRY_OUTPUT="${TMP_ROOT}/dump-retry.out"
DOLLHOUSE_FAKE_PG_DUMP_FAILS=1
DOLLHOUSE_TEST_BACKUP_RETRIES=2
run_remote update > "${DUMP_RETRY_OUTPUT}" 2>&1
unset DOLLHOUSE_FAKE_PG_DUMP_FAILS DOLLHOUSE_TEST_BACKUP_RETRIES
assert_contains "${DUMP_RETRY_OUTPUT}" "partial database backup from attempt 1 moved"
assert_contains "${DUMP_RETRY_OUTPUT}" "database backup attempt 1/2 failed"
assert_contains "${REMOTE_LOG}" "${EXPECTED_HOSTED_ACTION}"
partial_backup="$(find "${DEPLOY_DIR}/backups" -name 'pre-remote-update-*.sql.failed-attempt-1' -print | head -n 1)"
[[ -n "${partial_backup}" ]] || fail "expected quarantined partial backup"
assert_contains "${partial_backup}" "partial sql backup attempt 1"
successful_retry_backup="$(find "${DEPLOY_DIR}/backups" -name 'pre-remote-update-*.sql' -print | head -n 1)"
[[ -n "${successful_retry_backup}" ]] || fail "expected successful retry backup"
assert_contains "${successful_retry_backup}" "fake sql backup"

log "checking permanent postgres readiness failure"
reset_fake_state
rm -R "${DEPLOY_DIR}/backups" 2>/dev/null || true
READINESS_FAIL_OUTPUT="${TMP_ROOT}/readiness-fail.out"
DOLLHOUSE_FAKE_PG_ISREADY_FAILS=9
DOLLHOUSE_TEST_BACKUP_RETRIES=2
if run_remote update > "${READINESS_FAIL_OUTPUT}" 2>&1; then
  fail "permanent postgres readiness failure unexpectedly succeeded"
fi
unset DOLLHOUSE_FAKE_PG_ISREADY_FAILS DOLLHOUSE_TEST_BACKUP_RETRIES
assert_contains "${READINESS_FAIL_OUTPUT}" "postgres is not ready for pre-update backup after 2 attempt(s)"
assert_not_contains "${REMOTE_LOG}" "pg_dump"
assert_not_contains "${REMOTE_LOG}" "hosted action=update"

log "checking permanent pg_dump failure blocks update"
reset_fake_state
rm -R "${DEPLOY_DIR}/backups" 2>/dev/null || true
DUMP_FAIL_OUTPUT="${TMP_ROOT}/dump-fail.out"
DOLLHOUSE_FAKE_PG_DUMP_FAILS=9
DOLLHOUSE_TEST_BACKUP_RETRIES=2
if run_remote update > "${DUMP_FAIL_OUTPUT}" 2>&1; then
  fail "permanent pg_dump failure unexpectedly succeeded"
fi
unset DOLLHOUSE_FAKE_PG_DUMP_FAILS DOLLHOUSE_TEST_BACKUP_RETRIES
assert_contains "${DUMP_FAIL_OUTPUT}" "failed to create database backup"
assert_contains "${DUMP_FAIL_OUTPUT}" "after 2 attempt(s)"
assert_not_contains "${REMOTE_LOG}" "hosted action=update"
partial_count="$(
  find "${DEPLOY_DIR}/backups" -name 'pre-remote-update-*.sql.failed-attempt-*' -print |
    wc -l |
    tr -d ' '
)"
[[ "${partial_count}" == "2" ]] || fail "expected 2 quarantined partial backups, got ${partial_count}"
success_count="$(
  find "${DEPLOY_DIR}/backups" -name 'pre-remote-update-*.sql' -print |
    wc -l |
    tr -d ' '
)"
if [[ "${success_count}" != "0" ]]; then
  fail "expected no finalized backup after permanent pg_dump failure, got ${success_count}"
fi

log "checking legacy handoff standard backups and exact checkpoint forwarding"
reset_fake_state
rm -R "${DEPLOY_DIR}/backups" 2>/dev/null || true
legacy_checkpoint="${TMP_ROOT}/checkpoint with 'quotes' and \$(literal)"
DOLLHOUSE_HOSTED_LEGACY_CHECKPOINT="${legacy_checkpoint}" DOLLHOUSE_FAKE_REMOTE_STALE_CADDY_ENV=true \
  run_remote legacy-offline-update > "${TMP_ROOT}/legacy-backup.out"
assert_contains "${REMOTE_LOG}" 'hosted action=legacy-offline-update'
assert_contains "${REMOTE_LOG}" "legacy_checkpoint_set=x legacy_checkpoint=${legacy_checkpoint}"
assert_not_contains "${REMOTE_LOG}" '/stale-checkpoint'
node - "${DEPLOY_DIR}/backups" "${REMOTE_LOG}" <<'NODE'
const fs = require('fs');
const assert = require('node:assert/strict');
const files = fs.readdirSync(process.argv[2]);
for (const prefix of ['env.pre-remote-legacy-offline-update-', 'env.production.pre-remote-legacy-offline-update-', 'pre-remote-legacy-offline-update-']) {
  const matches = files.filter(name => name.startsWith(prefix));
  assert.equal(matches.length, 1, `one standard backup for ${prefix}`);
  const path = `${process.argv[2]}/${matches[0]}`;
  assert.equal(fs.statSync(path).mode & 0o777, 0o600);
  assert.ok(fs.statSync(path).size > 0);
}
const log = fs.readFileSync(process.argv[3], 'utf8');
const dump = log.indexOf('pg_dump');
const clone = log.indexOf('git clone');
const helper = log.indexOf('hosted action=legacy-offline-update');
assert.ok(dump >= 0 && dump < clone && clone < helper, 'backup before clone and helper');
NODE

log "checking legacy handoff cannot skip backups or inherit a checkpoint"
for bad in '' relative $'/absolute\ninvalid'; do
  reset_fake_state
  : > "${SSH_LOG}"
  if DOLLHOUSE_HOSTED_LEGACY_CHECKPOINT="${bad}" run_remote legacy-offline-update > "${TMP_ROOT}/legacy-input.out" 2>&1; then
    fail 'legacy handoff accepted a missing or invalid checkpoint'
  fi
  assert_contains "${TMP_ROOT}/legacy-input.out" 'requires an explicit absolute'
  [[ ! -s "${SSH_LOG}" ]] || fail 'invalid checkpoint reached SSH'
done
reset_fake_state
: > "${SSH_LOG}"
if DOLLHOUSE_HOSTED_LEGACY_CHECKPOINT="${legacy_checkpoint}" run_remote --skip-backup legacy-offline-update > "${TMP_ROOT}/legacy-skip.out" 2>&1; then
  fail 'legacy handoff skipped its standard backup'
fi
assert_contains "${TMP_ROOT}/legacy-skip.out" 'standard DB/env backups; --skip-backup is refused'
[[ ! -s "${SSH_LOG}" ]] || fail 'skip-backup refusal reached SSH'

log "checking legacy backup failures never reach the helper"
for missing in compose.yml .env .env.production; do
  reset_fake_state
  mv "${DEPLOY_DIR}/${missing}" "${TMP_ROOT}/held-input"
  if DOLLHOUSE_HOSTED_LEGACY_CHECKPOINT="${legacy_checkpoint}" run_remote legacy-offline-update > "${TMP_ROOT}/legacy-missing.out" 2>&1; then
    fail 'legacy handoff accepted missing backup inputs'
  fi
  mv "${TMP_ROOT}/held-input" "${DEPLOY_DIR}/${missing}"
  assert_contains "${TMP_ROOT}/legacy-missing.out" 'requires existing compose.yml, .env and .env.production'
  assert_not_contains "${REMOTE_LOG}" 'git clone'
  assert_not_contains "${REMOTE_LOG}" 'hosted action=legacy-offline-update'
done
for failure in DOLLHOUSE_FAKE_PG_ISREADY_FAILS DOLLHOUSE_FAKE_PG_DUMP_FAILS; do
  reset_fake_state
  export "${failure}=9"
  if DOLLHOUSE_HOSTED_LEGACY_CHECKPOINT="${legacy_checkpoint}" run_remote legacy-offline-update > "${TMP_ROOT}/legacy-database.out" 2>&1; then
    fail 'legacy handoff accepted a failed database backup'
  fi
  unset "${failure}"
  assert_contains "${TMP_ROOT}/legacy-database.out" 'backup'
  assert_not_contains "${REMOTE_LOG}" 'hosted action=legacy-offline-update'
done

log "checking missing target error"
MISSING_TARGET_OUTPUT="${TMP_ROOT}/missing-target.out"
if PATH="${FAKE_BIN}:${PATH}" \
  DOLLHOUSE_FAKE_REMOTE_LOG="${REMOTE_LOG}" \
  DOLLHOUSE_FAKE_SSH_LOG="${SSH_LOG}" \
  DOLLHOUSE_FAKE_CURL_LOG="${CURL_LOG}" \
  DOLLHOUSE_HOSTED_DEPLOY_DIR="${DEPLOY_DIR}" \
  DOLLHOUSE_HOSTED_HOSTNAME=mcp.example.com \
    bash "${REMOTE_DEPLOY}" --dry-run update > "${MISSING_TARGET_OUTPUT}" 2>&1; then
  fail "missing target unexpectedly succeeded"
fi
assert_contains "${MISSING_TARGET_OUTPUT}" "set --target or DOLLHOUSE_REMOTE_SSH_TARGET"

log "checking remote invalid instance name rejection"
BAD_REMOTE_INSTANCE_OUTPUT="${TMP_ROOT}/bad-remote-instance.out"
if DOLLHOUSE_HOSTED_INSTANCE_NAME=Bad_Name run_remote --dry-run update > "${BAD_REMOTE_INSTANCE_OUTPUT}" 2>&1; then
  fail "remote dry-run with invalid instance name unexpectedly succeeded"
fi
assert_contains "${BAD_REMOTE_INSTANCE_OUTPUT}" "DOLLHOUSE_HOSTED_INSTANCE_NAME must be 1-48 lowercase letters"

log "checking remote bind address rejects hostnames"
BAD_REMOTE_BIND_OUTPUT="${TMP_ROOT}/bad-remote-bind.out"
if DOLLHOUSE_HOSTED_BIND_ADDRESS=localhost run_remote --dry-run update > "${BAD_REMOTE_BIND_OUTPUT}" 2>&1; then
  fail "remote dry-run with hostname bind address unexpectedly succeeded"
fi
assert_contains "${BAD_REMOTE_BIND_OUTPUT}" "DOLLHOUSE_HOSTED_BIND_ADDRESS must be an IPv4 address"

log "checking remote app trusted proxy validation"
BAD_REMOTE_TRUSTED_PROXY_OUTPUT="${TMP_ROOT}/bad-remote-trusted-proxy.out"
if DOLLHOUSE_TEST_TRUSTED_PROXIES='loopback,::::/64' run_remote --dry-run update > "${BAD_REMOTE_TRUSTED_PROXY_OUTPUT}" 2>&1; then
  fail "remote dry-run with invalid app trusted proxy unexpectedly succeeded"
fi
assert_contains "${BAD_REMOTE_TRUSTED_PROXY_OUTPUT}" "DOLLHOUSE_TRUSTED_PROXIES contains an invalid trusted proxy entry: ::::/64"

log "checking remote app trusted proxy empty entry validation"
BAD_REMOTE_EMPTY_TRUSTED_PROXY_OUTPUT="${TMP_ROOT}/bad-remote-empty-trusted-proxy.out"
if DOLLHOUSE_TEST_TRUSTED_PROXIES='loopback,' run_remote --dry-run update > "${BAD_REMOTE_EMPTY_TRUSTED_PROXY_OUTPUT}" 2>&1; then
  fail "remote dry-run with empty app trusted proxy unexpectedly succeeded"
fi
assert_contains "${BAD_REMOTE_EMPTY_TRUSTED_PROXY_OUTPUT}" "DOLLHOUSE_TRUSTED_PROXIES must not contain empty comma-separated entries"

log "checking remote Caddy access log validation"
BAD_REMOTE_CADDY_LOG_OUTPUT="${TMP_ROOT}/bad-remote-caddy-log.out"
if DOLLHOUSE_HOSTED_CADDY_ACCESS_LOG=maybe run_remote --dry-run update > "${BAD_REMOTE_CADDY_LOG_OUTPUT}" 2>&1; then
  fail "remote dry-run with invalid Caddy access log setting unexpectedly succeeded"
fi
assert_contains "${BAD_REMOTE_CADDY_LOG_OUTPUT}" "DOLLHOUSE_HOSTED_CADDY_ACCESS_LOG must be 'true' or 'false'"

log "checking remote Caddy trusted proxy CIDR validation"
BAD_REMOTE_CADDY_CIDR_OUTPUT="${TMP_ROOT}/bad-remote-caddy-cidr.out"
if DOLLHOUSE_HOSTED_CADDY_TRUSTED_PROXIES='::::/64' run_remote --dry-run update > "${BAD_REMOTE_CADDY_CIDR_OUTPUT}" 2>&1; then
  fail "remote dry-run with invalid Caddy trusted proxy CIDR unexpectedly succeeded"
fi
assert_contains "${BAD_REMOTE_CADDY_CIDR_OUTPUT}" "DOLLHOUSE_HOSTED_CADDY_TRUSTED_PROXIES contains an invalid CIDR entry: ::::/64"

log "checking remote Caddy trusted proxy empty entry validation"
BAD_REMOTE_EMPTY_CADDY_CIDR_OUTPUT="${TMP_ROOT}/bad-remote-empty-caddy-cidr.out"
if DOLLHOUSE_HOSTED_CADDY_TRUSTED_PROXIES='173.245.48.0/20,' run_remote --dry-run update > "${BAD_REMOTE_EMPTY_CADDY_CIDR_OUTPUT}" 2>&1; then
  fail "remote dry-run with empty Caddy trusted proxy CIDR unexpectedly succeeded"
fi
assert_contains "${BAD_REMOTE_EMPTY_CADDY_CIDR_OUTPUT}" "DOLLHOUSE_HOSTED_CADDY_TRUSTED_PROXIES must not contain empty comma-separated entries"

log "checking credential-bearing git URL rejection"
: > "${SSH_LOG}"
CREDENTIAL_URL_OUTPUT="${TMP_ROOT}/credential-url.out"
if DOLLHOUSE_TEST_GIT_URL=https://token@example.com/DollhouseMCP/mcp-server.git run_remote --dry-run update > "${CREDENTIAL_URL_OUTPUT}" 2>&1; then
  fail "credential-bearing git URL unexpectedly succeeded"
fi
assert_contains "${CREDENTIAL_URL_OUTPUT}" "DOLLHOUSE_HOSTED_GIT_URL must not embed credentials"
[[ ! -s "${SSH_LOG}" ]] || fail "credential URL rejection should happen before ssh"

log "checking remote clone failure handling"
CLONE_FAIL_OUTPUT="${TMP_ROOT}/clone-fail.out"
if DOLLHOUSE_TEST_GIT_REF=fail-clone DOLLHOUSE_FAKE_GIT_FAIL_REF=fail-clone run_remote --skip-backup update > "${CLONE_FAIL_OUTPUT}" 2>&1; then
  fail "clone failure unexpectedly succeeded"
fi
assert_contains "${CLONE_FAIL_OUTPUT}" "failed to clone https://github.com/DollhouseMCP/mcp-server.git at fail-clone"

log "checking public mcp verification failure"
VERIFY_FAIL_OUTPUT="${TMP_ROOT}/verify-fail.out"
if DOLLHOUSE_FAKE_CURL_MCP_STATUS=200 run_remote --skip-backup update > "${VERIFY_FAIL_OUTPUT}" 2>&1; then
  fail "public verification failure unexpectedly succeeded"
fi
assert_contains "${VERIFY_FAIL_OUTPUT}" "expected /mcp to return 401 without a bearer token, got 200"

log "remote wrapper behavior passed"
