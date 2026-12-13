# shellcheck shell=bash
# Environment-file and secret helpers for hosted-deploy.

ensure_container_portfolio_permissions() {
  if chown -R 1001:1001 "${DEPLOY_DIR}/portfolio" 2>/dev/null; then
    return 0
  fi

  if [[ "$(id -u)" == "0" ]]; then
    die "failed to set container ownership on ${DEPLOY_DIR}/portfolio"
  fi

  return 0
}

ensure_layout() {
  mkdir -p "${DEPLOY_DIR}" "${DEPLOY_DIR}/portfolio" "${DEPLOY_DIR}/logs"
  chmod 0750 "${DEPLOY_DIR}" "${DEPLOY_DIR}/portfolio" "${DEPLOY_DIR}/logs"
  ensure_container_portfolio_permissions

  return 0
}

random_hex() {
  local bytes="$1"

  if [[ ! "${bytes}" =~ ^[0-9]+$ || "${bytes}" -le 0 ]]; then
    die "random secret byte count must be a positive integer, got: ${bytes}"
  fi

  openssl rand -hex "${bytes}" || die "failed to generate ${bytes} random bytes with openssl"

  return 0
}

random_base64() {
  local bytes="$1"

  if [[ ! "${bytes}" =~ ^[0-9]+$ || "${bytes}" -le 0 ]]; then
    die "random secret byte count must be a positive integer, got: ${bytes}"
  fi

  openssl rand -base64 "${bytes}" || die "failed to generate ${bytes} random bytes with openssl"

  return 0
}

env_file_value() {
  local file="$1"
  local key="$2"

  [[ -f "${file}" ]] || return 0
  awk -F= -v key="${key}" '$1 == key { value = substr($0, length(key) + 2) } END { print value }' "${file}"

  return 0
}

env_value() {
  local key="$1"
  env_file_value "${ENV_FILE}" "${key}"

  return 0
}

ensure_legacy_env_readable() {
  [[ -f "${LEGACY_ENV_FILE}" ]] || return 0
  [[ -r "${LEGACY_ENV_FILE}" ]] || \
    die "${LEGACY_ENV_FILE} exists but is not readable; fix permissions or set DOLLHOUSE_HOSTED_IMPORT_LEGACY_ENV=false"

  return 0
}

upsert_env_value() {
  local key="$1"
  local value="$2"
  local tmp
  tmp="$(mktemp)"
  DOLLHOUSE_ENV_VALUE="${value}" awk -v key="${key}" '
    BEGIN { replaced = 0; value = ENVIRON["DOLLHOUSE_ENV_VALUE"] }
    $0 ~ "^" key "=" {
      print key "=" value
      replaced = 1
      next
    }
    { print }
    END {
      if (replaced == 0) {
        print key "=" value
      }
    }
  ' "${ENV_FILE}" > "${tmp}"
  install -m 0600 "${tmp}" "${ENV_FILE}"
  rm -f "${tmp}"

  return 0
}

ensure_env_file() {
  ENV_FILE_CREATED=false
  if [[ ! -f "${ENV_FILE}" ]]; then
    ENV_FILE_CREATED=true
    if [[ "${IMPORT_LEGACY_ENV}" == "true" && -f "${LEGACY_ENV_FILE}" ]]; then
      ensure_legacy_env_readable
      log "creating ${ENV_FILE}; selected values will be imported from ${LEGACY_ENV_FILE}"
      install -m 0600 /dev/null "${ENV_FILE}"
    else
      log "creating ${ENV_FILE}"
      install -m 0600 /dev/null "${ENV_FILE}"
    fi
  else
    chmod 0600 "${ENV_FILE}"
  fi

  return 0
}

