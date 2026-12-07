const $ = (id) => document.getElementById(id);
const COLORS = ['#5B5BF0', '#E0567A', '#1F9D6B', '#D9822B', '#2B8FD9', '#9A5BD6', '#3FA7A0'];
const PLATFORMS = { win32: 'Windows', darwin: 'Mac', linux: 'Linux' };
const FINAL = ['done', 'declined', 'failed', 'cancelled'];

let state = { peers: [], settings: {} };
const live = new Map(); // id -> transfer snapshot
let incomingQueue = [];

const fmtSize = (b) => b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : b < 1073741824 ? `${(b / 1048576).toFixed(1)} MB` : `${(b / 1073741824).toFixed(2)} GB`;
const color = (s) => { let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0; return COLORS[h % COLORS.length]; };
const initials = (n) => (n.trim()[0] || '?').toUpperCase();
function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') e.className = v; else if (k === 'text') e.textContent = v; else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else e.setAttribute(k, v);
  }
  for (const kid of kids) if (kid) e.append(kid);
  return e;
}
const ICONS = {
  file: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  chat: '<path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/>',
  send: '<path d="M22 2 11 13"/><path d="M22 2 15 22l-4-9-9-4z"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/>',
};
// Icon-only button: the tooltip (title) and aria-label always say what it does.
function iconBtn(icon, label, onclick, primary) {
  const b = el('button', { class: `pill small icon${primary ? ' primary' : ''}`, title: label, 'aria-label': label, onclick });
  b.innerHTML = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[icon]}</svg>`;
  return b;
}
function toast(msg) {
  const t = el('div', { class: 'toast', text: msg });
  $('toasts').append(t);
  setTimeout(() => t.remove(), 3500);
}

// ------------------------------------------------------------------ nearby
function renderPeers() {
  const box = $('peers');
  box.replaceChildren();
  const peers = state.peers;
  $('empty').hidden = peers.length > 0;
  $('btn-all').hidden = peers.length < 2;
  for (const p of peers) {
    const card = el('div', { class: 'peer', 'data-id': p.id },
      el('div', { class: 'avatar', text: initials(p.name), style: `background:${color(p.id)}` }),
      el('div', { class: 'peer-name', text: p.name, title: p.name }),
      el('div', { class: 'peer-sub', text: PLATFORMS[p.platform] || 'Computer' }),
      el('div', { class: 'peer-actions' },
        iconBtn('file', `Send files to ${p.name}`, () => pickAndSend([p.id], 'file'), true),
        iconBtn('folder', `Send a folder to ${p.name}`, () => pickAndSend([p.id], 'folder')),
        chatBtn(p)));
    card.addEventListener('dragover', (e) => { e.preventDefault(); e.stopPropagation(); card.classList.add('over'); });
    card.addEventListener('dragleave', () => card.classList.remove('over'));
    card.addEventListener('drop', (e) => {
      e.preventDefault(); e.stopPropagation(); card.classList.remove('over'); $('drop-hint').hidden = true;
      sendPaths([p.id], window.ls.pathsFromFiles(e.dataTransfer.files));
    });
    box.append(card);
  }
}

// ------------------------------------------------------------------ chat (memory only: gone when the app closes)
const chats = new Map(); // peerId -> [{ mine, text, at, status }]
const chatNames = new Map(); // peerId -> last known name
const unread = new Map();
let openChat = null;

function chatBtn(p) {
  const b = iconBtn('chat', `Message ${p.name}`, () => openChatWith(p.id));
  b.style.position = 'relative';
  const n = unread.get(p.id);
  if (n) b.append(el('span', { class: 'badge', text: n > 9 ? '9+' : String(n), title: `${n} unread` }));
  return b;
}
const hhmm = (t) => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
function openChatWith(id) {
  openChat = id;
  unread.delete(id);
  $('activity-panel').hidden = true;
  $('chat').hidden = false;
  renderChat(); renderPeers();
  $('chat-input').focus();
}
function closeChat() {
  openChat = null;
  $('chat').hidden = true;
  $('activity-panel').hidden = false;
  renderPeers();
}
function renderChat() {
  if (!openChat) return;
  const peer = state.peers.find((p) => p.id === openChat);
  if (peer) chatNames.set(openChat, peer.name);
  const name = chatNames.get(openChat) || 'Unknown';
  $('chat-name').textContent = name;
  const here = Boolean(peer);
  $('chat-input').disabled = !here;
  $('chat-send').disabled = !here;
  $('chat-gone').hidden = here;
  $('chat-gone').textContent = `${name} is not nearby right now. You can send again when they are back.`;
  const list = $('chat-list');
  list.replaceChildren();
  const msgs = chats.get(openChat) || [];
  if (!msgs.length) list.append(el('li', { class: 'muted center chat-empty', text: `Say hi to ${name}.` }));
  for (const m of msgs) {
    const copy = iconBtn('copy', 'Copy this message', async () => { try { await navigator.clipboard.writeText(m.text); toast('Copied'); } catch { toast('Could not copy'); } });
    copy.classList.add('tiny');
    const meta = el('div', { class: 'msg-meta' }, el('span', { text: m.status === 'failed' ? `Not delivered · ${m.error}` : m.status === 'sending' ? 'Sending…' : hhmm(m.at) }), copy);
    list.append(el('li', { class: `msg ${m.mine ? 'mine' : 'theirs'}${m.status === 'failed' ? ' failed' : ''}` }, el('div', { class: 'bubble', text: m.text }), meta));
  }
  list.scrollTop = list.scrollHeight;
}
async function sendChat() {
  const input = $('chat-input');
  const text = input.value.trim();
  if (!text || !openChat) return;
  const id = openChat;
  const msg = { mine: true, text, at: Date.now(), status: 'sending' };
  if (!chats.has(id)) chats.set(id, []);
  chats.get(id).push(msg);
  input.value = '';
  renderChat();
  const r = await window.ls.sendMessage(id, text);
  msg.status = r.ok ? 'sent' : 'failed';
  msg.error = r.error;
  if (openChat === id) renderChat();
}
function receiveMessage(m) {
  chatNames.set(m.peerId, m.fromName);
  if (!chats.has(m.peerId)) chats.set(m.peerId, []);
  chats.get(m.peerId).push({ mine: false, text: m.text, at: m.at, status: 'sent' });
  if (openChat === m.peerId && document.hasFocus()) renderChat();
  else { if (openChat === m.peerId) renderChat(); unread.set(m.peerId, (unread.get(m.peerId) || 0) + 1); renderPeers(); }
}
async function pickAndSend(ids, kind) {
  const paths = await window.ls.pick(kind);
  if (paths.length) sendPaths(ids, paths);
}
async function sendPaths(ids, paths) {
  if (!paths.length) return;
  for (const id of ids) {
    const r = await window.ls.send(id, paths);
    if (!r.ok) toast(r.error);
  }
}

// ------------------------------------------------------------------ activity
function itemFor(t) {
  const who = t.direction === 'send' ? `To ${t.peerName}` : `From ${t.peerName}`;
  const label = t.kind === 'text' ? `Text: ${t.names[0]}` : t.count === 1 ? t.names[0] : `${t.count} files`;
  const pct = t.totalSize ? Math.min(100, Math.round((t.doneBytes / t.totalSize) * 100)) : (t.status === 'done' ? 100 : 0);
  let status = '';
  let cls = '';
  switch (t.status) {
    case 'waiting': status = `Waiting for ${t.peerName} to accept…`; break;
    case 'prompt': status = 'Waiting for your answer'; break;
    case 'sending': case 'receiving': status = `${pct}% · ${fmtSize(t.doneBytes)} of ${fmtSize(t.totalSize)} · ${window.Eta.describe(t.id, t.doneBytes, t.totalSize)}`; break;
    case 'done': status = t.verified ? 'Done · verified exact copy' : 'Done'; cls = 'status-done'; break;
    case 'declined': status = 'Declined'; cls = 'status-bad'; break;
    case 'cancelled': status = t.error || 'Cancelled'; cls = 'status-bad'; break;
    case 'failed': status = t.error || 'Failed'; cls = 'status-bad'; break;
  }
  const active = !FINAL.includes(t.status);
  if (!active) window.Eta.clear(t.id);
  const actions = el('div', { class: 'item-actions' });
  if (active) actions.append(el('button', { class: 'pill small', text: 'Cancel', title: 'Stop this transfer', onclick: () => window.ls.cancel(t.id) }));
  if (t.status === 'done' && t.direction === 'recv' && t.kind !== 'text') {
    actions.append(el('button', { class: 'pill small', text: 'Show in folder', title: 'Open the folder where the files were saved', onclick: () => (t.firstPath ? window.ls.reveal(t.firstPath) : window.ls.openFolder(t.savedDir)) }));
  }
  return el('li', { class: 'item', 'data-id': t.id },
    el('div', { class: 'item-top' }, el('span', { class: 'item-title', text: label, title: label }), el('span', { class: 'item-meta', text: fmtSize(t.totalSize) })),
    el('div', { class: 'item-meta', text: who }),
    active && t.totalSize ? el('div', { class: 'bar' }, el('i', { style: `width:${pct}%` })) : null,
    el('div', { class: `item-meta ${cls}`, text: status }),
    actions.children.length ? actions : null);
}

function renderActivity() {
  const list = $('activity');
  list.replaceChildren();
  const all = [...live.values()].sort((a, b) => b.startedAt - a.startedAt);
  $('activity-empty').hidden = all.length > 0;
  for (const t of all) list.append(itemFor(t));
}
let raf = 0;
const scheduleActivity = () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; renderActivity(); }); };

// ------------------------------------------------------------------ incoming
function showNextIncoming() {
  const req = incomingQueue[0];
  $('modal-incoming').hidden = !req;
  if (!req) return;
  $('in-title').textContent = req.kind === 'text' ? `${req.fromName} wants to send you text` : `${req.fromName} wants to send you files`;
  $('in-detail').textContent = req.kind === 'text' ? `${fmtSize(req.totalSize)} · will be placed on your clipboard if you accept` : `${req.count} file${req.count === 1 ? '' : 's'} · ${fmtSize(req.totalSize)}`;
  $('in-names').replaceChildren(...req.names.map((n) => el('li', { text: n })), ...(req.count > req.names.length ? [el('li', { class: 'muted', text: `…and ${req.count - req.names.length} more` })] : []));
}
function answer(accept) {
  const req = incomingQueue.shift();
  if (req) window.ls.respond(req.requestId, accept);
  showNextIncoming();
}

// ------------------------------------------------------------------ settings / name
function renderMe() { $('me').replaceChildren('You are ', el('b', { text: state.settings.name || state.hostname })); }
async function saveName() {
  const v = $('name-input').value.trim();
  if (!v) { $('name-input').focus(); return; }
  state = { ...state, ...(await window.ls.setSettings({ name: v })) };
  $('modal-name').hidden = true;
  renderMe();
}
function openSettings() {
  $('set-name').value = state.settings.name;
  $('set-dir').value = state.settings.saveDir;
  $('set-auto').checked = state.settings.autoAccept;
  $('set-login').checked = state.settings.openAtLogin;
  $('login-row').hidden = !state.canLogin;
  $('modal-settings').hidden = false;
}

async function init() {
  state = await window.ls.state();
  state.peers = state.peers || [];
  for (const h of state.history) live.set(h.id, h);
  $('version').textContent = `v${state.version}`;
  renderMe(); renderPeers(); renderActivity();
  $('modal-name').hidden = !state.firstRun;
  if (state.firstRun) $('name-input').focus();

  window.ls.onToast(toast);
  window.ls.onPeers((p) => { state.peers = p; renderPeers(); renderChat(); });
  window.ls.onMessage(receiveMessage);
  window.ls.onTransfer((t) => { live.set(t.id, t); scheduleActivity(); });
  window.ls.onIncoming((r) => { incomingQueue.push(r); if (incomingQueue.length === 1) showNextIncoming(); });
  window.ls.onIncomingCancelled((id) => { incomingQueue = incomingQueue.filter((r) => r.requestId !== id); showNextIncoming(); });

  $('chat-back').onclick = closeChat;
  $('chat-form').onsubmit = (e) => { e.preventDefault(); sendChat(); };
  $('chat-input').onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendChat(); } };
  $('chat-send').innerHTML = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS.send}</svg>`;
  $('name-save').onclick = saveName;
  $('name-input').onkeydown = (e) => { if (e.key === 'Enter') saveName(); };
  $('in-accept').onclick = () => answer(true);
  $('in-decline').onclick = () => answer(false);
  $('btn-settings').onclick = openSettings;
  $('btn-all').onclick = async () => { const paths = await window.ls.pick('file'); if (paths.length) sendPaths(state.peers.map((p) => p.id), paths); };
  $('btn-clear').onclick = () => { for (const [id, t] of live) if (FINAL.includes(t.status)) live.delete(id); window.ls.clearHistory(); renderActivity(); };
  $('set-dir-pick').onclick = async () => { const d = await window.ls.pickFolderDir(); if (d) $('set-dir').value = d; };
  $('set-open').onclick = () => window.ls.openFolder($('set-dir').value);
  $('set-save').onclick = async () => {
    const patch = { autoAccept: $('set-auto').checked, openAtLogin: $('set-login').checked, saveDir: $('set-dir').value };
    const n = $('set-name').value.trim();
    if (n) patch.name = n;
    state = { ...state, ...(await window.ls.setSettings(patch)) };
    renderMe();
    $('modal-settings').hidden = true;
  };

  // drop anywhere = send to the only person nearby, otherwise point at a card
  let depth = 0;
  window.addEventListener('dragenter', (e) => { e.preventDefault(); depth++; $('drop-hint').hidden = state.peers.length === 0; });
  window.addEventListener('dragleave', () => { depth = Math.max(0, depth - 1); if (!depth) $('drop-hint').hidden = true; });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => {
    e.preventDefault(); depth = 0; $('drop-hint').hidden = true;
    const paths = window.ls.pathsFromFiles(e.dataTransfer.files);
    if (state.peers.length === 1) sendPaths([state.peers[0].id], paths);
    else if (paths.length) toast('Drop onto a person to send');
  });
}
init();
