export interface HookTargetProfile {
  version: 1;
  mode: 'local' | 'remote';
  endpoint: string | null;
  token: string;
  installationId: string;
  pinnedSessionId?: string;
  bindingMode?: 'pinned' | 'host-strictest-union' | 'strict-single';
  revoked?: boolean;
}
export const HOOK_PLATFORMS: Readonly<Record<string, string>>;
export function resolveHookPlatformAlias(platform: string): string;
export function hookProfilePath(runDir: string, platform?: string): string;
export function isOpaqueHookToken(token: unknown): token is string;
export function validateHookInstallationId(value: unknown): string;
export function validateHookProfile(value: unknown): HookTargetProfile;
export function validateRemoteHookEndpoint(value: unknown): string;
export function readPrivateJsonFile(path: string, maxBytes: number): Promise<unknown>;
export function readHookProfile(runDir: string, platform?: string): Promise<HookTargetProfile | null>;
export function claimCompactRecovery(runDir: string, sessionKey: string, boundary: string, revision: string): Promise<boolean>;
export function ensureHookProfile(runDir: string, platform?: string): Promise<HookTargetProfile>;
export function localHookCurlConfig(profile: HookTargetProfile): string;
export function updateHookProfile(runDir: string, platform: string, update: (current: HookTargetProfile) => HookTargetProfile): Promise<HookTargetProfile>;
export function hookHandoffActive(runDir: string): Promise<boolean>;
export function writeOwnerHookHandoff(runDir: string, durationMs: number): Promise<void>;
export function clearHookHandoff(runDir: string): Promise<void>;

export function remoteHookCooldown(runDir: string, platform: string, action?: "read" | "record" | "clear"): Promise<boolean>;

export function configureRemoteHookProfile(runDir: string, platform: string, profile: HookTargetProfile): Promise<HookTargetProfile>;
