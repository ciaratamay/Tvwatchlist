// Pure functions only: no DOM, no storage, no network. Everything here is unit-testable.

export const STATUSES = { watching: 'Watching', watched: 'Watched', todo: 'To watch', paused: 'Paused', dropped: 'Dropped' };
export const PRIORITIES = { 3: 'High', 2: 'Medium', 1: 'Low', 0: 'No priority' };
const PROGRESS = { unstarted: 'Not started', partway: 'Part way', caughtup: 'Caught up' };
const AIR = { Running: 'Still running', Ended: 'Ended', 'To Be Determined': 'Awaiting news', 'In Development': 'In development' };
const RATINGS = { r5: '5 stars', r4: '4 to 4½', r3: '3 to 3½', r2: '2 to 2½', r1: 'Under 2', none: 'Not rated' };
const LENGTHS = { a: 'Under 30 min', b: '30 to 44 min', c: '45 to 59 min', d: '60 min or more', none: 'Unknown' };

const pad = n => String(n).padStart(2, '0');
export const isoDate = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const parseISO = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
export const addDays = (s, n) => { const d = parseISO(s); d.setDate(d.getDate() + n); return isoDate(d); };
export const daysBetween = (a, b) => Math.round((parseISO(b) - parseISO(a)) / 864e5);
export const isDate = s => typeof s === 'string' && /^\d{4}-\d\d-\d\d$/.test(s) && !isNaN(parseISO(s));
export const epCode = e => `S${e.s} E${e.e ?? '?'}`;

export const newMine = (over = {}) => ({
  status: 'watching', rating: 0, tags: [], from: [], notes: '', priority: 0, service: '', watched: {},
  lastSet: null, ownDate: null, addedAt: Date.now(), ...over
});

/* ---------- derived facts about one show ---------- */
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
  d.nextAir = d.upcoming.dated[0]?.date || null;
  d.progress = mine.status === 'watched' && !unwatched.length ? 'caughtup'
    : seenCount === 0 ? 'unstarted' : unwatched.length ? 'partway' : 'caughtup';
  return d;
}

function upcoming(show, mine, today, future, out) {
  const seasons = show.seasons || [];
  const byDate = new Map();
  for (const e of future) (byDate.get(e.date) || byDate.set(e.date, []).get(e.date)).push(e);
  const dated = [...byDate].map(([date, eps]) => {
    const last = eps[eps.length - 1];
    const season = seasons.find(s => s.n === last.s);
    return { date, eps, season: last.s, premiere: eps[0].e === 1, finale: !!season?.count && last.e === season.count };
  });
  const lastOut = Math.max(0, ...out.map(e => e.s));
  const undated = [];
  for (const s of seasons) {
    if (s.premiere && s.premiere > today) {
      if (!dated.some(d => d.season === s.n)) dated.push({ date: s.premiere, eps: [], season: s.n, premiere: true });
    } else if (!s.premiere && s.n > lastOut && !future.some(e => e.s === s.n)) undated.push(s.n);
  }
  if (mine.ownDate && mine.ownDate > today) dated.push({ date: mine.ownDate, eps: [], own: true });
  dated.sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
  return { dated, undated: mine.ownDate > today ? [] : undated };
}

export function epRange(eps) {
  if (!eps.length) return '';
  const a = eps[0], b = eps[eps.length - 1];
  return eps.length === 1 ? epCode(a) : a.s === b.s ? `S${a.s} E${a.e} to E${b.e}` : `${epCode(a)} to ${epCode(b)}`;
}

/* ---------- filters ---------- */
const orNone = v => v ? [v] : ['none'];
export const FILTERS = [
  { key: 'tags', label: 'Tags', many: true, values: i => i.mine.tags.length ? i.mine.tags : ['none'] },
  { key: 'from', label: 'Recommended by', many: true, values: i => i.mine.from?.length ? i.mine.from : ['none'] },
  { key: 'status', label: 'List', values: i => [i.mine.status], names: STATUSES },
  { key: 'genre', label: 'Genre', many: true, values: i => i.show.genres?.length ? i.show.genres : ['none'] },
  { key: 'type', label: 'Type of show', values: i => orNone(i.show.type) },
  { key: 'rating', label: 'My rating', names: RATINGS, values: i => { const r = i.mine.rating; return [!r ? 'none' : r >= 5 ? 'r5' : r >= 4 ? 'r4' : r >= 3 ? 'r3' : r >= 2 ? 'r2' : 'r1']; } },
  { key: 'priority', label: 'Priority', names: PRIORITIES, order: ['3', '2', '1', '0'], values: i => [String(i.mine.priority || 0)] },
  { key: 'progress', label: 'Progress', names: PROGRESS, values: i => [i.d.progress] },
  { key: 'air', label: 'Still being made', names: AIR, values: i => orNone(i.show.status) },
  { key: 'service', label: 'Where I watch it', values: i => orNone(i.mine.service) },
  { key: 'length', label: 'Episode length', names: LENGTHS, values: i => { const r = i.show.runtime; return [!r ? 'none' : r < 30 ? 'a' : r < 45 ? 'b' : r < 60 ? 'c' : 'd']; } },
  { key: 'decade', label: 'Decade', values: i => [i.show.year ? `${Math.floor(i.show.year / 10) * 10}s` : 'none'] },
  { key: 'network', label: 'Original channel', off: true, values: i => orNone(i.show.network) },
  { key: 'language', label: 'Language', off: true, values: i => orNone(i.show.language) }
];
export const filterDef = k => FILTERS.find(f => f.key === k);
export const optionName = (key, v, tags = []) => {
  if (key === 'from' && v === 'none') return 'Nobody noted';
  if (key === 'tags') return v === 'none' ? 'No tags' : tags.find(t => t.id === v)?.name ?? 'Deleted tag';
  const def = filterDef(key);
  return def.names?.[v] ?? (v === 'none' ? 'Not set' : v);
};
export const newFilter = () => ({ match: 'all', groups: {} });

