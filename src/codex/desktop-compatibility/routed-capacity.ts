import type { OcxConfig } from "../../types";
import { loadConfig } from "../../config";
import { hasOwnProvider } from "../../config/provider-name";
import { cachedProviderQuotaIsExhausted } from "../../combos/resolve";
import { fetchProviderQuotaReports } from "../../providers/quota";
import { providerQuotaRoutingBinding } from "../../providers/quota-routing-cache";
import { isDisplayOnlyQuota, PROVIDER_QUOTA_MAX_AGE_MS, type ProviderQuota } from "../../providers/quota-types";
import { isBuiltInChatGptForwardProvider, routingEvidence, type ProviderQuotaReport } from "../../providers/quota/report-cache";

function availableWindow(percent: number | undefined, resetAt: number | undefined, now: number): boolean {
  return typeof percent === "number" && Number.isFinite(percent) && percent >= 0 && percent < 100
    && (resetAt === undefined || (Number.isFinite(resetAt) && resetAt > now));
}

function hasAvailableQuota(quota: ProviderQuota, now: number): boolean {
  if (isDisplayOnlyQuota(quota) || !Number.isFinite(quota.updatedAt) || quota.updatedAt < 0
    || quota.updatedAt > now || now - quota.updatedAt >= PROVIDER_QUOTA_MAX_AGE_MS
    || cachedProviderQuotaIsExhausted(quota, now)) return false;

  const credits = quota.creditsUsd;
  const unexpiredCredits = credits && (credits.expiresAt === undefined
    || (Number.isFinite(credits.expiresAt) && credits.expiresAt > now));
  return Boolean((unexpiredCredits && (credits.unlimited === true
      || (Number.isFinite(credits.remaining) && credits.remaining > 0)))
    || availableWindow(quota.fiveHourPercent, quota.fiveHourResetAt, now)
    || availableWindow(quota.weeklyPercent, quota.weeklyResetAt, now)
    || availableWindow(quota.monthlyPercent, quota.monthlyResetAt, now)
    || quota.customWindows?.some(window => window.modelId === undefined && window.scope !== "model"
      && window.rejected !== true && availableWindow(window.percent, window.resetAt, now)));
}

/**
 * Whether a provider other than the native ChatGPT/Codex account can still serve a turn.
 * Only a configured, enabled provider with current inference quota evidence counts.
 */
export function routedCapacityFromReports(config: Pick<OcxConfig, "providers">, reports: readonly ProviderQuotaReport[], now: number): boolean {
  return reports.some(report => {
    if (!hasOwnProvider(config.providers, report.provider)) return false;
    const provider = config.providers[report.provider]!;
    if (provider.disabled === true || isBuiltInChatGptForwardProvider(report.provider, provider)
      || isDisplayOnlyQuota(report.quota)) return false;
    if (provider.authMode === "oauth" || provider.adapter === "claude-cli") {
      return hasAvailableQuota(report.quota, now);
    }
    const evidence = routingEvidence.get(report);
    return evidence !== undefined && evidence.binding === providerQuotaRoutingBinding(report.provider, provider)
      && hasAvailableQuota(evidence.quota, now);
  });
}

/** Reads the same provider quota reports as the dashboard (five-minute cache, upstream probe when stale). */
export async function hasRoutedProviderCapacity(): Promise<boolean> {
  const config = loadConfig();
  const { reports } = await fetchProviderQuotaReports(config);
  return routedCapacityFromReports(config, reports, Date.now());
}

/**
 * Follows routed capacity across runtime ticks and refreshes usage streams only on a real change.
 * `period` names the current routed activation (its generation), or null outside routed mode.
 * Each activation starts from a fresh baseline, even when the mode changed between two ticks, and
 * a failed probe or one that finished under another activation is not a capacity change.
 */
export function createRoutedCapacityWatch(read: () => Promise<boolean>, refresh: () => Promise<unknown>,
  period: () => number | null, intervalMs = 30000) {
  let lastCheck = 0, last: boolean | null = null, lastPeriod: number | null = null;
  return async (now: number) => {
    const current = period();
    if (current !== lastPeriod) { lastPeriod = current; last = null; lastCheck = 0; }
    if (current === null || now - lastCheck < intervalMs) return;
    lastCheck = now;
    const capacity = await read().catch(() => null);
    if (capacity === null || period() !== current) return;
    if (last !== null && capacity !== last) await refresh();
    last = capacity;
  };
}
