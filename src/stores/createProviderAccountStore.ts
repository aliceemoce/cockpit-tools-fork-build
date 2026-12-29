import { create } from 'zustand';
import type { PlatformId } from '../types/platform';
import { emitAccountsChanged, emitCurrentAccountChanged } from '../utils/accountSyncEvents';
import { refreshAccountBatch, type AccountRefreshSummary } from '../utils/accountRefreshBatch';

type ProviderUsage = {
  inlineSuggestionsUsedPercent: number | null;
  chatMessagesUsedPercent: number | null;
  premiumRequestsUsedPercent?: number | null;
  inlineIncluded?: boolean;
  chatIncluded?: boolean;
  premiumIncluded?: boolean;
  allowanceResetAt?: number | null;
  remainingCompletions?: number | null;
  remainingChat?: number | null;
  remainingPremiumRequests?: number | null;
  totalCompletions?: number | null;
  totalChat?: number | null;
  totalPremiumRequests?: number | null;
  usedPremiumRequests?: number | null;
};

type ProviderAccountAugmentation = {
  id: string;
  email?: string | null;
  plan_type?: string | null;
  quota?: unknown;
  quota_error?: { message: string } | null;
  quota_query_last_error?: string | null;
};

type ProviderService<TAccount> = {
  listAccounts: () => Promise<TAccount[]>;
  deleteAccount: (accountId: string) => Promise<void>;
  deleteAccounts: (accountIds: string[]) => Promise<void>;
  injectAccount: (accountId: string) => Promise<unknown>;
  refreshToken: (accountId: string) => Promise<TAccount>;
  refreshAllTokens: () => Promise<number | void | AccountRefreshSummary>;
  importFromJson: (jsonContent: string) => Promise<TAccount[]>;
  exportAccounts: (accountIds: string[]) => Promise<string>;
  updateAccountTags: (accountId: string, tags: string[]) => Promise<TAccount>;
};

type ProviderMapper<TAccount> = {
  getDisplayEmail: (account: TAccount) => string;
  getPlanBadge: (account: TAccount) => string;
  getUsage: (account: TAccount) => ProviderUsage;
};

type ProviderStoreOptions = {
  platformId: PlatformId;
  currentAccountIdKey?: string;
  resolveCurrentAccountId?: () => Promise<string | null>;
  /**
   * 账号列表尚未加载到内存时（例如 Cursor 分页页签），仍允许调用后端快速解析当前账号，
   * 避免当前账号定时刷新因为 store.accounts 为空而直接跳过。
   */
  resolveCurrentAccountIdWhenEmpty?: boolean;
  /** 后端可能合法返回 null（如关闭「切号同步官方登录」），允许清空当前账号。 */
  acceptEmptyCurrentAccountId?: boolean;
  persistCurrentAccountId?: boolean;
  hydrateCurrentAccountId?: boolean;
  preserveSourceQuota?: boolean;
};

export interface ProviderAccountStoreState<TAccount> {
  accounts: TAccount[];
  currentAccountId: string | null;
  loading: boolean;
  error: string | null;
  fetchCurrentAccountId: () => Promise<string | null>;
  setCurrentAccountId: (accountId: string | null) => void;
  fetchAccounts: () => Promise<void>;
  /** 丢弃进行中的 list 请求结果（切页卸载时调用，避免过期 set 抢状态） */
  cancelPendingFetches: () => void;
  switchAccount: (accountId: string) => Promise<void>;
  deleteAccounts: (accountIds: string[]) => Promise<void>;
  refreshToken: (accountId: string) => Promise<void>;
  refreshSelectedTokens: (accountIds: string[]) => ReturnType<typeof refreshAccountBatch>;
  refreshAllTokens: () => Promise<void | AccountRefreshSummary>;
  importFromJson: (jsonContent: string) => Promise<TAccount[]>;
  exportAccounts: (accountIds: string[]) => Promise<string>;
  updateAccountTags: (accountId: string, tags: string[], options?: { deferRefresh?: boolean }) => Promise<TAccount>;
}

