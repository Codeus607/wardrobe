// Wardrobe: closet, review queue, uploads and dress-up with your own Sim. Vanilla JS, talks to api.php.
'use strict';

const $ = (s, el = document) => el.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const app = $('#app');

// category -> group (closet filter) and doll slot
const GROUPS = [
  ['tops', 'tops', ['t-shirt', 'long-sleeve', 'tank top', 'polo', 'shirt']],
  ['mid', 'sweaters', ['sweater', 'hoodie', 'sweatshirt', 'cardigan']],
  ['outer', 'jackets', ['jacket', 'coat', 'blazer', 'gilet']],
  ['bottom', 'bottoms', ['jeans', 'trousers', 'chinos', 'shorts', 'joggers', 'skirt']],
  ['dress', 'dresses', ['dress']],
  ['shoes', 'shoes', ['sneakers', 'shoes', 'boots', 'sandals']],
  ['head', 'hats', ['cap', 'hat', 'beanie']],
  ['other', 'other', ['scarf', 'belt', 'bag', 'other', '']],
];
const groupOf = cat => (GROUPS.find(g => g[2].includes(cat)) || GROUPS[GROUPS.length - 1])[0];
const COLORS = {
  black: '#1d1f24', white: '#f4f4f4', grey: '#8e949e', navy: '#1f2a44', blue: '#3a62b0', 'light blue': '#9cc3e6',
  green: '#3d7a4a', olive: '#6b6b35', khaki: '#b7a77a', beige: '#d9c7a5', brown: '#6e4a2f', red: '#b23a3a',
  burgundy: '#6d1f2c', pink: '#e7a1b5', purple: '#6c4a8f', orange: '#e0843a', yellow: '#e6c84a', cream: '#f1e8d2',
  denim: '#4f6d8f', multicolour: 'conic-gradient(red, yellow, lime, cyan, blue, magenta, red)',
};
const QUICK_SIZES = ['S', 'M', 'L', 'XL'];

let S = null;            // state from the server
let filter = { group: 'all', q: '' };
let pollTimer = null;

// ---------- server ----------

async function api(action, body, isForm) {
  const opt = { method: body ? 'POST' : 'GET', credentials: 'same-origin' };
  if (body) opt.body = isForm ? body : JSON.stringify(body);
  const r = await fetch('api.php?a=' + action, opt);
  const data = await r.json().catch(() => ({ error: 'Server error (' + r.status + ')' }));
  if (r.status === 401 && action !== 'login') { showLogin(); throw new Error('login'); }
  if (!r.ok) throw new Error(data.error || 'Error');
  return data;
}

async function refresh() {
  S = await api('state');
  S.byId = Object.fromEntries(S.items.map(i => [i.id, i]));
  S.backOf = {};
  for (const i of S.items) if (i.parent_id) S.backOf[i.parent_id] = i;
  const review = S.items.filter(i => !i.parent_id && i.status === 'review').length;
  const badge = $('#reviewBadge');
  badge.hidden = !review;
  badge.textContent = review;
  schedulePoll();
}

function schedulePoll() {
  clearTimeout(pollTimer);
  const busy = st => st === 'queued' || st === 'processing';
  if (S.items.some(i => busy(i.status)) || S.renders.some(r => busy(r.status)) || busy(S.avatar.status))
    pollTimer = setTimeout(async () => { await refresh().catch(() => {}); if (!editing()) route(true); }, 8000);
}
// don't redraw under the user's fingers while they type
const editing = () => document.activeElement && /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName);

function toast(msg, err) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast' + (err ? ' err' : '');
  t.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => (t.hidden = true), err ? 5000 : 2500);
}

const img = (it, kind = 'cut') => it && it.img ? `api.php?img=${it.id}&k=${kind}&v=${it.img}` : '';

// ---------- login ----------

function showLogin() {
  $('#tabs').hidden = true;
  app.innerHTML = `<form class="login"><p>password</p><input type="password" id="pw" autocomplete="current-password" autofocus>
    <button class="btn go">log in</button></form>`;
  $('form', app).onsubmit = async e => {
    e.preventDefault();
    try { await api('login', { password: $('#pw').value }); start(); }
    catch (err) { toast(err.message, true); }
  };
}

