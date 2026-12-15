import { randomBytes } from 'node:crypto';
import type { HookTargetProfile } from '../../scripts/permission-hook-profile.mjs';
import type { ConsoleTokenStore } from '../web/console/consoleToken.js';
import { HOOK_PLATFORMS, readHookProfile, updateHookProfile, writeOwnerHookHandoff, clearHookHandoff } from '../../scripts/permission-hook-profile.mjs';

export type OwnerHookAction = { type: 'handoff'; minutes: number } | { type: 'resume' } |
  { type: 'pin'; platform: string; sessionId: string } | { type: 'mode'; platform: string; mode: 'host-strictest-union' | 'strict-single' } |
  { type: 'revoke' | 'rotate'; platform: string };

/** No MCP/HTTP evaluation surface exposes this privileged out-of-band control. */
export class PermissionHookOwnerControl {
  constructor(private readonly store: Pick<ConsoleTokenStore, 'verifyTotp'>, private readonly runDir: string) {}

  async execute(action: OwnerHookAction, confirmationCode: string): Promise<void> {
    if (action.type === 'handoff' && (!Number.isSafeInteger(action.minutes) || action.minutes < 1 || action.minutes > 15)) {
      throw new Error('Hand-off must last 1 to 15 minutes');
    }
    if ('platform' in action && !Object.hasOwn(HOOK_PLATFORMS, action.platform)) throw new Error('Unknown hook platform');
    if (action.type === 'pin' && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u.test(action.sessionId)) throw new Error('Invalid hook pin');
    if ('platform' in action && (await readHookProfile(this.runDir, action.platform))?.mode === 'remote') throw new Error('Manage hosted credentials and bindings in the hosted Console');
    if (!(await this.store.verifyTotp(confirmationCode)).ok) throw new Error('Owner verification failed');
    if (action.type === 'handoff') { await writeOwnerHookHandoff(this.runDir, action.minutes * 60000); return; }
    if (action.type === 'resume') { await clearHookHandoff(this.runDir); return; }
    await updateHookProfile(this.runDir, action.platform, profile => applyOwnerBindingAction(profile, action));
  }
}

function applyOwnerBindingAction(profile: HookTargetProfile, action: Exclude<OwnerHookAction, { type: 'handoff' | 'resume' }>): HookTargetProfile {
  if (profile.mode === 'remote') throw new Error('Manage hosted credentials and bindings in the hosted Console');
  if (action.type === 'pin') return { ...profile, pinnedSessionId: action.sessionId, bindingMode: 'pinned' };
  if (action.type === 'mode') {
    const { pinnedSessionId: _pin, ...unpinned } = profile;
    return { ...unpinned, bindingMode: action.mode };
  }
  if (action.type === 'revoke') return { ...profile, revoked: true };
  return { ...profile, token: `dhh1_${randomBytes(32).toString('base64url')}`, revoked: false };
}
