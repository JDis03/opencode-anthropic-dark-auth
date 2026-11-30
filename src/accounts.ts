/**
 * Account management with proactive refresh and rate limit handling
 */

import type { Account, OAuthCredentials, PluginConfig } from "./types.js";
import { refreshToken } from "./oauth.js";
import {
  loadAccounts,
  saveAccounts,
  getActiveAccount,
  importFromClaudeCode,
  logToFile,
} from "./storage.js";

const DEFAULT_CONFIG: PluginConfig = {
  proactiveRefreshThresholdMs: 60 * 60 * 1000, // 1 hour
  maxRetryDelayMs: 30_000, // 30 seconds
  credentialsCacheTTL: 30_000, // 30 seconds
  logLevel: "info",
};

let config: PluginConfig = { ...DEFAULT_CONFIG };
let credentialsCache: Map<string, { credentials: OAuthCredentials; cachedAt: number }> = new Map();

/**
 * Update plugin configuration
 */
export function updateConfig(newConfig: Partial<PluginConfig>): void {
  config = { ...config, ...newConfig };
}

/**
 * Get credentials with caching
 */
export async function getCachedCredentials(
  accountId?: string
): Promise<OAuthCredentials | null> {
  const account = accountId
    ? loadAccounts().accounts.find((a) => a.id === accountId)
    : getActiveAccount();

  if (!account) {
    return null;
  }

  const now = Date.now();
  const cached = credentialsCache.get(account.id);

  // Check cache validity
  if (
    cached &&
    now - cached.cachedAt < config.credentialsCacheTTL &&
    cached.credentials.expiresAt > now + 60_000
  ) {
    return cached.credentials;
  }

  // Cache miss or expired - refresh if needed
  const credentials = await refreshIfNeeded(account);
  
  if (credentials) {
    credentialsCache.set(account.id, {
      credentials,
      cachedAt: now,
    });
  }

  return credentials;
}

/**
 * Refresh credentials if needed (proactive or reactive)
 */
export async function refreshIfNeeded(
  account: Account,
  force = false
): Promise<OAuthCredentials | null> {
  const now = Date.now();
  const expiresIn = account.credentials.expiresAt - now;

  // Proactive refresh: refresh if expiring within threshold
  // Or force refresh (e.g., after 401)
  const shouldRefresh = force || expiresIn < config.proactiveRefreshThresholdMs;

  if (!shouldRefresh) {
    return account.credentials;
  }

  console.log(
    `[dark-auth] Refreshing token for account ${account.id} (expires in ${Math.round(expiresIn / 60000)}min)`
  );

  // Attempt OAuth refresh
  const refreshed = await refreshToken(account.credentials.refreshToken);

  if (!refreshed) {
    console.error(`[dark-auth] Failed to refresh token for account ${account.id}`);

    // Our stored refresh token may have gone stale relative to Claude Code's
    // (e.g. the `claude` CLI rotated it independently in another session).
    // Re-import the current credentials from Claude Code's file and use
    // those instead of giving up outright.
    const imported = importFromClaudeCode();
    // An unrelated Claude Code login must not replace this account on a 401.
    // Marked imports can follow token rotation; legacy imports need a match.
    const matches = imported && (
      (imported.credentials.accessToken !== "" &&
        imported.credentials.accessToken === account.credentials.accessToken) ||
      (imported.credentials.refreshToken !== "" &&
        imported.credentials.refreshToken === account.credentials.refreshToken)
    );
    if (imported && imported.credentials.expiresAt > now &&
      (account.source === "claude-code" || matches)) {
      console.log(
        `[dark-auth] Resynced stale credentials from Claude Code for account ${account.id}`
      );
      logToFile(
        `[dark-auth] Resynced stale credentials from Claude Code for account ${account.id}`
      );

      account.credentials = imported.credentials;
      account.source = "claude-code";
      account.lastUsedAt = now;

      const storage = loadAccounts();
      const index = storage.accounts.findIndex((a) => a.id === account.id);
      if (index >= 0) {
        storage.accounts[index] = account;
        saveAccounts(storage);
      }

      credentialsCache.delete(account.id);
      return imported.credentials;
    }

    logToFile(`[dark-auth] Resync from Claude Code unavailable or also stale for account ${account.id}`);
    return null;
  }

  // Update account with new credentials
  account.credentials = refreshed;
  account.lastUsedAt = now;

  // Persist to disk
  const storage = loadAccounts();
  const index = storage.accounts.findIndex((a) => a.id === account.id);
  if (index >= 0) {
    storage.accounts[index] = account;
    saveAccounts(storage);
  }

  // Invalidate cache so next call gets fresh credentials
  credentialsCache.delete(account.id);

  return refreshed;
}

