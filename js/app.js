import * as L from './logic.js';
import * as DB from './db.js';
import * as TV from './tvmaze.js';
import * as ST from './tmdb.js';

const VERSION = '2027-01-02 v11'; // must match version.txt: when that file changes, open apps update themselves
const $ = s => document.querySelector(s);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const icon = n => `<svg class="i" aria-hidden="true"><use href="#i-${n}"/></svg>`;
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const TABS = { live: 'Live', watching: 'Watching', todo: 'To watch', all: 'All shows' };
const DAY = 864e5;

const defaults = () => ({
  v: 9, tab: 'live', layout: 'rows', upcomingTodo: true, myZone: false, showBulbs: true, showStars: true, lastCheck: 0, lastBackup: 0,
  filters: L.FILTERS.filter(f => !f.off).map(f => f.key), sorts: L.SORTS.filter(s => !s.off).map(s => s.key),
  tabs: {
    live: { f: L.newFilter(), sort: [] },
    watching: { f: L.newFilter(), sort: [{ key: 'lastWatched', dir: 'desc' }] },
    all: { f: L.newFilter(), sort: [{ key: 'lastWatched', dir: 'desc' }] },
    todo: { f: L.newFilter(), sort: [{ key: 'bulbs', dir: 'desc' }, { key: 'added', dir: 'desc' }] }
  }, views: [], open: {}, custom: [], offPlatforms: []
});
let set = defaults(), tags = [], faces = [],  items = new Map(), today = L.isoDate(new Date());
const expanded = new Set();
let checking = '', installEvt = null;

/* ---------- saving ---------- */
const failed = e => { console.error(e); toast("That didn't save. Your device may be out of storage."); };
const saveSet = () => DB.setKV('settings', set).catch(failed);
const saveTags = () => DB.setKV('tags', tags).catch(failed);
const rederive = it => { L.setDates(it.show, set.myZone); it.d = L.derive(it.show, it.mine, today); };
function save(it) { L.syncRecs(it.mine); rederive(it); items.set(it.id, it); return DB.putShow(it).catch(failed); }
// Seen everything that's out and the season is over: it counts as watched. It comes back in Live when there's more.
function settle(it) {
  const m = it.mine;
  if (m.status !== 'watching' || m.keep || !it.d.seenCount || !it.d.seasonDone) return false;
  m.status = 'watched'; rederive(it); return true;
}
function act(it, change, msg) { // change your data for a show, with undo
  const before = structuredClone(it.mine);
  change(it.mine); rederive(it);
  if (settle(it)) msg = it.show.status === 'Ended' ? `Finished ${it.show.name}. Moved to Watched` : `That’s all of ${it.show.name} for now. Moved to Watched until there’s more`;
  save(it); render(); renderSheet();
  if (msg) toast(msg, () => { it.mine = before; save(it); render(); renderSheet(); });
}
const tickAll = (it, eps, when) => { for (const e of eps) it.mine.watched[e.id] ??= when; };
function setStatus(it, status) {
  act(it, m => {
    const was = m.status; m.status = status;
    m.liveFrom = today; // you've dealt with what's out now, so Live only brings it back for something newer
    if (status === 'watching' && it.d.seasonDone) m.keep = true; else delete m.keep; // you put it there yourself, so leave it
    if (status !== 'watched') delete m.rewatch;
    if (status === 'watched') {
      if (!it.show.fetchedAt && it.show.tvmazeId) m.markAll = Date.now();
      else if (was !== 'watched') tickAll(it, it.d.unwatched, Date.now());
    } else delete m.markAll;
  }, `${it.show.name}: ${L.STATUSES[status]}`);
}
function tick(it, eps, on) {
  const name = `${it.show.name} ${L.epRange(eps)}`;
  act(it, m => {
    for (const e of eps) if (on) m.watched[e.id] ??= Date.now(); else delete m.watched[e.id];
    delete m.keep;
    if (on && ['todo', 'watched'].includes(m.status)) m.status = 'watching'; // back to Watched straight away if that was the last one
    if (!on && m.status === 'watched') m.status = 'watching';
  }, `${name} ${on ? 'watched' : 'not watched'}`);
}

/* ---------- TVmaze data ---------- */
function applyShow(it, fresh) {
  const news = L.newlyDated(it.show, fresh, today);
  it.mine.watched = L.carryWatched(it.show, fresh, it.mine.watched);
  if (it.show.stream) fresh.stream = it.show.stream;
  it.show = fresh; rederive(it);
  if (news) it.mine.news = { date: news.premiere, season: news.n, at: Date.now() };
  if ('markAll' in it.mine) { tickAll(it, it.d.unwatched, it.mine.markAll); delete it.mine.markAll; rederive(it); }
  settle(it);
  return save(it);
}
const loading = new Set();
async function refresh(it, urgent) {
  const key = it.id;
  if (loading.has(key)) return;
  loading.add(key);
  try {
    const fresh = await TV.loadShow(it.show.tvmazeId, urgent);
    const now = items.get(key); // it may have been edited, restored over or removed while loading
    if (now && now.show.tvmazeId === fresh.tvmazeId) { await applyShow(now, fresh); renderSoon(); }
  } finally { loading.delete(key); }
}
async function checkAll(force) {
  if (checking || !navigator.onLine) { if (force && !checking) toast("You're offline. Try again when you're connected."); return; }
  const linked = [...items.values()].filter(i => i.show.tvmazeId);
  let due = linked.filter(i => !i.show.fetchedAt || (set.myZone && !i.show.timed)); // shows saved before version 11 have no air times yet
  checking = 'Checking for new dates';
  renderTools();
  let bad = 0;
  try {
    const age = Date.now() - set.lastCheck, others = linked.filter(i => i.show.fetchedAt);
    if ((force || age > 4 * 36e5) && others.length) {
      if (force || age > 27 * DAY) due = due.concat(others);
      else {
        const ch = await TV.changedSince(age < 0.9 * DAY ? 'day' : age < 6 * DAY ? 'week' : 'month');
        due = due.concat(others.filter(i => ch[i.show.tvmazeId] > i.show.updated ||
          (i.show.status !== 'Ended' && Date.now() - i.show.fetchedAt > 7 * DAY)));
      }
    }
    due = [...new Set(due)];
    for (let n = 0; n < due.length; n++) {
      checking = `Updating ${n + 1} of ${due.length}`; renderTools();
      try { await refresh(due[n]); } catch (e) { if (e.status !== 404) { bad++; if (!navigator.onLine || bad > 4) break; } }
    }
    if (!bad) { set.lastCheck = Date.now(); saveSet(); }
  } catch (e) { bad++; console.warn(e); }
  checking = '';
  render();
  checkStreams();
  if (force) toast(bad ? "Some shows couldn't be updated. Try again shortly." : 'Everything is up to date');
}
/* Where each show is streaming in Ireland: looked up when added, then about once a week. */
let tmdbKey = '', streaming = '';
async function checkStreams(force) {
  if (!tmdbKey || streaming || !navigator.onLine) return;
  const due = [...items.values()].filter(i => force || !i.show.stream || Date.now() - i.show.stream.at > 7 * DAY).sort((a, b) => (a.show.stream?.at || 0) - (b.show.stream?.at || 0));
  if (!due.length) return;
  let bad = 0;
  for (let n = 0; n < due.length; n++) {
    streaming = `Checking where ${n + 1} of ${due.length} are streaming`; renderSoon();
    try {
      const id = due[n].id, s = due[n].show;
      if (s.tvmazeId && s.imdb === undefined) Object.assign(s, await TV.showIds(s.tvmazeId));
      const found = await ST.streamsFor(tmdbKey, s), it = items.get(id);
      if (it && it.show.tvmazeId === s.tvmazeId) { it.show.stream = found; save(it); }
      await new Promise(r => setTimeout(r, 60));
    } catch (e) {
      if (e.status === 401) { toast('TMDB no longer accepts your key. Check it in Settings.'); break; }
      console.warn(e); if (++bad > 3 || !navigator.onLine) break;
    }
  }
  streaming = ''; render(); if (sheet?.live || sheet?.kind === 'settings') renderSheet();
  if (force) toast(bad ? 'Some shows couldn’t be checked. Try again shortly.' : 'Streaming is up to date');
}
const findTm = id => [...items.values()].find(i => i.show.tvmazeId === id);
function addShow(show, over) {
  const have = show.tvmazeId && findTm(show.tvmazeId);
  if (have) return have;
  const it = { id: show.tvmazeId ? 'tm' + show.tvmazeId : 'm' + uid(), show, mine: L.newMine(over) };
  if (items.has(it.id)) it.id += uid();
  if (it.mine.status === 'watched' && show.tvmazeId) it.mine.markAll = 0; // 0 = watched, date unknown
  save(it);
  return it;
}
const fetchNew = async list => { for (const it of list) if (!it.show.fetchedAt && it.show.tvmazeId) { try { await refresh(it, true); } catch (e) { console.warn(e); } } checkStreams(); };
const blankShow = o => ({ tvmazeId: null, name: '', year: null, endYear: null, poster: null, network: '', status: 'Ended', type: '', genres: [], language: '', runtime: null, score: null, summary: '', url: null, updated: 0, episodes: [], seasons: [], fetchedAt: 0, ...o });

/* ---------- which shows are on each tab ---------- */
const isComing = it => !!it.d.today || it.d.upcoming.dated.length > 0 || it.d.upcoming.undated.length > 0;
/* Your own tabs: { id, name, base }. Each works like the tab it starts from, with its own filters, sorting, grouping and layout. */
const custom = id => set.custom.find(c => c.id === id);
const kind = tab => custom(tab)?.base || tab;
const nameOf = tab => custom(tab)?.name || TABS[tab];
const look = (tab = set.tab) => custom(tab) ? set.tabs[tab] : set; // layout and what's shown: shared by the four main tabs, separate for yours
const isHidden = (it, tab = set.tab) => !!it.mine.hidden?.includes(tab);
function inTab(it, id) {
  const tab = kind(id);
  const s = it.mine.status, live = s === 'watching' || s === 'watched';
  if (tab === 'live') return (live || (s === 'todo' && (look(id).upcomingTodo || it.mine.pinned))) && (it.d.fresh.length > 0 || isComing(it));
  if (tab === 'watching') return s === (set.tabs[id].part || 'watching'); // Paused and Dropped are its sub-lists
  return tab === 'all' || s === 'todo' || !!it.mine.rewatch; // a rewatch stays on its own list as well
}
const tabFilters = tab => set.filters.filter(k => !(k === 'status' && ['todo', 'watching'].includes(kind(tab))));
function visible(tab = set.tab) {
  const t = set.tabs[tab];
  const list = [...items.values()].filter(i => inTab(i, tab) && (t.showHidden || !isHidden(i, tab)) && L.matches(i, t.f, tabFilters(tab)));
  return L.sortItems(list, t.sort, set.sorts);
}
function upcomingRows(list) {
  const monday = L.addDays(today, -((L.parseISO(today).getDay() + 6) % 7));
  const tomorrow = L.addDays(today, 1), w1 = L.addDays(monday, 7), w2 = L.addDays(monday, 14);
  const g = { Today: [], Tomorrow: [], 'This week': [], 'Next week': [], Later: [], 'Renewed, no date yet': [] };
  for (const it of list) {
    const { dated, undated } = it.d.upcoming, later = dated.filter(x => x.date >= w2);
    if (it.d.today) g.Today.push({ it, ...it.d.today });
    for (const x of dated) if (x.date === tomorrow || x.date < w2) g[x.date === tomorrow ? 'Tomorrow' : x.date < w1 ? 'This week' : 'Next week'].push({ it, ...x });
    if (later.length) g.Later.push({ it, ...later[0], then: later.length - 1, until: later.at(-1).date });
    for (const season of undated) g['Renewed, no date yet'].push({ it, season });
  }
  for (const k in g) g[k].sort((a, b) => (a.date || '').localeCompare(b.date || '') || a.it.show.name.localeCompare(b.it.show.name));
  return g;
}

/* ---------- small pieces ---------- */
const fmt = (s, o = {}) => L.parseISO(s).toLocaleDateString('en-IE', { day: 'numeric', month: 'short', ...(s.slice(0, 4) !== today.slice(0, 4) ? { year: 'numeric' } : {}), ...o });
const when = s => { const n = L.daysBetween(s, today); return n === 0 ? 'today' : n === 1 ? 'yesterday' : n === -1 ? 'tomorrow' : fmt(s); };
const posterOf = it => it.mine?.poster || it.show.poster;
const poster = it => { const p = posterOf(it); return p ? `<img class="poster" src="${esc(p)}" alt="" loading="lazy" decoding="async">` : `<span class="poster" aria-hidden="true">${esc(it.show.name.replace(/^the /i, '').slice(0, 1).toUpperCase())}</span>`; };
const stars = r => r ? `<span class="stars" role="img" aria-label="${r} out of 5 stars">★★★★★<i style="width:${r * 20}%">★★★★★</i></span>` : '';
const bulbs = n => n ? `<span class="bulbs" role="img" aria-label="${L.BULBS[n]}">${icon('bulb').repeat(n)}</span>` : '';
// Lists show bulbs or stars as the arrow on each show says, within what "Show in lists" allows.
const listFace = m => { const b = look().showBulbs, s = look().showStars; return b && s ? L.faceOf(m) : b ? 'bulbs' : s ? 'stars' : ''; };
let rating = null; // the show whose bulbs were just tapped, so its stars are out ready to rate
const seenOnTodo = it => kind(set.tab) === 'todo' && L.seenBefore(it);
const marks = (m, face = listFace(m)) => ({ bulbs: bulbs(m.bulbs), stars: stars(m.rating) })[face] || '';
// Tapping the number already chosen clears it. Bulbs and stars are separate: neither ever changes the other.
const bulbPick = (n, a, attrs = '') => `<div class="rate"><div class="set" role="group" aria-label="Lightbulbs">${[1, 2, 3, 4, 5].map(v => `<button type="button" class="b ${n >= v ? 'on' : ''}" data-a="${a}" data-v="${v}" ${attrs} aria-label="${L.BULBS[v]}" aria-pressed="${n === v}">${icon('bulb')}</button>`).join('')}</div></div>`;
const starPick = (n, a, attrs = '') => `<div class="rate"><div class="set" role="group" aria-label="Stars">${Array.from({ length: 10 }, (_, i) => { const v = (i + 1) / 2; return `<button type="button" class="h ${i % 2 ? 'r' : ''} ${n >= v ? 'on' : ''}" data-a="${a}" data-v="${v}" ${attrs} aria-label="${v} out of 5" aria-pressed="${n === v}"><span>★</span></button>`; }).join('')}</div>${n ? `<strong>${n}</strong>` : ''}</div>`;
const bulbRow = (n, attrs, label) => `<button type="button" class="bulbrow" ${attrs} aria-label="${L.BULBS[n || 'none']}. ${label}">${[1, 2, 3, 4, 5].map(v => `<span class="b ${n >= v ? 'on' : ''}">${icon('bulb')}</span>`).join('')}</button>`;
const rowFace = it => { // tap the bulbs to bring out the stars
  const m = it.mine, f = rating === it.id ? 'stars' : listFace(m), id = `data-id="${esc(it.id)}"`;
  return f ? `<div class="more">${f === 'bulbs' ? bulbRow(m.bulbs, `data-a="toStars" ${id}`, 'Tap to rate with stars') : starPick(m.rating || 0, 'rowStars', id)}</div>` : '';
};
// Once a show has stars, its bulbs are a small note beside who recommended it.
const smallBulbs = m => m.rating && m.bulbs && look().showBulbs && look().showStars ? `<span class="tiny">${bulbs(m.bulbs)}</span>` : '';
const again = (text = 'Watched before') => `<span class="again">${icon('again')}${text}</span>`;
const toggle = (now, v) => now === Number(v) ? 0 : Number(v);
const colour = n => `var(--c${(n | 0) % 6})`;
const tagDots = m => m.tags.map(id => tags.find(t => t.id === id)).filter(Boolean).map(t => `<span><i class="dot" style="background:${colour(t.colour)}"></i>${esc(t.name)}</span>`).join('');
const withIcon = n => `<span class="who"><span aria-hidden="true">${esc(iconOf(n))}</span>${esc(n)}</span>`;
const shownOn = it => L.servicesOf(it).filter(n => !set.offPlatforms.includes(n));
const onText = it => { const l = shownOn(it); return l.length ? `<span class="on">${esc(l.slice(0, 2).join(', '))}${l.length > 2 ? ` and ${l.length - 2} more` : ''}</span>` : ''; };
const fromText = m => m.from?.length ? `<span>From ${m.from.map(withIcon).join(' ')}${smallBulbs(m)}</span>` : '';
const title = s => `<span class="name">${esc(s.name)}${s.year ? ` <span class="yr">${s.year}</span>` : ''}</span>`;
const btn = (a, label, cls = '', attrs = '') => `<button type="button" class="btn ${cls}" data-a="${a}" ${attrs}>${label}</button>`;
const openBtn = (it, inner) => `<button type="button" class="open" data-a="show" data-id="${esc(it.id)}">${poster(it)}<span class="info">${inner}</span></button>`;
const freshNews = it => it.mine.news && Date.now() - it.mine.news.at < 14 * DAY && it.mine.news.date > today;

/* Update the page to match new HTML while keeping the elements already there, so the box you're typing in,
   its cursor and the phone keyboard are left alone. */
