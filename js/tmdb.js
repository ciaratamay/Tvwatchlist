// Where a show can be streamed in Ireland. TMDB supplies it, from JustWatch. Needs the person's own free key, which stays on their device.
import { sameName, irishServices } from './logic.js';
const BASE = 'https://api.themoviedb.org/3';
const wait = ms => new Promise(r => setTimeout(r, ms));

async function get(key, path, params = {}) {
  const token = key.includes('.'); // the long "read access token" goes in a header, the short key in the address
  const q = new URLSearchParams(token ? params : { ...params, api_key: key });
  for (let tries = 0; ; tries++) {
    const r = await fetch(`${BASE}${path}?${q}`, { signal: AbortSignal.timeout(20000), headers: token ? { Authorization: `Bearer ${key}` } : {} });
    if (r.status === 429 && tries < 3) { await wait(2000 * (tries + 1)); continue; }
    if (!r.ok) throw Object.assign(new Error(`TMDB returned ${r.status}`), { status: r.status });
    return r.json();
  }
}
export const checkKey = key => get(key, '/configuration');

async function findId(key, s) {
  for (const [id, source] of [[s.imdb, 'imdb_id'], [s.tvdb, 'tvdb_id']]) {
    if (!id) continue;
    const hit = (await get(key, `/find/${encodeURIComponent(id)}`, { external_source: source })).tv_results?.[0];
    if (hit) return hit.id;
  }
  const found = (await get(key, '/search/tv', { query: s.name })).results || [];
  const same = found.filter(x => sameName(x.name, s.name) || sameName(x.original_name || '', s.name));
  const year = x => Number((x.first_air_date || '').slice(0, 4));
  const hit = s.year ? same.find(x => Math.abs(year(x) - s.year) <= 1) : same.length === 1 ? same[0] : null; // never guess between namesakes
  return hit?.id || null;
}
export async function streamsFor(key, show) {
  let id = show.stream?.id || null;
  if (!id) id = await findId(key, show);
  if (!id) return { at: Date.now(), id: null, list: [] };
  let data;
  try { data = await get(key, `/tv/${id}/watch/providers`); } catch (e) { if (e.status === 404) return { at: Date.now(), id: null, list: [] }; throw e; }
  return { at: Date.now(), id, ...irishServices(data) };
}