/**
 * Invalidate credentials cache for an account
 */
export function invalidateCache(accountId?: string): void {
  if (accountId) {
    credentialsCache.delete(accountId);
  } else {
    credentialsCache.clear();
  }
}

/**
 * Handle rate limit by marking account and selecting next available
 */
export function handleRateLimit(
  accountId: string,
  retryAfterMs: number
): Account | null {
  const storage = loadAccounts();
  
  // Mark current account as rate limited
  const account = storage.accounts.find((a) => a.id === accountId);
  if (account) {
    account.rateLimitedUntil = Date.now() + retryAfterMs;
  }

  // Find next available account (enabled, not rate limited, unexpired)
  const available = storage.accounts.filter(
    (a) =>
      a.id !== accountId &&
      a.enabled &&
      a.credentials.expiresAt > Date.now() &&
      (!a.rateLimitedUntil || a.rateLimitedUntil < Date.now())
  );

  if (available.length === 0) {
    saveAccounts(storage);
    return null;
  }

  // Set first available as active
  storage.activeAccountId = available[0].id;
  saveAccounts(storage);

  return available[0];
}

export interface UnusableAccountResult {
  /** Next immediately usable account (enabled, unexpired, not rate-limited), if any */
  next: Account | null;
  /** Account set as activeAccountId (may be rate-limited if no ready account exists) */
  switchedTo: Account | null;
}

const UNUSABLE_ACCOUNT_PATTERNS: readonly RegExp[] = [
  /oauth\b[^.\n]*not allowed/i,
  /organization\b[^.\n]*(disabled|suspended|not allowed)/i,
  /account\b[^.\n]*(disabled|suspended|banned|terminated)/i,
  /subscription\b[^.\n]*(expired|ended|cancell?ed|inactive|required)/i,
  /credit balance is too low/i,
];

/**
 * Extract the provider error message from an Anthropic JSON (or plain text)
 * error response body.
 */
export function extractErrorMessage(body: string): string {
  if (!body) return "";
  try {
    const parsed = JSON.parse(body) as {
      error?: { message?: unknown };
      message?: unknown;
    };
    if (typeof parsed?.error?.message === "string") return parsed.error.message;
    if (typeof parsed?.message === "string") return parsed.message;
  } catch {
    // Non-JSON response body
  }
  return body;
}

/**
 * Determine whether a provider error indicates the account itself cannot make
 * OAuth requests anymore (e.g. subscription ended, OAuth disallowed for org,
 * org/account disabled) rather than a transient or request-specific error.
 */
export function isUnusableAccountError(
  status: number | undefined,
  message: string | undefined,
): boolean {
  if (!message) return false;
  if (status !== undefined && status !== 400 && status !== 401 && status !== 403) {
    return false;
  }
  return UNUSABLE_ACCOUNT_PATTERNS.some((pattern) => pattern.test(message));
}

/**
 * Disable an account that can no longer authenticate (e.g. subscription ended /
 * OAuth disallowed for its organization) and switch activeAccountId to the
 * next valid account so requests never remain stuck on the broken account.
 */
export function handleUnusableAccount(accountId: string): UnusableAccountResult {
  const storage = loadAccounts();
  const now = Date.now();

  const account = storage.accounts.find((a) => a.id === accountId);
  if (account) {
    account.enabled = false;
  }
  invalidateCache(accountId);

  const valid = storage.accounts.filter(
    (a) =>
      a.id !== accountId &&
      a.enabled &&
      a.credentials.expiresAt > now
  );

  const ready = valid.find(
    (a) => !a.rateLimitedUntil || a.rateLimitedUntil <= now
  );
  if (ready) {
    storage.activeAccountId = ready.id;
    saveAccounts(storage);
    return { next: ready, switchedTo: ready };
  }

  const rateLimited = valid.sort(
    (a, b) => (a.rateLimitedUntil ?? 0) - (b.rateLimitedUntil ?? 0)
  )[0];
  if (rateLimited) {
    storage.activeAccountId = rateLimited.id;
    saveAccounts(storage);
    return { next: null, switchedTo: rateLimited };
  }

  if (account) {
    saveAccounts(storage);
  }
  return { next: null, switchedTo: null };
}

/**
 * Get shortest wait time across all rate-limited accounts
 */
export function getShortestWait(): number | null {
  const storage = loadAccounts();
  const now = Date.now();

  let shortest = Infinity;

  for (const account of storage.accounts) {
    if (account.rateLimitedUntil && account.rateLimitedUntil > now) {
      shortest = Math.min(shortest, account.rateLimitedUntil - now);
    }
  }

  return Number.isFinite(shortest) ? shortest : null;
}
