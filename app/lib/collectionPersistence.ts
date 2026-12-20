import {
  CycleCollectionEntriesData,
  HISTORICAL_CYCLE_ID,
  JOINT_CYCLE_ID,
  NEW_CYCLE_ID,
  ALT_AUG_NOV_CYCLE_ID,
  encodeFirestoreDocId,
  getCycleStorageKey,
  normalizePartyName,
} from './billingCycles';
import type { BuyerLedgerEntry } from './buyerLedger';

export type CollectionFieldName =
  | 'receivedAmount'
  | 'paymentMode'
  | 'paymentStatus'
  | 'customBillNo'
  | 'remark'
  | 'paidTillMonth';

export interface CollectionSnapshotMeta {
  fromCache: boolean;
  hasPendingWrites: boolean;
  isEmpty?: boolean;
  docUpdatedAtByBuyer?: Record<string, string>;
}

export interface PendingBuyerFieldEdit {
  operationId: string;
  cycleId: string;
  permanentBuyerId: string;
  buyer: string;
  field: CollectionFieldName;
  periodKey?: string;
  value: string;
  expectedUpdatedAt?: string | null;
  createdAt: string;
  updatedAt: string;
  lastPaymentAt?: string | null;
  ledgerDelta?: {
    prevAmt: number;
    nextAmt: number;
    paymentMode: 'CHQEE' | 'CASH';
    remarks: string;
  };
  status: 'pending' | 'saving' | 'failed';
  retryCount: number;
  error?: string;
}

export interface FieldSaveResult {
  ok: boolean;
  conflict?: boolean;
  updatedAt?: string;
  error?: string;
}

export type CollectionSyncStatus = 'synced' | 'syncing' | 'local_only' | 'error';

const ALL_PERIODS_STORAGE_KEY = 'all_periods';

const CYCLE_COLLECTION_STORAGE_KEYS = [
  'collection_paymentStatusMap',
  'collection_customBillNosMap',
  'collection_remarksMap',
  'collection_receivedAmountMap',
  'collection_paymentModeMap',
  'collection_paidTillMonthMap',
  'collection_timestampsMap',
] as const;

export const EMPTY_CYCLE_COLLECTION_DATA: CycleCollectionEntriesData = {
  paymentStatusMap: {},
  customBillNosMap: {},
  remarksMap: {},
  receivedAmountMap: {},
  paymentModeMap: {},
  paidTillMonthMap: {},
};

/**
 * Pure key for deduplicating pending explicit edits per
 * (cycleId, permanentBuyerId, field, periodKey).
 */
export function getPendingEditKey(
  edit: Pick<PendingBuyerFieldEdit, 'cycleId' | 'permanentBuyerId' | 'field' | 'periodKey'>
): string {
  const safePeriod = edit.field === 'receivedAmount' ? edit.periodKey || ALL_PERIODS_STORAGE_KEY : '';
  return `${edit.cycleId}::${edit.permanentBuyerId}::${edit.field}::${safePeriod}`;
}

export function isWriteProtectedCycle(cycleId: string, isJointView?: boolean): boolean {
  if (isJointView) return true;
  return !cycleId || cycleId === JOINT_CYCLE_ID;
}

export function normalizeReceivedPeriodKey(periodKey?: string): string {
  if (!periodKey || periodKey === '__all__') return ALL_PERIODS_STORAGE_KEY;
  return periodKey;
}

export function makeCollectionRecvKey(buyer: string, periodKey?: string): string {
  return `${buyer}::${normalizeReceivedPeriodKey(periodKey)}`;
}

export function cloneCollectionData(data?: CycleCollectionEntriesData | null): CycleCollectionEntriesData {
  return {
    paymentStatusMap: { ...(data?.paymentStatusMap || {}) },
    customBillNosMap: { ...(data?.customBillNosMap || {}) },
    remarksMap: { ...(data?.remarksMap || {}) },
    receivedAmountMap: { ...(data?.receivedAmountMap || {}) },
    paymentModeMap: { ...(data?.paymentModeMap || {}) },
    paidTillMonthMap: { ...(data?.paidTillMonthMap || {}) },
  };
}

/**
 * Overlay ONLY explicit pending user edits for `cycleId` onto a base snapshot.
 * Never merges an arbitrary previous cycle or cached collection map.
 */
