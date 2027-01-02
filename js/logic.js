// Pure functions only: no DOM, no storage, no network. Everything here is unit-testable.

export const STATUSES = { watching: 'Watching', watched: 'Watched', todo: 'To watch', paused: 'Paused', dropped: 'Dropped' };
export const BULBS = { 5: '5 bulbs', 4: '4 bulbs', 3: '3 bulbs', 2: '2 bulbs', 1: '1 bulb', none: 'No bulbs' };
const PROGRESS = { unstarted: 'Not started', partway: 'Part way', caughtup: 'Caught up' };
const AIR = { Running: 'Still running', Ended: 'Ended', 'To Be Determined': 'Awaiting news', 'In Development': 'In development' };
const RATINGS = { r5: '5 stars', r4: '4 to 4½', r3: '3 to 3½', r2: '2 to 2½', r1: 'Under 2', none: 'Not rated' };
const LENGTHS = { a: 'Short (under 30 min)', b: '30 to 44 min', c: '45 to 59 min', d: '60 min or more', none: 'Unknown' };

const pad = n => String(n).padStart(2, '0');
export const isoDate = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const parseISO = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
export const addDays = (s, n) => { const d = parseISO(s); d.setDate(d.getDate() + n); return isoDate(d); };
export const daysBetween = (a, b) => Math.round((parseISO(b) - parseISO(a)) / 864e5);
export const isDate = s => typeof s === 'string' && /^\d{4}-\d\d-\d\d$/.test(s) && !isNaN(parseISO(s));
export const epCode = e => `S${e.s} E${e.e ?? '?'}`;

export const newMine = (over = {}) => ({
  status: 'watching', rating: 0, tags: [], from: [], notes: '', bulbs: 0, service: '', watched: {},
  lastSet: null, ownDate: null, addedAt: Date.now(), ...over
});

// Priority became lightbulbs: High 5, Medium 3, Low 1.
const FROM_PRIORITY = { 3: 5, 2: 3, 1: 1 };
export const bulbsFrom = m => Number.isInteger(m.bulbs) ? Math.min(5, Math.max(0, m.bulbs)) : FROM_PRIORITY[m.priority] || 0;
export const bulbValue = v => String(FROM_PRIORITY[v] || 'none'); // the same change for saved filters

/* Who recommended a show: one person, in from[0]. recs = [{ who, bulbs, at }] keeps them with the show's bulbs, and your stars are
   mine.rating on the same record, so who recommends best for you can be worked out later.
   Shows could once have several people. The first is kept and the rest put aside in "others", which isn't shown. */
export function syncRecs(m, now = Date.now()) {
  const from = Array.isArray(m.from) ? m.from : [], old = (Array.isArray(m.recs) ? m.recs : []).find(r => r.who === from[0]);
  if (from.length > 1) m.others = [...new Set([...(m.others || []), ...from.slice(1)])];
  m.from = from.slice(0, 1);
  if (!m.bulbs && old?.bulbs && from.length > 1) m.bulbs = old.bulbs;
  m.recs = m.from.map(who => ({ who, bulbs: m.bulbs || 0, at: old?.at || now }));
}
// Bulbs until there's a star rating, then stars.
export const faceOf = m => m.rating ? 'stars' : 'bulbs';

