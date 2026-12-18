// Invoke the hosted renderer with the same directory and error helpers it expects.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const renderer = fileURLToPath(new URL('../hosted-deploy/render.sh', import.meta.url));
const logging = fileURLToPath(new URL('../hosted-deploy/logging.sh', import.meta.url));

export function writeNativeCaddyfile(work, file, mode, trusted, minVersion = 'TLSv1.2') {
  if (minVersion !== 'TLSv1.2' && !(mode === 'caddy-tls' && minVersion === 'TLSv1.3')) {
    throw new Error('Invalid TLS minimum for native Caddy profile');
  }
  execFileSync('/bin/bash', ['-e', '-c', 'source "$1"; source "$2"; write_caddyfile', 'render', logging, renderer], {
    env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', TLS_MIN_VERSION: minVersion, DEPLOY_DIR: work, PROXY_MODE: mode, HOSTNAME: 'fixture.local',
      HTTP_BIND_PORT: '80', MCP_PORT: '8081', CADDY_FILE: file,
      CADDY_ACCESS_LOG: 'true', CADDY_TRUSTED_PROXIES: trusted },
    encoding: 'utf8', timeout: 10_000,
  });
}