export function applyPendingEditsOverlay(
  base: CycleCollectionEntriesData,
  pendingEdits: PendingBuyerFieldEdit[],
  cycleId: string
): CycleCollectionEntriesData {
  const next = cloneCollectionData(base);
  for (const edit of pendingEdits) {
    if (edit.cycleId !== cycleId) continue;
    switch (edit.field) {
      case 'paymentStatus':
        next.paymentStatusMap[edit.buyer] = edit.value as 'Received' | 'Not Received';
        break;
      case 'customBillNo':
        next.customBillNosMap[edit.buyer] = edit.value;
        break;
      case 'remark':
        next.remarksMap[edit.buyer] = edit.value;
        break;
      case 'paymentMode':
        next.paymentModeMap[edit.buyer] = edit.value as 'CHQEE' | 'CASH';
        break;
      case 'paidTillMonth':
        next.paidTillMonthMap[edit.buyer] = edit.value;
        break;
      case 'receivedAmount':
        next.receivedAmountMap[makeCollectionRecvKey(edit.buyer, edit.periodKey)] = edit.value;
        break;
    }
  }
  return next;
}

/**
 * Strictly reconcile an incoming Firestore snapshot with authoritative server state
 * and explicit pending user edits.
 *
 * Rules:
 * - Authoritative server snapshot (`!fromCache && !hasPendingWrites`) replaces cached data;
 *   an empty server receivedAmountMap remains empty (`{}`), and an intentional `"0"` stays `"0"`.
 * - A cached snapshot (`fromCache`) NEVER overwrites an already-received authoritative server snapshot.
 * - A snapshot that is behind a recovery epoch mismatch is discarded cleanly.
 * - `Cloud Synced` (`'synced'`) is reported ONLY when `!fromCache && !hasPendingWrites`
 *   and zero pending/failed user edits remain for the cycle.
 */
export function reconcileCollectionSnapshot(params: {
  cycleId: string;
  authoritativeServerData: CycleCollectionEntriesData | null;
  incomingSnapshotData: CycleCollectionEntriesData;
  meta: CollectionSnapshotMeta;
  pendingEdits: PendingBuyerFieldEdit[];
  recoveryEpochMismatch?: boolean;
}): {
  nextAuthoritativeServerData: CycleCollectionEntriesData | null;
  displayedData: CycleCollectionEntriesData;
  syncStatus: CollectionSyncStatus;
  ignoredStaleCache: boolean;
} {
  const {
    cycleId,
    authoritativeServerData,
    incomingSnapshotData,
    meta,
    pendingEdits,
    recoveryEpochMismatch = false,
  } = params;

  const cycleEdits = pendingEdits.filter((e) => e.cycleId === cycleId);
  const hasFailed = cycleEdits.some((e) => e.status === 'failed');
  const hasPending = cycleEdits.length > 0;

  if (recoveryEpochMismatch && meta.fromCache) {
    const emptyBase = cloneCollectionData(EMPTY_CYCLE_COLLECTION_DATA);
    return {
      nextAuthoritativeServerData: authoritativeServerData,
      displayedData: applyPendingEditsOverlay(emptyBase, cycleEdits, cycleId),
      syncStatus: hasFailed ? 'error' : hasPending || meta.hasPendingWrites ? 'syncing' : 'local_only',
      ignoredStaleCache: true,
    };
  }

  // Reject offline/cached snapshot if we already have authoritative server state for this cycle
  if (meta.fromCache && authoritativeServerData !== null) {
    return {
      nextAuthoritativeServerData: authoritativeServerData,
      displayedData: applyPendingEditsOverlay(authoritativeServerData, cycleEdits, cycleId),
      syncStatus: hasFailed ? 'error' : hasPending || meta.hasPendingWrites ? 'syncing' : 'local_only',
      ignoredStaleCache: true,
    };
  }

  const isAuthoritativeServer = !meta.fromCache && !meta.hasPendingWrites;
  const nextAuthoritative = isAuthoritativeServer
    ? cloneCollectionData(incomingSnapshotData)
    : authoritativeServerData;

  const baseForDisplay = isAuthoritativeServer
    ? cloneCollectionData(incomingSnapshotData)
    : cloneCollectionData(incomingSnapshotData);

  const displayedData = applyPendingEditsOverlay(baseForDisplay, cycleEdits, cycleId);

  let syncStatus: CollectionSyncStatus;
  if (hasFailed) {
    syncStatus = 'error';
  } else if (hasPending || meta.hasPendingWrites) {
    syncStatus = 'syncing';
  } else if (meta.fromCache) {
    syncStatus = 'local_only';
  } else {
    syncStatus = 'synced';
  }

  return {
    nextAuthoritativeServerData: nextAuthoritative,
    displayedData,
    syncStatus,
    ignoredStaleCache: false,
  };
}