/* ---------- derived facts about one show ---------- */
// Put each episode on the day it airs where you are, or back on its original date. Only possible where the exact time is known.
export function setDates(show, local) {
  for (const e of show.episodes || []) if (e.at) e.date = local ? isoDate(new Date(e.at)) : e.air;
}
export function derive(show, mine, today) {
  const eps = show.episodes || [];
  let lastAired = -1;
  eps.forEach((e, i) => { if (e.date && e.date <= today) lastAired = i; });
  // An undated episode counts as out if the show has ended, it was added by hand as already out,
  // or something after it has aired.
  const out = eps.filter((e, i) => e.date ? e.date <= today : (show.status === 'Ended' || e.out || i < lastAired));
  const unwatched = out.filter(e => !(e.id in mine.watched));
  const future = eps.filter(e => e.date && e.date > today);
  const newest = out.reduce((m, e) => e.date && e.date > m ? e.date : m, '') || null;
  const lastTick = Math.max(0, ...Object.values(mine.watched));
  const lastWatched = Math.max(lastTick, mine.lastSet ? parseISO(mine.lastSet).getTime() : 0) || null;
  const seenCount = eps.filter(e => e.id in mine.watched).length;
  const d = { out, unwatched, future, newest, lastWatched, seenCount };
  d.upcoming = upcoming(show, mine, today, future, out);
  d.on = unwatched[0] || eps.find(e => !(e.id in mine.watched)) || null; // the episode you're on: season 1 episode 1 until you've watched something
  d.seasons = new Set(out.map(e => e.s)).size; // seasons out so far, including one that's still airing
  d.nextAir = d.upcoming.dated[0]?.date || null;
  // Up to date with everything out, and the season isn't still running: done until there's another one.
  d.seasonDone = out.length > 0 && !unwatched.length && !d.upcoming.midSeason;
  // New to you: came out after you started following the show, or since you last moved it to a list.
  const since = mine.liveFrom || addDays(isoDate(new Date(mine.addedAt || Date.now())), -8);
  const isNew = e => !!e.date && e.date > since;
  // Only once you're caught up. An older episode still to watch after the last one you ticked means you aren't,
  // so a new season doesn't pile up while you're on an earlier one. One skipped further back doesn't count.
  const at = out.reduce((n, e, i) => e.id in mine.watched ? i : n, -1);
  const behind = out.some((e, i) => i > at && !(e.id in mine.watched) && !isNew(e));
  d.fresh = behind ? [] : unwatched.filter(isNew);
  const now = unwatched.filter(e => e.date === today && !d.fresh.includes(e));
  d.today = now.length ? airing(show, today, now) : null; // out today, but you're not up to it yet
  d.progress = mine.status === 'watched' && !unwatched.length ? 'caughtup'
    : seenCount === 0 ? 'unstarted' : unwatched.length ? 'partway' : 'caughtup';
  return d;
}

// How many episodes you have left to watch before this one.
export const aheadOf = ({ show, mine }, r) => {
  const eps = show.episodes || [], at = r.eps?.length ? eps.indexOf(r.eps[0]) : -1;
  return r.own ? 0 : eps.filter((e, i) => (at < 0 ? e.s < r.season : i < at) && !(e.id in mine.watched)).length;
};
function airing(show, date, eps) {
  const last = eps[eps.length - 1], season = (show.seasons || []).find(s => s.n === last.s);
  return { date, eps, season: last.s, premiere: eps[0].e === 1, finale: !!season?.count && last.e === season.count };
}
function upcoming(show, mine, today, future, out) {
  const seasons = show.seasons || [];
  const byDate = new Map();
  for (const e of future) (byDate.get(e.date) || byDate.set(e.date, []).get(e.date)).push(e);
  const dated = [...byDate].map(([date, eps]) => airing(show, date, eps));
  const lastOut = Math.max(0, ...out.map(e => e.s));
  const undated = [];
  for (const s of seasons) {
    if (s.premiere && s.premiere > today) {
      if (!dated.some(d => d.season === s.n) && !out.some(e => e.s === s.n)) dated.push({ date: s.premiere, eps: [], season: s.n, premiere: true });
    } else if (!s.premiere && s.n > lastOut && !future.some(e => e.s === s.n)) undated.push(s.n);
  }
  if (mine.ownDate && mine.ownDate > today) dated.push({ date: mine.ownDate, eps: [], own: true });
  dated.sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
  // Only the season that's on now, or the next one. Anything further off is noise until this one is done.
  const next = Math.min(...dated.filter(d => !d.own).map(d => d.season));
  const shown = dated.filter(d => d.own || d.season === next);
  const here = out.filter(e => e.s === lastOut), newest = out.reduce((m, e) => e.date > m ? e.date : m, '');
  // Still going, but the rest of its dates aren't out. The 60 days stop a wrong episode count hiding a renewal for good.
  const ongoing = here.length > 0 && newest >= addDays(today, -60) &&
    ((seasons.find(s => s.n === lastOut)?.count || 0) > here.length || (show.episodes || []).some(e => e.s === lastOut && !here.includes(e)));
  return { midSeason: ongoing || future.some(e => e.s === lastOut), dated: shown, undated: shown.length || ongoing || !undated.length ? [] : [Math.min(...undated)] };
}

