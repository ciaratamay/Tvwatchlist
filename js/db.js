// IndexedDB. "shows" holds one record per show: { id, show: TVmaze or hand-entered data, mine: your data }.
let db;
const req = r => new Promise((ok, no) => { r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
const done = tx => new Promise((ok, no) => { tx.oncomplete = () => ok(); tx.onerror = tx.onabort = () => no(tx.error); });

export async function open() {
  // Internal name only. Changing it would orphan everything already saved.
  const r = indexedDB.open('telly', 1);
  r.onupgradeneeded = () => { // later versions must only add to this, never drop a store
    if (!r.result.objectStoreNames.contains('shows')) r.result.createObjectStore('shows', { keyPath: 'id' });
    if (!r.result.objectStoreNames.contains('kv')) r.result.createObjectStore('kv');
  };
  db = await req(r);
}
export const allShows = () => req(db.transaction('shows').objectStore('shows').getAll());
export function putShow({ id, show, mine }) { const tx = db.transaction('shows', 'readwrite'); tx.objectStore('shows').put({ id, show, mine }); return done(tx); }
export function delShow(id) { const tx = db.transaction('shows', 'readwrite'); tx.objectStore('shows').delete(id); return done(tx); }
export const getKV = k => req(db.transaction('kv').objectStore('kv').get(k));
export function setKV(k, v) { const tx = db.transaction('kv', 'readwrite'); tx.objectStore('kv').put(v, k); return done(tx); }
// One transaction, so a failed restore leaves everything as it was.
export function replaceAll(shows, kv) {
  const tx = db.transaction(['shows', 'kv'], 'readwrite');
  tx.objectStore('shows').clear();
  for (const { id, show, mine } of shows) tx.objectStore('shows').put({ id, show, mine });
  for (const [k, v] of Object.entries(kv)) tx.objectStore('kv').put(v, k);
  return done(tx);
}