// ---------- routing ----------

function route(keepScroll) {
  const [view, arg] = (location.hash.slice(1) || 'closet').split('/');
  for (const a of document.querySelectorAll('#tabs a')) a.classList.toggle('on', a.dataset.tab === view);
  ({ closet, review, add, doll, item: () => itemView(+arg) }[view] || closet)();
  if (!keepScroll) window.scrollTo(0, 0);
}
window.addEventListener('hashchange', () => route());

function statusLine() {
  const age = S.now - S.worker_seen;
  const on = S.worker_seen && age < 120;
  const queued = S.items.filter(i => i.status === 'queued' || i.status === 'processing').length;
  return `<p class="status"><span class="dot ${on ? 'on' : 'off'}"></span>home server ${on ? 'online' : S.worker_seen ? 'offline (last seen ' + ago(age) + ')' : 'not connected yet'}${queued ? ` · ${queued} photo${queued > 1 ? 's' : ''} in the queue` : ''}</p>`;
}
const ago = s => s < 3600 ? Math.round(s / 60) + ' min ago' : s < 86400 ? Math.round(s / 3600) + ' h ago' : Math.round(s / 86400) + ' d ago';

// ---------- closet ----------

function closet() {
  const all = S.items.filter(i => !i.parent_id);
  const counts = {};
  for (const i of all) counts[groupOf(i.category)] = (counts[groupOf(i.category)] || 0) + 1;
  const q = filter.q.toLowerCase();
  const shown = all.filter(i => (filter.group === 'all' || groupOf(i.category) === filter.group)
    && (!q || [i.name, i.brand, i.category, i.size, i.material, ...i.colors, ...i.occasions].join(' ').toLowerCase().includes(q)))
    .sort((a, b) => b.id - a.id);
  app.innerHTML = statusLine() + `
    <input class="search" id="q" placeholder="search: navy, arte, work, M…" value="${esc(filter.q)}">
    <div class="chips">
      <button class="chip ${filter.group === 'all' ? 'on' : ''}" data-g="all">all ${all.length}</button>
      ${GROUPS.filter(g => counts[g[0]]).map(g => `<button class="chip ${filter.group === g[0] ? 'on' : ''}" data-g="${g[0]}">${g[1]} ${counts[g[0]]}</button>`).join('')}
    </div>
    ${all.length ? `<div class="grid">${shown.map(card).join('')}</div>` : `<p class="muted center" style="margin-top:40px">Nothing here yet. <a href="#add">Add your first photos</a>.</p>`}`;
  $('#q').oninput = e => {
    filter.q = e.target.value;
    const pos = e.target.selectionStart;
    closet();
    $('#q').focus();
    $('#q').setSelectionRange(pos, pos);
  };
  for (const b of app.querySelectorAll('[data-g]')) b.onclick = () => { filter.group = b.dataset.g; closet(); };
}

function card(i) {
  const pending = i.status === 'queued' || i.status === 'processing';
  const pic = i.img && !(pending && !i.img)
    ? `<div class="pic"><img src="${img(i)}" loading="lazy" alt=""></div>`
    : `<div class="pending ${pending ? 'spin' : ''}">${pending ? (i.status === 'queued' ? 'waiting' : 'ironing') : 'failed'}</div>`;
  const flag = i.status === 'review' ? '<span class="flag">review</span>'
    : i.status === 'failed' ? '<span class="flag err">failed</span>'
    : pending && i.img ? '<span class="flag">redoing</span>' : '';
  return `<a class="card" href="#item/${i.id}">${flag}${pic}
    <div class="cap"><b>${esc(i.name || 'untitled')}</b><span>${esc([i.size, i.brand].filter(Boolean).join(' · ') || i.category || '…')}</span></div></a>`;
}

// ---------- add ----------

let uploads = [];