export function epRange(eps) {
  if (!eps.length) return '';
  const a = eps[0], b = eps[eps.length - 1];
  return eps.length === 1 ? epCode(a) : a.s === b.s ? `S${a.s} E${a.e} to E${b.e}` : `${epCode(a)} to ${epCode(b)}`;
}

/* ---------- filters ---------- */
/* Streaming services. TMDB's names vary ("Netflix Standard with Ads", "Paramount+ Amazon Channel"), so tidy them to one name each. */
const SERVICES = [[/^netflix/i, 'Netflix'], [/^(amazon prime( video)?|prime( video)?)\b/i, 'Prime Video'], [/^apple tv( ?\+| plus)?$/i, 'Apple TV'], [/^disney/i, 'Disney+'], [/^paramount/i, 'Paramount+'],
  [/^now( ?tv)?\b/i, 'NOW'], [/^rt[eé]/i, 'RTÉ Player'], [/^(channel 4|all ?4)/i, 'Channel 4'], [/^(bbc )?iplayer/i, 'BBC iPlayer'], [/^(hbo )?max\b/i, 'HBO Max'], [/^sky go/i, 'Sky Go'], [/^virgin media/i, 'Virgin Media Play'], [/^(itvx|itv hub)/i, 'ITVX'], [/^discovery/i, 'Discovery+']];