function morph(box, html) { const t = document.createElement('template'); t.innerHTML = html; morphKids(box, t.content); }
const sameKind = (a, b) => a.nodeName === b.nodeName && (a.id || '') === (b.id || '');
function morphKids(old, next) {
  let o = old.firstChild;
  for (let n = next.firstChild, after; n; n = after) {
    after = n.nextSibling;
    let m = o; while (m && !sameKind(m, n)) m = m.nextSibling;
    if (!m || (!n.id && m !== o)) { old.insertBefore(n, o); continue; } // nothing to reuse here
    while (o !== m) { const gone = o; o = o.nextSibling; gone.remove(); }
    o = m.nextSibling; morphNode(m, n);
  }
  while (o) { const gone = o; o = o.nextSibling; gone.remove(); }
}
function morphNode(o, n) {
  if (o.nodeType !== 1) { if (o.nodeValue !== n.nodeValue) o.nodeValue = n.nodeValue; return; }
  for (const a of [...o.attributes]) if (!n.hasAttribute(a.name)) o.removeAttribute(a.name);
  for (const a of n.attributes) if (o.getAttribute(a.name) !== a.value) o.setAttribute(a.name, a.value);
  const typing = o === document.activeElement && o.matches('input:not([type=checkbox]),textarea');
  if (o.nodeName === 'TEXTAREA') { if (!typing && o.value !== n.value) o.value = n.value; return; }
  morphKids(o, n);
  if (o.type === 'checkbox') o.checked = n.hasAttribute('checked');
  else if (o.nodeName === 'SELECT') { const pick = [...o.options].findIndex(x => x.hasAttribute('selected')); o.selectedIndex = Math.max(0, pick); }
  else if (o.nodeName === 'INPUT' && !typing && o.value !== n.getAttribute('value')) o.value = n.getAttribute('value') || '';
}

/* ---------- main screen ---------- */
function render() { renderTop(); renderTools(); renderList(); renderMatches(); }
let soon; const renderSoon = () => { clearTimeout(soon); soon = setTimeout(() => { render(); if (sheet?.live) renderSheet(); }, 120); };

function renderTop() { // the header and its text box are fixed in index.html and never redrawn
  const n = [...items.values()].filter(i => inTab(i, 'live') && !isHidden(i, 'live') && i.d.fresh.length).length;
  if (navigator.setAppBadge) (n ? navigator.setAppBadge(n) : navigator.clearAppBadge()).catch(() => {});
  const nav = $('#nav'), at = nav.scrollLeft;
  nav.innerHTML = [...Object.keys(TABS), ...set.custom.map(c => c.id)].map(k => `<button type="button" data-a="tab" data-v="${k}" ${set.tab === k ? 'aria-current="page"' : ''}>${icon(kind(k))}<span class="nm">${esc(nameOf(k))}</span>${k === 'live' && n ? `<span class="badge" title="Shows with something new">${n}</span>` : ''}</button>`).join('');
  nav.scrollLeft = at;
}
const activeGroups = tab => { const f = set.tabs[tab].f; return tabFilters(tab).flatMap(k => { const g = f.groups[k]; return g ? [...g.inc.map(v => [k, v, 'inc']), ...g.exc.map(v => [k, v, 'exc'])] : []; }); };
function renderTools() {
  const tab = set.tab, kd = kind(tab), t = set.tabs[tab], act = activeGroups(tab);
  const rule = t.sort.find(r => set.sorts.includes(r.key));
  const views = set.views.filter(v => v.tab === tab);
  const quick = canGroup(tab) ? tags : [];
  const g = t.f.groups.tags;
  const grp = groupOf(tab);
  const others = act.filter(([k]) => !(k === 'tags' && quick.length));
  morph($('#tools'), `<div class="tools">
    ${btn('filters', act.length ? `Filter (${act.length})` : 'Filter')}
    ${kd === 'live' ? '' : btn('sorts', rule ? `Sort: ${esc(rule.dir === 'desc' && L.sortDef(rule.key).flipped || L.sortDef(rule.key).label)}` : 'Sort')}
  </div>
  <div>${kd === 'watching' ? `<div class="parts" role="group" aria-label="Which shows">${[['', 'Watching'], ['paused', 'Paused'], ['dropped', 'Dropped']].map(([k, l]) => { const on = (t.part || '') === k, c = [...items.values()].filter(i => i.mine.status === (k || 'watching') && (t.showHidden || !isHidden(i))).length; return `<button type="button" data-a="part" data-v="${k}" aria-pressed="${on}">${l} <span class="n">${c}</span></button>`; }).join('')}</div>` : ''}</div>
  <div>${kd === 'live' ? `<label class="set-row"><input type="checkbox" data-c="upTodo" ${look().upcomingTodo ? 'checked' : ''}>Include To watch shows (${[...items.values()].filter(i => i.mine.status === 'todo' && (isComing(i) || i.d.fresh.length)).length})</label><label class="set-row"><input type="checkbox" data-c="myZone" ${set.myZone ? 'checked' : ''}>Adjust available dates to my time zone</label>` : ''}</div>
  ${views.length ? `<div class="chips row" aria-label="Saved views">${views.map(v => `<button type="button" class="chip" data-a="useView" data-id="${v.id}">${esc(v.name)}</button>`).join('')}</div>` : ''}
  ${quick.length && set.filters.includes('tags') ? `<div class="chips row" aria-label="Tags">${quick.map(x => chip('tags', x.id, g)).join('')}</div>` : ''}
  ${others.length || grp ? `<div class="chips row" aria-label="Active filters">${grp ? `<button type="button" class="chip inc" data-a="group" data-v="" aria-label="Stop grouping">Grouped by ${L.GROUPS[grp].toLowerCase()} <span aria-hidden="true">×</span></button>` : ''}${others.map(([k, v, c]) => `<button type="button" class="chip ${c}" data-a="unfilter" data-k="${k}" data-v="${esc(v)}" aria-label="Remove filter ${esc(L.optionName(k, v, tags))}">${k === 'score' && v !== 'none' ? `Rated ${v} ${L.SCORE_MODES[t.f.groups.score.mode]}` : k === 'from' && v !== 'none' ? withIcon(v) : esc(L.optionName(k, v, tags))} <span aria-hidden="true">×</span></button>`).join('')}</div>` : ''}`);
}
const chip = (k, v, g) => {
  const st = g?.inc.includes(v) ? 'inc' : g?.exc.includes(v) ? 'exc' : '';
  const tag = k === 'tags' && tags.find(t => t.id === v);
  return `<button type="button" class="chip ${st}" data-a="chip" data-k="${k}" data-v="${esc(v)}" aria-pressed="${st === 'inc'}"${st === 'exc' ? ` aria-label="${esc(L.optionName(k, v, tags))}, hidden"` : ''}>${tag ? `<i class="dot" style="background:${colour(tag.colour)}"></i>` : ''}${k === 'from' && v !== 'none' ? withIcon(v) : esc(L.optionName(k, v, tags))}</button>`;
};
function renderList() {
  const tab = set.tab, kd = kind(tab), list = visible(), pool = [...items.values()].filter(i => inTab(i, tab)), hid = pool.filter(i => isHidden(i)).length, showing = tabSet().showHidden, total = pool.length - (showing ? 0 : hid);
  const el = $('#list');
  if (!pool.length) { el.innerHTML = emptyState(tab); return; }
  const fresh = list.filter(i => i.d.fresh.length).length, n = kd === 'live' ? `${fresh} new, ${list.filter(isComing).length} coming` : plural(list.length, 'show');
  const head = `<div class="count"><span class="soft">${n}${list.length < total ? ` of ${total}` : ''}${checking || streaming ? `. ${checking || streaming}…` : ''}${hid ? ` <button type="button" class="link small" data-a="toggleHidden">${showing ? `Hide ${hid} again` : `${hid} hidden`}</button>` : ''}</span><span class="acts">
    ${canGroup(tab) ? `<button type="button" class="link" data-a="layout">${look().layout === 'rows' ? 'Posters' : 'List'}</button>` : ''}
    ${kd === 'todo' && list.length > 1 ? '<button type="button" class="link" data-a="pick">Pick for me</button>' : ''}
    ${list.length ? '<button type="button" class="link" data-a="export">Export</button>' : ''}</span></div>`;
  if (!total) { el.innerHTML = head + `<div class="empty"><h2>Everything here is hidden</h2>${btn('toggleHidden', 'Show hidden', 'main')}</div>`; return; }
  if (!list.length) { el.innerHTML = head + `<div class="empty"><h2>Nothing matches</h2><p>Your filters are hiding all ${total}.</p>${btn('clear', 'Clear filters', 'main')}</div>`; return; }
  el.innerHTML = head + (kd === 'live' ? liveList(list) : groupOf(tab) ? groupedList(list, tab) : plainList(list, tab));
  if (showing && hid) for (const li of el.querySelectorAll('.rows>li,.grid>li')) { // hidden shows, paler
    const it = items.get(li.querySelector('[data-id]')?.dataset.id);
    if (it && isHidden(it)) { li.classList.add('hid'); li.querySelector('.name')?.insertAdjacentHTML('beforeend', ' <span class="yr">Hidden</span>'); }
  }
}
const canGroup = tab => ['all', 'todo', 'watching'].includes(kind(tab));
const groupOf = tab => canGroup(tab) && set.tabs[tab].group || '';
const plainList = (list, tab) => look().layout === 'grid' ? gridList(list) : `<ul class="rows">${list.map(kind(tab) === 'todo' ? todoRow : kind(tab) === 'watching' && !set.tabs[tab].part ? watchingRow : allRow).join('')}</ul>`;
const groupName = (key, v) => key === 'platform' ? esc(L.optionName(key, v)) : v === 'none' ? (key === 'genre' ? 'No genre listed' : key === 'from' ? 'Nobody noted' : 'Not set') : key === 'from' ? withIcon(v) : esc(v);
const openGroups = tab => set.open[`${tab}:${groupOf(tab)}`] || [];
function groupedList(list, tab) {
  const key = groupOf(tab), groups = L.groupItems(list, key), open = openGroups(tab), allOpen = groups.every(([v]) => open.includes(v));
  return `<button type="button" class="link small" data-a="foldAll" data-v="${allOpen ? '' : 'open'}">${allOpen ? 'Fold all' : 'Unfold all'}</button>` +
    groups.map(([v, its]) => { const on = open.includes(v); return `<section class="group"><h2><button type="button" data-a="fold" data-v="${esc(v)}" aria-expanded="${on}">${icon(on ? 'down' : 'right')}<span>${groupName(key, v)}</span><span class="soft n">${its.length}</span></button></h2>${on ? plainList(its, tab) : ''}</section>`; }).join('');
}
const emptyState = tab => {
  const part = kind(tab) === 'watching' && set.tabs[tab].part;
  if (part) return `<div class="empty" style="margin-top:14px"><h2>Nothing ${part}</h2><p>Press and hold a show to move it to ${L.STATUSES[part]}.</p></div>`;
  const none = !items.size;
  const [h, p, b] = {
    live: none ? ['Add what you’re watching', 'Type its name in the box at the top. New episodes and dates for coming seasons show up here.', ''] : ['Nothing new or on the way', 'When a show you watch or have watched gets new episodes or dates, it appears here.', ''],
    watching: ['Nothing on the go', 'Shows you’re partway through or caught up on live here. Add one from the box at the top.', ''],
    all: ['No shows yet', 'Everything you add ends up here, with your ratings and tags.', ''],
    todo: ['Your list is empty', 'Type a show’s name in the box at the top, or paste in a whole list of recommendations.', '']
  }[kind(tab)];
  return `<div class="empty" style="margin-top:14px"><h2>${h}</h2><p>${p}</p>${b}</div>`;
};
// A show with its next episode and a tick. Used for what's new in Live, and for everything in Watching.
function episodeRow(it, eps, { live } = {}) {
  const e = eps[0], n = eps.length, open = expanded.has(it.id), m = it.mine, id = esc(it.id), todo = m.status === 'todo', last = eps[n - 1];
  const links = [n > 1 && `<button type="button" class="link small" data-a="expand" data-id="${id}" aria-expanded="${open}">${open ? 'Show less' : live ? `${n - 1} more new` : `${n - 1} more to watch`}</button>`,
    n > 1 && open && `<button type="button" class="link small" data-a="tickAll" data-id="${id}" ${live ? 'data-k="fresh"' : ''}>Mark all ${n} watched</button>`,
    live && m.status !== 'watching' && `<button type="button" class="link small" data-a="toWatching" data-id="${id}">Add to Watching</button>`].filter(Boolean);
  return `<li class="wrap ${live && todo ? (m.pinned ? 'pinned' : 'maybe') : ''}">${openBtn(it, `${title(it.show)}${live ? `<span>${L.epCode(e)} ${esc(e.name)}</span>` : `<strong class="at">${onEpisode(it)}</strong>${e.name && !/^(episode \d+|tba|tbd)$/i.test(e.name) ? `<span class="small">${esc(e.name)}</span>` : ''}`}<span class="tagline">${live ? '' : `<span>${plural(it.d.seasons, 'season')}</span>`}${live && e.e === 1 ? '<span class="flag">New season</span>' : ''}<span>${e.date ? `Out ${when(e.date)}` : 'Out now'}</span>${live && n > 1 && last.date !== e.date ? `<span>Latest ${when(last.date)}</span>` : ''}${onText(it)}${live ? '' : fromText(m) + tagDots(m)}</span>`)}
    <button type="button" class="tick" data-a="tick" data-id="${id}" data-e="${e.id}" aria-label="Mark ${esc(it.show.name)} ${L.epCode(e)} watched">${icon('check')}</button>
    ${links.length ? `<div class="more">${open && n > 1 ? `<ul class="eps">${eps.slice(1, 31).map(x => `<li><label><input type="checkbox" data-c="ep" data-id="${id}" data-e="${x.id}"><span class="t">${L.epCode(x)} ${esc(x.name)}</span></label><span class="small soft">${x.date ? when(x.date) : ''}</span></li>`).join('')}</ul>${n > 31 ? `<p class="small soft">And ${n - 31} more. Open the show to see them all.</p>` : ''}` : ''}<span class="hstack" style="gap:18px;flex-wrap:wrap">${links.join('')}</span></div>` : ''}${live ? '' : rowFace(it)}</li>`;
}
const watchingRow = it => it.d.unwatched.length ? episodeRow(it, it.d.unwatched) : allRow(it);
const freshFirst = list => list.filter(i => i.d.fresh.length).sort((a, b) => b.d.fresh.at(-1).date.localeCompare(a.d.fresh.at(-1).date));
function liveList(list) {
  const fresh = freshFirst(list);
  return (fresh.length ? `<section><h2>New</h2><ul class="rows">${fresh.map(i => episodeRow(i, i.d.fresh, { live: true })).join('')}</ul></section>` : '') + upcomingList(list);
}
function whatsOn(r) { return r.own ? 'Date you added' : r.eps?.length ? L.epRange(r.eps) + (r.eps.length === 1 && r.eps[0].name && !/^(episode \d+|tba|tbd)$/i.test(r.eps[0].name) ? ` ${r.eps[0].name}` : '') : `Season ${r.season}`; }
function upcomingList(list) {
  return Object.entries(upcomingRows(list)).filter(([, r]) => r.length).map(([h, rows]) => `<section><h2>${h}</h2><ul class="rows">${rows.map(r => {
    const d = r.date && L.parseISO(r.date);
    const todo = r.it.mine.status === 'todo', pin = todo && r.it.mine.pinned;
    const row = (it, inner) => !todo ? openBtn(it, inner) : `<button type="button" class="open" data-a="pin" data-id="${esc(it.id)}" data-v="${r.date || r.season}" aria-pressed="${!!pin}" aria-label="${pin ? 'Unpin' : 'Pin'} ${esc(it.show.name)}">${poster(it)}<span class="info">${inner}</span><span class="pin">${icon('pin')}</span></button><button type="button" class="icon" data-a="show" data-id="${esc(it.id)}" aria-label="Open ${esc(it.show.name)}">${icon('right')}</button>`;
    const near = h !== 'Later';
    return `<li class="${pin ? 'pinned' : todo ? 'maybe' : ''}">${d ? `<span class="date"><b>${d.getDate()}</b><span class="small">${near ? d.toLocaleDateString('en-IE', { weekday: 'short' }) : d.toLocaleDateString('en-IE', { month: 'short' })}${d.getFullYear() !== +today.slice(0, 4) && !near ? `<br>${d.getFullYear()}` : ''}</span></span>` : ''}
      ${row(r.it, `${title(r.it.show)}<span>${esc(whatsOn(r))}${aheadText(r)}</span><span class="tagline">${todo ? '<span><strong>To watch</strong></span>' : ''}${r.premiere ? '<span class="flag">Season start</span>' : ''}${r.finale ? '<span class="flag fin">Season finale</span>' : ''}${freshNews(r.it) && r.season === r.it.mine.news.season ? '<span class="flag fresh">Date just announced</span>' : ''}${r.then ? `<span>then ${r.then} more to ${fmt(r.until)}</span>` : ''}${onText(r.it)}</span>`)}</li>`;
  }).join('')}</ul></section>`).join('');
}
const seasonsText = d => d.out.length ? `${plural(d.seasons, 'season')}, ${plural(d.out.length, 'episode')}` : 'Not out yet';
function onEpisode({ show, d }) { // where you are in it
  const e = d.on; if (!e) return '';
  const n = Math.max(show.seasons.find(s => s.n === e.s)?.count || 0, show.episodes.filter(x => x.s === e.s).length);
  return `Season ${e.s}, episode ${e.e ?? '?'}${e.e && n >= e.e ? ` of ${n}` : ''}`;
}
const aheadText = r => { const n = ['watching', 'todo'].includes(r.it.mine.status) ? L.aheadOf(r.it, r) : 0; return n ? ` <span class="soft">(${plural(n, 'episode')} ahead)</span>` : ''; };
const progressText = it => { const { out, unwatched, nextAir, fresh } = it.d; return !out.length ? '' : it.mine.status === 'watched' && fresh.length ? `${fresh.length} new to watch` : it.d.seenCount && unwatched.length ? `${unwatched.length} left` : !unwatched.length && it.mine.status === 'watching' ? (nextAir ? `Caught up, next ${when(nextAir)}` : 'Caught up') : ''; };
function allRow(it) {
  const { mine: m, show: s } = it;
  return `<li class="wrap">${openBtn(it, `${title(s)}${kind(set.tab) === 'watching' && onEpisode(it) ? `<strong class="at">${onEpisode(it)}</strong>` : ''}<span class="tagline">${kind(set.tab) === 'watching' ? it.d.out.length ? `<span>${plural(it.d.seasons, 'season')}</span>` : '' : `<span><strong>${L.STATUSES[m.status]}</strong></span>`}${m.rewatch ? again('To rewatch') : ''}${progressText(it) ? `<span>${progressText(it)}</span>` : ''}</span>
    <span class="tagline">${it.d.lastWatched ? `<span>Watched ${when(L.isoDate(new Date(it.d.lastWatched)))}</span>` : ''}${s.genres.length ? `<span>${esc(s.genres.slice(0, 3).join(', '))}</span>` : ''}${onText(it)}${fromText(m)}${tagDots(m)}</span>${m.notes ? `<span class="small note">${esc(m.notes)}</span>` : ''}`)}${rowFace(it)}</li>`;
}
function todoRow(it) {
  const { mine: m, show: s } = it, seen = L.seenBefore(it);
  const facts = [s.genres.slice(0, 3).join(', '), it.d.out.length && seasonsText(it.d), s.runtime && `${s.runtime} min`].filter(Boolean);
  return `<li class="wrap ${seen ? 'seen' : ''}">${openBtn(it, `${title(s)}${seen ? again() : ''}<span class="tagline">${facts.map(x => `<span>${esc(x)}</span>`).join('')}${onText(it)}${fromText(m)}${tagDots(m)}</span>${m.notes ? `<span class="small note">${esc(m.notes)}</span>` : ''}`)}
    ${rowFace(it)}</li>`;
}
const gridList = list => `<ul class="grid">${list.map(it => `<li class="${seenOnTodo(it) ? 'seen' : ''}"><button type="button" data-a="show" data-id="${esc(it.id)}">${poster(it)}${title(it.show)}${kind(set.tab) === 'watching' && it.d.on ? `<span class="small">${L.epCode(it.d.on)}, ${plural(it.d.seasons, 'season')}</span>` : ''}${seenOnTodo(it) ? again() : ''}${marks(it.mine)}${kind(set.tab) === 'all' ? `<span class="small soft">${L.STATUSES[it.mine.status]}</span>` : ''}</button></li>`).join('')}</ul>`;