function add() {
  app.innerHTML = statusLine() + `
    <div class="drop">
      <p class="muted small">One piece per photo, on a plain background if you can. Wrinkles, hangers and hands are fine: the home server irons them away.</p>
      <label class="btn go">take / choose photos<input type="file" id="files" accept="image/*" multiple hidden></label>
    </div>
    <div class="opts">
      <label><input type="radio" name="mode" value="clean" checked> iron it with AI (product shot)</label>
      <label><input type="radio" name="mode" value="cutout"> just cut it out (keep the photo as it is)</label>
    </div>
    <ul class="uplist" id="uplist"></ul>
    <p class="muted small">Front and back: upload both, then on the review screen tap <b>is the back of…</b> on the back photo.</p>`;
  drawUploads();
  $('#files').onchange = e => {
    const mode = $('input[name=mode]:checked').value;
    queueUploads([...e.target.files], { mode });
    e.target.value = '';
  };
}

function drawUploads() {
  const ul = $('#uplist');
  if (!ul) return;
  ul.innerHTML = uploads.map(u => `<li class="${u.state}">${u.state === 'ok' ? '✓' : u.state === 'err' ? '✗' : '…'} ${esc(u.name)}${u.msg ? ' · ' + esc(u.msg) : ''}</li>`).join('');
}

let uploading = false;
async function queueUploads(files, opts) {
  for (const f of files) uploads.push({ file: f, name: f.name, state: 'wait', opts });
  drawUploads();
  if (uploading) return;
  uploading = true;
  for (let u; (u = uploads.find(x => x.state === 'wait'));) {
    u.state = 'busy'; u.msg = 'uploading'; drawUploads();
    try {
      const blob = await shrink(u.file);
      const fd = new FormData();
      fd.append('photo', blob, 'photo.jpg');
      fd.append('mode', u.opts.mode || 'clean');
      if (u.opts.parent) fd.append('parent', u.opts.parent);
      if (u.opts.replace) fd.append('replace', u.opts.replace);
      await api('upload', fd, true);
      u.state = 'ok'; u.msg = 'sent to the queue';
    } catch (e) {
      u.state = 'err'; u.msg = e.message;
    }
    drawUploads();
  }
  uploading = false;
  await refresh();
  if (location.hash === '#add') add();
}