export function createProviderAccountStore<TAccount extends ProviderAccountAugmentation>(
  cacheKey: string,
  service: ProviderService<TAccount>,
  mapper: ProviderMapper<TAccount>,
  options: ProviderStoreOptions,
) {
  const currentAccountIdKey = options?.currentAccountIdKey ?? null;
  const hasCurrentAccountResolver = typeof options?.resolveCurrentAccountId === 'function';
  const acceptEmptyCurrentAccountId = options?.acceptEmptyCurrentAccountId === true;
  const shouldPersistCurrentAccountId =
    options?.persistCurrentAccountId ?? !hasCurrentAccountResolver;
  const shouldHydrateCurrentAccountId =
    options?.hydrateCurrentAccountId ?? shouldPersistCurrentAccountId;
  let allowNextEmptyCurrentAccountId = false;
  let fetchAccountsSeq = 0;
  let fetchCurrentAccountSeq = 0;

  // 全表账号只留内存。旧版把整表 JSON.stringify 进 localStorage，账号上千时同步写主线程，
  // 会拖垮不显示账号列表的页（总览/多开等）。启动时清掉错误落点。
  try {
    if (typeof localStorage !== 'undefined' && localStorage.getItem(cacheKey) != null) {
      localStorage.removeItem(cacheKey);
    }
  } catch {
    // ignore
  }

  const loadCurrentAccountId = (): string | null => {
    if (!currentAccountIdKey || !shouldHydrateCurrentAccountId) {
      return null;
    }

    try {
      const raw = localStorage.getItem(currentAccountIdKey);
      const value = raw?.trim();
      return value ? value : null;
    } catch {
      return null;
    }
  };

  const persistCurrentAccountId = (accountId: string | null) => {
    if (!currentAccountIdKey || !shouldPersistCurrentAccountId) {
      return;
    }

    try {
      if (accountId) {
        localStorage.setItem(currentAccountIdKey, accountId);
      } else {
        localStorage.removeItem(currentAccountIdKey);
      }
    } catch {
      // ignore cache write failures
    }
  };

  const normalizeCurrentAccountId = (
    accountId: string | null | undefined,
    accounts: TAccount[],
  ): string | null => {
    const value = accountId?.trim();
    if (!value) return null;
    if (accounts.length === 0) return value;
    return accounts.some((account) => account.id === value) ? value : null;
  };

  const mapAccountsForUnifiedView = (accounts: TAccount[]): TAccount[] => {
    return accounts.map((account) => {
      const email = mapper.getDisplayEmail(account);
      const usage = mapper.getUsage(account);
      const hourlyPct =
        usage.inlineSuggestionsUsedPercent ?? usage.chatMessagesUsedPercent;
      const weeklyPct =
        usage.chatMessagesUsedPercent ?? usage.inlineSuggestionsUsedPercent;
      const quota =
        hourlyPct == null && weeklyPct == null
          ? undefined
          : {
              hourly_percentage: hourlyPct ?? 0,
              weekly_percentage: weeklyPct ?? 0,
              hourly_reset_time: usage.allowanceResetAt ?? null,
              weekly_reset_time: usage.allowanceResetAt ?? null,
              raw_data: {
                remainingCompletions: usage.remainingCompletions,
                remainingChat: usage.remainingChat,
                remainingPremiumRequests: usage.remainingPremiumRequests,
                totalCompletions: usage.totalCompletions,
                totalChat: usage.totalChat,
                totalPremiumRequests: usage.totalPremiumRequests,
                usedPremiumRequests: usage.usedPremiumRequests,
                premiumRequestsUsedPercent: usage.premiumRequestsUsedPercent ?? null,
                inlineIncluded: usage.inlineIncluded === true,
                chatIncluded: usage.chatIncluded === true,
                premiumIncluded: usage.premiumIncluded === true,
              },
            };

      return {
        ...account,
        email,
        plan_type: mapper.getPlanBadge(account),
        quota: options.preserveSourceQuota ? account.quota : quota,
      };
    });
  };

  return create<ProviderAccountStoreState<TAccount>>((set, get) => {
    // A foreground refresh can supersede the read immediately following a
    // deletion. Carry the exact selected ids through that read, never beyond it.
    const deletedDuringRead = new Set<string>();
    let latestRead: Promise<void> = Promise.resolve();

    const readAccounts = async (requestId: number): Promise<void> => {
      set({ loading: true, error: null });
      try {
        const accounts = await service.listAccounts();
        if (requestId !== fetchAccountsSeq) return latestRead;
        if (
          accounts.length === 0 &&
          get().accounts.some((account) => !deletedDuringRead.has(account.id))
        ) {
          console.warn(`[Provider Store] 忽略异常空账号列表，保留内存列表: ${cacheKey}`);
          set({ loading: false });
          return;
        }
        deletedDuringRead.clear();
        const mapped = mapAccountsForUnifiedView(accounts);
        set({ accounts: mapped, loading: false });
        await get().fetchCurrentAccountId();
      } catch (e) {
        if (requestId !== fetchAccountsSeq) return latestRead;
        set({ error: String(e), loading: false });
      } finally {
        if (requestId === fetchAccountsSeq) deletedDuringRead.clear();
      }
    };

    const fetchAccountsInternal = (deleted?: ReadonlySet<string>): Promise<void> => {
      deleted?.forEach((id) => deletedDuringRead.add(id));
      const requestId = ++fetchAccountsSeq;
      const read = readAccounts(requestId);
      // A loading-state subscriber can already have started the next read.
      if (requestId === fetchAccountsSeq) latestRead = read;
      return read;
    };

    return {
      accounts: [],
      currentAccountId: loadCurrentAccountId(),
      loading: false,
      error: null,

      fetchCurrentAccountId: async () => {
        const requestId = ++fetchCurrentAccountSeq;
        const accounts = get().accounts;

        if (accounts.length === 0) {
          if (
            options?.resolveCurrentAccountIdWhenEmpty &&
            typeof options.resolveCurrentAccountId === 'function'
          ) {
            try {
              const resolvedAccountId = await options.resolveCurrentAccountId();
              if (requestId !== fetchCurrentAccountSeq) {
                return get().currentAccountId;
              }
              const currentAccountId = resolvedAccountId ?? null;
              set({ currentAccountId });
              persistCurrentAccountId(currentAccountId);
              return currentAccountId;
            } catch (error) {
              if (requestId !== fetchCurrentAccountSeq) {
                return get().currentAccountId;
              }
              console.error(
                `[Provider Store] Failed to resolve current account for ${cacheKey}:`,
                error,
              );
            }
          }
          set({ currentAccountId: null });
          persistCurrentAccountId(null);
          return null;
        }

        if (!options?.resolveCurrentAccountId) {
          const currentAccountId = normalizeCurrentAccountId(get().currentAccountId, accounts);
          set({ currentAccountId });
          persistCurrentAccountId(currentAccountId);
          return currentAccountId;
        }

        try {
          const resolvedAccountId = await options.resolveCurrentAccountId();
          if (requestId !== fetchCurrentAccountSeq) {
            return get().currentAccountId;
          }
          if (
            !resolvedAccountId &&
            get().currentAccountId &&
            accounts.length > 0 &&
            !acceptEmptyCurrentAccountId &&
            !allowNextEmptyCurrentAccountId
          ) {
            console.warn(
              `[Provider Store] 忽略异常空当前账号，保留本地缓存: ${cacheKey}`,
            );
            return get().currentAccountId;
          }
          allowNextEmptyCurrentAccountId = false;
          const currentAccountId = normalizeCurrentAccountId(resolvedAccountId, accounts);
          set({ currentAccountId });
          persistCurrentAccountId(currentAccountId);
          return currentAccountId;
        } catch (error) {
          if (requestId !== fetchCurrentAccountSeq) {
            return get().currentAccountId;
          }
          console.error(`[Provider Store] Failed to resolve current account for ${cacheKey}:`, error);
          const currentAccountId = normalizeCurrentAccountId(get().currentAccountId, accounts);
          set({ currentAccountId });
          persistCurrentAccountId(currentAccountId);
          return currentAccountId;
        } finally {
          if (requestId === fetchCurrentAccountSeq) {
            allowNextEmptyCurrentAccountId = false;
          }
        }
      },

      setCurrentAccountId: (accountId: string | null) => {
        fetchCurrentAccountSeq += 1;
        const currentAccountId = normalizeCurrentAccountId(accountId, get().accounts);
        set({ currentAccountId });
        persistCurrentAccountId(currentAccountId);
      },

      fetchAccounts: () => fetchAccountsInternal(),

      cancelPendingFetches: () => {
        fetchAccountsSeq += 1;
        fetchCurrentAccountSeq += 1;
        if (get().loading) {
          set({ loading: false });
        }
      },

      deleteAccounts: async (accountIds: string[]) => {
        if (accountIds.length === 0) return;
        const { accounts, currentAccountId } = get();
        const selected = new Set(accountIds);
        const previousCurrentAccountId = currentAccountId;
        allowNextEmptyCurrentAccountId = previousCurrentAccountId
          ? selected.has(previousCurrentAccountId)
          : false;
        let completed = false;
        try {
          if (accountIds.length === 1) {
            await service.deleteAccount(accountIds[0]);
          } else {
            await service.deleteAccounts(accountIds);
          }
          completed = true;
        } finally {
          try {
            // The deletion may already be committed even if its cleanup failed.
            await fetchAccountsInternal(selected);
            // A read error (or an anomalous empty read) leaves the old in-memory
            // list intact. Remove only confirmed deletions from that same
            // snapshot. A newer list, including a re-import of the same id, wins.
            if (completed && get().accounts === accounts) {
              const kept = accounts.filter((account) => !selected.has(account.id));
              if (kept.length !== accounts.length) {
                const active = get().currentAccountId;
                const current = active && selected.has(active) ? null : active;
                fetchCurrentAccountSeq++;
                set({ accounts: kept, currentAccountId: current });
                persistCurrentAccountId(current);
              }
            }
            const remaining = new Set(get().accounts.map((account) => account.id));
            if (completed || accounts.some(({ id }) => selected.has(id) && !remaining.has(id))) {
              await emitAccountsChanged({ platformId: options.platformId, reason: 'delete' });
            }
            if (currentAccountId !== get().currentAccountId) {
              await emitCurrentAccountChanged({
                platformId: options.platformId,
                accountId: get().currentAccountId,
                reason: 'delete',
              });
            }
          } finally {
            allowNextEmptyCurrentAccountId = false;
          }
        }
      },

      switchAccount: async (accountId: string) => {
        await service.injectAccount(accountId);
        // acceptEmpty：以后端为准（如 Grok 关闭「切号同步官方登录」时无当前账号）。
        // 其他平台仍乐观写入当前账号，再拉取列表/状态。
        if (acceptEmptyCurrentAccountId && hasCurrentAccountResolver) {
          allowNextEmptyCurrentAccountId = true;
          await get().fetchAccounts();
        } else {
          get().setCurrentAccountId(accountId);
          await get().fetchAccounts();
        }
        await emitCurrentAccountChanged({
          platformId: options.platformId,
          accountId: get().currentAccountId,
          reason: 'switch',
        });
      },

      refreshToken: async (accountId: string) => {
        try {
          const updated = await service.refreshToken(accountId);
          // Some providers persist a valid login and the previous balance even
          // when the actual quota query failed. Report that failure to callers.
          const error = updated.quota_query_last_error?.trim();
          if (error) throw new Error(error);
        } finally {
          await get().fetchAccounts();
        }
        const readError = get().error;
        if (readError) throw new Error(readError);
      },

      refreshSelectedTokens: async (accountIds) => {
        const result = await refreshAccountBatch([...new Set(accountIds)], async (id) => {
          const account = await service.refreshToken(id);
          const error = account.quota_error?.message || account.quota_query_last_error?.trim();
          if (error) throw new Error(error);
        });
        if (accountIds.length) await get().fetchAccounts();
        return result;
      },

      refreshAllTokens: async () => {
        let result;
        try {
          result = await service.refreshAllTokens();
        } finally {
          await get().fetchAccounts();
        }
        const readError = get().error;
        if (readError) throw new Error(readError);
        // A number alone cannot identify failures. Some platforms skip
        // ineligible accounts, so only publish counts actually reported.
        if (result && typeof result === 'object') return result;
      },

      importFromJson: async (jsonContent: string) => {
        const accounts = await service.importFromJson(jsonContent);
        await get().fetchAccounts();
        await emitAccountsChanged({
          platformId: options.platformId,
          reason: 'import',
        });
        return accounts;
      },

      exportAccounts: async (accountIds: string[]) => {
        return await service.exportAccounts(accountIds);
      },

      updateAccountTags: async (accountId: string, tags: string[], updateOptions) => {
        const account = await service.updateAccountTags(accountId, tags);
        if (!updateOptions?.deferRefresh) await get().fetchAccounts();
        return account;
      },
    };
  });
}