/* ---------- sheets ---------- */
let sheet = null;
const dlg = $('#sheet');
function openSheet(s) {
  if (sheet?.id) flushWho();
  sheet = s; $('#sheetIn').innerHTML = ''; dlg.classList.toggle('short', s.kind === 'confirm' || s.kind === 'menu');
  if (!dlg.open) dlg.showModal();
  dlg.append($('#toast'));
  renderSheet();
  const af = $('#sheetIn [data-focus]'); if (af) af.focus();
}
function closeSheet() { document.activeElement?.blur(); if (dlg.open) dlg.close(); }
dlg.addEventListener('close', () => { if (sheet?.id) flushWho(); sheet = null; $('#sheetIn').innerHTML = ''; document.body.append($('#toast')); render(); });
dlg.addEventListener('cancel', () => document.activeElement?.blur());
let downOnBackdrop = false;
dlg.addEventListener('pointerdown', e => { downOnBackdrop = e.target === dlg; });
dlg.addEventListener('click', e => { if (e.target === dlg && downOnBackdrop) closeSheet(); });

function renderSheet() {
  if (!sheet) return;
  const [head, body, foot] = sheet.view();
  morph($('#sheetIn'), `<div class="sh"><h2>${esc(head)}</h2><button type="button" class="icon" data-a="close" aria-label="Close">${icon('x')}</button></div><div class="sb">${body}</div>${foot ? `<div class="sf">${foot}</div>` : ''}`);
}
const DONE = btn('close', 'Done', 'main');

/* press and hold a show */
const canRewatch = it => it.mine.status !== 'todo' && L.seenBefore(it);
const setRewatch = (it, on) => act(it, m => { if (on) m.rewatch = true; else delete m.rewatch; }, `${it.show.name} ${on ? 'added to To watch for a rewatch' : 'taken off To watch'}`);
function menuSheet(id) {
  if (!items.has(id)) return;
  openSheet({ kind: 'menu', id, view() {
    const it = items.get(id); if (!it) { setTimeout(closeSheet); return ['', '', '']; }
    const m = it.mine, opt = (a, label, cls = '') => `<button type="button" class="btn ${cls}" data-a="${a}">${label}</button>`;
    return [it.show.name, `<div class="menu">${['paused', 'dropped'].includes(m.status) ? btn('mMove', 'Add to Watching', 'main', 'data-v="watching"') : ''}
      ${m.rewatch ? opt('mRewatched', 'I’ve rewatched it') + opt('mRewatch', 'Take off To watch') : canRewatch(it) ? opt('mRewatch', `${icon('again')}Add to To watch for a rewatch`, 'main') : ''}
      ${opt('mOpen', 'Open')}
      ${kind(set.tab) === 'live' && it.d.fresh.length ? opt('mClear', 'Clear from New') : ''}
      ${inTab(it, set.tab) ? opt('mHide', isHidden(it) ? `Unhide in ${esc(nameOf(set.tab))}` : `Hide from ${esc(nameOf(set.tab))}`) : ''}
      <div class="picks two2">${m.status === 'paused' ? '' : btn('mMove', 'Pause', '', 'data-v="paused"')}${m.status === 'dropped' ? '' : btn('mMove', 'Drop', '', 'data-v="dropped"')}</div>
      <div class="f" style="margin:10px 0"><span class="lab">Move to</span><div class="seg">${['watching', 'watched', 'todo'].filter(k => k !== m.status && !(k === 'todo' && canRewatch(it)) && !(k === 'watching' && ['paused', 'dropped'].includes(m.status))).map(k => `<button type="button" class="chip" data-a="mMove" data-v="${k}">${L.STATUSES[k]}</button>`).join('')}</div></div>
      ${opt('remove', m.status === 'todo' ? 'Remove from To watch' : 'Delete from the app', 'warn')}${m.status === 'todo' ? '<p class="small soft">It’s only on this list, so its note and bulbs go too.</p>' : ''}</div>`, btn('close', 'Cancel')];
  } });
}
let holdTimer, holdAt, held = false;
const holdId = t => t.closest?.('#list li, #matches li')?.querySelector('[data-id]')?.dataset.id;
const endHold = () => clearTimeout(holdTimer);
const holdBulbs = t => t.closest?.('#sheet [data-hold]')?.dataset.hold;
const startEdit = key => { sheet.editB = key; renderSheet(); };
function hold(run) { endHold(); held = true; navigator.vibrate?.(15); run(); }
document.addEventListener('pointerdown', e => {
  held = false; endHold(); if (e.button) return;
  const id = holdId(e.target), key = holdBulbs(e.target); if (!id && !key) return;
  holdAt = [e.clientX, e.clientY]; holdTimer = setTimeout(() => hold(() => key ? startEdit(key) : menuSheet(id)), 500);
});
document.addEventListener('pointermove', e => { if (holdAt && Math.hypot(e.clientX - holdAt[0], e.clientY - holdAt[1]) > 10) endHold(); });
for (const ev of ['pointerup', 'pointercancel', 'scroll']) addEventListener(ev, endHold, true);
addEventListener('click', e => { if (held) { held = false; e.stopPropagation(); e.preventDefault(); } }, true); // lifting your finger isn't a tap
document.addEventListener('contextmenu', e => { const id = holdId(e.target), key = holdBulbs(e.target); if (!id && !key) return; e.preventDefault(); if (!held) { endHold(); key ? startEdit(key) : menuSheet(id); } }); // right-click, or the keyboard menu key

/* On a show's page, press and hold a bulb count to change it. */
const editBulbs = (n, key) => `<div class="face">${bulbPick(n, 'setBulbs', `data-k="${esc(key)}"`)}<button type="button" class="link small" data-a="bulbsDone">Done</button></div>`;
const heldBulbs = (sh, n, key, label) => `<div class="rec"><span>${label}</span>${sh.editB === key ? editBulbs(n, key) : `<button type="button" class="held" data-a="holdHint" data-hold="${esc(key)}" aria-label="${L.BULBS[n || 'none']}. Press and hold to change">${n ? bulbs(n) : '<span class="small soft">No bulbs</span>'}</button>`}</div>`;

/* one show */
function showSheet(id) {
  const it0 = items.get(id); if (!it0) return;
  const first = it0.d.unwatched[0]?.s ?? it0.show.episodes.at(-1)?.s;
  openSheet({ live: true, id, open: new Set(it0.mine.status === 'todo' ? [] : [first]), view() {
    const it = items.get(id); if (!it) { setTimeout(closeSheet); return ['', '', '']; }
    const { show: s, mine: m, d } = it, manual = !s.tvmazeId;
    const nums = [...new Set([...s.episodes.map(e => e.s), ...s.seasons.map(x => x.n)])].sort((a, b) => a - b);
    const up = d.upcoming, next = up.dated[0];
    const facts = [d.out.length && seasonsText(d), s.type, s.genres.join(', '), s.runtime && `${s.runtime} min`, s.year && `${s.year}${s.endYear ? ` to ${s.endYear}` : ''}`].filter(Boolean);
    const seasons = nums.map(n => {
      const eps = s.episodes.filter(e => e.s === n), out = d.out.filter(e => e.s === n), seen = eps.filter(e => e.id in m.watched).length, open = this.open.has(n);
      const info = s.seasons.find(x => x.n === n), full = out.length > 0 && out.every(e => e.id in m.watched);
      return `<div class="season"><div class="hd">${out.length ? `<input type="checkbox" data-c="season" data-v="${n}" ${full ? 'checked' : ''} aria-label="All of season ${n} watched">` : '<span style="width:20px"></span>'}
        <button type="button" data-a="season" data-v="${n}" aria-expanded="${open}"><span>Season ${n}</span><span class="hstack small soft">${eps.length ? `${seen} of ${eps.length}` : info?.premiere ? fmt(info.premiere) : 'No date yet'}${icon(open ? 'up' : 'down')}</span></button></div>
        ${open ? `<ul class="eps">${eps.map(e => { const isOut = out.includes(e), on = e.id in m.watched; return `<li><label><input type="checkbox" data-c="ep" data-id="${esc(id)}" data-e="${e.id}" ${on ? 'checked' : ''} ${isOut || on ? '' : 'disabled'}><span class="t">${e.e ?? ''} ${esc(e.name)}<br><span class="small soft">${e.date ? fmt(e.date) : isOut ? '' : 'No date yet'}</span></span></label>${isOut && !on ? `<button type="button" class="link small" data-a="upTo" data-e="${e.id}">Up to here</button>` : ''}</li>`; }).join('')}</ul>${manual ? `<button type="button" class="link small" data-a="delSeason" data-v="${n}">Remove season ${n}</button>` : ''}` : ''}</div>`;
    }).join('');
    return [s.name, `<div class="hero">${poster(it)}<div class="info" style="align-content:start;gap:6px">
        ${facts.map(x => `<span class="small">${esc(x)}</span>`).join('')}
        <span class="small">${manual ? (s.status === 'Ended' ? 'Finished' : 'Still being made') : esc({ Running: 'Still running', Ended: 'Ended', 'To Be Determined': 'No word on another season', 'In Development': 'In development' }[s.status] || s.status)}${s.score ? `, ${s.score} out of 10 on TVmaze` : ''}</span>
        ${next ? `<strong>${next.own ? '' : `${esc(whatsOn(next))}: `}${fmt(next.date, { weekday: 'short' })}</strong>` : up.undated.length ? `<strong>Season ${up.undated[0]} coming, no date yet</strong>` : ''}</div></div>
      <div class="f"><span class="lab">Streaming in Ireland</span>${m.service.trim() ? `<p>${esc(L.servicesOf(it).join(', '))} <span class="small soft">(you set this)</span></p>` : s.stream?.list.length ? `<p>${esc(s.stream.list.join(', '))}</p>` : `<p class="soft">${s.stream?.id ? 'Not on any subscription or free service right now.' : s.stream ? 'TMDB doesn’t have this show. You can fill in “Where I watch it” below.' : tmdbKey ? 'Not checked yet.' : 'Add a TMDB key in Settings to see this.'}</p>`}${s.stream?.link ? `<p class="small soft"><a href="${esc(s.stream.link)}" target="_blank" rel="noopener" style="color:inherit">All options, including rent and buy</a>. Data from JustWatch.</p>` : ''}</div>
      <div class="f"><span class="lab">List</span><div class="seg">${Object.entries(L.STATUSES).map(([k, v]) => `<button type="button" class="chip ${m.status === k ? 'inc' : ''}" data-a="status" data-v="${k}" aria-pressed="${m.status === k}">${v}</button>`).join('')}</div></div>
      <div>${canRewatch(it) ? `<label class="set-row" style="margin:-10px 0 14px"><input type="checkbox" data-c="rewatch" ${m.rewatch ? 'checked' : ''}>On my To watch list for a rewatch</label>` : ''}</div>
      <div class="f">${m.rating || this.starring ? `<span class="lab">My rating</span>${starPick(m.rating, 'rate')}${m.rating ? '' : '<button type="button" class="link small" data-a="noStars">Back to bulbs</button>'}` : `<span class="lab">How good a match</span>${this.editB === 'main' ? editBulbs(m.bulbs, 'main') : `${bulbRow(m.bulbs, 'data-a="toStars" data-hold="main"', 'Tap to rate with stars. Press and hold to change')}<p class="small soft">Tap to rate it with stars. Press and hold to change the bulbs.</p>`}`}</div>
      <div class="f"><span class="lab">Tags</span>${tags.length ? `<div class="chips">${tags.map(t => `<button type="button" class="chip ${m.tags.includes(t.id) ? 'inc' : ''}" data-a="tag" data-v="${t.id}" aria-pressed="${m.tags.includes(t.id)}"><i class="dot" style="background:${colour(t.colour)}"></i>${esc(t.name)}</button>`).join('')}</div>` : ''}
        <form class="hstack" data-f="newTag"><input type="text" id="newTag" name="name" maxlength="40" placeholder="New tag" aria-label="New tag" autocomplete="off" data-reset="1"><button class="btn">Add tag</button></form></div>
      <div class="f"><label for="who-show">Recommended by</label>${peoplePick('show', 'Recommended by')}
        <div>${m.rating ? heldBulbs(this, m.bulbs, 'main', 'Bulbs') : ''}</div></div>
      <div class="f"><label for="notes">Personal note</label><textarea id="notes" rows="5" data-c="notes">${esc(m.notes)}</textarea></div>
      <div class="two"><div class="f"><label for="service">Where I watch it, if different</label><input type="text" id="service" list="services" data-c="service" value="${esc(m.service)}" autocomplete="off"><datalist id="services">${platforms().map(x => `<option value="${esc(x)}">`).join('')}</datalist></div>
      <div class="f"><label for="lastSet">Last watched</label><input type="date" id="lastSet" max="${today}" data-c="lastSet" value="${d.lastWatched ? L.isoDate(new Date(d.lastWatched)) : ''}"></div></div>
      <div class="f"><label for="ownDate">Next season date, if you know it and it’s not shown</label><input type="date" id="ownDate" data-c="ownDate" value="${esc(m.ownDate || '')}"></div>
      ${s.summary ? `<div class="f"><span class="lab">About</span><p style="white-space:pre-line">${esc(s.summary)}</p></div>` : ''}
      <div class="f"><span class="lab">Episodes</span>${seasons || `<p class="soft">${manual ? 'None added. That’s fine if you only want it on a list.' : s.fetchedAt ? 'TVmaze has no episodes listed yet.' : navigator.onLine ? 'Loading episodes…' : 'Episodes will load when you’re online.'}</p>`}</div>
      ${manual ? `<form class="f" data-f="addSeason"><span class="lab">Add a season</span><div class="two"><div class="f"><label for="sn">Season number</label><input type="number" id="sn" name="n" min="1" max="99" value="${Math.max(0, ...nums) + 1}" data-reset="1" required></div><div class="f"><label for="sc">Episodes</label><input type="number" id="sc" name="count" min="1" max="200" value="8" required></div><div class="f"><label for="sd">First air date</label><input type="date" id="sd" name="date"></div><div class="f"><label for="sg">Released</label><select id="sg" name="gap"><option value="7">Weekly</option><option value="0">All at once</option><option value="1">Daily</option></select></div></div><p class="small soft">Leave the date empty if it’s already out.</p><button class="btn">Add season</button></form>` : `<p class="small soft">Data from <a href="${esc(s.url)}" target="_blank" rel="noopener" style="color:inherit">TVmaze</a></p>`}`,
    `${btn('remove', 'Remove', 'warn left')}${manual ? btn('edit', 'Edit') + btn('link', 'Find on TVmaze') : btn('refresh', 'Update')}${DONE}`];
  } });
  if (it0.show.tvmazeId && !it0.show.fetchedAt) refresh(it0, true).catch(() => {});
}