/**
 * Check whether a confirmed server snapshot already reflects a pending edit's value.
 */
export function snapshotConfirmsPendingEdit(
  serverData: CycleCollectionEntriesData,
  edit: PendingBuyerFieldEdit
): boolean {
  switch (edit.field) {
    case 'paymentStatus':
      return serverData.paymentStatusMap[edit.buyer] === edit.value;
    case 'customBillNo':
      return (serverData.customBillNosMap[edit.buyer] ?? '') === edit.value;
    case 'remark':
      return (serverData.remarksMap[edit.buyer] ?? '') === edit.value;
    case 'paymentMode':
      return serverData.paymentModeMap[edit.buyer] === edit.value;
    case 'paidTillMonth':
      return (serverData.paidTillMonthMap[edit.buyer] ?? '') === edit.value;
    case 'receivedAmount':
      return (serverData.receivedAmountMap[makeCollectionRecvKey(edit.buyer, edit.periodKey)] ?? '') === edit.value;
  }
}

/**
 * Build a deterministic, idempotent ledger entry tied to an explicit payment operation ID.
 * Retrying a failed write updates/preserves the same ledger document ID rather than
 * creating duplicate credits.
 */
export function buildFieldEditLedgerEntry(edit: PendingBuyerFieldEdit): BuyerLedgerEntry | null {
  if (!edit.ledgerDelta) return null;
  const delta = Math.round((edit.ledgerDelta.nextAmt - edit.ledgerDelta.prevAmt) * 100) / 100;
  if (Math.abs(delta) < 0.005) return null;

  const isPositive = delta > 0;
  const entryId = `ledger_op_${edit.operationId}`;

  return {
    id: entryId,
    buyerId: edit.permanentBuyerId,
    buyerName: edit.buyer,
    billingCycleId: edit.cycleId,
    entryDate: edit.updatedAt.slice(0, 10),
    recordedAt: edit.updatedAt,
    entryType: isPositive ? 'payment_received' : 'correction_reversal',
    particulars: isPositive
      ? `Received Amt Edit (+₹${delta.toFixed(2)})`
      : `Received Amt Correction (-₹${Math.abs(delta).toFixed(2)})`,
    debit: isPositive ? 0 : Math.abs(delta),
    credit: isPositive ? delta : 0,
    paymentMode: edit.ledgerDelta.paymentMode,
    runningBalance: 0,
    remarks:
      edit.ledgerDelta.remarks ||
      `Updated cumulative received from ₹${edit.ledgerDelta.prevAmt.toFixed(2)} to ₹${edit.ledgerDelta.nextAmt.toFixed(2)}`,
    idempotencyKey: entryId,
  };
}

/**
 * Purge localStorage collection caches for a specific cycle (e.g. after recovery or epoch mismatch).
 */
export function clearCycleCollectionLocalCache(cycleId: string, newRecoveryVersion?: string): void {
  if (typeof window === 'undefined' || !cycleId) return;
  try {
    CYCLE_COLLECTION_STORAGE_KEYS.forEach((key) => {
      localStorage.removeItem(getCycleStorageKey(cycleId, key));
    });
    if (newRecoveryVersion) {
      localStorage.setItem(getCycleStorageKey(cycleId, 'collection_recovery_version'), newRecoveryVersion);
    }
  } catch { }
}

/**
 * Check if the server's `collectionRecoveryVersion` supersedes this browser's stored version.
 * If so, purge stale local collection caches immediately before reading or displaying them.
 */
export function reconcileCycleRecoveryVersionInLocalCache(
  cycleId: string,
  serverRecoveryVersion?: string | null
): boolean {
  if (typeof window === 'undefined' || !cycleId || !serverRecoveryVersion) return false;
  try {
    const versionKey = getCycleStorageKey(cycleId, 'collection_recovery_version');
    const localVersion = localStorage.getItem(versionKey);
    if (localVersion !== serverRecoveryVersion) {
      clearCycleCollectionLocalCache(cycleId, serverRecoveryVersion);
      return true;
    }
  } catch { }
  return false;
}

/**
 * Persist reconciled cycle collection maps cleanly to localStorage (only for non-Joint cycles
 * after hydration/server update; never persists empty placeholder over Joint View).
 */
