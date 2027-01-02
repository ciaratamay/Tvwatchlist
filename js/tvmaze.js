// TVmaze allows at least 20 calls per 10 seconds, so calls run one at a time, spaced out.
const BASE = 'https://api.tvmaze.com';
const GAP = 550;
const queue = [];
let running = false;
const wait = ms => new Promise(r => setTimeout(r, ms));

async function get(path) {
  for (let tries = 0; ; tries++) {
    const r = await fetch(BASE + path, { signal: AbortSignal.timeout(20000) });
    if (r.status === 429 && tries < 4) { await wait(3000 * (tries + 1)); continue; }
    if (!r.ok) throw Object.assign(new Error(`TVmaze returned ${r.status}`), { status: r.status });
    return r.json();
  }
}
async function pump() {
  if (running) return;
  running = true;
  while (queue.length) {
    const job = queue.shift();
    const started = Date.now();
    try { job.ok(await get(job.path)); } catch (e) { job.fail(e); }
    if (queue.length) await wait(Math.max(0, GAP - (Date.now() - started)));
  }
  running = false;
}
// Things you're waiting for (searches) jump ahead of background refreshes.
const call = (path, urgent) => new Promise((ok, fail) => { queue[urgent ? 'unshift' : 'push']({ path, ok, fail }); pump(); });

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const text = html => (html || '').replace(/<\/p>\s*<p>/g, '\n\n').replace(/<[^>]*>/g, '')
  .replace(/&(#x?[\da-f]+|\w+);/gi, (m, c) => c[0] === '#' ? String.fromCodePoint(/x/i.test(c[1]) ? parseInt(c.slice(2), 16) : +c.slice(1)) : ENT[c] ?? m).trim();
const https = u => u ? u.replace(/^http:/, 'https:') : null;

export const toShow = s => ({
  tvmazeId: s.id, name: s.name, year: s.premiered ? +s.premiered.slice(0, 4) : null, endYear: s.ended ? +s.ended.slice(0, 4) : null,
  poster: https(s.image?.medium), network: s.webChannel?.name || s.network?.name || '', imdb: s.externals?.imdb || '', tvdb: s.externals?.thetvdb || null, status: s.status || '', type: s.type || '',
  genres: s.genres || [], language: s.language || '', runtime: s.averageRuntime || s.runtime || null, score: s.rating?.average || null,
  summary: text(s.summary), url: https(s.url), updated: s.updated || 0, episodes: [], seasons: [], fetchedAt: 0
});
export async function searchShows(q) {
  return (await call('/search/shows?q=' + encodeURIComponent(q), true)).map(r => ({ ...toShow(r.show), weight: r.show.weight || 0 }));
}
export async function loadShow(id, urgent) {
  const [s, seasons] = await Promise.all([call(`/shows/${id}?embed=episodes`, urgent), call(`/shows/${id}/seasons`, urgent)]);
  const show = toShow(s);
  show.episodes = (s._embedded?.episodes || []).map(e => ({ id: e.id, s: e.season, e: e.number, name: e.name || '', date: e.airdate || null,
    // With no air time listed, the stamp is just midday as a placeholder, so there's nothing to convert.
    ...(e.airdate && e.airtime && e.airstamp ? { air: e.airdate, at: e.airstamp } : {}) }));
  show.timed = true;
  show.seasons = seasons.map(x => ({ n: x.number, premiere: x.premiereDate || null, count: x.episodeOrder || null }));
  show.fetchedAt = Date.now();
  return show;
}
export const changedSince = span => call(`/updates/shows?since=${span}`);
export const showIds = async id => { const s = await call(`/shows/${id}`); return { imdb: s.externals?.imdb || '', tvdb: s.externals?.thetvdb || null }; };