// Included values make a group; groups combine by "all" or "any". Excluded values always remove a show.
export function matches(item, f, enabled) {
  const tests = [];
  for (const def of FILTERS) {
    const g = f.groups[def.key];
    if (!g || !enabled.includes(def.key)) continue;
    const vals = def.values(item);
    if (g.exc.some(v => vals.includes(v))) return false;
    if (g.inc.length) tests.push(def.many && g.mode === 'all' ? g.inc.every(v => vals.includes(v)) : g.inc.some(v => vals.includes(v)));
  }
  return !tests.length || (f.match === 'any' ? tests.some(Boolean) : tests.every(Boolean));
}
export function matchesText(item, q, tags = []) {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = [item.show.name, item.show.network, item.mine.service, item.mine.notes, ...(item.mine.from || []), ...(item.show.genres || []),
    ...item.mine.tags.map(t => tags.find(x => x.id === t)?.name)].join(' ').toLowerCase();
  return words.every(w => hay.includes(w));
}

/* ---------- sorting ---------- */
const plainTitle = s => s.toLowerCase().replace(/^(the|an|a)\s+/, '');
export const SORTS = [
  { key: 'lastWatched', label: 'When I watched it', desc: 'most recent first', asc: 'longest ago first', get: i => i.d.lastWatched },
  { key: 'newest', label: 'Newest episode out', desc: 'newest first', asc: 'oldest first', get: i => i.d.newest },
  { key: 'rating', label: 'My rating', desc: 'highest first', asc: 'lowest first', get: i => i.mine.rating || null },
  { key: 'priority', label: 'Priority', desc: 'highest first', asc: 'lowest first', get: i => i.mine.priority || null },
  { key: 'title', label: 'Title', desc: 'Z to A', asc: 'A to Z', first: 'asc', get: i => plainTitle(i.show.name) },
  { key: 'from', label: 'Who recommended it', desc: 'Z to A', asc: 'A to Z', first: 'asc', get: i => i.mine.from?.[0]?.toLowerCase() || null },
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
const YEAR = /\(\s*((?:19|20)\d\d)\b[^)]*\)/;
const clean = s => s.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\*\*|__|`/g, '').replace(/(^|\s)[*_]([^*_]+)[*_](?=\W|$)/g, '$1$2').trim();
const tidyTitle = s => clean(s).replace(/^["“'‘]+(?=.*["”'’][\s.,:;]*$)/, '').replace(/["”][\s.,:;]*$/, '').replace(/[\s:;,–—-]+$/, '').trim();

function splitTitle(raw) {
  let s = raw.trim();
  const bold = s.match(/^(?:\*\*|__)(.+?)(?:\*\*|__)(.*)$/);
  let title, rest;
  if (bold) { title = bold[1]; rest = bold[2]; }
  else {
    s = clean(s);
    const y = s.match(YEAR);
    const dash = s.match(/\s[–—-]\s|\s*—\s*/);
    if (y && y.index > 0 && (!dash || y.index < dash.index)) { title = s.slice(0, y.index + y[0].length); rest = s.slice(y.index + y[0].length); }
    else if (dash && dash.index > 0) { title = s.slice(0, dash.index); rest = s.slice(dash.index + dash[0].length); }
    else {
      const c = s.indexOf(': ');
      // "Star Trek: Picard" is a title; "Dark: a German time-travel mystery about..." is a title and a note.
      if (c > 0 && s.slice(c + 2).split(/\s+/).length > 5) { title = s.slice(0, c); rest = s.slice(c + 2); }
      else { title = s; rest = ''; }
    }
  }
  const y = title.match(YEAR) || rest.match(/^\s*\(\s*((?:19|20)\d\d)\b[^)]*\)/);
  const year = y ? Number(y[1]) : null;
  if (y) { title = title.replace(YEAR, ''); rest = rest.replace(y[0], ''); }
  return { title: tidyTitle(title), year, note: clean(rest).replace(/^[\s:;,.–—-]+/, '').trim() };
}

export function parseList(text) {
  let lines = text.replace(/\r/g, '').replace(/\t/g, '    ').split('\n').filter(l => l.trim());
  const indent = Math.min(...lines.map(l => l.match(/^ */)[0].length));
  lines = lines.map(l => l.slice(Number.isFinite(indent) ? indent : 0));
  const rows = [];
  let skipped = 0;
  if (lines.length === 1 && lines[0].includes(',') && !/\*\*|\s[–—-]\s/.test(lines[0]))
    lines = lines[0].replace(/,\s*and\s+/i, ', ').split(',').filter(s => s.trim());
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
export const sameName = (a, b) => norm(a) === norm(b);
// Search results arrive best match first; prefer exact title and year over that order.
export function rankResults(results, title, year) {
  const t = norm(title);
  const score = (r, i) => (norm(r.name) === t ? 100 : 0) + (year && r.year ? (r.year === year ? 80 : Math.abs(r.year - year) === 1 ? 40 : -30) : 0) - i;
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