export function writeCycleCollectionToLocalCache(
  cycleId: string,
  data: CycleCollectionEntriesData
): void {
  if (typeof window === 'undefined' || isWriteProtectedCycle(cycleId)) return;
  try {
    localStorage.setItem(getCycleStorageKey(cycleId, 'collection_paymentStatusMap'), JSON.stringify(data.paymentStatusMap || {}));
    localStorage.setItem(getCycleStorageKey(cycleId, 'collection_customBillNosMap'), JSON.stringify(data.customBillNosMap || {}));
    localStorage.setItem(getCycleStorageKey(cycleId, 'collection_remarksMap'), JSON.stringify(data.remarksMap || {}));
    localStorage.setItem(getCycleStorageKey(cycleId, 'collection_receivedAmountMap'), JSON.stringify(data.receivedAmountMap || {}));
    localStorage.setItem(getCycleStorageKey(cycleId, 'collection_paymentModeMap'), JSON.stringify(data.paymentModeMap || {}));
    localStorage.setItem(getCycleStorageKey(cycleId, 'collection_paidTillMonthMap'), JSON.stringify(data.paidTillMonthMap || {}));
  } catch { }
}

// ---------------------------------------------------------------------------
// Global Recovery Write-Suspension & Field-Scoped Edit Controller
// ---------------------------------------------------------------------------

const suspendedCycles = new Set<string>();
const recoveryListeners = new Set<(cycleId: string, suspended: boolean) => void>();

export function suspendCycleCollectionWrites(
  cycleIds: string[] = [HISTORICAL_CYCLE_ID, NEW_CYCLE_ID, ALT_AUG_NOV_CYCLE_ID]
): void {
  cycleIds.forEach((cid) => {
    suspendedCycles.add(cid);
    recoveryListeners.forEach((cb) => cb(cid, true));
  });
}

export function resumeCycleCollectionWrites(
  cycleIds: string[] = [HISTORICAL_CYCLE_ID, NEW_CYCLE_ID, ALT_AUG_NOV_CYCLE_ID]
): void {
  cycleIds.forEach((cid) => {
    suspendedCycles.delete(cid);
    recoveryListeners.forEach((cb) => cb(cid, false));
  });
}

export function isCycleCollectionWriteSuspended(cycleId: string): boolean {
  return suspendedCycles.has(cycleId);
}

export function onCycleWriteSuspensionChange(
  listener: (cycleId: string, suspended: boolean) => void
): () => void {
  recoveryListeners.add(listener);
  return () => {
    recoveryListeners.delete(listener);
  };
}

let operationCounter = 0;

export function generateOperationId(cycleId: string, permanentBuyerId: string, field: CollectionFieldName): string {
  operationCounter += 1;
  return `${cycleId}_${permanentBuyerId}_${field}_${Date.now()}_${operationCounter}`;
}

export interface EditQueueSaveExecutor {
  saveFieldEdit: (edit: PendingBuyerFieldEdit) => Promise<FieldSaveResult>;
  saveLedgerEntry?: (buyerId: string, buyerName: string, entry: BuyerLedgerEntry) => Promise<boolean>;
  onQueueChanged?: (edits: PendingBuyerFieldEdit[]) => void;
  onEditSucceeded?: (edit: PendingBuyerFieldEdit, newUpdatedAt?: string) => void;
  onEditFailed?: (edit: PendingBuyerFieldEdit, error: string) => void;
}

/**
 * Isolated queue + per-field debouncer that NEVER touches whole collection maps
 * and NEVER reads active UI cycle state after an edit is enqueued.
 */
export class ScopedCollectionEditQueue {
  private pendingByKey = new Map<string, PendingBuyerFieldEdit>();
  private timersByKey = new Map<string, ReturnType<typeof setTimeout>>();
  private inFlightKeys = new Set<string>();
  private buyerChain = new Map<string, Promise<FieldSaveResult>>();
  private executor: EditQueueSaveExecutor;

  constructor(executor: EditQueueSaveExecutor) {
    this.executor = executor;
  }

  public getAllPending(): PendingBuyerFieldEdit[] {
    return Array.from(this.pendingByKey.values());
  }

  public getPendingForCycle(cycleId: string): PendingBuyerFieldEdit[] {
    return this.getAllPending().filter((e) => e.cycleId === cycleId);
  }