// resize to max 2048 px and re-encode as JPEG (also turns iPhone HEIC into JPEG)
function shrink(file) {
  return new Promise((resolve, reject) => {
    const im = new Image();
    const url = URL.createObjectURL(file);
    im.onload = () => {
      const k = Math.min(1, 2048 / Math.max(im.naturalWidth, im.naturalHeight));
      const c = document.createElement('canvas');
      c.width = Math.round(im.naturalWidth * k);
      c.height = Math.round(im.naturalHeight * k);
      c.getContext('2d').drawImage(im, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      c.toBlob(b => b ? resolve(b) : reject(new Error('could not read the photo')), 'image/jpeg', 0.9);
    };
    im.onerror = () => { URL.revokeObjectURL(url); reject(new Error('could not read the photo')); };
    im.src = url;
  });
}

// ---------- review ----------

function review() {
  const list = S.items.filter(i => !i.parent_id && i.status === 'review').sort((a, b) => a.id - b.id);
  const working = S.items.filter(i => ['queued', 'processing', 'failed'].includes(i.status) && !i.parent_id);
  app.innerHTML = statusLine()
    + (working.length ? `<div class="grid" style="margin-bottom:16px">${working.map(card).join('')}</div>` : '')
    + (list.length ? '<div id="eds"></div>' : `<p class="muted center" style="margin-top:30px">Nothing to review.</p>`);
  const eds = $('#eds');
  for (const it of list) eds.appendChild(editor(it, { reviewing: true }));
}

function itemView(id) {
  const it = S.byId[id];
  if (!it) { location.hash = '#closet'; return; }
  const main = it.parent_id ? S.byId[it.parent_id] : it;
  app.innerHTML = `<p class="status"><a href="#closet">‹ closet</a></p>`;
  app.appendChild(editor(main, {}));
}

// one item: pictures, tags, actions
function editor(it, { reviewing }) {
  const el = document.createElement('div');
  el.className = 'editor';
  const back = S.backOf[it.id];
  let showBack = false;
  const pending = it.status === 'queued' || it.status === 'processing';
  const val = {
    name: it.name, category: it.category, size: it.size, brand: it.brand, material: it.material, pattern: it.pattern,
    notes: it.notes, colors: [...it.colors], occasions: [...it.occasions], seasons: [...it.seasons], warmth: it.warmth,
  };
  const brands = [...new Set(S.items.map(i => i.brand).filter(Boolean))].sort();

  const chips = (key, options, label = o => esc(o)) => options.map(o =>
    `<button type="button" class="chip ${val[key].includes(o) ? 'on' : ''}" data-k="${key}" data-v="${esc(o)}">${label(o)}</button>`).join('');

  function draw() {
    const cur = showBack && back ? back : it;
    el.innerHTML = `
      <div class="shots">
        <div class="shot checker">${cur.img ? `<img src="${img(cur)}" alt="">` : `<span class="muted small ${pending ? 'spin' : ''}">${pending ? 'on the home server' : 'no picture yet'}</span>`}</div>
        <div class="side">
          ${cur.img ? `<a class="thumb" href="${img(cur, 'photo')}" target="_blank"><img src="${img(cur, 'photo')}" alt=""></a><div class="label">your photo</div>` : ''}
          ${back ? `<button class="thumb cut" data-act="flip" style="border:0;padding:0"><img src="${img(showBack ? it : back)}" alt=""></button>
            <div class="label">${showBack ? 'front' : 'back'} · tap to flip</div>` : ''}
        </div>
      </div>
      ${it.status === 'failed' ? `<p class="err-line">Failed: ${esc(it.error)}</p>` : ''}
      ${cur.status === 'queued' || cur.status === 'processing' ? `<p class="muted small spin">${cur.status === 'queued' ? 'waiting for the home server' : 'being processed'}</p>` : `
      <div class="fix">
        <textarea data-hint rows="2" placeholder="Picture not right? Say what to fix (optional): keep the rip on the left knee · it's a hoodie, keep the hood · no sleeves">${esc(cur.hint)}</textarea>
        <div class="row">
          <button class="btn redo" data-act="redo">↻ regenerate${back ? (showBack ? ' back' : ' front') : ''}</button>
          <button class="btn" data-act="cutout">just cut out my photo</button>
        </div>
      </div>`}
      <div class="fields">
        <label class="field full"><span>name</span><input data-f="name" value="${esc(val.name)}" placeholder="e.g. Navy oversized tee"></label>
        <label class="field"><span>category</span><select data-f="category"><option value=""></option>
          ${GROUPS.map(g => `<optgroup label="${g[1]}">${g[2].filter(Boolean).map(c => `<option ${c === val.category ? 'selected' : ''}>${c}</option>`).join('')}</optgroup>`).join('')}
        </select></label>
        <div class="field"><span>size</span><div class="sizebox"><input data-f="size" value="${esc(val.size)}" placeholder="M, 32/34, EU 43">
          ${QUICK_SIZES.map(s => `<button type="button" class="chip ${val.size === s ? 'on' : ''}" data-size="${s}">${s}</button>`).join('')}</div></div>
        <label class="field"><span>brand</span><input data-f="brand" value="${esc(val.brand)}" list="brands-${it.id}"><datalist id="brands-${it.id}">${brands.map(b => `<option value="${esc(b)}">`).join('')}</datalist></label>
        <label class="field"><span>material</span><input data-f="material" value="${esc(val.material)}"></label>
        <div class="field full"><span>colour</span><div class="chips">${chips('colors', Object.keys(COLORS), c => `<span class="sw" style="background:${COLORS[c]}"></span>${c}`)}</div></div>
        <div class="field full"><span>occasion</span><div class="chips">${chips('occasions', S.occasions)}</div></div>
        <div class="field full"><span>season</span><div class="chips">${chips('seasons', S.seasons)}</div></div>
        <div class="field full"><span>warmth</span><div class="chips">${[1, 2, 3, 4, 5].map(w => `<button type="button" class="chip ${val.warmth === w ? 'on' : ''}" data-warmth="${w}">${'●'.repeat(w)}${'○'.repeat(5 - w)}</button>`).join('')}</div></div>
        <label class="field full"><span>notes</span><input data-f="notes" value="${esc(val.notes)}" placeholder="fits big, needs a belt, …"></label>
      </div>
      ${it.ai ? `<p class="ai">AI suggested: ${esc([it.ai.name, it.ai.category, it.ai.brand, (it.ai.colors || []).join('/'), (it.ai.occasions || []).join('/')].filter(Boolean).join(' · '))}</p>` : ''}
      <div class="actions">
        <button class="btn go" data-act="save">${reviewing ? 'looks good ✓' : 'save'}</button>
        <button class="btn" data-act="more">more…</button>
      </div>
      <div class="more" hidden>
        <div class="row">
          <label class="btn">new photo<input type="file" accept="image/*" data-act="replace" hidden></label>
          ${back ? `<button class="btn" data-act="unlink">this has no back side</button>`
            : `<button class="btn" data-act="backof">is the back of…</button><label class="btn">add back photo<input type="file" accept="image/*" data-act="addback" hidden></label>`}
          <button class="btn danger" data-act="delete">delete</button>
        </div>
        <div data-pick></div>
      </div>`;
  }

  async function save(approve) {
    try {
      await api('save', { id: it.id, fields: val, approve });
      if (showBack && back && approve) await api('save', { id: back.id, fields: {}, approve: true });
      await refresh();
      toast(approve && reviewing ? 'added to the closet' : 'saved');
      route();
    } catch (e) { if (e.message !== 'login') toast(e.message, true); }
  }

  async function act(name, payload) {
    try { await api(name, payload); await refresh(); route(); }
    catch (e) { if (e.message !== 'login') toast(e.message, true); }
  }

  el.addEventListener('input', e => {
    const f = e.target.dataset.f;
    if (f) val[f] = e.target.value;
    if (f === 'size') for (const c of el.querySelectorAll('[data-size]')) c.classList.toggle('on', c.dataset.size === val.size);
  });
  el.addEventListener('change', e => {
    const a = e.target.dataset.act;
    const f = e.target.files && e.target.files[0];
    if (!f) return;
    if (a === 'replace') queueUploads([f], { replace: it.id, mode: 'clean' });
    if (a === 'addback') queueUploads([f], { parent: it.id, mode: 'clean' });
    toast('uploading…');
  });
  el.addEventListener('click', async e => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.k) {
      const list = val[b.dataset.k], v = b.dataset.v;
      list.includes(v) ? list.splice(list.indexOf(v), 1) : list.push(v);
      b.classList.toggle('on');
      return;
    }
    if (b.dataset.size) {
      val.size = val.size === b.dataset.size ? '' : b.dataset.size;
      $('[data-f=size]', el).value = val.size;
      for (const c of el.querySelectorAll('[data-size]')) c.classList.toggle('on', c.dataset.size === val.size);
      return;
    }
    if (b.dataset.warmth) {
      val.warmth = val.warmth === +b.dataset.warmth ? 0 : +b.dataset.warmth;
      for (const c of el.querySelectorAll('[data-warmth]')) c.classList.toggle('on', +c.dataset.warmth === val.warmth);
      return;
    }
    if (b.dataset.parent) {
      if (confirm('Make this photo the back of "' + (S.byId[b.dataset.parent].name || 'that item') + '"? Its own tags are dropped.'))
        act('back_of', { id: it.id, parent: +b.dataset.parent });
      return;
    }
    const hint = () => $('[data-hint]', el)?.value || '';
    const side = () => (showBack && back ? back : it).id; // regenerate the side on screen
    switch (b.dataset.act) {
      case 'save': return save(true);
      case 'more': $('.more', el).hidden = !$('.more', el).hidden; return;
      case 'flip': showBack = !showBack; draw(); return;
      case 'redo':
        toast('sent to the home server · about a minute');
        return act('redo', { id: side(), mode: 'clean', hint: hint() });
      case 'cutout':
        toast('sent to the home server · about a minute');
        return act('redo', { id: side(), mode: 'cutout', hint: hint() });
      case 'unlink': return act('unlink_back', { id: back.id });
      case 'delete':
        if (confirm('Delete "' + (it.name || 'this item') + '"' + (back ? ' and its back photo' : '') + '? The originals stay on the home server (in trash/).')) {
          await act('delete', { id: it.id });
          if (location.hash.startsWith('#item')) location.hash = '#closet';
        }
        return;
      case 'backof': {
        // same category and colour first, newest first
        const cands = S.items.filter(o => o.id !== it.id && !o.parent_id && !S.backOf[o.id] && o.img)
          .map(o => ({ o, score: (o.category && o.category === val.category ? 2 : 0) + (o.colors.some(c => val.colors.includes(c)) ? 1 : 0) }))
          .sort((a, b) => b.score - a.score || b.o.id - a.o.id).slice(0, 24);
        $('[data-pick]', el).innerHTML = cands.length
          ? `<p class="small muted" style="margin-top:10px">This photo is the back of:</p><div class="pick">${cands.map(({ o }) => `<button data-parent="${o.id}" title="${esc(o.name)}"><img src="${img(o)}" alt=""></button>`).join('')}</div>`
          : '<p class="small muted">No other items with a picture yet.</p>';
        return;
      }
    }
  });
  draw();
  return el;
}