legacy_import_keys() {
  if [[ "${ENV_FILE_CREATED:-false}" == "true" ]]; then
    cat <<'EOF'
POSTGRES_ADMIN_PASSWORD
POSTGRES_PASSWORD
POSTGRES_APP_PASSWORD
DOLLHOUSE_DATABASE_URL
DOLLHOUSE_DATABASE_ADMIN_URL
DOLLHOUSE_COOKIE_SIGNING_SECRET
DOLLHOUSE_INVITE_TOKEN_SECRET
DOLLHOUSE_AUDIT_HMAC_SECRET
DOLLHOUSE_AUTH_GITHUB_CLIENT_ID
DOLLHOUSE_AUTH_GITHUB_CLIENT_SECRET
DOLLHOUSE_GITHUB_CLIENT_ID
DOLLHOUSE_GITHUB_CLIENT_SECRET
DOLLHOUSE_MASTER_ENCRYPTION_KEY
DOLLHOUSE_MASTER_ENCRYPTION_KEY_VERSION
DOLLHOUSE_MASTER_ENCRYPTION_KEYS_RETIRED
DOLLHOUSE_DB_SECRET_KEK
DOLLHOUSE_DB_SECRET_KEK_ID
DOLLHOUSE_DB_SECRET_KEKS_RETIRED
DOLLHOUSE_DB_SECRET_WRITE_FORMAT
EOF
  else
    cat <<'EOF'
POSTGRES_ADMIN_PASSWORD
POSTGRES_PASSWORD
POSTGRES_APP_PASSWORD
DOLLHOUSE_DATABASE_URL
DOLLHOUSE_DATABASE_ADMIN_URL
EOF
  fi

  return 0
}

sync_legacy_env_values() {
  [[ "${IMPORT_LEGACY_ENV}" == "true" ]] || return 0
  [[ -f "${LEGACY_ENV_FILE}" ]] || return 0
  [[ ! -f "${LEGACY_IMPORT_MARKER}" ]] || return 0
  ensure_legacy_env_readable

  local key legacy_value current_value imported_count imported_keys
  imported_count=0
  imported_keys=""

  while IFS= read -r key; do
    legacy_value="$(env_file_value "${LEGACY_ENV_FILE}" "${key}")"
    [[ -n "${legacy_value}" ]] || continue

    current_value="$(env_value "${key}")"
    if [[ "${current_value}" != "${legacy_value}" ]]; then
      upsert_env_value "${key}" "${legacy_value}"
      imported_count=$((imported_count + 1))
      imported_keys="${imported_keys:+${imported_keys}, }${key}"
    fi
  done < <(legacy_import_keys)

  if (( imported_count > 0 )); then
    log "imported ${imported_count} existing secret/config key(s) from ${LEGACY_ENV_FILE}: ${imported_keys}"
  fi
  date -u +%Y-%m-%dT%H:%M:%SZ > "${LEGACY_IMPORT_MARKER}"
  chmod 0600 "${LEGACY_IMPORT_MARKER}"

  return 0
}

ensure_env_secret() {
  local key="$1"
  local bytes="$2"
  local existing
  existing="$(env_value "${key}")"
  if [[ -n "${existing}" ]]; then
    return 0
  fi
  upsert_env_value "${key}" "$(random_hex "${bytes}")"

  return 0
}

ensure_env_secret_base64() {
  local key="$1"
  local bytes="$2"
  local existing
  existing="$(env_value "${key}")"
  if [[ -n "${existing}" ]]; then
    return 0
  fi
  upsert_env_value "${key}" "$(random_base64 "${bytes}")"

  return 0
}

maybe_set_env_from_process() {
  local key="$1"
  local value="${!key:-}"
  local existing
  existing="$(env_value "${key}")"
  if [[ -n "${existing}" || -z "${value}" ]]; then
    return 0
  fi
  upsert_env_value "${key}" "${value}"

  return 0
}

prompt_env_if_missing() {
  local key="$1"
  local label="$2"
  local secret="${3:-false}"
  local existing
  existing="$(env_value "${key}")"
  if [[ -n "${existing}" ]]; then
    return 0
  fi
  maybe_set_env_from_process "${key}"
  existing="$(env_value "${key}")"
  if [[ -n "${existing}" ]]; then
    return 0
  fi
  if [[ ! -t 0 ]]; then
    warn "${key} is not set; add it to ${ENV_FILE} before GitHub OAuth sign-in"
    return 0
  fi

  local value
  if [[ "${secret}" == "true" ]]; then
    read -r -s -p "${label}: " value
    printf '\n'
  else
    read -r -p "${label}: " value
  fi
  [[ -n "${value}" ]] || return 0
  upsert_env_value "${key}" "${value}"

  return 0
}

