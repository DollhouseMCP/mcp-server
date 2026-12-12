import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  DEFAULT_SELF_SIGNUP_PRIVACY_URL,
  DEFAULT_SELF_SIGNUP_TOS_URL,
  DEFAULT_SELF_SIGNUP_TRIAL_DAYS,
  resolveSelfSignupConfiguration,
} from '../../../../src/web-console/signup/SelfSignupConfiguration.js';
import { readReleaseMigrationsFromSource } from '../../../../src/database/releaseMigrations.js';
import { users } from '../../../../src/database/schema/users.js';

describe('SelfSignupConfiguration & migration 0066', () => {
  const baseProdEnv = {
    NODE_ENV: 'production' as const,
    DOLLHOUSE_SELF_SIGNUP_ENABLED: true,
    DOLLHOUSE_PUBLIC_BASE_URL: 'https://app.example.com',
    DOLLHOUSE_AUTH_METHODS: ['github', 'magic-link'],
    DOLLHOUSE_TURNSTILE_SITE_KEY: '0x4AAAAAA_sitekey',
    DOLLHOUSE_TURNSTILE_SECRET_KEY: '0x4AAAAAA_secret',
    DOLLHOUSE_SELF_SIGNUP_TRIAL_TIER: 'pro' as const,
    DOLLHOUSE_SELF_SIGNUP_RATE_LIMIT_WINDOW_MS: 900_000,
    DOLLHOUSE_SELF_SIGNUP_RATE_LIMIT_MAX_PER_IP: 10,
    DOLLHOUSE_SELF_SIGNUP_RATE_LIMIT_MAX_PER_EMAIL: 3,
  };

  it('returns null when DOLLHOUSE_SELF_SIGNUP_ENABLED is false or omitted', () => {
    expect(resolveSelfSignupConfiguration({ DOLLHOUSE_SELF_SIGNUP_ENABLED: false })).toBeNull();
    expect(resolveSelfSignupConfiguration({})).toBeNull();
  });

  it('fails closed in production when Turnstile secret or site key is missing', () => {
    expect(() => resolveSelfSignupConfiguration({
      ...baseProdEnv,
      DOLLHOUSE_TURNSTILE_SECRET_KEY: undefined,
    })).toThrow(/DOLLHOUSE_TURNSTILE_SECRET_KEY/);

    expect(() => resolveSelfSignupConfiguration({
      ...baseProdEnv,
      DOLLHOUSE_TURNSTILE_SITE_KEY: undefined,
    })).toThrow(/DOLLHOUSE_TURNSTILE_SITE_KEY/);
  });

  it('rejects localhost Turnstile hostnames in production and non-HTTPS public base URL', () => {
    expect(() => resolveSelfSignupConfiguration({
      ...baseProdEnv,
      DOLLHOUSE_TURNSTILE_HOSTNAMES: ['app.example.com', 'localhost'],
    })).toThrow(/localhost/);

    expect(() => resolveSelfSignupConfiguration({
      ...baseProdEnv,
      DOLLHOUSE_PUBLIC_BASE_URL: 'http://app.example.com',
    })).toThrow(/https/);
  });

  it('requires at least one supported auth method (github, google, microsoft or magic-link)', () => {
    expect(() => resolveSelfSignupConfiguration({
      ...baseProdEnv,
      DOLLHOUSE_AUTH_METHODS: ['trivial-consent'],
    })).toThrow(/github.*google.*microsoft.*magic-link/);
    expect(resolveSelfSignupConfiguration({
      ...baseProdEnv, DOLLHOUSE_AUTH_METHODS: ['google', 'github', 'microsoft', 'google', 'microsoft', 'magic-link', 'local-password'],
    })?.providers).toEqual(['google', 'github', 'microsoft', 'magic-link']);
  });

  it('defaults to canonical legal URLs and a 30-day no-card Pro reverse trial, while allowing explicit 0-day and relative URL overrides', () => {
    const defaultConfig = resolveSelfSignupConfiguration(baseProdEnv);
    expect(defaultConfig).not.toBeNull();
    expect(DEFAULT_SELF_SIGNUP_TRIAL_DAYS).toBe(30);
    expect(DEFAULT_SELF_SIGNUP_TOS_URL).toBe('https://dollhousemcp.com/terms/');
    expect(DEFAULT_SELF_SIGNUP_PRIVACY_URL).toBe('https://dollhousemcp.com/privacy/');
    expect(defaultConfig!.tosUrl).toBe('https://dollhousemcp.com/terms/');
    expect(defaultConfig!.privacyUrl).toBe('https://dollhousemcp.com/privacy/');
    expect(defaultConfig!.trial).toEqual({
      durationDays: 30,
      tier: 'pro',
      modules: ['dollhouse'],
    });

    const disabledTrialConfig = resolveSelfSignupConfiguration({
      ...baseProdEnv,
      DOLLHOUSE_SELF_SIGNUP_TRIAL_DAYS: 0,
      DOLLHOUSE_SELF_SIGNUP_TOS_URL: '/legal/terms',
      DOLLHOUSE_SELF_SIGNUP_PRIVACY_URL: '/legal/privacy',
    });
    expect(disabledTrialConfig).not.toBeNull();
    expect(disabledTrialConfig!.trial.durationDays).toBe(0);
    expect(disabledTrialConfig!.tosUrl).toBe('/legal/terms');
    expect(disabledTrialConfig!.privacyUrl).toBe('/legal/privacy');
  });

  it('resolves valid production configuration with server-configured reverse trial duration', () => {
    const config = resolveSelfSignupConfiguration({
      ...baseProdEnv,
      DOLLHOUSE_SELF_SIGNUP_TRIAL_DAYS: 14,
      DOLLHOUSE_SELF_SIGNUP_TRIAL_TIER: 'pro',
      DOLLHOUSE_SELF_SIGNUP_TRIAL_MODULES: ['dollhouse', 'gateway'],
    });

    expect(config).not.toBeNull();
    expect(config!.enabled).toBe(true);
    expect(config!.trustedOrigin).toBe('https://app.example.com');
    expect(config!.providers).toEqual(['github', 'magic-link']);
    expect(config!.turnstile.expectedHostnames).toEqual(['app.example.com']);
    expect(config!.turnstile.failClosedOnMissingSecret).toBe(true);
    expect(config!.tosUrl).toBe('https://dollhousemcp.com/terms/');
    expect(config!.privacyUrl).toBe('https://dollhousemcp.com/privacy/');
    expect(config!.trial).toEqual({
      durationDays: 14,
      tier: 'pro',
      modules: ['dollhouse', 'gateway'],
    });
  });

  it('rejects unsafe ToS/Privacy URLs (javascript:, protocol-relative, http, credentials)', () => {
    expect(() => resolveSelfSignupConfiguration({
      ...baseProdEnv,
      DOLLHOUSE_SELF_SIGNUP_TOS_URL: 'javascript:alert(1)',
    })).toThrow(/DOLLHOUSE_SELF_SIGNUP_TOS_URL/);

    expect(() => resolveSelfSignupConfiguration({
      ...baseProdEnv,
      DOLLHOUSE_SELF_SIGNUP_PRIVACY_URL: '//evil.example/privacy',
    })).toThrow(/DOLLHOUSE_SELF_SIGNUP_PRIVACY_URL/);

    expect(() => resolveSelfSignupConfiguration({
      ...baseProdEnv,
      DOLLHOUSE_SELF_SIGNUP_TOS_URL: 'http://dollhousemcp.com/terms/',
    })).toThrow(/DOLLHOUSE_SELF_SIGNUP_TOS_URL/);

    expect(() => resolveSelfSignupConfiguration({
      ...baseProdEnv,
      DOLLHOUSE_SELF_SIGNUP_PRIVACY_URL: 'https://user:pass@dollhousemcp.com/privacy/',
    })).toThrow(/DOLLHOUSE_SELF_SIGNUP_PRIVACY_URL/);
  });

  it('ships migration 0067_users_tos_accepted_at.sql registered in journal and Drizzle users schema', async () => {
    const migrationsDir = resolve(process.cwd(), 'src/database/migrations');
    const sqlPath = resolve(migrationsDir, '0067_users_tos_accepted_at.sql');
    const sqlText = readFileSync(sqlPath, 'utf8');
    expect(sqlText).toContain('ALTER TABLE users ADD COLUMN IF NOT EXISTS tos_accepted_at TIMESTAMPTZ');

    const releaseMigrations = await readReleaseMigrationsFromSource(migrationsDir);
    const entry = releaseMigrations.find(m => m.tag === '0067_users_tos_accepted_at');
    expect(entry).toBeDefined();
    expect(users.tosAcceptedAt.name).toBe('tos_accepted_at');
  });
});