// ---------- dress up: your Sim, rendered on the home server ----------

const SLOTS = [
  ['tops', 'top'], ['mid', 'sweater'], ['outer', 'jacket'], ['bottom', 'bottom'],
  ['dress', 'dress'], ['shoes', 'shoes'], ['head', 'hat'],
];
let outfit = JSON.parse(localStorage.getItem('wr_outfit') || '{}');
let shown = +localStorage.getItem('wr_render') || 0;   // render on stage (0 = the bare Sim)
let editingOutfit = 0;
let openSlot = '';

const rimg = r => r && r.img ? `api.php?render=${r.id}&v=${r.img}` : '';
const avatarImg = () => S.avatar.img ? `api.php?img=avatar&v=${S.avatar.img}` : '';
const sameItems = (a, b) => JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());
const slotItems = slot => S.items.filter(i => !i.parent_id && i.img && groupOf(i.category) === slot).sort((a, b) => a.id - b.id);
const busy = st => st === 'queued' || st === 'processing';

function saveLocal() {
  localStorage.setItem('wr_outfit', JSON.stringify(outfit));
  localStorage.setItem('wr_render', shown);
}

// the newest render of exactly this outfit (ready or on its way): no need to render it again
function renderFor(items) {
  return S.renders.filter(r => r.status !== 'failed' && sameItems(r.items, items)).sort((a, b) => b.id - a.id)[0];
}