/* add: one box for a single show or a pasted list */
const box = $('#addBox');
const find = { text: '', results: null, err: '', busy: false, pasted: false, year: null, note: '' };
const NOFILL = 'autocomplete="off" autocorrect="off" spellcheck="false"';
function resetAdd() { clearTimeout(findTimer); Object.assign(find, { text: '', results: null, err: '', busy: false, pasted: false, token: null, list: null }); box.value = ''; growBox(); renderMatches(); }
function growBox() { box.style.height = 'auto'; box.style.height = Math.min(box.scrollHeight + 2, 110) + 'px'; $('#addClear').hidden = !box.value; }
function typed(text) {
  // A jump of several letters is a paste (or a phone keyboard's clipboard button, which sends no paste event).
  const jump = text.length - find.text.length > 8;
  if (jump) find.pasted = true; else if (!text) find.pasted = false;
  find.text = text; growBox(); clearTimeout(findTimer);
  const list = L.parseList(text), lines = text.split('\n').filter(l => l.trim()).length;
  if (lines > 1 && list.rows.length > 1) { Object.assign(find, { token: null, busy: false, err: '', results: [], list }); renderMatches(); if (jump) reviewList(list); return; }
  find.list = null;
  const one = list.rows.length === 1 ? list.rows[0].title : text.trim();
  find.name = one; // saved shows appear straight away; TVmaze follows when you pause
  if (!text.trim()) { find.token = null; find.results = null; find.err = ''; find.busy = false; renderMatches(); return; }
  find.busy = true; renderMatches();
  findTimer = setTimeout(runFind, 350);
}
async function lookFor({ title, alt, year }) { // tries the other name too if the first has no exact match
  let r = await TV.searchShows(title);
  if (alt && !r.some(x => L.sameName(x.name, title) || L.sameName(x.name, alt))) {
    const more = await TV.searchShows(alt);
    r = [...more, ...r.filter(x => !more.some(m => m.tvmazeId === x.tvmazeId))];
  }
  return L.rankResults(r, title, year, alt);
}
async function runFind() {
  const list = L.parseList(find.text), one = list.rows.length === 1 ? list.rows[0] : { title: find.text.trim().replace(/\s+/g, ' ').slice(0, 200), year: null, note: '' };
  if (!one.title || (find.list && /\n/.test(find.text.trim()))) return;
  const mine = find.token = {};
  Object.assign(find, { busy: true, err: '', name: one.title, year: one.year, note: one.note }); renderMatches();
  try { const r = await lookFor(one); if (find.token !== mine) return; find.results = r; }
  catch { if (find.token !== mine) return; find.results = null; find.err = navigator.onLine ? 'TVmaze didn’t answer. Try again in a moment, or add it by name below.' : 'You’re offline, so only the name can be added for now.'; }
  find.busy = false;
  // "Severance, The Bear" is two shows, but "Love, Victor" is one: it's a list only if no show has the whole text as its name.
  find.list = list.rows.length > 1 && !find.results?.some(x => L.sameName(x.name, find.text)) ? list : null;
  renderMatches();
  if (find.list && find.pasted) { find.pasted = false; reviewList(find.list); }
}
function renderMatches() {
  const f = find, on = f.text.trim();
  const saved = on && !f.list ? L.sortItems([...items.values()].filter(i => L.nameHas(i.show.name, f.name)), [], []) : [];
  const found = (f.results || []).map((s, i) => ({ s, i, have: findTm(s.tvmazeId) })).filter(x => !saved.includes(x.have));
  const savedRow = it => `<li>${openBtn(it, `${title(it.show)}<span class="small">${it.show.episodes.length ? `${plural(it.show.episodes.length, 'episode')}, ` : ''}<strong>${L.STATUSES[it.mine.status]}</strong>${it.mine.rewatch ? ', to rewatch' : ''}</span>`)}</li>`;
  const status = f.list ? 'This looks like a list' : f.busy ? 'Searching…' : f.err ? `<span class="bad">${esc(f.err)}</span>` : f.results?.length || saved.length ? '' : 'TVmaze has nothing by that name';
  morph($('#matches'), !on ? '' : `<div class="panel"><p class="small soft" role="status">${status}</p>
    <ul class="rows">${f.list ? `<li><button type="button" class="open" data-a="addList"><span class="info"><span class="name">Add these ${f.list.rows.length} shows</span><span class="small soft">${esc(f.list.rows.map(r => r.title).join(', '))}</span></span></button></li>` : ''}
    ${saved.map(savedRow).join('')}
    ${found.map(({ s, i, have }) => have ? savedRow(have) : `<li><button type="button" class="open" data-a="choose" data-v="${i}">${poster({ show: s })}<span class="info">${title(s)}<span class="small soft">${esc([s.network, s.genres.slice(0, 2).join(', ')].filter(Boolean).join(', '))}</span></span><span class="plus">${icon('plus')}</span></button></li>`).join('')}
    ${f.busy || f.list ? '' : `<li><button type="button" class="open" data-a="choose" data-v="-1"><span class="info"><span class="name">Add “${esc(f.name)}” by name only</span><span class="small soft">For shows that aren’t listed. You can fill in the details yourself.</span></span></button></li>`}</ul></div>`);
}
const canStar = st => st === 'watching' || st === 'watched'; // not for something you haven't seen or have set aside
function confirmSheet(show, note) {
  openSheet({ kind: 'confirm', show, note: note || '', from: [], status: '', bulbs: 0, rating: 0, view() {
    const s = this.show, st = this.status;
    return ['Add this show?', `<div class="hero">${poster({ show: s })}<div class="info" style="align-content:start">${title(s)}${this.count ? `<strong class="at">${this.count}</strong>` : ''}${[s.network, s.genres.join(', ')].filter(Boolean).map(x => `<span class="small">${esc(x)}</span>`).join('')}${s.summary ? `<span class="small soft note" style="-webkit-line-clamp:4">${esc(s.summary)}</span>` : ''}</div></div>
      <div class="f"><span class="lab">Add to</span><div class="picks two2">${['todo', 'watching', 'paused', 'watched'].map(k => `<button type="button" class="btn ${st === k ? 'main' : ''}" data-a="addTo" data-v="${k}" aria-pressed="${st === k}">${L.STATUSES[k]}</button>`).join('')}</div></div>
      <div>${st ? `<div class="f"><span class="lab">How good a match (optional)</span>${bulbPick(this.bulbs, 'addBulbs')}</div>` : ''}${canStar(st) ? `<div class="f"><span class="lab">My rating (optional)</span>${starPick(this.rating, 'addStars')}</div>` : ''}</div>
      <div class="f"><label for="who-all">Recommended by (optional)</label>${peoplePick('all', 'Recommended by')}</div>
      <div class="f" style="margin:0"><label for="aNote">Personal note (optional)</label><textarea id="aNote" rows="2" data-i="note">${esc(this.note)}</textarea></div>`, btn('close', 'Cancel', 'left') + btn('confirmAdd', st ? `Add to ${L.STATUSES[st]}` : 'Choose a list', 'main', st ? '' : 'disabled')];
  } });
  if (!show.tvmazeId) return;
  const s = sheet; s.count = 'Counting seasons…'; renderSheet();
  TV.loadShow(show.tvmazeId, true).then(x => { s.full = x; s.count = seasonsText(L.derive(x, L.newMine({}), today)); }, () => { s.count = ''; }).then(() => { if (sheet === s) renderSheet(); });
}
function reviewList(list) {
  const s = { kind: 'review', status: 'todo', from: [], tags: [], bulbs: 0, skipped: list.skipped, rows: list.rows.map(x => ({ ...x, state: 'wait', on: true, results: null, pick: -1 })), view() { return pasteView(this); } };
  box.blur(); openSheet(s);
  (async () => { for (const x of s.rows) { if (sheet !== s) return; await lookupRow(s, x); } })();
}
/* match a hand-added show to TVmaze */
function linkSheet(linkId) {
  openSheet({ linkId, q: items.get(linkId).show.name, results: null, err: '', view() {
    const res = this.err ? `<p class="bad">${esc(this.err)}</p>` : this.busy ? '<p class="soft">Searching…</p>' : !this.results ? '' : !this.results.length ? '<p>TVmaze has nothing by that name.</p>' :
      `<ul class="rows">${this.results.map((s, i) => { const have = findTm(s.tvmazeId); return `<li>${poster({ show: s })}<span class="info">${title(s)}<span class="small soft">${esc(s.network)}</span></span>${have ? `<span class="small">Already in ${L.STATUSES[have.mine.status]}</span>` : btn('useMatch', 'Use this', '', `data-v="${i}" aria-label="Use ${esc(s.name)} ${s.year || ''}"`)}</li>`; }).join('')}</ul>`;
    return ['Find on TVmaze', `<div class="f"><label for="find">Show name</label><input type="search" id="find" data-i="find" value="${esc(this.q)}" ${NOFILL}></div><div>${res}</div>`, btn('close', 'Cancel')];
  } });
  doSearch(sheet);
}
const segStatus = cur => `<div class="seg">${['todo', 'watching', 'paused', 'watched'].map(k => `<button type="button" class="chip ${cur === k ? 'inc' : ''}" data-a="addTo" data-v="${k}" aria-pressed="${cur === k}">${L.STATUSES[k]}</button>`).join('')}</div>`;
let findTimer;
async function doSearch(s) {
  const text = s.q.trim(), mine = s.token = {};
  if (!text) { s.results = null; s.busy = false; s.err = ''; renderSheet(); return; }
  s.busy = true; s.err = ''; renderSheet();
  try { const r = await TV.searchShows(text); if (s.token !== mine) return; s.results = r; }
  catch { if (s.token !== mine) return; s.results = null; s.err = navigator.onLine ? 'TVmaze didn’t answer. Try again, or add the show by hand.' : 'You’re offline. You can still add the show by hand.'; }
  s.busy = false;
  if (sheet === s) renderSheet();
}
function pasteView(s) {
  const opts = `
    <div class="f"><span class="lab">Tags for all of them</span><div class="chips">${tags.map(t => `<button type="button" class="chip ${s.tags.includes(t.id) ? 'inc' : ''}" data-a="pTag" data-v="${t.id}" aria-pressed="${s.tags.includes(t.id)}">${esc(t.name)}</button>`).join('')}</div><form class="hstack" data-f="pNewTag"><input type="text" id="pNewTag" name="name" maxlength="40" placeholder="New tag" aria-label="New tag" autocomplete="off" data-reset="1"><button class="btn">Add tag</button></form></div>`;
  const n = s.rows.filter(r => r.on).length, upd = s.rows.filter(r => r.have && ((!r.by && rowFrom(s, r).length) || r.note.trim())).length, left = s.rows.filter(r => r.state === 'wait').length;
  return [`Add ${plural(s.rows.length, 'show')}?`, `<p class="soft" style="margin-bottom:12px">${left ? `Looking up ${s.rows.length - left + 1} of ${s.rows.length}…` : 'Change any that matched the wrong show.'}${s.skipped ? ` Skipped ${plural(s.skipped, 'line')} that didn’t look like a title.` : ''}</p>
    <div class="f"><span class="lab">Add to</span>${segStatus(s.status)}</div>
    <div class="f"><span class="lab">How good a match, for all of them</span>${bulbPick(s.bulbs, 'addBulbs')}</div>
    <div class="f"><label for="who-all">Who recommended these?</label>${peoplePick('all', 'Who recommended these', 'Leave empty if nobody did')}<span class="small soft">Fills in every show below. Change any that came from someone else.</span></div>
    <ul class="rows" style="margin-bottom:20px">${s.rows.map((r, i) => { const m = r.results?.[r.pick]; return `<li class="wrap"><input type="checkbox" data-c="pOn" data-v="${i}" ${r.on ? 'checked' : ''} ${r.have ? 'disabled' : ''} aria-label="Add ${esc(r.title)}">${poster({ show: m || { name: r.title } })}<span class="info">
      <span class="hstack"><input type="text" id="pt${i}" data-c="pTitle" data-v="${i}" value="${esc(r.title)}" aria-label="Title to look up"></span>
      ${r.state === 'wait' ? '<span class="small soft">Looking up…</span>' : r.state === 'fail' ? '<span class="small bad">Couldn’t reach TVmaze. It’ll be added by name only.</span>' : r.results.length ? `<select id="ps${i}" data-c="pPick" data-v="${i}" aria-label="Match for ${esc(r.title)}">${r.results.map((x, j) => `<option value="${j}" ${j === r.pick ? 'selected' : ''}>${esc(x.name)}${x.year ? ` (${x.year})` : ''}${x.network ? `, ${esc(x.network)}` : ''}</option>`).join('')}<option value="-1" ${r.pick < 0 ? 'selected' : ''}>None of these, add by name only</option></select>` : '<span class="small">Not on TVmaze. It’ll be added by name only.</span>'}
      ${r.have ? `<span class="small">Already in ${L.STATUSES[r.have]}${r.by ? `, recommended by ${esc(r.by)}. Only the note will be added.` : '. Who recommended it and the note will be added.'}</span>` : ''}${r.by ? '' : `<label class="small" for="who-${i}">Recommended by</label>${peoplePick(i, `Who recommended ${r.title}`)}${bulbPick(r.bulbs ?? s.bulbs, 'rowPickBulbs', `data-r="${i}"`)}`}${r.have || !canStar(s.status) ? '' : starPick(r.rating || 0, 'rowPickStars', `data-r="${i}"`)}<label class="small" for="pn${i}">Personal note</label><textarea id="pn${i}" rows="3" class="small" data-i="rowNote" data-v="${i}">${esc(r.note)}</textarea></span></li>`; }).join('')}</ul>${opts}`,
    btn('close', 'Cancel', 'left') + btn('pAdd', left ? 'Looking up…' : n || !upd ? `Add ${n} to ${L.STATUSES[s.status]}` : `Update ${plural(upd, 'show')}`, 'main', left || !(n || upd) ? 'disabled' : '')];
}
const rowFrom = (s, r) => r.from ?? s.from; // a show follows the whole list until you edit it
async function lookupRow(s, r) {
  r.state = 'wait'; r.have = null; const mine = r.token = {};
  if (sheet === s) renderSheet();
  try {
    const found = (await lookFor(r)).slice(0, 8);
    if (r.token !== mine) return;
    const two = !found.length && r.title.split(/\s+and\s+/i); // "Slow Horses and The Bear" at the end of a sentence
    if (two?.length === 2 && s.rows) {
      const extra = { ...r, title: two[1], on: true }; r.title = two[0];
      s.rows.splice(s.rows.indexOf(r) + 1, 0, extra);
      return lookupRow(s, r); // the extra row is reached next
    }
    r.results = found; r.pick = found.length ? 0 : -1; r.state = 'ok';
  } catch { if (r.token !== mine) return; r.results = []; r.pick = -1; r.state = 'fail'; }
  markHave(r);
  if (sheet === s) renderSheet();
}
function markHave(r) { const m = r.results?.[r.pick], h = m ? findTm(m.tvmazeId) : [...items.values()].find(i => i.show.name.toLowerCase() === r.title.toLowerCase() && r.state !== 'wait'); r.have = h?.mine.status || null; r.by = h?.mine.from?.[0] || ''; r.on = !h; }

/* details of a show that isn't on TVmaze */
function editSheet(id) {
  const it = items.get(id), s = it.show;
  openSheet({ kind: 'edit', id, poster: it.mine.poster || null, view() {
    return ['Edit show', `<form id="ef" data-f="edit">
      <div class="f"><label for="en">Name</label><input type="text" id="en" name="name" required maxlength="200" value="${esc(s.name)}"></div>
      <div class="two"><div class="f"><label for="ey">Year it started</label><input type="number" id="ey" name="year" min="1920" max="2100" value="${s.year || ''}"></div>
      <div class="f"><label for="er">Episode length, minutes</label><input type="number" id="er" name="runtime" min="1" max="600" value="${s.runtime || ''}"></div>
      <div class="f"><label for="et">Type of show</label><input type="text" id="et" name="type" list="types" value="${esc(s.type)}"><datalist id="types">${['Scripted', 'Animation', 'Documentary', 'Reality', 'Panel Show', 'Talk Show', 'Game Show'].map(x => `<option value="${x}">`).join('')}</datalist></div>
      <div class="f"><label for="ew">Original channel</label><input type="text" id="ew" name="network" value="${esc(s.network)}"></div></div>
      <div class="f"><label for="eg">Genres, separated by commas</label><input type="text" id="eg" name="genres" value="${esc(s.genres.join(', '))}"></div>
      <label class="set-row"><input type="checkbox" id="ea" name="running" ${s.status !== 'Ended' ? 'checked' : ''}>More seasons are expected</label>
      <div class="f" style="margin-top:14px"><span class="lab">Poster</span><div class="hstack">${this.poster ? `<img class="poster" src="${esc(this.poster)}" alt="">` : ''}${btn('posterPick', this.poster ? 'Change picture' : 'Choose a picture')}${this.poster ? btn('posterClear', 'Remove picture') : ''}</div></div></form>`,
      btn('close', 'Cancel') + `<button class="btn main" form="ef">Save</button>`];
  } });
}
async function shrink(file) {
  const bmp = await createImageBitmap(file), k = Math.min(1, 420 / bmp.width), c = document.createElement('canvas');
  c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.82);
}