export function serviceName(raw) {
  const n = raw.trim().replace(/\s+/g, ' ');
  if (/ add-on\)$/.test(n)) return n;
  const extra = n.match(/^(.+?) (amazon|apple tv) channels?$/i); // paid for on top of Prime or Apple TV, so not the same as having it
  const base = (extra ? extra[1] : n).replace(/ (standard |basic |premium )?with ads$/i, '');
  const name = SERVICES.find(([re]) => re.test(base))?.[1] || base;
  return extra ? `${name} (${/^amazon/i.test(extra[2]) ? 'Prime' : 'Apple TV'} add-on)` : name;
}
export function irishServices(data) { // subscription and free services only, not rent or buy
  const ie = data?.results?.IE || {}, all = [...(ie.flatrate || []), ...(ie.free || []), ...(ie.ads || [])];
  return { list: [...new Set(all.sort((a, b) => (a.display_priority ?? 999) - (b.display_priority ?? 999)).map(p => serviceName(p.provider_name || '')).filter(Boolean))], link: /^https:\/\/www\.themoviedb\.org\//.test(ie.link) ? ie.link : '' };
}
// What you typed for a show wins. Otherwise what's streaming it in Ireland.
export const servicesOf = ({ show: s, mine: m }) => m.service?.trim() ? [...new Set(m.service.split(',').map(x => x.trim() && serviceName(x)).filter(Boolean))] : s.stream?.list || [];
const platformValues = i => { const l = servicesOf(i); return l.length ? l : [i.show.stream?.id ? 'none' : 'unknown']; };
// Finished at some point, whichever list it's on now.
export const seenBefore = ({ mine: m, d }) => m.status === 'watched' || !!m.rewatch || (d.out.length > 0 && !d.unwatched.length) || (m.status === 'todo' && m.rating > 0);
const orNone = v => v ? [v] : ['none'];
export const FILTERS = [
  { key: 'score', label: 'Rated (stars, or bulbs if there are no stars)', always: true, order: ['5', '4', '3', '2', '1', 'none'],
    names: { 5: 'Rated 5', 4: 'Rated 4', 3: 'Rated 3', 2: 'Rated 2', 1: 'Rated 1', none: 'Not rated at all' },
    values: i => { const n = i.mine.rating || i.mine.bulbs; return [n ? String(Math.max(1, Math.floor(n))) : 'none']; } },
  { key: 'tags', label: 'Tags', many: true, values: i => i.mine.tags.length ? i.mine.tags : ['none'] },
  { key: 'from', label: 'Recommended by', values: i => i.mine.from?.length ? i.mine.from : ['none'] },
  { key: 'status', label: 'List', values: i => [i.mine.status], names: STATUSES },
  { key: 'genre', label: 'Genre', many: true, values: i => i.show.genres?.length ? i.show.genres : ['none'] },
  { key: 'type', label: 'Type of show', values: i => orNone(i.show.type) },
  { key: 'rating', label: 'My rating', names: RATINGS, values: i => { const r = i.mine.rating; return [!r ? 'none' : r >= 5 ? 'r5' : r >= 4 ? 'r4' : r >= 3 ? 'r3' : r >= 2 ? 'r2' : 'r1']; } },
  { key: 'bulbs', label: 'Lightbulbs', names: BULBS, order: ['5', '4', '3', '2', '1', 'none'], values: i => [i.mine.bulbs ? String(i.mine.bulbs) : 'none'] },
  { key: 'seen', label: 'Watched or not', always: true, names: { no: 'Unwatched', part: 'Part way', yes: 'Watched' }, order: ['no', 'part', 'yes'], values: i => [seenBefore(i) ? 'yes' : i.d.seenCount ? 'part' : 'no'] },
  { key: 'progress', label: 'Progress', names: PROGRESS, values: i => [i.d.progress] },
  { key: 'air', label: 'Still being made', names: AIR, values: i => orNone(i.show.status) },
  { key: 'platform', label: 'Streaming on', many: true, values: platformValues },
  { key: 'length', label: 'Episode length', always: true, names: LENGTHS, values: i => { const r = i.show.runtime; return [!r ? 'none' : r < 30 ? 'a' : r < 45 ? 'b' : r < 60 ? 'c' : 'd']; } },
  { key: 'decade', label: 'Decade', values: i => [i.show.year ? `${Math.floor(i.show.year / 10) * 10}s` : 'none'] },
  { key: 'language', label: 'Language', off: true, values: i => orNone(i.show.language) }
];
export const filterDef = k => FILTERS.find(f => f.key === k);
export const optionName = (key, v, tags = []) => {
  if (key === 'from' && v === 'none') return 'Nobody noted';
  if (key === 'platform' && v === 'none') return 'Not streaming here';
  if (key === 'platform' && v === 'unknown') return 'Not known yet';
  if (key === 'tags') return v === 'none' ? 'No tags' : tags.find(t => t.id === v)?.name ?? 'Deleted tag';
  const def = filterDef(key);
  return def.names?.[v] ?? (v === 'none' ? 'Not set' : v);
};
// One number and a direction, plus "not rated" if that's picked too.
export const SCORE_MODES = { up: 'or higher', down: 'or lower' };
export function scoreMatches(i, g) {
  const n = i.mine.rating || i.mine.bulbs || 0, want = Number(g.inc.find(v => v !== 'none'));
  if (!n) return g.inc.includes('none');
  return !want ? false : g.mode === 'down' ? n <= want : n >= want;
}
// Filters saved when each number had its own tick: 3+4+5 becomes "3 or higher", 1+2 "2 or lower", a lone 4 "4 or higher".
export function oldScore(inc) {
  const n = inc.filter(v => v !== 'none').map(Number).filter(v => v >= 1 && v <= 5), none = inc.includes('none') ? ['none'] : [];
  if (!n.length) return { inc: none, exc: [], mode: 'up' };
  const lo = Math.min(...n), hi = Math.max(...n), mode = lo === 1 && hi < 5 ? 'down' : 'up';
  return { inc: [String(mode === 'down' ? hi : lo), ...none], exc: [], mode };
}
export const newFilter = () => ({ match: 'all', groups: {} });

// Included values make a group; groups combine by "all" or "any". Excluded values always remove a show.
export function matches(item, f, enabled) {
  const tests = [];
  for (const def of FILTERS) {
    const g = f.groups[def.key];
    if (!g || !enabled.includes(def.key)) continue;
    const vals = def.values(item);
    if (g.exc.some(v => vals.includes(v))) return false;
    if (def.key === 'score') { if (g.inc.length) tests.push(scoreMatches(item, g)); continue; }
    if (g.inc.length) tests.push(def.many && g.mode === 'all' ? g.inc.every(v => vals.includes(v)) : g.inc.some(v => vals.includes(v)));
  }
  return !tests.length || (f.match === 'any' ? tests.some(Boolean) : tests.every(Boolean));
}

// Groups in name order, "none" last. A show with several genres appears under each. Order inside a group is kept.
export const GROUPS = { genre: 'Genre', type: 'Type of show', from: 'Recommended by', platform: 'Streaming on', decade: 'Decade' };
export function groupItems(items, key) {
  const g = new Map();
  for (const it of items) for (const v of filterDef(key).values(it)) (g.get(v) || g.set(v, []).get(v)).push(it);
  const last = v => v === 'none' ? 1 : v === 'unknown' ? 2 : 0;
  return [...g].sort(([a], [b]) => last(a) - last(b) || a.localeCompare(b));
}

/* ---------- sorting ---------- */
const plainTitle = s => s.toLowerCase().replace(/^(the|an|a)\s+/, '');
export const SORTS = [
  { key: 'lastWatched', label: 'When I watched it', desc: 'most recent first', asc: 'longest ago first', get: i => i.d.lastWatched },
  { key: 'newest', label: 'Newest episode out', desc: 'newest first', asc: 'oldest first', get: i => i.d.newest },
  { key: 'rating', label: 'My rating', desc: 'highest first', asc: 'lowest first', get: i => i.mine.rating || null },
  { key: 'bulbs', label: 'Lightbulbs', desc: 'most first', asc: 'fewest first', get: i => i.mine.bulbs || null },
  { key: 'title', label: 'A to Z', desc: 'Z first', asc: 'A first', flipped: 'Z to A', first: 'asc', get: i => plainTitle(i.show.name) },
  { key: 'genre', label: 'Genre', desc: 'Z to A', asc: 'A to Z', first: 'asc', get: i => i.show.genres?.length ? i.show.genres.join(' ').toLowerCase() : null },
  { key: 'from', label: 'Who recommended it', desc: 'Z to A', asc: 'A to Z', first: 'asc', off: true, get: i => i.mine.from?.[0]?.toLowerCase() || null },
  { key: 'added', label: 'Date added', desc: 'newest first', asc: 'oldest first', get: i => i.mine.addedAt },
  { key: 'year', label: 'Year it started', desc: 'newest first', asc: 'oldest first', get: i => i.show.year || null },
  { key: 'nextAir', label: 'Next air date', desc: 'furthest first', asc: 'soonest first', first: 'asc', get: i => i.d.nextAir },
  { key: 'unwatched', label: 'Episodes left', desc: 'most first', asc: 'fewest first', first: 'asc', get: i => i.d.unwatched.length },
  { key: 'length', label: 'Episode length', desc: 'longest first', asc: 'shortest first', first: 'asc', get: i => i.show.runtime || null },
  { key: 'public', label: 'TVmaze rating', desc: 'highest first', asc: 'lowest first', off: true, get: i => i.show.score || null }
];
export const sortDef = k => SORTS.find(s => s.key === k);

// Shows with no value for a rule go last whichever direction is chosen.
export function sortItems(items, rules, enabled) {
  const active = rules.filter(r => enabled.includes(r.key) && sortDef(r.key));
  return [...items].sort((a, b) => {
    for (const r of [...active, { key: 'title', dir: 'asc' }]) {
      const get = sortDef(r.key).get, x = get(a), y = get(b);
      if (x == null && y == null) continue;
      if (x == null) return 1;
      if (y == null) return -1;
      const c = typeof x === 'string' ? x.localeCompare(y, undefined, { numeric: true }) : x - y;
      if (c) return r.dir === 'asc' ? c : -c;
    }
    return 0;
  });
}

// "aoife, Claude" -> names, reusing the spelling already in use so one person never splits into two.
export function parsePeople(text, known = []) {
  const out = [];
  for (const raw of text.split(/[,;\n]/)) {
    const n = raw.trim().replace(/\s+/g, ' ').slice(0, 60); if (!n) continue;
    const name = known.find(k => k.toLowerCase() === n.toLowerCase()) || n;
    if (!out.some(x => x.toLowerCase() === name.toLowerCase())) out.push(name);
  }
  return out;
}

/* ---------- pasted lists ---------- */
const YEAR = /\((?:[^()]*?\D)??((?:19|20)\d\d)\b[^)]*\)/; // (2013), (2002–2008), (UK, 2013)
const clean = s => s.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\*\*|__|`/g, '').replace(/(^|\s)[*_]([^*_]+)[*_](?=\W|$)/g, '$1$2').trim();
const tidyTitle = s => clean(s).replace(/^["“'‘]+(?=.*["”'’][\s.,:;]*$)/, '').replace(/["”][\s.,:;]*$/, '').replace(/[\s:;,–—-]+$/, '').trim();

// Where the title stops and the description starts: at the first colon or dash that isn't part of the title.
function titleEnd(s) {
  const marks = [...s.matchAll(/:\s+|\s[–—-]\s+|\s*—\s*/g)];
  for (let i = 0; i < marks.length; i++) {
    const m = marks[i], after = s.slice(m.index + m[0].length);
    if (!m.index) continue;
    if (m[0][0] === ':') {
      if (after.split(/\s+/).length <= 5) continue;            // "Star Trek: Picard"
      const n = marks[i + 1], part = n && /^:|^\s/.test(n[0]) ? s.slice(m.index + m[0].length, n.index) : '';
      const words = part.split(/\s+/).filter(Boolean);           // "Suburra: Blood on Rome: From the creators of…"
      if (words.length && words.length <= 5 && words.every(w => /^[\p{Lu}\d]/u.test(w) || /^(a|an|and|at|by|de|for|in|la|of|on|the|to)$/.test(w))) continue;
    }
    return { at: m.index, len: m[0].length };
  }
  const y = s.match(YEAR);
  return y && y.index ? { at: y.index + y[0].length, len: 0 } : { at: s.length, len: 0 };
}
function splitTitle(raw) {
  let s = raw.trim();
  const bold = s.match(/^(?:\*\*|__)(.+?)(?:\*\*|__)(.*)$/);
  let title, rest;
  if (bold) { title = bold[1]; rest = bold[2]; }
  else {
    s = clean(s);
    const cut = titleEnd(s);
    title = s.slice(0, cut.at); rest = s.slice(cut.at + cut.len);
  }
  const y = title.match(YEAR) || rest.match(/^\s*\((?:[^()]*?\D)??((?:19|20)\d\d)\b[^)]*\)/);
  const year = y ? Number(y[1]) : null;
  if (y) { title = title.replace(YEAR, ''); rest = rest.replace(y[0], ''); }
  let note = clean(rest).replace(/^[\s:;,.–—-]+/, '').trim(), alt = '';
  // What's left in brackets is another name, "(Le Bureau des Légendes)", or a remark about seasons, which goes in the note.
  const b = clean(title).match(/^(.+?)\s*\(([^()]+)\)\s*:?$/);
  if (b) { title = b[1]; if (/^(seasons?|series|s)\s*\d/i.test(b[2])) note = `${b[2]}. ${note}`.trim(); else if (b[2].length > 3) alt = b[2].trim(); }
  return { title: tidyTitle(title), alt, year, note };
}

export function parseList(text) {
  let lines = text.replace(/\r/g, '').replace(/\t/g, '    ').split('\n').filter(l => l.trim());
  const indent = Math.min(...lines.map(l => l.match(/^ */)[0].length));
  lines = lines.map(l => l.slice(Number.isFinite(indent) ? indent : 0));
  const rows = [];
  let skipped = 0;
  if (lines.length === 1 && lines[0].includes(',') && !/\*\*|\s[–—-]\s/.test(lines[0]) && !titleEnd(lines[0]).len) // commas in a description don't make it a list
    lines = lines[0].replace(/,\s*and\s+/i, ', ').split(/,(?![^(]*\))/).filter(s => s.trim());
  lines.forEach((line, i) => {
    let s = line.trim();
    if (/^#{1,6}\s/.test(s) || /^[-*_=|:\s]+$/.test(s)) return;
    if (s.startsWith('|')) {
      if (/^\|[\s:|-]+\|?$/.test((lines[i + 1] || '').trim())) return; // table header
      const cells = s.replace(/^\||\|$/g, '').split('|').map(c => c.trim());
      if (/^\d+$/.test(cells[0]) && cells.length > 1) cells.shift();
      const r = splitTitle(cells[0]);
      const yc = cells.findIndex((c, n) => n && /^(19|20)\d\d\b/.test(c));
      if (yc > 0) { r.year ??= Number(cells[yc].slice(0, 4)); cells.splice(yc, 1); }
      r.note = [r.note, ...cells.slice(1).map(clean)].filter(Boolean).join('. ');
      if (r.title) rows.push(r);
      return;
    }
    const bullet = /^([-*•‣◦+]|\d{1,3}[.)]|\[[ xX]?\])\s+/;
    const isItem = bullet.test(s);
    while (bullet.test(s)) s = s.replace(bullet, '');
    const nested = /^ {2,}/.test(line) && rows.length;
    if (nested) { const p = rows[rows.length - 1]; p.note = [p.note, clean(s)].filter(Boolean).join('. '); return; }
    const bolds = [...s.matchAll(/\*\*(.+?)\*\*/g)];
    if (!isItem && bolds.length && !s.startsWith('**')) { // prose that names shows in bold
      for (const b of bolds) { const r = splitTitle(`**${b[1]}**${s.slice(b.index + b[0].length).match(/^\s*\(\d{4}[^)]*\)/)?.[0] || ''}`); if (r.title) rows.push(r); }
      return;
    }
    if (/:\**$/.test(s)) { skipped++; return; }        // "Crime dramas:" heading
    const r = splitTitle(s);
    if (!r.title || r.title.length > 90 || (!isItem && r.title.split(/\s+/).length > 12)) { skipped++; return; }
    rows.push(r);
  });
  const seen = new Set();
  return { skipped, rows: rows.filter(r => { const k = r.title.toLowerCase() + (r.year || ''); return !seen.has(k) && seen.add(k); }) };
}

const norm = s => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/&/g, 'and').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
export const nameHas = (name, text) => { const n = norm(name), words = norm(text).split(' ').filter(Boolean); return words.length > 0 && words.every(w => n.includes(w)); };
export const sameName = (a, b) => norm(a) === norm(b);
// Same-named shows: the one most people follow comes first.
// Search results arrive best match first; prefer exact title and year over that order.
export function rankResults(results, title, year, alt) {
  const t = norm(title), a = alt ? norm(alt) : null;
  const score = (r, i) => (norm(r.name) === t || norm(r.name) === a ? 100 + (r.weight || 0) / 5 : 0) + (year && r.year ? (r.year === year ? 80 : Math.abs(r.year - year) === 1 ? 40 : -30) : 0) - i;
  return results.map((r, i) => ({ r, n: score(r, i) })).sort((a, b) => b.n - a.n).map(x => x.r);
}

/* ---------- keeping ticks when episode data changes ---------- */
export function carryWatched(oldShow, newShow, watched) {
  const ids = new Set(newShow.episodes.map(e => String(e.id)));
  const bySE = new Map(newShow.episodes.map(e => [`${e.s}x${e.e}`, e.id]));
  const next = {};
  for (const [id, t] of Object.entries(watched)) {
    if (ids.has(id)) { next[id] = t; continue; }
    const old = (oldShow.episodes || []).find(e => String(e.id) === id);
    const hit = old && bySE.get(`${old.s}x${old.e}`);
    if (hit != null) next[hit] ??= t;
    else next[id] = t; // keep it: harmless, and nothing you ticked is lost
  }
  return next;
}
export function newlyDated(oldShow, newShow, today) {
  const had = new Map((oldShow.seasons || []).map(s => [s.n, s.premiere]));
  if (!oldShow.fetchedAt) return null;
  return newShow.seasons.find(s => s.premiere && s.premiere > today && !had.get(s.n)) || null;
}

/* ---------- export ---------- */
export const csvCell = v => { const s = String(v ?? ''); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
export const toCSV = rows => '\ufeff' + rows.map(r => r.map(csvCell).join(',')).join('\r\n');
const icsText = s => String(s).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
const fold = line => { // 75 octets per line, never splitting a character
  const enc = new TextEncoder(); let out = '', len = 0;
  for (const ch of line) { const n = enc.encode(ch).length; if (len + n > 74) { out += '\r\n '; len = 1; } out += ch; len += n; }
  return out;
};
export function toICS(events, now = new Date()) {
  const stamp = now.toISOString().replace(/[-:]|\.\d+/g, '');
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//TV watchlist//EN', 'CALSCALE:GREGORIAN'];
  for (const e of events) lines.push('BEGIN:VEVENT', `UID:${e.uid}@telly`, `DTSTAMP:${stamp}`,
    `DTSTART;VALUE=DATE:${e.date.replace(/-/g, '')}`, `DTEND;VALUE=DATE:${addDays(e.date, 1).replace(/-/g, '')}`,
    `SUMMARY:${icsText(e.title)}`, 'TRANSP:TRANSPARENT', 'END:VEVENT');
  return [...lines, 'END:VCALENDAR', ''].map(fold).join('\r\n');
}