function doll() {
  for (const k of Object.keys(outfit)) if (!S.byId[outfit[k]]) delete outfit[k];
  const av = S.avatar;
  if (av.status === 'none' || (!av.img && av.status === 'failed')) return simSetup();

  const cur = S.renders.find(r => r.id === shown) || null;
  const chosen = Object.keys(outfit).length > 0;
  const matches = cur && sameItems(cur.items, outfit);
  let stage;
  if (cur && busy(cur.status)) stage = `<img class="sim dim" src="${avatarImg()}" alt=""><div class="overlay spin">dressing you · about a minute</div>`;
  else if (cur && cur.status === 'ready') stage = `<img class="sim" src="${rimg(cur)}" alt="">`;
  else stage = `<img class="sim" src="${avatarImg()}" alt="">` + (cur && cur.status === 'failed' ? `<div class="overlay err">failed: ${esc(cur.error)}</div>` : '');
  if (busy(av.status)) stage += `<div class="overlay top spin">making a new Sim</div>`;

  app.innerHTML = `
    <div class="dress">
      <div class="stage">${stage}</div>
      <div>
        <div class="slots">${SLOTS.filter(([s]) => slotItems(s).length).map(([s, label]) => {
          const it = S.byId[outfit[s]];
          return `<button class="slot ${openSlot === s ? 'open' : ''}" data-slot="${s}"><span class="nm">${label}</span>
            <span class="th">${it ? `<img src="${img(it)}" alt="">` : ''}</span><span class="cur ${it ? '' : 'none'}">${it ? esc(it.name || it.category) : 'none'}</span><span class="nm">▾</span></button>
            ${openSlot === s ? `<div class="pick"><button data-set="${s}" data-id="" class="${it ? '' : 'on'}"><span class="none">none</span></button>${slotItems(s).map(i =>
              `<button data-set="${s}" data-id="${i.id}" class="${outfit[s] === i.id ? 'on' : ''}" title="${esc(i.name)}"><img src="${img(i)}" alt=""></button>`).join('')}</div>` : ''}`;
        }).join('') || '<p class="muted small">Approve a few items in review first.</p>'}</div>
        <div class="row" style="margin-top:12px">
          ${matches && !busy(cur.status) && cur.status === 'ready'
            ? `<button class="btn go" data-act="save">${editingOutfit ? 'update outfit' : 'save outfit'}</button>`
            : `<button class="btn go" data-act="dress" ${chosen && !(cur && matches && busy(cur.status)) ? '' : 'disabled'}>✨ dress me</button>`}
          ${chosen ? '<button class="btn" data-act="clear">clear</button>' : ''}
        </div>
        ${matches && cur.status === 'ready' ? `<div class="fix"><textarea data-hint rows="2" placeholder="Not right? Say what to fix (optional): tuck the shirt in · the jacket is longer · sleeves rolled up"></textarea>
          <div class="row"><button class="btn redo" data-act="again">↻ regenerate</button></div></div>` : ''}
      </div>
    </div>
    ${S.outfits.length ? `<h2>outfits</h2><div class="outfits">${S.outfits.slice().reverse().map(o => {
      const r = S.renders.find(x => x.id === o.render_id);
      return `<button class="outfit ${editingOutfit === o.id ? 'on' : ''}" data-outfit="${o.id}"><span class="x" data-del="${o.id}">×</span>
        <div class="mini">${r && r.img ? `<img src="${rimg(r)}" alt="">` : Object.values(o.items).map(id => S.byId[id] ? `<img class="flat" src="${img(S.byId[id])}" alt="">` : '').join('')}</div>
        <b>${esc(o.name)}</b></button>`;
    }).join('')}</div>` : ''}
    <h2>my sim</h2>
    <div class="simcard">
      <img src="${avatarImg()}" alt="">
      <div>
        <p class="small muted">Not happy with your Sim? Say what to change, or start over from new photos (1 to 3 full-body photos, standing straight).</p>
        <textarea data-avhint rows="2" placeholder="e.g. hair a bit shorter · less muscular · rounder glasses">${esc(av.hint)}</textarea>
        <div class="row" style="margin-top:8px">
          <button class="btn redo" data-act="avredo" ${busy(av.status) ? 'disabled' : ''}>↻ regenerate my Sim</button>
          <label class="btn">new photos<input type="file" accept="image/*" multiple data-act="avphotos" hidden></label>
        </div>
        ${av.status === 'failed' ? `<p class="err-line">${esc(av.error)}</p>` : ''}
      </div>
    </div>`;
  saveLocal();
}