/* filters and sorting */
function filterSheet() {
  const tab = set.tab, t = set.tabs[tab];
  openSheet({ sub: new Set(['from', 'platform'].filter(k => t.f.groups[k]?.inc.length || t.f.groups[k]?.exc.length)), view() {
    const pool = [...items.values()].filter(i => inTab(i, tab));
    const groups = tabFilters(tab).map(k => {
      const def = L.filterDef(k), g = t.f.groups[k];
      const present = new Set([...pool.flatMap(def.values), ...(g ? [...g.inc, ...g.exc] : []), ...(k === 'tags' ? tags.map(x => x.id) : [])]);
      const known = k === 'platform' ? [...[...present].filter(v => v !== 'none' && v !== 'unknown').sort((a, b) => a.localeCompare(b)), 'none', 'unknown'] : k === 'tags' ? [...tags.map(x => x.id), 'none'] : def.order || (def.names ? Object.keys(def.names) : [...present].filter(v => v !== 'none').sort().concat('none'));
      const vals = [...known.filter(v => def.always || present.has(v)), ...[...present].filter(v => !known.includes(v) && (g?.inc.includes(v) || g?.exc.includes(v)))];
      if (k === 'platform') for (const off of set.offPlatforms) if (vals.includes(off)) vals.splice(vals.indexOf(off), 1);
      if (!vals.length) return '';
      if (k === 'score') {
        const num = g?.inc.find(v => v !== 'none'), mode = g?.mode in L.SCORE_MODES ? g.mode : 'up', none = !!g?.inc.includes('none');
        return `<div class="f"><span class="lab">${def.label}</span><div class="seg">${[1, 2, 3, 4, 5].map(v => `<button type="button" class="chip num ${num === String(v) ? 'inc' : ''}" data-a="score" data-v="${v}" aria-pressed="${num === String(v)}" aria-label="Rated ${v}">${v}</button>`).join('')}</div>
          <div class="seg">${Object.entries(L.SCORE_MODES).map(([m, l]) => `<button type="button" class="chip ${num && mode === m ? 'inc' : ''}" data-a="scoreMode" data-v="${m}" ${num ? '' : 'disabled'} aria-pressed="${!!num && mode === m}">${l[0].toUpperCase() + l.slice(1)}</button>`).join('')}<button type="button" class="chip ${none ? 'inc' : ''}" data-a="score" data-v="none" aria-pressed="${none}">${num ? 'Plus not rated' : 'Not rated'}</button></div></div>`;
      }
      const chips = `<div class="chips">${vals.map(v => chip(k, v, g)).join('')}</div>`, mode = def.many && g?.inc.length > 1 ? `<button type="button" class="link small" data-a="mode" data-k="${k}">${g.mode === 'all' ? 'Has all of these' : 'Has any of these'}</button>` : '';
      if (k === 'from' || k === 'platform') { // a sub-menu, closed until you want it
        const on = this.sub.has(k), n = (g?.inc.length || 0) + (g?.exc.length || 0);
        return `<div class="f sub"><button type="button" class="subh" data-a="sub" data-v="${k}" aria-expanded="${on}"><span>${def.label}</span><span class="soft small">${n ? `${n} chosen` : vals.filter(v => v !== 'none' && v !== 'unknown').length}</span>${icon(on ? 'down' : 'right')}</button>${on ? `<div class="subb">${mode}${chips}</div>` : ''}</div>`;
      }
      return `<div class="f"><div class="hstack" style="justify-content:space-between"><span class="lab" style="font-weight:650">${def.label}</span>${mode}</div>${chips}</div>`;
    }).join('');
    const views = set.views.filter(v => v.tab === tab);
    return [`Filter ${nameOf(tab)}`, `<p class="soft small" style="margin-bottom:14px">Tap once to show only those. Tap again to hide them. A third tap clears it.</p>
      ${canGroup(tab) ? `<div class="f"><span class="lab">Group by</span><div class="seg">${[['', 'No grouping'], ...Object.entries(L.GROUPS)].map(([k, v]) => `<button type="button" class="chip ${groupOf(tab) === k ? 'inc' : ''}" data-a="group" data-v="${k}" aria-pressed="${groupOf(tab) === k}">${v}</button>`).join('')}</div></div>` : ''}
      <div class="f"><span class="lab">When you use more than one filter</span><div class="seg"><button type="button" class="chip ${t.f.match === 'all' ? 'inc' : ''}" data-a="match" data-v="all" aria-pressed="${t.f.match === 'all'}">Match all of them</button><button type="button" class="chip ${t.f.match === 'any' ? 'inc' : ''}" data-a="match" data-v="any" aria-pressed="${t.f.match === 'any'}">Match any of them</button></div></div>
      <div class="f"><span class="lab">Show in lists</span><label class="set-row"><input type="checkbox" data-c="showBulbs" ${look().showBulbs ? 'checked' : ''}>Lightbulbs</label><label class="set-row"><input type="checkbox" data-c="showStars" ${look().showStars ? 'checked' : ''}>Stars</label><label class="set-row"><input type="checkbox" data-c="showHidden" ${t.showHidden ? 'checked' : ''}>Hidden shows (${pool.filter(i => isHidden(i, tab)).length})</label></div>
      ${groups}<p><button type="button" class="link" data-a="custom">Choose which filters appear here</button></p>
      <div class="f" style="margin-top:20px"><span class="lab">Save these filters, grouping and sorting</span><form class="hstack" data-f="saveView"><input type="text" id="vn" name="name" required maxlength="40" placeholder="Name, like Best comedies" aria-label="Name for saved view" data-reset="1"><button class="btn">Save</button></form>
      ${views.map(v => `<div class="set-row"><span style="flex:1">${esc(v.name)}</span><button type="button" class="link small" data-a="delView" data-id="${v.id}" aria-label="Delete ${esc(v.name)}">Delete</button></div>`).join('')}</div>`,
      btn('clearF', 'Clear all', 'left') + btn('close', `Show ${plural(visible().length, 'show')}`, 'main')];
  } });
}
function sortSheet() {
  const t = set.tabs[set.tab];
  openSheet({ view() {
    const avail = L.SORTS.filter(s => set.sorts.includes(s.key)), rules = t.sort.filter(r => set.sorts.includes(r.key));
    return ['Sort', `${rules.map((r, i) => { const d = L.sortDef(r.key); return `<div class="rule"><div class="f" style="margin:0"><label for="so${i}">${i ? 'Then by' : 'Sort by'}</label><select id="so${i}" data-c="sortKey" data-v="${r.key}">${avail.filter(s => s.key === r.key || !rules.some(x => x.key === s.key)).map(s => `<option value="${s.key}" ${s.key === r.key ? 'selected' : ''}>${s.label}</option>`).join('')}</select>
      <button type="button" class="btn" data-a="sortDir" data-v="${r.key}">${d[r.dir]}</button></div><div class="mv" style="flex-direction:column">${i ? `<button type="button" class="icon" data-a="sortUp" data-v="${r.key}" aria-label="Move ${d.label} up">${icon('up')}</button>` : ''}<button type="button" class="icon" data-a="sortDel" data-v="${r.key}" aria-label="Remove ${d.label}">${icon('x')}</button></div></div>`; }).join('') || '<p class="soft">Sorted by title.</p>'}
      ${rules.length < avail.length ? btn('sortAdd', `${icon('plus')}${rules.length ? 'Then sort by something else' : 'Add a sort'}`) : ''}
      <p style="margin-top:18px"><button type="button" class="link" data-a="custom">Choose which sorts appear here</button></p>`, DONE];
  } });
}

/* settings */
const platforms = () => [...new Set([...items.values()].flatMap(L.servicesOf))].sort((a, b) => a.localeCompare(b));
function settingsSheet(jump) {
  openSheet({ kind: 'settings', view() {
    const all = [...items.values()], eps = all.reduce((n, i) => n + i.d.seenCount, 0), mins = all.reduce((n, i) => n + i.d.seenCount * (i.show.runtime || 0), 0);
    const rated = all.filter(i => i.mine.rating), avg = rated.length ? (rated.reduce((n, i) => n + i.mine.rating, 0) / rated.length).toFixed(1) : null;
    const ago = set.lastBackup ? L.daysBetween(L.isoDate(new Date(set.lastBackup)), today) : null;
    return ['Settings', `<div class="box">
      <h3>Backup</h3><p class="soft">${ago == null ? 'No backup made yet.' : `Last backup ${ago ? plural(ago, 'day') + ' ago' : 'today'}.`} Everything is stored only on this device, so keep a copy somewhere else.</p>
      <div class="chips" style="margin-top:10px">${btn('backup', 'Back up', 'main')}${btn('restore', 'Restore')}${this.undo ? btn('undoRestore', 'Undo last restore') : ''}</div>
      <h3>Air dates</h3><p class="soft">${set.lastCheck ? `Last checked ${when(L.isoDate(new Date(set.lastCheck)))}.` : 'Not checked yet.'} Dates are checked when you open the app.</p><div style="margin-top:10px">${btn('check', 'Update every show')}</div>
      <h3>Where it’s streaming</h3>${tmdbKey ? `<p class="soft">${streaming ? `${esc(streaming)}…` : `Known for ${all.filter(i => i.show.stream?.id).length} of ${plural(all.length, 'show')}. Rechecked about once a week.`}</p><div class="chips" style="margin-top:10px">${btn('streamCheck', 'Check now', '', streaming ? 'disabled' : '')}${btn('keyRemove', 'Remove my key', 'warn')}</div>` : `<p class="soft">To see what’s streaming in Ireland, get a free key from <a href="https://www.themoviedb.org/settings/api" target="_blank" rel="noopener" style="color:inherit">TMDB’s API settings</a> and paste it here. It stays on this device and isn’t included in backups.</p>
        <form data-f="tmdbKey" style="margin-top:10px"><div class="f" style="margin-bottom:10px"><label for="tk">TMDB key or access token</label><input type="password" id="tk" name="key" value="${esc(this.typed || '')}" autocomplete="off" spellcheck="false" required></div><button class="btn">${this.testing ? 'Checking…' : 'Save key'}</button></form>`}
      <h3>Your own tabs</h3><p class="soft">Each keeps its own filters, sorting, grouping and layout.</p>
      ${set.custom.map(c => `<div class="set-row"><input type="text" id="ct${c.id}" data-c="tabName" data-v="${c.id}" value="${esc(c.name)}" maxlength="24" aria-label="Tab name"><span class="small soft" style="white-space:nowrap">from ${TABS[c.base]}</span><button type="button" class="link small" data-a="tabDel" data-v="${c.id}" aria-label="Delete tab ${esc(c.name)}">Delete</button></div>`).join('')}
      <form data-f="newTab" style="margin-top:8px"><div class="two"><div class="f" style="margin-bottom:10px"><label for="ntName">New tab name</label><input type="text" id="ntName" name="name" maxlength="24" required autocomplete="off"></div><div class="f" style="margin-bottom:10px"><label for="ntBase">Starts from</label><select id="ntBase" name="base">${Object.entries(TABS).map(([k, v]) => `<option value="${k}" ${k === 'all' ? 'selected' : ''}>${v}</option>`).join('')}</select></div></div><button class="btn">Add tab</button></form>
      <h3 id="custom">Filters to show</h3>${L.FILTERS.map(f => `<label class="set-row"><input type="checkbox" data-c="useFilter" data-v="${f.key}" ${set.filters.includes(f.key) ? 'checked' : ''}>${f.label}</label>${f.key === 'platform' ? `<div class="subset">${set.filters.includes('platform') ? platforms().map(n => `<label class="set-row"><input type="checkbox" data-c="usePlatform" data-v="${esc(n)}" ${set.offPlatforms.includes(n) ? '' : 'checked'}>${esc(n)}</label>`).join('') : ''}</div>` : ''}`).join('')}
      <h3>Sorts to show</h3>${L.SORTS.map(f => `<label class="set-row"><input type="checkbox" data-c="useSort" data-v="${f.key}" ${set.sorts.includes(f.key) ? 'checked' : ''}>${f.label}</label>`).join('')}
      <h3>Tags</h3>${tags.map(t => `<div class="set-row"><button type="button" class="icon" data-a="tagColour" data-v="${t.id}" aria-label="Change colour of ${esc(t.name)}"><i class="dot" style="width:20px;height:20px;background:${colour(t.colour)}"></i></button><input type="text" id="tn${t.id}" data-c="tagName" data-v="${t.id}" value="${esc(t.name)}" maxlength="40" aria-label="Tag name"><span class="small soft">${all.filter(i => i.mine.tags.includes(t.id)).length}</span><button type="button" class="link small" data-a="tagDel" data-v="${t.id}" aria-label="Delete tag ${esc(t.name)}">Delete</button></div>`).join('')}
      <form class="hstack" data-f="setNewTag" style="margin-top:8px"><input type="text" id="setNewTag" name="name" maxlength="40" placeholder="New tag" aria-label="New tag" autocomplete="off" data-reset="1"><button class="btn">Add tag</button></form>
      ${people().length ? `<h3>People who recommend shows</h3>${people().map((n, i) => `<div class="set-row"><button type="button" class="icon face1" data-a="iconFor" data-k="p${i}" data-v="${esc(n)}" aria-label="Change icon for ${esc(n)}">${esc(iconOf(n))}</button><input type="text" id="pp${i}" data-c="person" data-v="${esc(n)}" value="${esc(n)}" maxlength="60" aria-label="Name"><span class="small soft">${all.filter(x => x.mine.from?.includes(n)).length}</span><button type="button" class="link small" data-a="personDel" data-v="${esc(n)}" aria-label="Remove ${esc(n)}">Remove</button></div>${this.iconAt === `p${i}` ? iconGrid(n) : ''}`).join('')}` : ''}
      <h3>So far</h3><p>${plural(all.filter(i => i.mine.status === 'watched').length, 'show')} finished, ${plural(eps, 'episode')} watched${mins ? `, about ${plural(Math.round(mins / 60), 'hour')}` : ''}${avg ? `. Your average rating is ${avg}` : ''}.</p>
      ${installEvt ? `<h3>Install</h3>${btn('install', 'Install TV watchlist on this device')}` : ''}
      <h3>Credits</h3><p>Show data and posters come from <a href="https://www.tvmaze.com" target="_blank" rel="noopener" style="color:inherit">TVmaze</a>, licensed under <a href="https://creativecommons.org/licenses/by-sa/4.0/" target="_blank" rel="noopener" style="color:inherit">CC BY-SA 4.0</a>. Dates are the original broadcast dates, unless you adjust them to your time zone in Live.</p><p style="margin-top:8px">Streaming data comes from <a href="https://www.justwatch.com/ie" target="_blank" rel="noopener" style="color:inherit">JustWatch</a>, through TMDB. This product uses the TMDB API but is not endorsed or certified by TMDB.</p><p class="small soft" style="margin-top:10px">Version ${VERSION}</p></div>`, DONE];
  } });
  DB.getKV('beforeRestore').then(b => { if (b && sheet?.kind === 'settings') { sheet.undo = true; renderSheet(); } });
  if (jump) $('#custom')?.scrollIntoView();
}

/* ---------- export, backup, restore ---------- */
function download(name, text, type) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name;
  document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}
