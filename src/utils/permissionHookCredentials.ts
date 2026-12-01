import { createHash, timingSafeEqual } from 'node:crypto';
import { HOOK_PLATFORMS, isOpaqueHookToken, readHookProfile } from '../../scripts/permission-hook-profile.mjs';

export { ensureHookProfile, hookProfilePath, readHookProfile, type HookTargetProfile } from '../../scripts/permission-hook-profile.mjs';

export interface VerifiedHookCredential {
  readonly installationId: string;
  readonly hostPlatform: string;
  readonly pinnedSessionId?: string;
  readonly bindingMode: 'pinned' | 'host-strictest-union' | 'strict-single';
  readonly scope: 'permission:evaluate';
}

/** Future transports inject a verifier backed by their own issuer, not client disk. */
export type HookCredentialVerifier = (authorization: unknown) => Promise<VerifiedHookCredential | null>;

/** Local owner-controlled profiles. No PID files, console tokens, or request claims participate. */
export class PermissionHookCredentials {
  constructor(private readonly runDir: string) {}

  readonly verify: HookCredentialVerifier = async authorization => {
    if (typeof authorization !== 'string') return null;
    const match = /^Bearer ([^\s]+)$/iu.exec(authorization);
    if (!match || match[0] !== authorization || !isOpaqueHookToken(match[1])) return null;
    const digest = createHash('sha256').update(match[1]).digest();
    const matches = await Promise.all(Object.keys(HOOK_PLATFORMS).map(async hostPlatform => {
      try {
        const profile = await readHookProfile(this.runDir, hostPlatform);
        if (profile?.mode !== 'local' || profile.revoked ||
            !timingSafeEqual(digest, createHash('sha256').update(profile.token).digest())) return null;
        return Object.freeze({ installationId: profile.installationId, hostPlatform,
          ...(profile.pinnedSessionId ? { pinnedSessionId: profile.pinnedSessionId } : {}),
          bindingMode: profile.pinnedSessionId ? 'pinned' : profile.bindingMode ?? 'host-strictest-union',
          scope: 'permission:evaluate' }) as VerifiedHookCredential;
      } catch { return null; }
    }));
    const verified = matches.filter((value): value is VerifiedHookCredential => value !== null);
    // Copying one credential into two host profiles must not create an ambiguous principal.
    return verified.length === 1 ? verified[0] : null;
  };
}