function simSetup() {
  const av = S.avatar;
  app.innerHTML = `<div class="editor center" style="padding:28px 18px">
    <h2 style="margin-top:0">make your sim</h2>
    ${busy(av.status) ? `<p class="spin">The home server is making your Sim · about a minute</p>` : `
    <p class="muted small">Choose 1 to 3 full-body photos of yourself, standing straight, ideally in fitted clothes. Your Sim is made from them once, then wears every outfit.</p>
    <textarea data-avhint rows="2" style="width:100%;margin:8px 0" placeholder="optional: anything to change, e.g. a bit more muscular">${esc(av.hint)}</textarea>
    <label class="btn go">choose photos<input type="file" accept="image/*" multiple data-act="avphotos" hidden></label>
    ${av.status === 'failed' ? `<p class="err-line">${esc(av.error)}</p>` : ''}`}
  </div>`;
}

async function uploadAvatar(files) {
  files = [...files].slice(0, 3);
  if (!files.length) return;
  const fd = new FormData();
  for (const f of files) fd.append('photos[]', await shrink(f), 'me.jpg');
  fd.append('hint', $('[data-avhint]')?.value || '');
  toast('uploading…');
  try { await api('avatar_upload', fd, true); await refresh(); toast('sent to the home server'); doll(); }
  catch (e) { if (e.message !== 'login') toast(e.message, true); }
}