function exportSheet() {
  const tab = set.tab;
  openSheet({ kind: 'export', inc: { rating: true, tags: true, from: true, notes: false }, view() {
    const n = visible(tab).length;
    return [`Export ${nameOf(tab)}`, `<p>${plural(n, 'show')}, exactly as filtered and sorted now.</p><div style="margin:14px 0">${[['rating', 'My stars and lightbulbs'], ['tags', 'My tags'], ['from', 'Who recommended it'], ['notes', 'My notes']].map(([k, l]) => `<label class="set-row"><input type="checkbox" data-c="expInc" data-v="${k}" ${this.inc[k] ? 'checked' : ''}>${l}</label>`).join('')}</div>
      <div class="chips">${btn('expCopy', 'Copy as text', 'main')}${btn('expText', 'Text file')}${btn('expCsv', 'Spreadsheet (CSV)')}${kind(tab) === 'live' ? btn('expIcs', 'Calendar file') : ''}</div>
      ${kind(tab) === 'live' ? '<p class="small soft" style="margin-top:14px">The calendar file includes every dated episode for these shows. Open it in your calendar app to get reminders.</p>' : '<p class="small soft" style="margin-top:14px">The text version can be pasted back into the app, on this or another device.</p>'}`, DONE];
  } });
}
const tagNames = m => m.tags.map(id => tags.find(t => t.id === id)?.name).filter(Boolean);
function exportText(inc) {
  const extras = it => [inc.rating && it.mine.rating && `${it.mine.rating}/5 stars`, inc.rating && it.mine.bulbs && L.BULBS[it.mine.bulbs], inc.tags && tagNames(it.mine).join(', '), inc.from && it.mine.from?.length && `from ${it.mine.from.join(', ')}`, inc.notes && it.mine.notes.replace(/\s*\n\s*/g, ' ')].filter(Boolean);
  const name = it => it.show.name + (it.show.year ? ` (${it.show.year})` : '');
  const line = (it, more = []) => { const x = [...more, ...extras(it)]; return name(it) + (x.length ? ` – ${x.join('; ')}` : ''); };
  if (kind(set.tab) === 'live') return [...(freshFirst(visible()).length ? [`New:\n${freshFirst(visible()).map(it => line(it, [L.epRange(it.d.fresh)])).join('\n')}`] : []), ...Object.entries(upcomingRows(visible())).filter(([, r]) => r.length).map(([h, rows]) => `${h}:\n${rows.map(r => line(r.it, [r.date ? `${fmt(r.date)}, ${whatsOn(r)}` : `Season ${r.season}`])).join('\n')}`)].join('\n\n');
  return visible().map(it => line(it)).join('\n');
}
function exportCSV(inc) {
  const up = kind(set.tab) === 'live';
  const base = ['Title', 'Year', 'List', 'Genres', 'Type', 'Streaming in Ireland', 'Lightbulbs', 'Episodes watched', 'Episodes out', 'Last watched', 'Newest episode', 'Next air date'];
  const extra = [inc.rating && 'My rating', inc.tags && 'Tags', inc.from && 'Recommended by', inc.notes && 'Notes'].filter(Boolean);
  const row = ({ show: s, mine: m, d }) => [s.name, s.year, L.STATUSES[m.status], s.genres.join('; '), s.type, L.servicesOf({ show: s, mine: m }).join('; '), m.bulbs || '', d.seenCount, d.out.length, d.lastWatched ? L.isoDate(new Date(d.lastWatched)) : '', d.newest, d.nextAir,
    ...(inc.rating ? [m.rating || ''] : []), ...(inc.tags ? [tagNames(m).join('; ')] : []), ...(inc.from ? [(m.from || []).join('; ')] : []), ...(inc.notes ? [m.notes] : [])];
  const rows = up ? visible().flatMap(it => [...it.d.fresh.map(e => [e.date, `${L.epCode(e)} ${e.name}`.trim(), ...row(it)]), ...[it.d.today, ...it.d.upcoming.dated].filter(Boolean).map(x => [x.date, whatsOn(x), ...row(it)]), ...it.d.upcoming.undated.map(n => ['', `Season ${n}`, ...row(it)])]).sort((a, b) => (a[0] || '9').localeCompare(b[0] || '9')) : visible().map(row);
  return L.toCSV([[...(up ? ['Date', 'What'] : []), ...base, ...extra], ...rows]);
}
const snapshot = () => ({ app: 'tv-watchlist', version: 1, made: new Date().toISOString(), shows: [...items.values()].map(({ id, show, mine }) => ({ id, show, mine })), tags, people: faces, settings: set });
const str = (v, n = 5000) => typeof v === 'string' ? v.slice(0, n) : '';
const num = v => Number.isFinite(v) ? v : null;
const okPoster = p => typeof p === 'string' && /^(https:\/\/static\.tvmaze\.com\/|data:image\/(jpeg|png|webp|gif);base64,)/.test(p) ? p : null;
const okDate = v => L.isDate(v) ? v : null;
const cleanFaces = a => (Array.isArray(a) ? a : []).filter(f => typeof f?.name === 'string' && f.name.trim()).map(f => ({ name: str(f.name, 60), icon: str(f.icon, 24) }));
function readBackup(raw) { // rebuild every field, so a damaged or edited file can't break the app
  const b = JSON.parse(raw);
  if (!['tv-watchlist', 'telly'].includes(b?.app) || !Array.isArray(b.shows)) throw new Error('not a backup');
  const tg = (Array.isArray(b.tags) ? b.tags : []).filter(t => t && /^[\w-]+$/.test(t.id)).map(t => ({ id: t.id, name: str(t.name, 40), colour: t.colour | 0 }));
  const shows = b.shows.filter(x => x?.show?.name && x.mine).map(({ id, show: s, mine: m }) => ({
    id: str(String(id), 60), show: blankShow({
      tvmazeId: num(s.tvmazeId), name: str(s.name, 300), year: num(s.year), endYear: num(s.endYear), poster: okPoster(s.poster), network: str(s.network, 200), ...(typeof s.imdb === 'string' ? { imdb: str(s.imdb, 20), tvdb: num(s.tvdb) } : {}), ...(s.stream && Array.isArray(s.stream.list) ? { stream: { at: num(s.stream.at) || 0, id: num(s.stream.id), list: s.stream.list.map(x => str(x, 80)).filter(Boolean), link: /^https:\/\/www\.themoviedb\.org\//.test(s.stream.link) ? str(s.stream.link, 300) : '' } } : {}), status: str(s.status, 40), type: str(s.type, 60),
      genres: (Array.isArray(s.genres) ? s.genres : []).map(g => str(g, 60)).filter(Boolean), language: str(s.language, 60), runtime: num(s.runtime), score: num(s.score), summary: str(s.summary, 20000),
      url: /^https:\/\/(www\.)?tvmaze\.com\//.test(s.url) ? s.url : null, updated: num(s.updated) || 0, fetchedAt: num(s.fetchedAt) || 0, ...(s.timed ? { timed: true } : {}),
      episodes: (Array.isArray(s.episodes) ? s.episodes : []).filter(e => e && /^[\w.-]+$/.test(String(e.id))).map(e => ({ id: e.id, s: num(e.s) || 1, e: num(e.e), name: str(e.name, 400), date: okDate(e.date), ...(okDate(e.air) && typeof e.at === 'string' && !isNaN(Date.parse(e.at)) ? { air: e.air, at: e.at } : {}), ...(e.out ? { out: true } : {}) })),
      seasons: (Array.isArray(s.seasons) ? s.seasons : []).filter(x => num(x?.n) != null).map(x => ({ n: x.n, premiere: okDate(x.premiere), count: num(x.count) }))
    }), mine: L.newMine({
      status: L.STATUSES[m.status] ? m.status : 'watching', rating: Math.min(5, Math.max(0, num(m.rating) || 0)), tags: (Array.isArray(m.tags) ? m.tags : []).filter(t => tg.some(x => x.id === t)), from: L.parsePeople((Array.isArray(m.from) ? m.from : []).map(n => str(n, 60)).join(',')), notes: str(m.notes, 20000),
      bulbs: L.bulbsFrom(m),
      ...(m.pinned ? { pinned: true } : {}), ...(Array.isArray(m.others) && m.others.length ? { others: m.others.map(n => str(n, 60)).filter(Boolean) } : {}), ...(m.rewatch ? { rewatch: true } : {}), ...(okDate(m.liveFrom) ? { liveFrom: m.liveFrom } : {}), ...(m.keep ? { keep: true } : {}), ...(Array.isArray(m.hidden) && m.hidden.length ? { hidden: m.hidden.filter(x => typeof x === 'string' && /^\w+$/.test(x)) } : {}), recs: (Array.isArray(m.recs) ? m.recs : []).filter(r => typeof r?.who === 'string').map(r => ({ who: str(r.who, 60), bulbs: L.bulbsFrom({ bulbs: r.bulbs }), at: num(r.at) || Date.now() })), service: str(m.service, 100), watched: Object.fromEntries(Object.entries(m.watched || {}).filter(([, t]) => num(t) != null)),
      lastSet: okDate(m.lastSet), ownDate: okDate(m.ownDate), addedAt: num(m.addedAt) || Date.now(), ...(okPoster(m.poster) ? { poster: m.poster } : {}), ...(num(m.markAll) != null ? { markAll: m.markAll } : {})
    })
  }));
  for (const x of shows) { L.syncRecs(x.mine, x.mine.addedAt); liveHidden(x.mine); }
  const ppl = cleanFaces(b.people);
  return { shows, tags: tg, people: ppl, settings: b.settings, made: str(b.made, 40) };
}
const liveTab = k => k === 'new' || k === 'upcoming' ? 'live' : k; // they were two tabs before version 8
const liveHidden = m => { if (Array.isArray(m.hidden)) m.hidden = [...new Set(m.hidden.map(liveTab))]; };
function mergeSettings(s) { // keep only settings this version understands
  const d = defaults(); if (!s || typeof s !== 'object') return d;
  // 'from' arrived in version 2, so switch it on for settings saved before that
  // and lightbulbs replaced priority in version 3
  if (!(s.v >= 8)) s = { ...s, tab: liveTab(s.tab), tabs: { ...s.tabs, live: s.tabs?.upcoming }, custom: Array.isArray(s.custom) ? s.custom.map(c => ({ ...c, base: liveTab(c?.base) })) : [], views: Array.isArray(s.views) ? s.views.map(v => ({ ...v, tab: liveTab(v?.tab) })) : [] };
  const key = k => k === 'priority' ? 'bulbs' : k === 'service' ? 'platform' : k; // platform took over from "where I watch it" in version 6
  const keys = (list, defs, dflt) => Array.isArray(list) ? defs.map(f => f.key).filter(k => list.map(key).includes(k) || (k === 'from' && !(s.v >= 2)) || (k === 'seen' && !(s.v >= 4)) || (k === 'score' && !(s.v >= 5)) || (k === 'platform' && !(s.v >= 6)) || (k === 'genre' && defs === L.SORTS && !(s.v >= 6))) : dflt;
  const strs = a => Array.isArray(a) ? a.filter(v => typeof v === 'string') : [];
  const grp = g => g === 'network' ? 'platform' : Object.hasOwn(L.GROUPS, g ?? '') ? g : '';
  const score = g => s.v >= 7 && g?.mode in L.SCORE_MODES ? { inc: strs(g.inc).filter(v => /^([1-5]|none)$/.test(v)), exc: [], mode: g.mode } : L.oldScore(strs(g?.inc));
  const filt = f => ({ match: f?.match === 'any' ? 'any' : 'all', groups: Object.fromEntries(Object.entries(f?.groups || {}).filter(([k]) => L.filterDef(key(k))).map(([k, g]) => [key(k), k === 'score' ? score(g) : { inc: strs(g?.inc).map(v => k === 'priority' ? L.bulbValue(v) : v), exc: strs(g?.exc).map(v => k === 'priority' ? L.bulbValue(v) : v), mode: g?.mode === 'all' ? 'all' : 'any' }])) });
  const sort = (r, dflt) => Array.isArray(r) ? r.filter(x => L.sortDef(key(x?.key))).map(x => ({ key: key(x.key), dir: x.dir === 'asc' ? 'asc' : 'desc' })) : dflt;
  const mine = (Array.isArray(s.custom) ? s.custom : []).filter(c => /^c[a-z\d]+$/.test(c?.id) && Object.hasOwn(TABS, c.base) && str(c.name, 24).trim()).map(c => ({ id: c.id, name: str(c.name, 24).trim(), base: c.base }));
  const isTab = k => Object.hasOwn(TABS, k ?? '') || mine.some(c => c.id === k);
  const looks = x => ({ layout: x?.layout === 'grid' ? 'grid' : 'rows', showBulbs: x?.showBulbs !== false, showStars: x?.showStars !== false, upcomingTodo: !!x?.upcomingTodo });
  const one = (k, base) => ({ f: filt(s.tabs?.[k]?.f), sort: sort(s.tabs?.[k]?.sort, d.tabs[base].sort), group: grp(s.tabs?.[k]?.group), showHidden: !!s.tabs?.[k]?.showHidden, ...(base === 'watching' && ['paused', 'dropped'].includes(s.tabs?.[k]?.part) ? { part: s.tabs[k].part } : {}) });
  return { v: 9, offPlatforms: strs(s.offPlatforms), custom: mine, tab: isTab(s.tab) ? s.tab : d.tab, layout: s.layout === 'grid' ? 'grid' : 'rows', upcomingTodo: s.v >= 9 ? !!s.upcomingTodo : true, // on by default since version 9
    myZone: !!s.myZone,     tone: [1, 2, 3, 4, 5].includes(s.tone) ? s.tone : 0, showBulbs: s.showBulbs !== false, showStars: s.showStars !== false, lastCheck: num(s.lastCheck) || 0, lastBackup: num(s.lastBackup) || 0,
    filters: keys(s.filters, L.FILTERS, d.filters), sorts: keys(s.sorts, L.SORTS, d.sorts).filter(k => s.v >= 6 || k !== 'from'),
    tabs: Object.fromEntries([...Object.keys(TABS).map(k => [k, one(k, k)]), ...mine.map(c => [c.id, { ...one(c.id, c.base), ...looks(s.tabs?.[c.id]) }])]),
    views: (Array.isArray(s.views) ? s.views : []).filter(v => isTab(v?.tab) && /^[\w-]+$/.test(v.id)).map(v => ({ id: v.id, tab: v.tab, name: str(v.name, 40), f: filt(v.f), sort: sort(v.sort, []), group: grp(v.group) })),
    open: Object.fromEntries(Object.entries(s.open && typeof s.open === 'object' ? s.open : {}).map(([k, v]) => [k, strs(v)])) };
}
function restoreSheet(b) {
  const added = b.shows.filter(x => !(x.show.tvmazeId ? findTm(x.show.tvmazeId) : items.has(x.id)));
  openSheet({ kind: 'restore', b, added, view: () => ['Restore backup', `<p>This backup has <strong>${plural(b.shows.length, 'show')}</strong> and ${plural(b.tags.length, 'tag')}${L.isDate(b.made.slice(0, 10)) ? `, made ${fmt(b.made.slice(0, 10), { year: 'numeric' })}` : ''}. You have ${plural(items.size, 'show')} here now.</p>
    <div class="f" style="margin-top:20px"><span class="lab">Replace everything</span><p class="soft">This device ends up exactly as the backup was. You can undo it from Settings.</p>${btn('doReplace', 'Replace everything', 'warn')}</div>
    <div class="f"><span class="lab">Only add what’s missing</span><p class="soft">Adds ${plural(added.length, 'show')}. Shows you already have stay as they are.</p>${btn('doMerge', 'Add missing shows', '', added.length ? '' : 'disabled')}</div>`, btn('close', 'Cancel')] });
}
async function loadAll(b) { // write first, then swap what's on screen
  const s = mergeSettings(b.settings);
  await DB.replaceAll(b.shows, { tags: b.tags, people: b.people, settings: s, beforeRestore: snapshot() });
  tags = b.tags; faces = b.people; set = s; items = new Map(b.shows.map(x => { rederive(x); settle(x); return [x.id, x]; }));
  giveIcons();
}

/* ---------- tags ---------- */
function makeTag(name) {
  name = name.trim(); if (!name) return null;
  const have = tags.find(t => t.name.toLowerCase() === name.toLowerCase()); if (have) return have;
  const t = { id: uid(), name, colour: tags.length % 6 }; tags.push(t); saveTags(); return t;
}

/* Everyone who has recommended something, plus anyone added but not used yet. faces = [{ name, icon }] */
const people = () => { const m = new Map(); for (const n of [...faces.map(f => f.name), ...[...items.values()].flatMap(i => i.mine.from || [])]) m.has(n.toLowerCase()) || m.set(n.toLowerCase(), n); return [...m.values()].sort((a, b) => a.localeCompare(b)); };
const names = text => L.parsePeople(text, people());
const iconOf = n => faces.find(f => f.name.toLowerCase() === n.toLowerCase())?.icon || '\u{1F642}';
const saveFaces = () => DB.setKV('people', faces).catch(failed);
const STARTERS = [...'😀😎🤓🥳😇🤠🤩😊🥸😜🤗🧐😋😺🤖👽😄😌🤪😏🥰😁🙃👻'];
const spareIcon = () => STARTERS.find(e => !faces.some(f => f.icon === e)) || STARTERS[faces.length % STARTERS.length];
function giveIcons() { // anyone without one gets a different face, to keep or change
  let n = 0;
  for (const name of people()) { const f = faces.find(x => x.name.toLowerCase() === name.toLowerCase()); if (!f) { faces.push({ name, icon: spareIcon() }); n++; } else if (!f.icon) { f.icon = spareIcon(); n++; } }
  if (n) saveFaces();
}
function setIcon(name, icon) { const f = faces.find(x => x.name.toLowerCase() === name.toLowerCase()); if (f) f.icon = icon || f.icon; else faces.push({ name, icon: icon || spareIcon() }); saveFaces(); }
const FACES = [...'😀😃😄😁😆😅😂🤣😊😇🙂🙃😉😌😍🥰😘😋😛😜🤪🤨🧐🤓😎🥸🤩🥳😏😒😔🙁😣😖😫🥺😢😭😤😠🤬🤯😳🥵🥶😱😨🤗🤔🤭🤫🤥😶😐😬🙄😯😴🤤😵🤐🥴🤧😷🤠😈👹👺🤡👻💀👽🤖🎃'];
const FOLK = ['👶', '🧒', '👦', '👧', '🧑', '👱', '👱‍♀️', '👱‍♂️', '👨', '🧔', '👨‍🦰', '👨‍🦱', '👨‍🦳', '👨‍🦲', '👩', '👩‍🦰', '👩‍🦱', '👩‍🦳', '👩‍🦲', '🧓', '👴', '👵', '🙋‍♀️', '🙋‍♂️', '🤷‍♀️', '🤷‍♂️', '💁‍♀️', '💁‍♂️', '👩‍⚕️', '👨‍⚕️', '👩‍🎓', '👨‍🎓', '👩‍🏫', '👨‍🏫', '👩‍🍳', '👨‍🍳', '👩‍🌾', '👨‍🌾', '👩‍🔧', '👨‍🔧', '👩‍💻', '👨‍💻', '👩‍🎤', '👨‍🎤', '👩‍🎨', '👨‍🎨', '👩‍🚀', '👨‍🚀', '👮‍♀️', '👮‍♂️', '🕵️‍♀️', '🕵️‍♂️', '👸', '🤴', '🧕', '👳‍♂️', '🧙‍♀️', '🧙‍♂️', '🧚‍♀️', '🧛‍♀️', '🧛‍♂️', '🧜‍♀️', '🧝‍♀️', '🧝‍♂️', '🦸‍♀️', '🦸‍♂️', '🦹‍♀️', '🥷', '🎅', '🤶', '👼', '💃', '🕺'];
const TONES = ['', '\u{1F3FB}', '\u{1F3FC}', '\u{1F3FD}', '\u{1F3FE}', '\u{1F3FF}'];
const toned = (e, t) => t ? e.replace(/^(\p{Extended_Pictographic})\uFE0F?/u, `$1${t}`) : e; // the skin tone follows the first character
const iconGrid = name => `<div class="faces"><div class="hstack"><span class="lab" style="flex:1">Icon for ${esc(name)}</span><button type="button" class="link small" data-a="iconDone">Done</button></div>
  <div class="tones" role="group" aria-label="Skin tone">${TONES.map((t, i) => `<button type="button" data-a="tone" data-v="${i}" aria-pressed="${(set.tone || 0) === i}" aria-label="${['Default', 'Light', 'Medium-light', 'Medium', 'Medium-dark', 'Dark'][i]} skin tone">${toned('👋', t)}</button>`).join('')}</div>
  <div class="emo">${[...FOLK.map(e => toned(e, TONES[set.tone || 0])), ...FACES].map(e => `<button type="button" data-a="icon" data-k="${esc(name)}" data-v="${e}" aria-pressed="${iconOf(name) === e}">${e}</button>`).join('')}</div></div>`;

/* Choose who recommended something. key says which list it edits: "show", "all", or a row number in a pasted list. */
function getFrom(key) { return key === 'show' ? cur().mine.from || [] : key === 'all' ? sheet.from : rowFrom(sheet, sheet.rows[key]); }
function setFrom(key, list) {
  list = list.slice(0, 1);
  if (key === 'show') act(cur(), m => { m.from = list; }); else { if (key === 'all') sheet.from = list; else sheet.rows[key].from = list; renderSheet(); } }
function peoplePick(key, label, hint = 'Type a name') {
  const list = getFrom(key), text = sheet.pend?.[key] || '', open = sheet.who === String(key), t = text.trim().toLowerCase();
  const all = open ? people().filter(n => !list.includes(n) && n.toLowerCase().includes(t)) : [], exact = people().some(n => n.toLowerCase() === t);
  return `<div class="pp">${list.length ? `<div class="chips">${list.map(n => `<span class="chip person"><button type="button" data-a="iconFor" data-k="${key}" data-v="${esc(n)}" aria-label="Change icon for ${esc(n)}">${withIcon(n)}</button><button type="button" class="off" data-a="whoOff" data-k="${key}" data-v="${esc(n)}" aria-label="Remove ${esc(n)}">×</button></span>`).join('')}</div>` : ''}
    ${list.length ? '' : `<input type="text" id="who-${key}" data-i="who" data-k="${key}" value="${esc(text)}" placeholder="${hint}" aria-label="${esc(label)}" maxlength="60" ${NOFILL}>`}
    <div>${list.length ? '' : all.length || (open && t && !exact) ? `<div class="chips found">${all.slice(0, 12).map(n => `<button type="button" class="chip" data-a="whoOn" data-k="${key}" data-v="${esc(n)}">${withIcon(n)}</button>`).join('')}${t && !exact ? `<button type="button" class="chip" data-a="whoNew" data-k="${key}">Add “${esc(text.trim())}” as a new person</button>` : ''}</div>` : ''}</div>
    <div>${sheet.iconAt === String(key) ? iconGrid(sheet.iconName) : ''}</div></div>`;
}
function addWho(key, text, pickIcon) {
  const before = people(), [name] = names(text); if (sheet.pend) sheet.pend[key] = '';
  if (!name) return;
  if (!before.includes(name)) { setIcon(name, ''); if (pickIcon) { sheet.iconAt = String(key); sheet.iconName = name; } }
  const el = document.getElementById('who-' + key); if (el) el.value = '';
  setFrom(key, [name]);
}
// A name typed but not tapped still counts when you save or close.
function flushWho() { const p = sheet?.pend; if (!p) return; for (const k of Object.keys(p)) if (p[k].trim()) { const t = p[k]; p[k] = ''; if (k !== 'show' || cur()) addWho(k, t); } }
function renamePerson(old, next) { // next = null removes them; a name already in use merges the two
  const swap = list => [...new Set(list.flatMap(n => n === old ? (next ? [next] : []) : [n]))];
  for (const i of items.values()) if (i.mine.from?.includes(old)) {
    i.mine.from = swap(i.mine.from); save(i);
  }
  for (const x of [...Object.values(set.tabs), ...set.views]) { const g = x.f.groups.from; if (g) { g.inc = swap(g.inc); g.exc = swap(g.exc); } }
  const f = faces.find(x => x.name === old), other = next && faces.find(x => x !== f && x.name.toLowerCase() === next.toLowerCase());
  if (f) { if (next && !other) f.name = next; else { if (other && !other.icon) other.icon = f.icon; faces = faces.filter(x => x !== f); } saveFaces(); }
  redraw();
}

/* ---------- toast ---------- */
let toastTimer, toastUndo;
function toast(msg, undo) {
  const t = $('#toast'); toastUndo = undo;
  t.innerHTML = `<span style="padding:8px 10px 8px 0">${esc(msg)}</span>${undo ? '<button type="button" data-a="undo">Undo</button>' : ''}`;
  t.classList.add('on'); clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('on'), undo ? 6000 : 3500);
}

/* ---------- actions ---------- */
const refocus = (a, e) => $(`#list [data-a=${a}][data-id="${CSS.escape(e.id)}"]${e.v ? `[data-v="${e.v}"]` : ''}`)?.focus({ preventScroll: true });
const cur = () => items.get(sheet.id);
const epsOf = (it, id) => it.show.episodes.filter(e => String(e.id) === id);
const tabSet = () => set.tabs[set.tab];
const redraw = () => { saveSet(); renderTools(); renderList(); renderSheet(); };
const A = {
  part(e) { tabSet().part = e.v; rating = null; redraw(); scrollTo(0, 0); },
  tab(e) { set.tab = e.v; rating = null; saveSet(); render(); scrollTo(0, 0); },
  add() { box.focus(); scrollTo(0, 0); }, addClear() { resetAdd(); box.focus(); }, addList: () => reviewList(find.list),
  choose(e) { const s = e.v === '-1' ? blankShow({ name: find.name, year: find.year }) : find.results[e.v]; box.blur(); confirmSheet(s, find.note); },
  confirmAdd() {
    flushWho();
    const { show, note, from, status, bulbs, rating, full } = sheet, it = addShow(show, { status, bulbs, rating: canStar(status) ? rating : 0, from, notes: note.trim() });
    resetAdd(); closeSheet(); full && !it.show.fetchedAt ? applyShow(it, full).then(() => { render(); checkStreams(); }) : fetchNew([it]);
    toast(`${show.name} added to ${L.STATUSES[status]}`, () => { items.delete(it.id); DB.delShow(it.id).catch(failed); render(); });
  },
  addBulbs(e) { sheet.bulbs = toggle(sheet.bulbs, e.v); renderSheet(); }, addStars(e) { sheet.rating = toggle(sheet.rating, e.v); renderSheet(); },
  rowPickBulbs(e) { const r = sheet.rows[e.r]; r.bulbs = toggle(r.bulbs ?? sheet.bulbs, e.v); renderSheet(); },
  rowPickStars(e) { const r = sheet.rows[e.r]; r.rating = toggle(r.rating || 0, e.v); renderSheet();
  },

  settings: () => settingsSheet(), custom: () => settingsSheet(true), filters: filterSheet, sorts: sortSheet, export: exportSheet, close: closeSheet,
  show: e => showSheet(e.id),
  layout() { look().layout = look().layout === 'rows' ? 'grid' : 'rows'; saveSet(); renderList(); },
  undo() { const u = toastUndo; $('#toast').classList.remove('on'); toastUndo = null; u?.(); },
  tick(e) { const it = items.get(e.id); tick(it, epsOf(it, e.e), true); },
  toWatching: e => setStatus(items.get(e.id), 'watching'),
  mClear() { const it = cur(); closeSheet(); act(it, m => { m.liveFrom = today; }, `${it.show.name} cleared from New`); },
  tickAll(e) { const it = items.get(e.id); tick(it, e.k === 'fresh' ? it.d.fresh : it.d.unwatched, true); expanded.delete(e.id); },
  expand(e) { expanded.has(e.id) ? expanded.delete(e.id) : expanded.add(e.id); renderList(); },
  toStars(e) { if (e.id) { rating = e.id; renderList(); $(`#list [data-a=rowStars][data-id="${CSS.escape(e.id)}"]`)?.focus({ preventScroll: true }); } else { sheet.starring = true; renderSheet(); } },
  rowStars(e) { rating = null; const it = items.get(e.id), n = toggle(it.mine.rating, e.v); act(it, m => { m.rating = n; }, `${it.show.name}: ${n ? `${n} stars` : 'no stars'}`); refocus('rowStars', e); },
  pin(e) { act(items.get(e.id), m => { m.pinned = !m.pinned; }); $(`#list [data-a=pin][data-id="${CSS.escape(e.id)}"][data-v="${CSS.escape(e.v)}"]`)?.focus({ preventScroll: true }); },
  pick() { const l = visible(), w = l.map(i => 1 + (i.mine.bulbs || 0)); let r = Math.random() * w.reduce((a, b) => a + b, 0); showSheet(l[Math.max(0, w.findIndex(x => (r -= x) < 0))].id); },
  chip(e) {
    const f = tabSet().f, g = f.groups[e.k] ??= { inc: [], exc: [], mode: 'any' };
    if (g.inc.includes(e.v)) { g.inc = g.inc.filter(v => v !== e.v); g.exc.push(e.v); } else if (g.exc.includes(e.v)) g.exc = g.exc.filter(v => v !== e.v); else g.inc.push(e.v);
    redraw();
  },
  unfilter(e) { const g = tabSet().f.groups[e.k]; g.inc = g.inc.filter(v => v !== e.v); g.exc = g.exc.filter(v => v !== e.v); redraw(); },
  mode(e) { const g = tabSet().f.groups[e.k]; g.mode = g.mode === 'all' ? 'any' : 'all'; redraw(); },
  group(e) { tabSet().group = e.v; redraw(); },
  fold(e) { const k = `${set.tab}:${groupOf(set.tab)}`, o = openGroups(set.tab); set.open[k] = o.includes(e.v) ? o.filter(v => v !== e.v) : [...o, e.v]; saveSet(); renderList(); $(`#list [data-a=fold][data-v="${CSS.escape(e.v)}"]`)?.focus({ preventScroll: true }); },
  foldAll(e) { set.open[`${set.tab}:${groupOf(set.tab)}`] = e.v ? L.groupItems(visible(), groupOf(set.tab)).map(g => g[0]) : []; saveSet(); renderList(); $('#list [data-a=foldAll]')?.focus({ preventScroll: true }); },
  score(e) { // tap the number again to clear it
    const f = tabSet().f, g = f.groups.score ??= { inc: [], exc: [], mode: 'up' }, on = g.inc.includes(e.v), none = e.v === 'none';
    g.inc = g.inc.filter(v => none ? v !== 'none' : v === 'none'); if (!on) g.inc.push(e.v); if (!(g.mode in L.SCORE_MODES)) g.mode = 'up'; redraw();
  },
  scoreMode(e) { tabSet().f.groups.score.mode = e.v; redraw(); },
  sub(e) { sheet.sub.has(e.v) ? sheet.sub.delete(e.v) : sheet.sub.add(e.v); renderSheet(); },
  match(e) { tabSet().f.match = e.v; redraw(); },
  clear() { tabSet().f = L.newFilter(); redraw(); }, clearF() { tabSet().f = L.newFilter(); redraw(); },
  useView(e) { const v = set.views.find(x => x.id === e.id); tabSet().f = structuredClone(v.f); tabSet().sort = structuredClone(v.sort); tabSet().group = v.group || ''; redraw(); toast(`Showing ${v.name}`); },
  delView(e) { set.views = set.views.filter(v => v.id !== e.id); redraw(); },
  sortDir(e) { const r = tabSet().sort.find(x => x.key === e.v); r.dir = r.dir === 'asc' ? 'desc' : 'asc'; redraw(); },
  sortUp(e) { const s = tabSet().sort, i = s.findIndex(x => x.key === e.v); if (i > 0) [s[i - 1], s[i]] = [s[i], s[i - 1]]; redraw(); },
  sortDel(e) { tabSet().sort = tabSet().sort.filter(x => x.key !== e.v); redraw(); },
  sortAdd() { const s = tabSet().sort, d = L.SORTS.find(x => set.sorts.includes(x.key) && !s.some(r => r.key === x.key)); s.push({ key: d.key, dir: d.first || 'desc' }); redraw(); },
  // show sheet
  status: e => setStatus(cur(), e.v),
  rate: e => act(cur(), m => { m.rating = toggle(m.rating, e.v); }),
  noStars() { sheet.starring = false; renderSheet(); }, holdHint: () => toast('Press and hold to change the bulbs'), bulbsDone() { sheet.editB = null; renderSheet(); },
  setBulbs: e => act(cur(), m => { m.bulbs = toggle(m.bulbs, e.v); }),
  tag: e => act(cur(), m => { m.tags = m.tags.includes(e.v) ? m.tags.filter(t => t !== e.v) : [...m.tags, e.v]; }),
  season(e) { const n = Number(e.v); sheet.open.has(n) ? sheet.open.delete(n) : sheet.open.add(n); renderSheet(); },
  upTo(e) { const it = cur(), i = it.show.episodes.findIndex(x => String(x.id) === e.e), upto = new Set(it.show.episodes.slice(0, i + 1)); tick(it, it.d.unwatched.filter(x => upto.has(x)), true); },
  delSeason(e) { const it = cur(), n = Number(e.v), before = structuredClone(it.show); it.show.episodes = it.show.episodes.filter(x => x.s !== n); it.show.seasons = it.show.seasons.filter(x => x.n !== n); save(it); render(); renderSheet(); toast(`Season ${n} removed`, () => { it.show = before; save(it); render(); renderSheet(); }); },
  mOpen() { const id = sheet.id; showSheet(id); },
  mHide() {
    const it = cur(), tab = set.tab, off = isHidden(it); closeSheet();
    act(it, m => { m.hidden = (m.hidden || []).filter(x => x !== tab); if (!off) m.hidden.push(tab); }, `${it.show.name} ${off ? 'is back in' : 'hidden from'} ${nameOf(tab)}`);
  },
  toggleHidden() { tabSet().showHidden = !tabSet().showHidden; redraw(); },
  mRewatch() { const it = cur(); closeSheet(); setRewatch(it, !it.mine.rewatch); },
  mRewatched() { const it = cur(); closeSheet(); act(it, m => { delete m.rewatch; m.lastSet = today; }, `${it.show.name} rewatched`); },
  mMove(e) { const it = cur(); closeSheet(); setStatus(it, e.v); },
  remove() { const it = cur(); items.delete(it.id); DB.delShow(it.id).catch(failed); closeSheet(); toast(`${it.show.name} removed`, () => { save(it); render(); }); },
  async refresh() { const it = cur(); toast('Updating…'); try { await refresh(it, true); toast('Up to date'); } catch { toast('TVmaze didn’t answer. Try again shortly.'); } },
  edit: () => editSheet(sheet.id), link: () => linkSheet(sheet.id),
  // adding
  addTo(e) { sheet.status = e.v; renderSheet(); },
  useMatch(e) {
    const it = items.get(sheet.linkId), show = sheet.results[e.v]; toast('Loading episodes…');
    TV.loadShow(show.tvmazeId, true).then(async f => { await applyShow(it, f); showSheet(it.id); toast(`Matched to ${f.name}`); }).catch(() => toast('TVmaze didn’t answer. Try again shortly.'));
  },
  pTag(e) { sheet.tags = sheet.tags.includes(e.v) ? sheet.tags.filter(t => t !== e.v) : [...sheet.tags, e.v]; renderSheet(); },
  pAdd() {
    flushWho();
    const s = sheet, base = Date.now(), rows = s.rows.filter(r => r.on);
    let noted = 0;
    for (const r of s.rows) { // already have it: add to its note and who recommended it, never overwrite
      if (!r.have) continue;
      const m = r.results?.[r.pick], it = m ? findTm(m.tvmazeId) : [...items.values()].find(i => i.show.name.toLowerCase() === r.title.toLowerCase());
      if (!it) continue;
      const m2 = it.mine, who = m2.from?.length ? [] : rowFrom(s, r), note = r.note.trim(), more = note && !m2.notes.includes(note);
      if (!who.length && !more) continue;
      if (who.length) { m2.from = [...who]; if (!m2.bulbs) m2.bulbs = r.bulbs ?? s.bulbs; }
      if (more) m2.notes = [m2.notes.trim(), note].filter(Boolean).join('\n\n');
      save(it); noted++;
    }
    // First in your list counts as newest, so "Date added" keeps the pasted order.
    const added = rows.map((r, i) => addShow(r.results?.[r.pick] || blankShow({ name: r.title, year: r.year }), { status: s.status, bulbs: r.bulbs ?? s.bulbs, rating: canStar(s.status) ? r.rating || 0 : 0, tags: [...s.tags], notes: r.note.trim(), from: rowFrom(s, r), addedAt: base + rows.length - i }));
    resetAdd(); closeSheet(); fetchNew(added);
    toast([added.length && `${plural(added.length, 'show')} added`, noted && `${plural(noted, 'show')} you already had updated`].filter(Boolean).join(', ') || 'Nothing to add');
  },
  whoOn(e) { addWho(e.k, e.v); }, whoNew(e) { addWho(e.k, sheet.pend?.[e.k] || '', true); },
  whoOff(e) { if (sheet.iconName === e.v) sheet.iconAt = null; setFrom(e.k, getFrom(e.k).filter(n => n !== e.v)); },
  iconFor(e) { const same = sheet.iconAt === e.k && sheet.iconName === e.v; sheet.iconAt = same ? null : e.k; sheet.iconName = e.v; renderSheet(); },
  icon(e) { setIcon(e.k, e.v); sheet.iconAt = null; renderSheet(); render(); }, iconDone() { sheet.iconAt = null; renderSheet(); },
  tone(e) { set.tone = Number(e.v); saveSet(); renderSheet(); },
  streamCheck() { checkStreams(true); renderSheet(); },
  keyRemove() { const was = tmdbKey; tmdbKey = ''; DB.setKV('tmdbKey', '').catch(failed); renderSheet(); toast('Key removed from this device', () => { tmdbKey = was; DB.setKV('tmdbKey', was).catch(failed); renderSheet(); }); },
  tabDel(e) {
    const c = custom(e.v), old = { custom: [...set.custom], t: set.tabs[c.id], views: set.views, tab: set.tab };
    if (set.tab === c.id) set.tab = 'all';
    set.custom = set.custom.filter(x => x !== c); delete set.tabs[c.id]; set.views = set.views.filter(v => v.tab !== c.id); saveSet(); render(); renderSheet();
    toast(`${c.name} tab deleted. Your shows are untouched`, () => { set.custom = old.custom; set.tabs[c.id] = old.t; set.views = old.views; set.tab = old.tab; saveSet(); render(); renderSheet(); });
  },
  personDel(e) { const had = [...items.values()].filter(i => i.mine.from?.includes(e.v)).map(i => [i, [...i.mine.from], structuredClone(i.mine.recs || [])]); const was = structuredClone(faces); renamePerson(e.v, null); toast(`${e.v} removed`, () => { for (const [i, f, recs] of had) { i.mine.from = f; i.mine.recs = recs; save(i); } faces = was; saveFaces(); redraw(); }); },
  posterPick() { pickFile('image/*', async f => { const s = sheet; try { s.poster = await shrink(f); renderKeepForm(); } catch { toast('That picture couldn’t be read. Try a JPG or PNG.'); } }); },
  posterClear() { sheet.poster = null; renderKeepForm(); },
  // settings
  check: () => { closeSheet(); checkAll(true); },
  tagColour(e) { const t = tags.find(x => x.id === e.v); t.colour = (t.colour + 1) % 6; saveTags(); renderSheet(); },
  tagDel(e) {
    const t = tags.find(x => x.id === e.v), had = [...items.values()].filter(i => i.mine.tags.includes(e.v)), oldTabs = structuredClone(set.tabs), oldViews = structuredClone(set.views), at = tags.indexOf(t);
    tags = tags.filter(x => x !== t); saveTags(); for (const i of had) { i.mine.tags = i.mine.tags.filter(x => x !== t.id); save(i); }
    for (const x of [...Object.values(set.tabs), ...set.views]) { const g = x.f.groups.tags; if (g) { g.inc = g.inc.filter(v => v !== t.id); g.exc = g.exc.filter(v => v !== t.id); } }
    redraw(); toast(`${t.name} deleted`, () => { tags.splice(at, 0, t); saveTags(); for (const i of had) { i.mine.tags.push(t.id); save(i); } set.tabs = oldTabs; set.views = oldViews; redraw(); });
  },
  backup() { set.lastBackup = Date.now(); saveSet(); download(`tv-watchlist-backup-${today}.json`, JSON.stringify(snapshot()), 'application/json'); renderSheet(); },
  restore() { pickFile('.json,application/json', async f => { try { restoreSheet(readBackup(await f.text())); } catch (e) { console.warn(e); toast('That file isn’t a TV watchlist backup.'); } }); },
  async doReplace() { try { await loadAll(sheet.b); closeSheet(); toast('Backup restored'); checkAll(); } catch (e) { failed(e); } },
  async doMerge() {
    const { b, added } = sheet, map = new Map(b.tags.map(t => [t.id, makeTag(t.name)?.id]));
    for (const x of added) { x.mine.tags = x.mine.tags.map(t => map.get(t)).filter(Boolean); if (items.has(x.id)) x.id += uid(); await save(x); }
    for (const f of b.people) if (!faces.some(x => x.name.toLowerCase() === f.name.toLowerCase())) faces.push(f);
    saveFaces(); giveIcons(); closeSheet(); toast(`${plural(added.length, 'show')} added`); checkAll();
  },
  async undoRestore() { try { const b = await DB.getKV('beforeRestore'); await loadAll(readBackup(JSON.stringify(b))); closeSheet(); toast('Restore undone'); } catch (e) { failed(e); } },
  async install() { installEvt?.prompt(); installEvt = null; renderSheet(); },
  // export
  async expCopy() { try { await navigator.clipboard.writeText(exportText(sheet.inc)); toast('Copied'); } catch { toast('Copying is blocked here. Use the text file instead.'); } },
  expText: () => download(`tv-watchlist-${nameOf(set.tab).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-')}-${today}.txt`, exportText(sheet.inc), 'text/plain'),
  expCsv: () => download(`tv-watchlist-${nameOf(set.tab).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-')}-${today}.csv`, exportCSV(sheet.inc), 'text/csv'),
  expIcs() { const ev = visible().flatMap(it => it.d.upcoming.dated.map(x => ({ uid: `${it.id}-${x.own ? 'own' : x.eps[0]?.id ?? 's' + x.season}`, date: x.date, title: `${it.show.name}: ${x.own ? 'new season' : whatsOn(x)}` }))); if (ev.length) download(`tv-watchlist-upcoming-${today}.ics`, L.toICS(ev), 'text/calendar'); else toast('None of these have dates yet.'); }
};
const C = { // changes to fields
  ep(e, el) { const it = items.get(e.id); tick(it, epsOf(it, e.e), el.checked); },
  season(e, el) { const it = cur(), n = Number(e.v); tick(it, it.d.out.filter(x => x.s === n && (x.id in it.mine.watched) !== el.checked), el.checked); },
  rewatch(e, el) { setRewatch(cur(), el.checked); },
  notes(e, el) { const it = cur(); if (it && it.mine.notes !== el.value) { it.mine.notes = el.value; save(it); } },
  person(e, el) { const [n] = L.parsePeople(el.value, people().filter(x => x !== e.v)); if (!n) { el.value = e.v; toast('A person needs a name. Use Remove to take them off.'); } else if (n !== e.v) renamePerson(e.v, n); },
  service(e, el) { const it = cur(); if (it) { it.mine.service = el.value.trim(); save(it); renderSheet(); } },
  ownDate(e, el) { const it = cur(); if (it) { it.mine.ownDate = L.isDate(el.value) ? el.value : null; save(it); renderSheet(); } },
  lastSet(e, el) { // ticks later than the date you give keep their tick but lose their date
    const it = cur(); if (!it) return; const v = L.isDate(el.value) ? el.value : null; if (v && v > today) return;
    const end = v ? L.parseISO(L.addDays(v, 1)).getTime() : 0;
    it.mine.lastSet = v; for (const k in it.mine.watched) if (it.mine.watched[k] >= end) it.mine.watched[k] = 0; save(it);
  },
  sortKey(e, el) { const r = tabSet().sort.find(x => x.key === e.v); r.key = el.value; r.dir = L.sortDef(el.value).first || 'desc'; redraw(); },
  useFilter(e, el) { set.filters = L.FILTERS.map(f => f.key).filter(k => k === e.v ? el.checked : set.filters.includes(k)); saveSet(); renderSheet(); },
  usePlatform(e, el) { // a platform you've hidden can't go on filtering out of sight
    set.offPlatforms = set.offPlatforms.filter(n => n !== e.v); if (!el.checked) set.offPlatforms.push(e.v);
    if (!el.checked) for (const x of [...Object.values(set.tabs), ...set.views]) { const g = x.f.groups.platform; if (g) { g.inc = g.inc.filter(v => v !== e.v); g.exc = g.exc.filter(v => v !== e.v); } }
    saveSet();
  },
  useSort(e, el) { set.sorts = L.SORTS.map(f => f.key).filter(k => k === e.v ? el.checked : set.sorts.includes(k)); saveSet(); },
  showBulbs(e, el) { look().showBulbs = el.checked; redraw(); }, showStars(e, el) { look().showStars = el.checked; redraw(); }, showHidden(e, el) { tabSet().showHidden = el.checked; redraw(); },
  myZone(e, el) { set.myZone = el.checked; items.forEach(rederive); redraw(); if (el.checked && [...items.values()].some(i => i.show.tvmazeId && !i.show.timed)) { const go = () => checking ? setTimeout(go, 500) : checkAll(); go(); } },
  upTodo(e, el) { look().upcomingTodo = el.checked; redraw(); },
  tabName(e, el) { const c = custom(e.v), v = el.value.trim(); if (!c) return; if (!v) { el.value = c.name; toast('A tab needs a name.'); return; } c.name = v; saveSet(); renderTop(); },
  tagName(e, el) { const t = tags.find(x => x.id === e.v), v = el.value.trim(); if (!t) return; if (!v || tags.some(x => x !== t && x.name.toLowerCase() === v.toLowerCase())) { el.value = t.name; toast(v ? 'You already have a tag with that name.' : 'A tag needs a name.'); return; } t.name = v; saveTags(); },
  expInc(e, el) { sheet.inc[e.v] = el.checked; },
  pOn(e, el) { sheet.rows[e.v].on = el.checked; renderSheet(); }, pPick(e, el) { const r = sheet.rows[e.v]; r.pick = Number(el.value); markHave(r); renderSheet(); },
  pTitle(e, el) { const r = sheet.rows[e.v], v = el.value.trim(); if (v && v !== r.title) { r.title = v; r.year = null; r.alt = ''; lookupRow(sheet, r); } }
};
const F = { // forms
  newTag(d) { const t = makeTag(d.name); if (t) act(cur(), m => { if (!m.tags.includes(t.id)) m.tags = [...m.tags, t.id]; }); },
  pNewTag(d) { const t = makeTag(d.name); if (t && !sheet.tags.includes(t.id)) sheet.tags.push(t.id); renderSheet(); },
  setNewTag(d) { makeTag(d.name); renderSheet(); },
  async tmdbKey(d) {
    const key = d.key.trim(), s = sheet; if (!key || s.testing) return;
    s.testing = true; s.typed = key; renderSheet();
    try { await ST.checkKey(key); tmdbKey = key; s.typed = ''; await DB.setKV('tmdbKey', key); const el = $('#tk'); if (el) el.value = ''; toast('Key saved. Looking up your shows'); checkStreams(); }
    catch (e) { toast(e.status === 401 ? 'TMDB didn’t accept that key. Copy it again and check nothing’s missing.' : 'Couldn’t reach TMDB. Try again in a moment.'); }
    s.testing = false; if (sheet === s) renderSheet();
  },
  newTab(d) {
    const name = d.name.trim(); if (!name || !TABS[d.base]) return;
    const id = 'c' + uid(), { layout, showBulbs, showStars, upcomingTodo } = set;
    set.custom.push({ id, name, base: d.base }); set.tabs[id] = { f: L.newFilter(), sort: defaults().tabs[d.base].sort, group: '', layout, showBulbs, showStars, upcomingTodo };
    set.tab = id; saveSet(); closeSheet(); render(); $('#nav [aria-current]')?.scrollIntoView({ inline: 'center', block: 'nearest' }); scrollTo(0, 0);
    toast(`${name} added. Use Filter and Sort to set it up`);
  },
  saveView(d) { const name = d.name.trim(); if (!name) return; set.views = set.views.filter(v => !(v.tab === set.tab && v.name.toLowerCase() === name.toLowerCase())); set.views.push({ id: uid(), tab: set.tab, name, f: structuredClone(tabSet().f), sort: structuredClone(tabSet().sort), group: groupOf(set.tab) }); redraw(); toast(`Saved ${name}`); },
  addSeason(d) {
    const it = cur(), n = Number(d.n), count = Math.min(200, Number(d.count)), gap = Number(d.gap), s = it.show;
    if (s.seasons.some(x => x.n === n)) { toast(`Season ${n} is already there.`); return; }
    const start = L.isDate(d.date) ? d.date : null;
    for (let i = 0; i < count; i++) s.episodes.push({ id: `${it.id}-${n}-${i + 1}`, s: n, e: i + 1, name: '', date: start ? L.addDays(start, i * gap) : null, ...(start ? {} : { out: true }) });
    s.episodes.sort((a, b) => a.s - b.s || a.e - b.e); s.seasons.push({ n, premiere: start, count }); s.seasons.sort((a, b) => a.n - b.n);
    if (it.mine.status === 'watched') { rederive(it); tickAll(it, it.d.unwatched.filter(e => e.s === n), 0); }
    save(it); sheet.open.add(n); render(); renderSheet();
  },
  edit(d) {
    const s = sheet, name = d.name.trim(); if (!name) return;
    const data = { name, year: Number(d.year) || null, runtime: Number(d.runtime) || null, type: d.type.trim(), network: d.network.trim(), genres: d.genres.split(',').map(x => x.trim()).filter(Boolean), status: d.running ? 'Running' : 'Ended' };
    const it = items.get(s.id); if (!it) return;
    Object.assign(it.show, data);
    if (s.poster) it.mine.poster = s.poster; else delete it.mine.poster;
    save(it); render(); showSheet(it.id);
  }
};
function renderKeepForm() { // redraw the edit form without losing what's typed
  const v = [...document.querySelectorAll('#ef input')].map(i => [i.id, i.type === 'checkbox' ? i.checked : i.value]);
  renderSheet(); for (const [id, x] of v) { const i = document.getElementById(id); if (i) typeof x === 'boolean' ? i.checked = x : i.value = x; }
}
function pasteButton() { const b = $('#sheet [data-a=pAdd]'); if (b) b.outerHTML = pasteView(sheet)[2].match(/<button[^>]*data-a="pAdd".*$/s)[0]; }
box.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); if (box.value.trim()) { clearTimeout(findTimer); runFind(); } } }); // Enter searches, never adds
document.addEventListener('focusin', e => { const t = e.target; if (t.dataset?.i === 'who' && sheet && sheet.who !== t.dataset.k) { sheet.who = t.dataset.k; renderSheet(); } });
document.addEventListener('keydown', e => { const t = e.target; if (e.key === 'Enter' && t.dataset?.i === 'who' && !e.isComposing) { e.preventDefault(); addWho(t.dataset.k, t.value, true); } });
let onFile;
function pickFile(accept, fn) { const f = $('#file'); f.accept = accept; f.value = ''; onFile = fn; f.click(); }
$('#file').addEventListener('change', e => { const f = e.target.files[0]; if (f) onFile?.(f); });