  public enqueueEdit(
    params: {
      cycleId: string;
      isJointView?: boolean;
      buyer: string;
      field: CollectionFieldName;
      periodKey?: string;
      value: string;
      expectedUpdatedAt?: string | null;
      ledgerDelta?: PendingBuyerFieldEdit['ledgerDelta'];
      createdAt?: string;
      lastPaymentAt?: string | null;
    },
    options?: { debounceMs?: number; immediate?: boolean }
  ): PendingBuyerFieldEdit | null {
    if (isWriteProtectedCycle(params.cycleId, params.isJointView)) {
      return null;
    }
    if (isCycleCollectionWriteSuspended(params.cycleId)) {
      return null;
    }

    const permanentBuyerId = encodeFirestoreDocId(normalizePartyName(params.buyer));
    const safePeriod =
      params.field === 'receivedAmount' ? normalizeReceivedPeriodKey(params.periodKey) : undefined;
    const key = getPendingEditKey({
      cycleId: params.cycleId,
      permanentBuyerId,
      field: params.field,
      periodKey: safePeriod,
    });

    const prevPending = this.pendingByKey.get(key);
    const nowIso = new Date().toISOString();

    // Preserve earliest prevAmt across rapid keystrokes so the net ledger diff matches total change
    const mergedLedgerDelta =
      params.ledgerDelta
        ? {
            prevAmt: prevPending?.ledgerDelta ? prevPending.ledgerDelta.prevAmt : params.ledgerDelta.prevAmt,
            nextAmt: params.ledgerDelta.nextAmt,
            paymentMode: params.ledgerDelta.paymentMode,
            remarks: params.ledgerDelta.remarks,
          }
        : undefined;

    const edit: PendingBuyerFieldEdit = {
      operationId:
        prevPending && prevPending.status !== 'saving'
          ? prevPending.operationId
          : generateOperationId(params.cycleId, permanentBuyerId, params.field),
      cycleId: params.cycleId,
      permanentBuyerId,
      buyer: params.buyer,
      field: params.field,
      periodKey: safePeriod,
      value: params.value,
      expectedUpdatedAt:
        prevPending?.expectedUpdatedAt !== undefined
          ? prevPending.expectedUpdatedAt
          : params.expectedUpdatedAt,
      createdAt: params.createdAt || prevPending?.createdAt || nowIso,
      updatedAt: nowIso,
      lastPaymentAt: params.lastPaymentAt ?? prevPending?.lastPaymentAt ?? null,
      ledgerDelta: mergedLedgerDelta,
      status: 'pending',
      retryCount: prevPending?.retryCount || 0,
    };

    this.pendingByKey.set(key, edit);
    this.notify();

    const existingTimer = this.timersByKey.get(key);
    if (existingTimer) {
      clearTimeout(existingTimer);
      this.timersByKey.delete(key);
    }

    if (options?.immediate || !options?.debounceMs) {
      void this.flushKey(key);
    } else {
      const timer = setTimeout(() => {
        this.timersByKey.delete(key);
        void this.flushKey(key);
      }, options.debounceMs);
      this.timersByKey.set(key, timer);
    }

    return edit;
  }

  public async flushKey(key: string): Promise<FieldSaveResult> {
    const initialEdit = this.pendingByKey.get(key);
    if (!initialEdit) return { ok: true };
    const buyerLockKey = `${initialEdit.cycleId}::${initialEdit.permanentBuyerId}`;
    const prevChain = this.buyerChain.get(buyerLockKey) || Promise.resolve({ ok: true } as FieldSaveResult);
    const nextChain = prevChain.catch(() => ({ ok: false } as FieldSaveResult)).then(() => this.executeFlushKey(key));
    this.buyerChain.set(buyerLockKey, nextChain);
    try {
      return await nextChain;
    } finally {
      if (this.buyerChain.get(buyerLockKey) === nextChain) {
        this.buyerChain.delete(buyerLockKey);
      }
    }
  }