app.addEventListener('change', e => {
  if (e.target.dataset.act === 'avphotos') uploadAvatar(e.target.files);
});

app.addEventListener('click', async e => {
  if (!location.hash.startsWith('#doll')) return;
  const b = e.target.closest('button,[data-del]');
  if (!b) return;
  const fail = err => { if (err.message !== 'login') toast(err.message, true); };
  if (b.dataset.del) {
    e.stopPropagation();
    const o = S.outfits.find(x => x.id === +b.dataset.del);
    if (!confirm('Delete the outfit "' + o.name + '"?')) return;
    try { await api('outfit_delete', { outfit: o.id }); if (editingOutfit === o.id) editingOutfit = 0; await refresh(); doll(); } catch (err) { fail(err); }
    return;
  }
  if (b.dataset.slot) { openSlot = openSlot === b.dataset.slot ? '' : b.dataset.slot; doll(); return; }
  if (b.dataset.set) {
    const s = b.dataset.set, id = +b.dataset.id || null;
    if (id) outfit[s] = id; else delete outfit[s];
    // a dress replaces top + bottom, and the other way round
    if (id && s === 'dress') { delete outfit.tops; delete outfit.bottom; }
    if (id && (s === 'tops' || s === 'bottom')) delete outfit.dress;
    const r = renderFor(outfit);
    shown = r ? r.id : 0;
    doll();
    return;
  }
  if (b.dataset.outfit) {
    const o = S.outfits.find(x => x.id === +b.dataset.outfit);
    outfit = { ...o.items };
    editingOutfit = o.id;
    const r = S.renders.find(x => x.id === o.render_id) || renderFor(outfit);
    shown = r ? r.id : 0;
    openSlot = '';
    doll();
    window.scrollTo({ top: 0, behavior: 'smooth' });
    return;
  }
  switch (b.dataset.act) {
    case 'clear': outfit = {}; shown = 0; editingOutfit = 0; openSlot = ''; doll(); return;
    case 'dress':
    case 'again':
      try {
        const { render } = await api('render', { items: outfit, hint: $('[data-hint]')?.value || '' });
        await refresh(); shown = render.id; openSlot = ''; doll();
        toast('sent to the home server · about a minute');
      } catch (err) { fail(err); }
      return;
    case 'save': {
      const old = S.outfits.find(o => o.id === editingOutfit);
      const name = prompt('Name this outfit', old ? old.name : '');
      if (name === null) return;
      try { await api('outfit_save', { outfit: editingOutfit, name, items: outfit, render: shown }); editingOutfit = 0; await refresh(); toast('outfit saved'); doll(); }
      catch (err) { fail(err); }
      return;
    }
    case 'avredo':
      try { await api('avatar_redo', { hint: $('[data-avhint]').value }); await refresh(); toast('sent to the home server · about a minute'); doll(); }
      catch (err) { fail(err); }
      return;
  }
});

// ---------- start ----------

async function start() {
  try {
    await refresh();
    $('#tabs').hidden = false;
    route();
  } catch (e) {
    if (e.message !== 'login') app.innerHTML = `<p class="err-line center">${esc(e.message)}</p>`;
  }
}

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
start();