document.addEventListener('click', e => { const b = e.target.closest('[data-a]'); if (b && !b.disabled) A[b.dataset.a](b.dataset, b); });
document.addEventListener('click', e => { if (rating && e.target.closest('li')?.querySelector('[data-id]')?.dataset.id !== rating) { rating = null; renderList(); } }); // tapping elsewhere puts the bulbs back
document.addEventListener('change', e => { const c = e.target.dataset?.c; if (c) C[c](e.target.dataset, e.target); });
document.addEventListener('submit', e => { const f = e.target.dataset.f; if (!f) return; e.preventDefault(); const d = Object.fromEntries(new FormData(e.target)); if (f !== 'edit' && f !== 'tmdbKey') e.target.querySelectorAll('input[type=text]').forEach(i => { i.value = ''; }); F[f](d); });
document.addEventListener('input', e => {
  const t = e.target;
  if (t === box) typed(box.value);
  else if (t.dataset.i === 'who') { (sheet.pend ??= {})[t.dataset.k] = t.value; sheet.who = t.dataset.k; renderSheet(); }
  else if (t.dataset.i === 'rowNote') { sheet.rows[t.dataset.v].note = t.value; pasteButton(); }
  else if (t.dataset.i === 'note') sheet.note = t.value;
  else if (t.dataset.i === 'find') { const s = sheet; s.q = t.value; clearTimeout(findTimer); findTimer = setTimeout(() => { if (sheet === s) doSearch(s); }, 350); }
});
document.addEventListener('error', e => { // a poster that won't load becomes a plain tile
  if (e.target.matches?.('img.poster')) { const s = document.createElement('span'); s.className = 'poster'; e.target.replaceWith(s); }
}, true);