auth_methods_include() {
  local needle="$1"
  local method

  IFS=',' read -r -a methods <<< "${AUTH_METHODS}"
  for method in "${methods[@]}"; do
    if [[ "${method}" == "${needle}" ]]; then
      return 0
    fi
  done

  return 1
}

configure_database_keys() {
  local key
  for key in DOLLHOUSE_MASTER_ENCRYPTION_KEY DOLLHOUSE_MASTER_ENCRYPTION_KEY_VERSION \
    DOLLHOUSE_MASTER_ENCRYPTION_KEYS_RETIRED DOLLHOUSE_DB_SECRET_KEK DOLLHOUSE_DB_SECRET_KEK_ID \
    DOLLHOUSE_DB_SECRET_KEKS_RETIRED DOLLHOUSE_DB_SECRET_WRITE_FORMAT; do
    maybe_set_env_from_process "${key}"
  done

  local fresh=false
  if [[ "${ENV_FILE_CREATED}" == true && ! -d "${DEPLOY_DIR}/pgdata" && ! -f "${LEGACY_ENV_FILE}" &&
        -z "$(env_value DOLLHOUSE_DATABASE_URL)" && -z "$(env_value DOLLHOUSE_DATABASE_ADMIN_URL)" ]]; then
    fresh=true
  fi
  if [[ -z "$(env_value DOLLHOUSE_MASTER_ENCRYPTION_KEY)" ]]; then
    if [[ "${fresh}" != true || -n "$(env_value DOLLHOUSE_MASTER_ENCRYPTION_KEYS_RETIRED)" ||
          -n "$(env_value DOLLHOUSE_MASTER_ENCRYPTION_KEY_VERSION)" ]]; then
      die "Restore DOLLHOUSE_MASTER_ENCRYPTION_KEY before upgrading an existing deployment"
    fi
    ensure_env_secret_base64 DOLLHOUSE_MASTER_ENCRYPTION_KEY 32
  fi
  # An upgrade must not shadow DB-backed signers with newly generated overrides.
  for key in DOLLHOUSE_COOKIE_SIGNING_SECRET DOLLHOUSE_INVITE_TOKEN_SECRET DOLLHOUSE_AUDIT_HMAC_SECRET; do
    maybe_set_env_from_process "${key}"
    if [[ "${fresh}" == true ]]; then
      ensure_env_secret "${key}" 32
    fi
  done
  # The wrapping key is operator-provisioned, including on a fresh install.
  if [[ "$(env_value DOLLHOUSE_DB_SECRET_WRITE_FORMAT)" != v1 ]] &&
     [[ -z "$(env_value DOLLHOUSE_DB_SECRET_KEK)" || -z "$(env_value DOLLHOUSE_DB_SECRET_KEK_ID)" ]]; then
    die "Provide DOLLHOUSE_DB_SECRET_KEK and DOLLHOUSE_DB_SECRET_KEK_ID or explicitly select v1 during rollout"
  fi
}

