const DB_NAME = 'brokerage_offline_cache_v1';
const DB_VERSION = 1;
const STORE_TX = 'cycle_transactions';
const STORE_SNAPSHOTS = 'import_snapshots';

function openCacheDb(): Promise<IDBDatabase | null> {
  if (typeof window === 'undefined' || typeof indexedDB === 'undefined') {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_TX)) {
          db.createObjectStore(STORE_TX);
        }
        if (!db.objectStoreNames.contains(STORE_SNAPSHOTS)) {
          db.createObjectStore(STORE_SNAPSHOTS);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function getCycleTransactionsFromIdb(cycleId: string): Promise<any[] | null> {
  const db = await openCacheDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_TX, 'readonly');
      const req = tx.objectStore(STORE_TX).get(cycleId);
      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function saveCycleTransactionsToIdb(cycleId: string, rows: any[]): Promise<void> {
  const db = await openCacheDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_TX, 'readwrite');
      tx.objectStore(STORE_TX).put(rows, cycleId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function getAllCachedTransactionsFromIdb(cycleIds: string[]): Promise<any[]> {
  const results: any[] = [];
  for (const id of cycleIds) {
    const rows = await getCycleTransactionsFromIdb(id);
    if (rows && rows.length > 0) {
      results.push(...rows);
    }
  }
  return results;
}

export async function saveSnapshotToIdb(snapshotKey: string, rows: any[]): Promise<boolean> {
  const db = await openCacheDb();
  if (!db) return false;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_SNAPSHOTS, 'readwrite');
      tx.objectStore(STORE_SNAPSHOTS).put(rows, snapshotKey);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

export async function getSnapshotFromIdb(snapshotKey: string): Promise<any[] | null> {
  const db = await openCacheDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_SNAPSHOTS, 'readonly');
      const req = tx.objectStore(STORE_SNAPSHOTS).get(snapshotKey);
      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}