/* ---------- start ---------- */
function newDay() { const t = L.isoDate(new Date()); if (t === today) return; today = t; items.forEach(rederive); render(); }
/* An installed app can sit in the background for days, so look for a newer version whenever it's opened. */
let lastLook = 0, newer = '';
async function checkVersion() {
  if (!navigator.onLine || Date.now() - lastLook < 60000) return;
  lastLook = Date.now();
  try { const r = await fetch('version.txt', { cache: 'no-store' }); if (!r.ok) return; const v = (await r.text()).trim(); if (v && v !== VERSION) { newer = v; updateIfIdle(); } } catch { /* next time */ }
}
function updateIfIdle() { // never while you're in the middle of something
  if (!newer || dlg.open || box.value) return;
  let tried = ''; try { tried = sessionStorage.getItem('tried'); sessionStorage.setItem('tried', newer); } catch { tried = newer; }
  if (tried !== newer) location.reload(); // once only, so a bad connection can't cause a loop
  else toast('A new version is ready. Close the app fully and open it again.');
  newer = '';
}
dlg.addEventListener('close', () => setTimeout(updateIfIdle, 400));
addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { newDay(); checkVersion(); checkAll(); } });
addEventListener('online', () => checkAll());
addEventListener('beforeinstallprompt', e => { e.preventDefault(); installEvt = e; });

try {
  await DB.open();
  tmdbKey = await DB.getKV('tmdbKey') || '';
  const [shows, s, t, f] = await Promise.all([DB.allShows(), DB.getKV('settings'), DB.getKV('tags'), DB.getKV('people')]);
  set = mergeSettings(s); tags = t || []; faces = cleanFaces(f);
  for (const it of shows) { it.mine.bulbs = L.bulbsFrom(it.mine); delete it.mine.priority; const several = it.mine.from?.length > 1; L.syncRecs(it.mine, it.mine.addedAt); liveHidden(it.mine); rederive(it); items.set(it.id, it); if (settle(it) || several) DB.putShow(it).catch(failed); }
  giveIcons();
  render();
  navigator.storage?.persist?.();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(e => console.warn(e));
  checkVersion();
  checkAll();
} catch (e) {
  console.error(e);
  $('#list').innerHTML = '<div class="empty"><h2>TV watchlist can’t open its storage</h2><p>Private browsing or full storage can cause this. Try a normal window, or free up some space.</p></div>';
}