  private async executeFlushKey(key: string): Promise<FieldSaveResult> {
    const edit = this.pendingByKey.get(key);
    if (!edit) return { ok: true };
    if (isWriteProtectedCycle(edit.cycleId) || isCycleCollectionWriteSuspended(edit.cycleId)) {
      return { ok: false, error: 'Cycle writes are locked or suspended.' };
    }
    if (this.inFlightKeys.has(key)) {
      return { ok: true };
    }

    const timer = this.timersByKey.get(key);
    if (timer) {
      clearTimeout(timer);
      this.timersByKey.delete(key);
    }

    const snapshotEdit: PendingBuyerFieldEdit = { ...edit, status: 'saving' };
    this.pendingByKey.set(key, snapshotEdit);
    this.inFlightKeys.add(key);
    this.notify();

    try {
      const res = await this.executor.saveFieldEdit(snapshotEdit);
      if (!res.ok) {
        const current = this.pendingByKey.get(key);
        if (current && current.operationId === snapshotEdit.operationId) {
          this.pendingByKey.set(key, {
            ...current,
            status: 'failed',
            retryCount: current.retryCount + 1,
            error: res.error || (res.conflict ? 'Version conflict detected' : 'Save failed'),
          });
          this.executor.onEditFailed?.(current, res.error || 'Save failed');
          this.notify();
        }
        return res;
      }

      // Advance expectedUpdatedAt for any other queued fields on the same buyer/cycle
      if (res.updatedAt) {
        for (const [otherKey, otherEdit] of Array.from(this.pendingByKey.entries())) {
          if (
            otherKey !== key &&
            otherEdit.cycleId === snapshotEdit.cycleId &&
            otherEdit.permanentBuyerId === snapshotEdit.permanentBuyerId
          ) {
            this.pendingByKey.set(otherKey, {
              ...otherEdit,
              expectedUpdatedAt: res.updatedAt,
            });
          }
        }
      }

      // Write deterministic ledger entry only after collection field write succeeded (idempotent on retry)
      if (snapshotEdit.ledgerDelta && this.executor.saveLedgerEntry) {
        const ledgerEntry = buildFieldEditLedgerEntry(snapshotEdit);
        if (ledgerEntry) {
          await this.executor.saveLedgerEntry(
            snapshotEdit.permanentBuyerId,
            snapshotEdit.buyer,
            ledgerEntry
          );
        }
      }

      const latest = this.pendingByKey.get(key);
      if (latest && latest.operationId === snapshotEdit.operationId && latest.value === snapshotEdit.value) {
        this.pendingByKey.delete(key);
        this.executor.onEditSucceeded?.(snapshotEdit, res.updatedAt);
        this.notify();
      } else if (latest) {
        // User edited this exact field again while previous write was in-flight: flush newer value next!
        void this.flushKey(key);
      }
      return res;
    } catch (err: any) {
      const current = this.pendingByKey.get(key);
      const msg = err?.message || 'Unknown Firestore error';
      if (current && current.operationId === snapshotEdit.operationId) {
        this.pendingByKey.set(key, {
          ...current,
          status: 'failed',
          retryCount: current.retryCount + 1,
          error: msg,
        });
        this.executor.onEditFailed?.(current, msg);
        this.notify();
      }
      return { ok: false, error: msg };
    } finally {
      this.inFlightKeys.delete(key);
    }
  }

  /**
   * Flush or retry ONLY explicit pending/failed edits belonging to `cycleId`.
   * Never uploads full collection maps.
   */
  public async retryCycleEdits(cycleId: string): Promise<{ total: number; succeeded: number; failed: number }> {
    if (isWriteProtectedCycle(cycleId) || isCycleCollectionWriteSuspended(cycleId)) {
      return { total: 0, succeeded: 0, failed: 0 };
    }
    const keys = Array.from(this.pendingByKey.entries())
      .filter(([, e]) => e.cycleId === cycleId)
      .map(([k]) => k);

    let succeeded = 0;
    let failed = 0;
    for (const k of keys) {
      const res = await this.flushKey(k);
      if (res.ok) succeeded += 1;
      else failed += 1;
    }
    return { total: keys.length, succeeded, failed };
  }

  /**
   * Clear all pending timers & queued edits for a cycle (used before recovery or epoch reset).
   */
  public discardCycleEdits(cycleId: string): number {
    let removed = 0;
    for (const [key, edit] of Array.from(this.pendingByKey.entries())) {
      if (edit.cycleId === cycleId) {
        const timer = this.timersByKey.get(key);
        if (timer) {
          clearTimeout(timer);
          this.timersByKey.delete(key);
        }
        this.pendingByKey.delete(key);
        removed += 1;
      }
    }
    if (removed > 0) this.notify();
    return removed;
  }

  public dispose(): void {
    for (const timer of this.timersByKey.values()) {
      clearTimeout(timer);
    }
    this.timersByKey.clear();
  }

  private notify(): void {
    this.executor.onQueueChanged?.(this.getAllPending());
  }
}