write_env_defaults() {
  ensure_env_file
  sync_legacy_env_values
  upsert_env_value DOLLHOUSE_HOSTED_INSTANCE_NAME "${INSTANCE_NAME}"
  upsert_env_value DOLLHOUSE_HOSTED_IMAGE_TAG "${IMAGE_TAG}"
  upsert_env_value DOLLHOUSE_HOSTED_IMAGE_MODE "${IMAGE_MODE}"
  upsert_env_value DOLLHOUSE_HOSTED_RUNTIME_IMAGE "${RUNTIME_IMAGE}"
  upsert_env_value DOLLHOUSE_HOSTED_MIGRATION_IMAGE "${MIGRATION_IMAGE}"
  upsert_env_value DOLLHOUSE_HOSTED_MODE "${DEPLOY_MODE}"
  upsert_env_value DOLLHOUSE_HOSTED_HOSTNAME "${HOSTNAME}"
  upsert_env_value DOLLHOUSE_PUBLIC_BASE_URL "${PUBLIC_BASE_URL}"
  upsert_env_value DOLLHOUSE_HOSTED_PROXY_MODE "${PROXY_MODE}"
  upsert_env_value DOLLHOUSE_HOSTED_BIND_ADDRESS "${BIND_ADDRESS}"
  upsert_env_value DOLLHOUSE_HOSTED_HTTP_BIND_PORT "${HTTP_BIND_PORT}"
  upsert_env_value DOLLHOUSE_HOSTED_HTTPS_BIND_PORT "${HTTPS_BIND_PORT}"
  upsert_env_value DOLLHOUSE_HTTP_PORT "${MCP_PORT}"
  upsert_env_value DOLLHOUSE_HTTP_ALLOWED_HOSTS "${ALLOWED_HOSTS}"
  upsert_env_value DOLLHOUSE_TRUSTED_PROXIES "${TRUSTED_PROXIES}"
  upsert_env_value DOLLHOUSE_HOSTED_CADDY_IMAGE "${CADDY_IMAGE}"
  upsert_env_value DOLLHOUSE_HOSTED_CADDY_DATA_VOLUME "${CADDY_DATA_VOLUME}"
  upsert_env_value DOLLHOUSE_HOSTED_CADDY_CONFIG_VOLUME "${CADDY_CONFIG_VOLUME}"
  upsert_env_value DOLLHOUSE_TLS_MIN_VERSION "${TLS_MIN_VERSION}"
  upsert_env_value DOLLHOUSE_HOSTED_CADDY_ACCESS_LOG "${CADDY_ACCESS_LOG}"
  upsert_env_value DOLLHOUSE_HOSTED_CADDY_TRUSTED_PROXIES "${CADDY_TRUSTED_PROXIES}"
  upsert_env_value DOLLHOUSE_HOSTED_DOCKER_LOG_MAX_SIZE "${DOCKER_LOG_MAX_SIZE}"
  upsert_env_value DOLLHOUSE_HOSTED_DOCKER_LOG_MAX_FILE "${DOCKER_LOG_MAX_FILE}"
  upsert_env_value DOLLHOUSE_AUTH_PROVIDER "${AUTH_PROVIDER}"
  upsert_env_value DOLLHOUSE_AUTH_METHODS "${AUTH_METHODS}"
  upsert_env_value DOLLHOUSE_AUTH_GENERATION "${AUTH_GENERATION}"
  upsert_env_value DOLLHOUSE_AUTH_OPEN_DCR "${OPEN_DCR}"
  upsert_env_value DOLLHOUSE_AUTH_ALLOWLIST_REQUIRED "${ALLOWLIST_REQUIRED}"
  ensure_env_secret POSTGRES_ADMIN_PASSWORD 24
  ensure_env_secret POSTGRES_PASSWORD 24
  configure_database_keys
  maybe_set_env_from_process DOLLHOUSE_AUTH_ISSUER
  maybe_set_env_from_process DOLLHOUSE_AUTH_AUDIENCE
  maybe_set_env_from_process DOLLHOUSE_AUTH_JWKS_URI
  maybe_set_env_from_process DOLLHOUSE_AUTH_OIDC_REQUIRE_TYP
  maybe_set_env_from_process DOLLHOUSE_AUTH_ALLOWLIST_SEED_FILE
  if [[ "${AUTH_PROVIDER}" == "embedded" ]] && auth_methods_include github; then
    prompt_env_if_missing DOLLHOUSE_AUTH_GITHUB_CLIENT_ID "GitHub OAuth client ID" false
    prompt_env_if_missing DOLLHOUSE_AUTH_GITHUB_CLIENT_SECRET "GitHub OAuth client secret" true
  fi

  return 0
}

load_env_file() {
  set -a
  # shellcheck disable=SC1090
  . "${ENV_FILE}"
  set +a

  return 0
}
