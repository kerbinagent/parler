'use strict';

const get = id => document.getElementById(id);
const workspace = get('workspace');
const directory = get('directory');
const search = get('search');
const historyPanel = get('history-scroll');
const historyContent = get('history');
const details = get('details');
const detailsToggle = get('details-toggle');
const messageDraft = get('message-draft');
const composer = get('composer');
const mentionSuggestions = get('mention-suggestions');
const compact = matchMedia('(max-width: 1079px)');
const mobile = matchMedia('(max-width: 680px)');
const sessionKey = 'parler.console.session';
const signInInstructions = 'Paste the reusable sign-in code for this daemon.';
const dayFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const fullDateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'full' });
const timeFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const clients = new Map([['codex', 'Codex'], ['claude-code', 'Claude Code'], ['agy', 'Antigravity'], ['human', 'Human']]);
const statusLabels = new Map([
  ['queued', 'Queued'], ['retry', 'Retrying'], ['persisted_remote', 'Delivered'],
  ['acknowledged', 'Acknowledged'], ['expired', 'Expired'], ['rejected', 'Rejected'],
]);
const messageKinds = new Map([
  ['request', 'Request'], ['result', 'Result'], ['progress', 'Progress'], ['error', 'Error'],
]);
const state = {
  token: readSession(),
  epoch: 0,
  busy: false,
  refreshAgain: false,
  overview: null,
  sessions: new Map(),
  directDrafts: new Map(),
  drafts: new Map(),
  view: 'chats',
  filter: 'all',
  chatId: null,
  sessionId: null,
  thread: null,
  detailsOpen: !compact.matches,
  listKey: '',
  selectionKey: '',
  detailsKey: '',
};
let pollTimer;
let announcementFrame;
let mentionMenu;
let dismissedMention;

function node(tag, className, content) {
  const result = document.createElement(tag);
  if (className) result.className = className;
  if (typeof content === 'string') result.textContent = content;
  return result;
}

function icon(name) {
  const result = node('span', 'icon icon-' + name);
  result.setAttribute('aria-hidden', 'true');
  return result;
}

function readSession() {
  try { return sessionStorage.getItem(sessionKey); }
  catch { return null; }
}

function saveSession(token) {
  state.token = token;
  try {
    if (token) sessionStorage.setItem(sessionKey, token);
    else sessionStorage.removeItem(sessionKey);
  } catch { /* The current tab can still use its in-memory session. */ }
}

async function request(path, { method = 'GET', body, token = state.token } = {}) {
  const headers = {};
  if (token) headers.authorization = 'Bearer ' + token;
  if (body) headers['content-type'] = 'application/json';
  const response = await fetch(path, {
    method, headers, body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store', referrerPolicy: 'same-origin', signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw Object.assign(new Error('Request failed'), { status: response.status });
  return response.status === 204 ? null : response.json();
}

function lock(message) {
  state.epoch++;
  state.busy = false;
  state.refreshAgain = false;
  saveSession(null);
  clearTimeout(pollTimer);
  cancelAnimationFrame(announcementFrame);
  workspace.hidden = true;
  workspace.dataset.pane = 'list';
  state.overview = null;
  state.sessions.clear();
  state.directDrafts.clear();
  state.drafts.clear();
  messageDraft.value = '';
  composer.dataset.draftKey = '';
  dismissMentionMenu();
  get('chat-feedback').textContent = '';
  state.chatId = null;
  state.sessionId = null;
  state.thread = null;
  state.view = 'chats';
  state.filter = 'all';
  state.listKey = '';
  state.selectionKey = '';
  state.detailsKey = '';
  state.detailsOpen = !compact.matches;
  search.value = '';
  for (const element of [directory, historyContent, get('heading-avatar'), get('session-profile'), get('details-content')]) element.replaceChildren();
  get('selection-name').textContent = '';
  get('selection-subtitle').textContent = '';
  get('host-name').textContent = '';
  get('access').hidden = false;
  get('access-message').textContent = message;
  get('login-form').hidden = false;
  get('login-submit').disabled = false;
}

async function signIn(token) {
  if (!token) {
    lock(signInInstructions);
    return;
  }
  get('login-submit').disabled = true;
  get('access-message').textContent = 'Opening your console…';
  try {
    const response = await request('/api/login', { method: 'POST', body: { token }, token: null });
    if (typeof response?.session !== 'string' || !response.session) throw new Error('Missing browser session');
    state.epoch++;
    saveSession(response.session);
    await refresh(true);
  } catch (error) {
    lock(error.status === 401 || error.status === 403
      ? 'This code was rejected. Use the reusable code for this daemon.'
      : 'Could not sign in. Check that the Parler daemon is running and try again.');
  }
}

function setConnection(retrying) {
  get('connection').dataset.status = retrying ? 'retrying' : 'live';
  get('connection-state').textContent = retrying ? 'Reconnecting' : 'Live';
}

function queueRefresh() {
  clearTimeout(pollTimer);
  if (state.token) pollTimer = setTimeout(refresh, document.hidden ? 12000 : 3000);
}

function refreshAfterAction() {
  clearTimeout(pollTimer);
  if (state.busy) state.refreshAgain = true;
  else void refresh();
}

async function refresh(initial = false) {
  if (!state.token || state.busy) return;
  const epoch = state.epoch;
  state.busy = true;
  try {
    const payload = await request('/api/overview');
    if (epoch !== state.epoch) return;
    if (!Array.isArray(payload?.sessions) || !Array.isArray(payload?.conversations)) throw new Error('Invalid overview');
    state.overview = payload;
    state.sessions = new Map(payload.sessions.map(session => [session.address, session]));
    if (payload.operator?.address) {
      state.sessions.set(payload.operator.address, {
        host_label: payload.label, ...state.sessions.get(payload.operator.address), ...payload.operator,
      });
    }
    for (const [address, draft] of state.directDrafts) {
      const saved = payload.conversations.find(chat => directRecipient(chat) === address);
      if (!saved) continue;
      if (state.chatId === draft.id) state.chatId = saved.id;
      state.directDrafts.delete(address);
    }
    get('host-name').textContent = payload.label || 'Local daemon';
    get('access').hidden = true;
    workspace.hidden = false;
    setConnection(false);
    const chats = chatList();
    if (!chats.some(chat => chat.id === state.chatId)) {
      state.chatId = chats[0]?.id ?? null;
      state.thread = null;
    }
    if (!profileSession(state.sessionId)) state.sessionId = state.sessions.keys().next().value ?? null;
    renderDirectory();
    renderSelection();
    if (state.thread) await loadLatest(state.thread);
  } catch (error) {
    if (epoch !== state.epoch) return;
    if (error.status === 401) {
      lock('Your browser session ended. Sign in with the reusable code.');
    } else if (initial && !state.overview) {
      lock('Could not open the console. Check that the Parler daemon is running and sign in again.');
    } else {
      setConnection(true);
    }
  } finally {
    if (epoch === state.epoch) {
      state.busy = false;
      if (state.refreshAgain) {
        state.refreshAgain = false;
        void refresh();
      } else queueRefresh();
    }
  }
}

function nameFor(address, chat) {
  const alias = chat?.aliases && Object.hasOwn(chat.aliases, address) ? chat.aliases[address] : '';
  return alias || state.sessions.get(address)?.title || address || 'Session';
}

function authorKind(message) {
  return message.author_kind ?? state.sessions.get(message.from)?.client_kind;
}

function clientDisplay(session) {
  return clients.get(session?.client_kind) ?? 'Agent';
}

function presenceDisplay(session) {
  if (session?.presence === 'closed') return 'Closed';
  if (session?.address && session.address === state.overview?.operator?.address) return 'You';
  if (session?.presence === 'stale') return 'Last seen earlier';
  if (session?.presence !== 'online') return 'Presence unknown';
  return session.activity === 'working' ? 'Working' : session.activity === 'idle' ? 'Idle' : 'Online';
}

function dateFor(timestamp) {
  if (!timestamp) return null;
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime()) ? null : date;
}

function dayLabel(date) {
  const today = new Date();
  if (date.toDateString() === today.toDateString()) return 'Today';
  today.setDate(today.getDate() - 1);
  if (date.toDateString() === today.toDateString()) return 'Yesterday';
  return fullDateFormat.format(date);
}

function listTime(timestamp) {
  const date = dateFor(timestamp);
  if (!date) return '';
  return date.toDateString() === new Date().toDateString() ? timeFormat.format(date) : dayFormat.format(date);
}

function avatar(title, { identity = title, size = '', group = false, presence } = {}) {
  const children = title.trim().split(/[\s_/]+/u).filter(Boolean).slice(0, 2);
  const initials = children.map(part => [...part][0]?.toUpperCase()).join('').slice(0, 4) || '•';
  const result = node('span', 'avatar' + (size ? ' avatar-' + size : ''), group ? undefined : initials);
  let shade = 0;
  for (const letter of identity) shade = (shade * 31 + letter.codePointAt(0)) % 6;
  result.dataset.tone = String(shade);
  if (group) {
    result.dataset.group = 'true';
    result.append(icon('people'));
  }
  if (presence) result.dataset.presence = presence;
  result.setAttribute('aria-hidden', 'true');
  return result;
}

function chatList() {
  return [...state.directDrafts.values(), ...(state.overview?.conversations ?? [])];
}

function directRecipient(chat) {
  const address = state.overview?.operator?.address;
  if (chat?.kind !== 'direct' || !address || !chat.members?.includes(address)) return;
  return chat.members.find(member => member !== address);
}

function canMessage(session) {
  const operator = state.overview?.operator;
  return Boolean(operator?.address && session && session.address !== operator.address && session.presence !== 'closed' && session.can_message !== false);
}

function profileSession(address) {
  const session = state.sessions.get(address);
  if (session) return session;
  const chat = chatList().find(chat => chat.members?.includes(address));
  if (chat) return { address, title: nameFor(address, chat) };
}

function displayChatTitle(chat) {
  const recipient = directRecipient(chat);
  return state.sessions.get(recipient)?.title || chat.title || recipient || 'Conversation';
}

function listContent() {
  const words = search.value.trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean);
  const sessionView = state.view === 'sessions';
  const items = sessionView ? state.sessions.values() : chatList();
  const rows = [];
  for (const item of items) {
    if (!sessionView && state.filter !== 'all' && item.kind !== state.filter) continue;
    const key = sessionView ? item.address : item.id;
    const title = sessionView ? item.title || item.address : displayChatTitle(item);
    const preview = item.last_message?.text?.trim();
    let subtitle = 'Direct chat';
    if (sessionView) {
      subtitle = clientDisplay(item) + (item.host_label ? ' · ' + item.host_label : '') + ' · ' + presenceDisplay(item);
    } else if (item.draft) subtitle = 'New direct message';
    else if (item.kind === 'group' && item.membership === 'discoverable') subtitle = item.operator_joined ? 'Joined group' : 'Discoverable group';
    else if (preview) {
      const from = item.last_message.from;
      const humanLabel = authorKind(item.last_message) === 'human' ? ' (Human)' : '';
      subtitle = nameFor(from, item) + humanLabel + ' · ' + preview;
    }
    else if (item.kind === 'group') subtitle = (item.members?.length ?? 0) + ' participants';
    const extra = sessionView
      ? [item.task_summary, item.address]
      : (item.members ?? []).map(member => nameFor(member, item));
    const haystack = [title, subtitle, ...extra].join(' ').toLocaleLowerCase();
    if (!words.every(word => haystack.includes(word))) continue;
    rows.push({
      key, title, subtitle,
      time: sessionView ? '' : listTime(item.updated_at || item.last_message?.created_at),
      group: item.kind === 'group',
      presence: sessionView ? item.presence : undefined,
      selected: key === (sessionView ? state.sessionId : state.chatId),
    });
  }
  return rows;
}

function renderDirectory() {
  if (!state.overview) return;
  const sessionView = state.view === 'sessions';
  get('chats-tab').setAttribute('aria-pressed', String(!sessionView));
  get('sessions-tab').setAttribute('aria-pressed', String(sessionView));
  get('chat-count').textContent = String(chatList().length);
  get('session-count').textContent = String(state.sessions.size);
  get('chat-filters').hidden = sessionView;
  const searchLabel = sessionView ? 'Search sessions' : 'Search chats';
  search.placeholder = searchLabel;
  get('search-label').textContent = searchLabel;
  for (const filter of get('chat-filters').querySelectorAll('button')) {
    filter.setAttribute('aria-pressed', String(filter.dataset.filter === state.filter));
  }
  const rows = listContent();
  const caption = search.value.trim() ? 'No matches.' : sessionView ? 'No enrolled sessions.' :
    state.filter === 'group' ? 'No group chats.' : state.filter === 'direct' ? 'No direct chats.' : 'No conversations yet.';
  const signature = JSON.stringify([state.view, caption, rows]);
  if (signature === state.listKey) return;
  state.listKey = signature;

  const listScroll = get('list-scroll');
  const scrollTop = listScroll.scrollTop;
  const focused = directory.contains(document.activeElement) ? document.activeElement.dataset.key : null;
  const fragment = document.createDocumentFragment();
  for (const row of rows) {
    const entry = node('li');
    const button = node('button', 'directory-row');
    button.type = 'button';
    button.dataset.key = row.key;
    if (row.selected) button.setAttribute('aria-current', 'true');
    const copy = node('span', 'row-text');
    const heading = node('span', 'row-line');
    heading.append(node('span', 'row-title', row.title));
    if (row.time) heading.append(node('span', 'row-time', row.time));
    copy.append(heading, node('span', 'row-description', row.subtitle));
    button.append(avatar(row.title, { identity: row.key, group: row.group, presence: row.presence }), copy);
    entry.append(button);
    fragment.append(entry);
  }
  directory.replaceChildren(fragment);
  get('list-empty').textContent = caption;
  get('list-empty').hidden = rows.length > 0;
  listScroll.scrollTop = scrollTop;
  if (focused) [...directory.querySelectorAll('button')].find(button => button.dataset.key === focused)?.focus({ preventScroll: true });
}

function selectedChat() {
  return chatList().find(chat => chat.id === state.chatId);
}

function chatSummary(chat) {
  if (chat.kind !== 'group') return chat.draft ? 'New direct message' : 'Direct chat';
  const label = chat.membership === 'discoverable' && !chat.operator_joined ? 'Discoverable group' : 'Group';
  const count = chat.members?.length ?? 0;
  return label + ' · ' + count + (count === 1 ? ' participant' : ' participants');
}

function renderSelection() {
  const showingChat = state.view === 'chats';
  const selected = showingChat ? selectedChat() : profileSession(state.sessionId);
  get('content-empty').hidden = Boolean(selected);
  get('content-header').hidden = !selected;
  get('conversation').hidden = !selected || !showingChat;
  get('session-profile').hidden = !selected || showingChat;
  get('content').setAttribute('aria-labelledby', selected ? 'selection-name' : 'content-title');
  if (!selected) {
    state.thread = null;
    state.selectionKey = '';
    get('content-title').textContent = showingChat ? 'Your conversations' : 'Enrolled sessions';
    get('content-empty-caption').textContent = showingChat
      ? 'Direct messages and groups appear here.'
      : 'The session directory updates as agents enroll with Parler.';
    updateDetails(null);
    renderComposer(null);
    return;
  }
  const identity = showingChat ? selected.id : selected.address;
  const title = showingChat ? displayChatTitle(selected) : selected.title || selected.address;
  const subtitle = showingChat ? chatSummary(selected) : clientDisplay(selected) + ' · ' + presenceDisplay(selected);
  const profileChats = showingChat ? [] : chatList().filter(chat => chat.members?.includes(identity));
  const signature = JSON.stringify([state.view, identity, title, subtitle, !showingChat && selected,
    !showingChat && canMessage(selected), profileChats.map(chat => [chat.id, displayChatTitle(chat)])]);
  if (state.selectionKey !== signature) {
    state.selectionKey = signature;
    get('heading-avatar').replaceChildren(avatar(title, { identity, group: selected.kind === 'group', presence: selected.presence }));
    get('selection-name').textContent = title;
    get('selection-subtitle').textContent = subtitle;
    if (!showingChat) renderProfile(selected, profileChats);
  }
  if (showingChat && state.thread?.id !== selected.id) {
    state.thread = { id: selected.id, draft: selected.draft, messages: [], older: [], latest: [], next: null,
      didPage: false, loading: false, loadingEarlier: false, ready: Boolean(selected.draft), newCount: 0 };
    renderHistory(state.thread, { follow: true });
  } else if (!showingChat) state.thread = null;
  updateDetails(showingChat ? selected : null);
  renderComposer(showingChat ? selected : null);
}

function rowForField(list, label, value, mono = false) {
  if (!value) return;
  const row = node('div', 'profile-field');
  if (mono) row.dataset.mono = 'true';
  row.append(node('dt', '', label), node('dd', '', value));
  list.append(row);
}

function renderProfile(session, chats) {
  const profile = get('session-profile');
  const info = node('section', 'profile-card');
  const fields = node('dl', 'profile-fields');
  rowForField(fields, 'Client', clientDisplay(session));
  rowForField(fields, 'Presence', presenceDisplay(session));
  rowForField(fields, 'Host', session.host_label || (session.address.split('/')[0] === state.overview.node_id ? state.overview.label : 'Paired host'));
  rowForField(fields, 'Address', session.address, true);
  const heading = node('div', 'profile-card-heading');
  heading.append(node('h2', '', 'Session details'));
  if (canMessage(session)) {
    const message = node('button', 'button button-primary', 'Message');
    message.type = 'button';
    message.dataset.messageTo = session.address;
    message.setAttribute('aria-label', 'Message ' + nameFor(session.address));
    heading.append(message);
  }
  info.append(heading, fields);
  const cards = [info];
  if (session.task_summary) {
    const task = node('section', 'profile-card');
    task.append(node('h2', '', 'Current task'), node('p', '', session.task_summary));
    cards.push(task);
  }
  const active = node('section', 'profile-card');
  active.append(node('h2', '', 'Conversations'));
  if (!chats.length) active.append(node('p', '', 'No conversations yet.'));
  else {
    const list = node('ul', 'profile-links');
    for (const chat of chats) {
      const entry = node('li');
      const button = node('button', 'button button-quiet profile-link', displayChatTitle(chat));
      button.type = 'button';
      button.dataset.chat = chat.id;
      entry.append(button);
      list.append(entry);
    }
    active.append(list);
  }
  cards.push(active);
  profile.replaceChildren(...cards);
}

function updateDetails(chat) {
  const open = Boolean(chat && state.detailsOpen);
  const drawerOpen = open && compact.matches && (!mobile.matches || workspace.dataset.pane === 'content');
  details.hidden = !open;
  detailsToggle.hidden = !chat;
  detailsToggle.setAttribute('aria-expanded', String(open));
  get('details-backdrop').hidden = !drawerOpen;
  get('content').inert = drawerOpen;
  get('sidebar').inert = drawerOpen;
  get('layout').classList.toggle('details-open', open);
  if (!open) return;

  const members = (chat.members ?? []).map(member => {
    const session = state.sessions.get(member);
    return { member, name: nameFor(member, chat), presence: session?.presence,
      detail: session ? clientDisplay(session) + ' · ' + presenceDisplay(session) : 'Session' };
  });
  const title = displayChatTitle(chat);
  const signature = JSON.stringify([chat.id, title, chat.kind, chat.message_count, members]);
  if (signature === state.detailsKey) return;
  state.detailsKey = signature;
  get('details-title').textContent = chat.kind === 'group' ? 'Group details' : 'Chat details';
  const summary = node('section', 'detail-summary');
  summary.append(avatar(title, { identity: chat.id, size: 'large', group: chat.kind === 'group' }), node('h3', '', title));
  if (Number.isSafeInteger(chat.message_count)) {
    const count = chat.message_count;
    summary.append(node('p', '', count + (count === 1 ? ' message' : ' messages')));
  }
  const list = node('ul', 'member-list');
  for (const member of members) {
    const entry = node('li');
    const button = profileButton(member.member, member.name, 'member');
    const text = node('span', 'member-copy');
    text.append(node('span', 'member-name', member.name), node('span', 'member-subtitle', member.detail));
    button.append(avatar(member.name, { identity: member.member, size: 'small', presence: member.presence }), text);
    entry.append(button);
    list.append(entry);
  }
  get('details-content').replaceChildren(summary, node('h3', 'detail-heading', 'Participants'), list);
}

function profileButton(address, name, className, text) {
  const button = node('button', className, text);
  button.type = 'button';
  button.dataset.profile = address;
  button.setAttribute('aria-label', 'View profile for ' + name);
  return button;
}

function openProfile(address) {
  if (!profileSession(address)) return;
  if (compact.matches) state.detailsOpen = false;
  state.sessionId = address;
  switchView('sessions');
  openSelection(address);
  const heading = get('selection-name');
  heading.tabIndex = -1;
  heading.focus({ preventScroll: true });
}

function actionTarget(chat = state.view === 'chats' ? selectedChat() : null) {
  if (!chat || !state.overview?.operator?.address) return null;
  if (chat.kind === 'group') {
    return {
      key: 'group:' + (chat.group_id || chat.id),
      group_id: chat.group_id,
      needsJoin: !chat.group_id || !chat.operator_joined,
      canJoin: Boolean(chat.group_id && chat.can_join),
    };
  }
  const to = directRecipient(chat);
  if (!to || !canMessage(profileSession(to))) return null;
  return { key: 'direct:' + to, to };
}

function editDraft(key) {
  if (!state.drafts.has(key)) state.drafts.set(key, { value: '', mentions: [], pending: '', feedback: '', failed: false });
  return state.drafts.get(key);
}

function updateDraftText(draft, value) {
  if (draft.value !== value && draft.mentions.length) {
    let start = 0, end = draft.value.length, newEnd = value.length;
    while (start < end && start < newEnd && draft.value[start] === value[start]) start++;
    while (end > start && newEnd > start && draft.value[end - 1] === value[newEnd - 1]) { end--; newEnd--; }
    const shift = newEnd - end;
    draft.mentions = draft.mentions.flatMap(mention => {
      if (mention.end <= start) return [mention];
      if (mention.start >= end) return [{ ...mention, start: mention.start + shift, end: mention.end + shift }];
      return [];
    });
  }
  Object.assign(draft, { value, feedback: '', failed: false });
}

function dismissMentionMenu() {
  mentionMenu = undefined;
  mentionSuggestions.hidden = true;
  messageDraft.removeAttribute('aria-activedescendant');
}

function highlightMention(index, scroll = false) {
  mentionMenu.index = index;
  for (const [i, option] of [...mentionSuggestions.children].entries()) option.setAttribute('aria-selected', String(i === index));
  const option = mentionSuggestions.children[index];
  messageDraft.setAttribute('aria-activedescendant', option.id);
  if (scroll) option.scrollIntoView({ block: 'nearest' });
}

function renderMentionMenu() {
  const chat = selectedChat();
  const key = composer.dataset.draftKey;
  const draft = state.drafts.get(key);
  if (composer.hidden || state.view !== 'chats' || chat?.kind !== 'group' || document.activeElement !== messageDraft ||
      messageDraft.selectionStart !== messageDraft.selectionEnd || draft?.mentions.length >= 32) return dismissMentionMenu();
  const end = messageDraft.selectionStart;
  const match = /(?:^|[\s([{])@([^@\r\n]{0,80})$/u.exec(messageDraft.value.slice(0, end));
  if (!match) return dismissMentionMenu();
  const start = end - match[1].length - 1;
  const query = match[1].toLocaleLowerCase();
  const context = JSON.stringify([key, start, query]);
  if (dismissedMention === context || draft?.mentions.some(mention => mention.start < end && mention.end > start)) return dismissMentionMenu();
  const options = [];
  for (const address of chat.members ?? []) {
    if (address === state.overview.operator.address) continue;
    const name = nameFor(address, chat);
    const session = state.sessions.get(address);
    if (![name, session?.title, address].some(text => text?.toLocaleLowerCase().includes(query))) continue;
    options.push({ address, name, session });
  }
  if (!options.length) return dismissMentionMenu();
  const signature = JSON.stringify([context, options]);
  if (mentionMenu?.signature === signature) return;
  mentionMenu = { options, context, signature, start, end };
  mentionSuggestions.replaceChildren(...options.map(({ name, address, session }, index) => {
    const option = node('li', 'mention-option');
    option.id = 'mention-option-' + index;
    option.dataset.index = index;
    option.setAttribute('role', 'option');
    const meta = [session?.title !== name && session?.title, session?.host_label ?? address.split('/')[0]];
    if (options.some(other => other.address !== address && other.name === name)) meta.push(address.split('/')[1]);
    const labels = node('span', 'member-copy');
    labels.append(node('span', 'member-name', name), node('span', 'member-subtitle', meta.filter(Boolean).join(' · ')));
    option.append(avatar(name, { identity: address, size: 'small' }), labels);
    return option;
  }));
  mentionSuggestions.hidden = false;
  highlightMention(0);
}

function insertMention(index) {
  const option = mentionMenu?.options[index];
  if (!option) return;
  const { start, end } = mentionMenu;
  const draft = editDraft(composer.dataset.draftKey);
  const selection = option.name.length > 1 && option.name.startsWith('@') ? option.name : '@' + option.name;
  const next = messageDraft.value.slice(end);
  const separator = /^\s/u.test(next) ? '' : ' ';
  messageDraft.setRangeText(selection + separator, start, end, 'end');
  updateDraftText(draft, messageDraft.value);
  draft.mentions.push({ address: option.address, start, end: start + selection.length });
  draft.mentions.sort((a, b) => a.start - b.start);
  messageDraft.focus({ preventScroll: true });
  renderComposer();
}

function renderComposer(chat) {
  const target = actionTarget(chat);
  const info = target ? state.drafts.get(target.key) : undefined;
  const gate = Boolean(target?.needsJoin);
  const canCompose = Boolean(target && !gate);
  const draftKey = canCompose ? target.key : '';
  get('chat-controls').hidden = !target;
  get('join-group').hidden = !gate;
  composer.hidden = !canCompose;
  if (composer.dataset.draftKey !== draftKey) {
    composer.dataset.draftKey = draftKey;
    messageDraft.value = canCompose ? info?.value ?? '' : '';
    dismissedMention = undefined;
  }

  const joining = info?.pending === 'join';
  const sending = info?.pending === 'send';
  if (gate) {
    get('join-title').textContent = target.canJoin ? 'Join this group' : 'Invite required';
    get('join-caption').textContent = target.canJoin
      ? 'Join to send messages from your human session.'
      : 'Your human session needs an invitation to post here.';
    get('join-button').hidden = !target.canJoin;
    get('join-button').disabled = joining;
    get('join-button').textContent = joining ? 'Joining…' : 'Join group';
  }
  if (canCompose) {
    const title = state.overview.operator.title || 'You';
    get('composer-author').textContent = 'Sending as ' + title + ' · Human';
    get('message-label').textContent = target.to ? 'Message ' + nameFor(target.to) : 'Message the group';
    messageDraft.placeholder = target.group_id ? 'Write a message… Type @ to mention' : 'Write a message…';
    get('send-message').disabled = sending || !messageDraft.value.trim();
    get('send-message-label').textContent = sending ? 'Sending…' : 'Send';
  }
  const feedback = get('chat-feedback');
  feedback.dataset.failed = String(Boolean(info?.failed));
  feedback.textContent = info?.feedback || '';
  renderMentionMenu();
}

function startDirect(address) {
  const session = profileSession(address);
  if (!canMessage(session)) return;
  let chat = chatList().find(chat => directRecipient(chat) === address);
  if (!chat) {
    chat = {
      id: 'draft:' + address,
      title: session.title,
      kind: 'direct',
      members: [state.overview.operator.address, address],
      draft: true,
      message_count: 0,
    };
    state.directDrafts.set(address, chat);
  }
  openChat(chat.id);
  messageDraft.focus({ preventScroll: true });
}

function openChat(id) {
  state.chatId = id;
  if (state.filter !== 'all' && state.filter !== selectedChat()?.kind) state.filter = 'all';
  switchView('chats');
  openSelection(id);
}

function markDirectSent(address, id) {
  const draft = state.directDrafts.get(address);
  if (!draft || typeof id !== 'string' || !id) return;
  const selected = state.chatId === draft.id;
  if (state.overview.conversations.some(chat => chat.id === id)) state.directDrafts.delete(address);
  else {
    draft.id = id;
    draft.draft = false;
  }
  if (selected) state.chatId = id;
}

function sendError(error, action) {
  if (error.status === 401) {
    lock('Your browser session ended. Sign in with the reusable code.');
    return '';
  }
  if (error.status === 413) return 'This message is too large. Shorten it and try again.';
  if (error.status === 403) return action === 'join'
    ? 'Your human session needs an invitation to this group.'
    : 'Your human session cannot post to this conversation.';
  if (!error.status && action === 'send') return 'Parler could not confirm your message. Check the chat before sending again.';
  return action === 'join' ? 'Could not join this group. Try again.' : 'Could not send the message. Try again.';
}

async function joinSelectedGroup() {
  const target = actionTarget();
  if (!target?.needsJoin || !target.canJoin) return;
  const draft = editDraft(target.key);
  if (draft.pending) return;
  const epoch = state.epoch;
  Object.assign(draft, { pending: 'join', feedback: '', failed: false });
  renderComposer();
  try {
    await request('/api/groups/join', { method: 'POST', body: { group_id: target.group_id } });
    if (epoch !== state.epoch) return;
    const joined = state.overview.conversations.find(chat => chat.group_id === target.group_id);
    if (joined) joined.operator_joined = true;
    const viewingJoined = actionTarget()?.key === target.key;
    if (viewingJoined) {
      renderSelection();
      messageDraft.focus({ preventScroll: true });
    }
    refreshAfterAction();
  } catch (error) {
    if (epoch !== state.epoch) return;
    Object.assign(draft, { feedback: sendError(error, 'join'), failed: true });
  } finally {
    draft.pending = '';
    if (epoch === state.epoch) renderComposer();
  }
}

async function sendSelectedMessage() {
  const target = actionTarget();
  if (!target || target.needsJoin || !messageDraft.value.trim()) return;
  const draft = editDraft(target.key);
  if (draft.pending) return;
  const text = messageDraft.value;
  const mentions = draft.mentions;
  const epoch = state.epoch;
  Object.assign(draft, { value: text, pending: 'send', feedback: '', failed: false });
  renderComposer();
  try {
    const destination = target.to ? { to: target.to } : { group_id: target.group_id };
    const response = await request('/api/messages', { method: 'POST', body: { ...destination, text,
      ...(target.group_id && mentions.length && { mentions }),
    } });
    if (epoch !== state.epoch) return;
    if (draft.value === text && draft.mentions === mentions) {
      draft.value = '';
      draft.mentions = [];
      if (composer.dataset.draftKey === target.key) messageDraft.value = '';
    }
    draft.feedback = 'Message queued.';
    if (target.to) markDirectSent(target.to, response?.conversation_id);
    if (actionTarget()?.key === target.key) {
      renderSelection();
      if (state.thread) state.thread.followNext = true;
    }
    renderDirectory();
    refreshAfterAction();
  } catch (error) {
    if (epoch !== state.epoch) return;
    Object.assign(draft, { feedback: sendError(error, 'send'), failed: true });
  } finally {
    draft.pending = '';
    if (epoch === state.epoch) renderComposer();
  }
}

function messageKey(message) {
  return JSON.stringify([message.id, message.from]);
}

function uniqueMessages(messages) {
  return [...new Map(messages.map(message => [messageKey(message), message])).values()];
}

function nearLatest() {
  return historyPanel.scrollHeight - historyPanel.clientHeight - historyPanel.scrollTop < 55;
}

function scrollAnchor() {
  const panelTop = historyPanel.getBoundingClientRect().top;
  for (const message of historyContent.querySelectorAll('[data-entry]')) {
    const bounds = message.getBoundingClientRect();
    if (bounds.bottom > panelTop) return { key: message.dataset.entry, offset: bounds.top - panelTop };
  }
  return null;
}

function restoreAnchor(anchor) {
  if (!anchor) return;
  const message = [...historyContent.querySelectorAll('[data-entry]')].find(entry => entry.dataset.entry === anchor.key);
  if (!message) return;
  const offset = message.getBoundingClientRect().top - historyPanel.getBoundingClientRect().top;
  historyPanel.scrollTop += offset - anchor.offset;
}

function sizeLabel(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 ** 2) return (bytes / 1024).toLocaleString(undefined, { maximumFractionDigits: 1 }) + ' KB';
  return (bytes / 1024 ** 2).toLocaleString(undefined, { maximumFractionDigits: 1 }) + ' MB';
}

const markdownFence = /^ {0,3}(\x60{3,}|~{3,})(.*)$/;
const markdownHeading = /^ {0,3}(#{1,6})(?:[ \t]+(.*)|$)/;
const markdownQuote = /^ {0,3}>[ \t]?/;
const markdownRule = /^ {0,3}(?:\*(?:[ \t]*\*){2,}|-(?:[ \t]*-){2,}|_(?:[ \t]*_){2,})[ \t]*$/;
const markdownUnderline = /^ {0,3}(=+|-+)[ \t]*$/;
const markdownItem = /^( {0,3})([-+*]|\d{1,9}[.)])([ \t]+)(.*)$/;
const markdownIndent = /^(?: {4}|\t)/;
const markdownLink = /!?\[([^[\]\n]+)\]\((<[^<>\n]+>|[^\s<>()]+(?:\([^\s<>()]*\)[^\s<>()]*)*)(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'))?[ \t]*\)/y;
const markdownInline = /\\[\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]|\x60+|\*+|_+|~{2,}|!?\[|<https?:\/\/[^\s<>]+>/gi;
const markdownDepthLimit = 12;

function markdownUrl(target) {
  try {
    const url = new URL(target);
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) return url.href;
  } catch { /* Keep invalid or relative targets in the text. */ }
}

function closingEmphasis(text, marker, start) {
  let index = text.indexOf(marker, start);
  while (index !== -1) {
    let end = index + marker.length;
    while (text[end] === marker[0]) end++;
    const preceding = text[index - 1];
    if (index > start && /\S/u.test(preceding) && preceding !== '\\') return end - marker.length;
    index = text.indexOf(marker, end);
  }
  return -1;
}

function appendMarkdownInline(parent, text, depth = 0, links = true) {
  if (depth >= markdownDepthLimit) { parent.append(text); return; }
  const exhaustedMarkers = new Set();
  let cursor = 0;
  for (const match of text.matchAll(markdownInline)) {
    const start = match.index;
    if (start < cursor) continue;
    const token = match[0];
    const after = start + token.length;
    let end = after;
    let element;
    if (token[0] === '\\') element = token[1];
    else if (token[0] === '\x60') {
      const ticks = /\x60+/g;
      ticks.lastIndex = after;
      for (let close; (close = ticks.exec(text));) {
        if (close[0] !== token) continue;
        let code = text.slice(after, close.index).replaceAll('\n', ' ');
        if (code.startsWith(' ') && code.endsWith(' ') && /\S/u.test(code)) code = code.slice(1, -1);
        element = node('code', '', code);
        end = ticks.lastIndex;
        break;
      }
    } else if (token === '[' || token === '![' || token[0] === '<') {
      let label, target;
      if (token[0] === '<') label = target = token.slice(1, -1);
      else {
        markdownLink.lastIndex = start;
        const link = markdownLink.exec(text);
        if (link) {
          label = link[1];
          target = link[2].replace(/^<|>$/g, '');
          end = markdownLink.lastIndex;
        }
      }
      const href = links && token !== '![' && target && markdownUrl(target);
      if (href) {
        element = node('a');
        element.href = href;
        element.target = '_blank';
        element.rel = 'noopener noreferrer';
        appendMarkdownInline(element, label, depth + 1, false);
      } else if (target) {
        // Leave unsafe targets and image syntax visible without loading them.
        element = text.slice(start, end);
      }
    } else if (token.length <= 3 && (token[0] !== '~' || token === '~~') &&
               !exhaustedMarkers.has(token) && /^\S/u.test(text.slice(after, after + 1))) {
      const withinWord = token[0] === '_' && /[\p{L}\p{N}]/u.test(text[start - 1] ?? '');
      if (withinWord) continue;
      const close = closingEmphasis(text, token, after);
      if (close === -1) exhaustedMarkers.add(token);
      if (close !== -1) {
        const tag = token === '~~' ? 'del' : token.length === 1 ? 'em' : 'strong';
        element = node(tag);
        const content = token.length === 3 ? node('em') : element;
        if (content !== element) element.append(content);
        appendMarkdownInline(content, text.slice(after, close), depth + 1, links);
        end = close + token.length;
      }
    }
    if (element === undefined) continue;
    parent.append(text.slice(cursor, start), element);
    cursor = end;
  }
  if (cursor < text.length) parent.append(text.slice(cursor));
}

function tableCells(line) {
  const cells = line?.trim().split(/(?<!\\)\|/);
  if (!cells || cells.length < 2) return [];
  if (cells[0] === '') cells.shift();
  if (cells.at(-1) === '') cells.pop();
  return cells.map(cell => cell.trim());
}

function appendMarkdownTable(parent, lines, index) {
  const headings = tableCells(lines[index]);
  const alignment = tableCells(lines[index + 1]);
  if (!headings.length || alignment.length !== headings.length || alignment.some(cell => !/^:?-{3,}:?$/.test(cell))) return index;

  const wrapper = node('div', 'markdown-table');
  const table = node('table');
  const head = node('thead');
  const body = node('tbody');
  const row = (values, header) => {
    const result = node('tr');
    for (const [column, marker] of alignment.entries()) {
      const cell = node(header ? 'th' : 'td');
      if (header) cell.scope = 'col';
      if (marker.endsWith(':')) cell.dataset.align = marker.startsWith(':') ? 'center' : 'right';
      appendMarkdownInline(cell, values[column] ?? '');
      result.append(cell);
    }
    return result;
  };
  head.append(row(headings, true));
  index += 2;
  for (let cells; (cells = tableCells(lines[index])).length; index++) body.append(row(cells, false));
  table.append(head, body);
  wrapper.append(table);
  parent.append(wrapper);
  return index;
}

function appendMarkdownList(parent, lines, index, first, depth) {
  const ordered = /^\d/.test(first[2]);
  const list = node(ordered ? 'ol' : 'ul');
  if (ordered) list.start = Number.parseInt(first[2], 10);
  while (index < lines.length) {
    const marker = markdownItem.exec(lines[index]);
    if (!marker || marker[1] !== first[1] || /^\d/.test(marker[2]) !== ordered || markdownRule.test(lines[index])) break;

    const indent = ' '.repeat(marker[1].length + marker[2].length + marker[3].length);
    const contents = [marker[4]];
    index++;
    while (index < lines.length) {
      const line = lines[index];
      if (!line.trim()) {
        if (!lines[index + 1]?.startsWith(indent)) break;
        contents.push('');
      } else if (line.startsWith(indent)) contents.push(line.slice(indent.length));
      else break;
      index++;
    }
    while (index < lines.length && !lines[index].trim()) index++;

    const item = node('li');
    const task = /^\[([ xX])\][ \t]+(.*)$/.exec(contents[0]);
    if (task) {
      contents[0] = task[2];
      item.dataset.task = 'true';
    }
    appendMarkdownBlocks(item, contents, depth + 1);
    if (task) {
      const checkbox = node('input');
      checkbox.type = 'checkbox';
      checkbox.checked = task[1] !== ' ';
      checkbox.disabled = true;
      checkbox.setAttribute('aria-label', checkbox.checked ? 'Completed task' : 'Incomplete task');
      (item.firstElementChild ?? item).prepend(checkbox);
    }
    list.append(item);
  }
  parent.append(list);
  return index;
}

function appendMarkdownBlocks(parent, lines, depth = 0) {
  if (depth >= markdownDepthLimit) { parent.append(node('p', '', lines.join('\n'))); return; }
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) { index++; continue; }

    const fence = markdownFence.exec(line);
    if (fence) {
      const delimiter = fence[1];
      const close = new RegExp('^ {0,3}' + delimiter[0] + '{' + delimiter.length + ',}[ \\t]*$');
      const contents = [];
      const pre = node('pre');
      const language = fence[2].trim().split(/\s/u, 1)[0];
      if (/^[a-z0-9_+-]{1,32}$/i.test(language)) pre.dataset.language = language;
      while (++index < lines.length && !close.test(lines[index])) contents.push(lines[index]);
      pre.append(node('code', '', contents.join('\n')));
      parent.append(pre);
      index++;
      continue;
    }

    const heading = markdownHeading.exec(line);
    if (heading) {
      const element = node('h' + heading[1].length);
      appendMarkdownInline(element, (heading[2] ?? '').replace(/[ \t]+#+[ \t]*$/, '').trim());
      parent.append(element);
      index++;
      continue;
    }
    if (markdownRule.test(line)) { parent.append(node('hr')); index++; continue; }
    if (markdownQuote.test(line)) {
      const contents = [];
      while (markdownQuote.test(lines[index] ?? '')) contents.push(lines[index++].replace(markdownQuote, ''));
      const quote = node('blockquote');
      appendMarkdownBlocks(quote, contents, depth + 1);
      parent.append(quote);
      continue;
    }
    if (markdownIndent.test(line)) {
      const contents = [];
      while (markdownIndent.test(lines[index] ?? '')) contents.push(lines[index++].replace(markdownIndent, ''));
      const pre = node('pre');
      pre.append(node('code', '', contents.join('\n')));
      parent.append(pre);
      continue;
    }
    const item = markdownItem.exec(line);
    if (item) { index = appendMarkdownList(parent, lines, index, item, depth); continue; }
    const tableEnd = appendMarkdownTable(parent, lines, index);
    if (tableEnd !== index) { index = tableEnd; continue; }

    const paragraph = [lines[index++]];
    while (lines[index]?.trim() && ![markdownFence, markdownHeading, markdownRule, markdownUnderline, markdownQuote, markdownItem]
      .some(pattern => pattern.test(lines[index]))) paragraph.push(lines[index++]);
    const underline = markdownUnderline.exec(lines[index] ?? '');
    const element = node(underline ? (underline[1][0] === '=' ? 'h1' : 'h2') : 'p');
    appendMarkdownInline(element, paragraph.join('\n'));
    parent.append(element);
    if (underline) index++;
  }
}

function renderMarkdown(text) {
  const container = node('div', 'message-text');
  appendMarkdownBlocks(container, text.replace(/\r\n?/g, '\n').split('\n'));
  return container;
}

function renderMessageBody({ text, mentions }) {
  if (!mentions?.length) return renderMarkdown(text);
  const marker = '\uE000' + crypto.randomUUID() + ':';
  const labels = [];
  let source = '', cursor = 0;
  for (const [index, mention] of mentions.entries()) {
    labels.push(text.slice(mention.start, mention.end));
    source += text.slice(cursor, mention.start) + marker + index + '\uE001';
    cursor = mention.end;
  }
  const body = renderMarkdown(source + text.slice(cursor));
  const tokens = new RegExp(marker + '(\\d+)\uE001', 'gu');
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  const textNodes = [];
  while (walker.nextNode()) textNodes.push(walker.currentNode);
  for (const part of textNodes) {
    const replacements = [];
    let offset = 0;
    for (const match of part.data.matchAll(tokens)) {
      const { address } = mentions[Number(match[1])];
      const label = labels[Number(match[1])];
      const link = !part.parentElement.closest('code, a') && profileSession(address);
      replacements.push(part.data.slice(offset, match.index), link
        ? profileButton(address, label.slice(1), 'message-mention', label)
        : label);
      offset = match.index + match[0].length;
    }
    if (replacements.length) part.replaceWith(...replacements, part.data.slice(offset));
  }
  return body;
}

function messageRow(message, chat, continuation, localSender) {
  const authorName = nameFor(message.from, chat);
  const row = node('article', 'message-row');
  row.dataset.entry = messageKey(message);
  row.dataset.side = localSender(message.from) ? 'own' : 'peer';
  row.dataset.continuation = String(continuation);
  row.append(continuation
    ? node('span', 'message-avatar-space')
    : avatar(authorName, { identity: message.from || authorName, size: 'small' }));
  const bubble = node('div', 'bubble');
  const kind = messageKinds.get(message.kind);
  const human = authorKind(message) === 'human';
  if (!continuation || kind || human) {
    const heading = node('p', 'bubble-heading');
    if (!continuation) heading.append(profileSession(message.from)
      ? profileButton(message.from, authorName, 'message-author profile-trigger', authorName)
      : node('span', 'message-author', authorName));
    if (human) heading.append(node('span', 'message-client', 'Human'));
    if (kind) heading.append(node('span', 'message-kind', kind));
    bubble.append(heading);
  }
  if (typeof message.body?.text === 'string') bubble.append(renderMessageBody(message.body));
  if (message.attachments?.length) {
    const list = node('ul', 'attachments');
    list.setAttribute('aria-label', 'Attachments');
    for (const attachment of message.attachments) {
      const item = node('li', 'attachment');
      item.append(icon('file'), node('span', '', attachment.filename || 'Attachment'), node('span', 'attachment-size', sizeLabel(attachment.size_bytes)));
      list.append(item);
    }
    bubble.append(list);
  }
  const metadata = node('div', 'message-meta');
  const date = dateFor(message.created_at);
  if (date) {
    const time = node('time', '', timeFormat.format(date));
    time.dateTime = date.toISOString();
    time.title = date.toLocaleString();
    metadata.append(time);
  }
  if (statusLabels.has(message.status)) {
    const status = node('span', 'message-status', statusLabels.get(message.status));
    status.dataset.failed = String(message.status === 'rejected' || message.status === 'expired');
    metadata.append(status);
  }
  bubble.append(metadata);
  row.append(bubble);
  return row;
}

function latestButton() {
  const button = get('jump-latest');
  button.hidden = !state.thread?.newCount;
  if (state.thread?.newCount) {
    button.textContent = state.thread.newCount === 1 ? '1 new message' : state.thread.newCount + ' new messages';
  }
}

function renderHistory(thread, { follow = false } = {}) {
  if (thread !== state.thread) return;
  const chat = selectedChat();
  const operator = state.overview.operator?.address;
  const members = chat?.members ?? [];
  const viewingAsParticipant = Boolean(operator && (members.includes(operator) || chat?.operator_joined));
  const signature = JSON.stringify([thread.id, chat?.membership, viewingAsParticipant, thread.ready, thread.next, thread.error, thread.loadingEarlier,
    thread.messages.map(message => [messageKey(message), message.status, nameFor(message.from, chat), authorKind(message)])]);
  if (signature === thread.rendered) {
    latestButton();
    return;
  }
  thread.rendered = signature;
  const anchor = follow ? null : scrollAnchor();
  const focusedEarlier = document.activeElement?.id === 'load-earlier';
  const fragment = document.createDocumentFragment();
  if (thread.next) {
    const earlier = node('button', 'button button-quiet history-action', thread.loadingEarlier ? 'Loading…' : 'Load earlier messages');
    earlier.id = 'load-earlier';
    earlier.type = 'button';
    earlier.disabled = thread.loadingEarlier;
    fragment.append(earlier);
  }
  if (thread.error || !thread.messages.length) {
    const emptyHistory = chat?.membership === 'discoverable'
      ? 'No retained messages available.'
      : 'No messages in this conversation yet.';
    fragment.append(node('p', 'history-notice', thread.error || (thread.ready ? emptyHistory : 'Loading messages…')));
  }
  let previousDay;
  let previousAuthor;
  const localNode = state.overview.node_id + '/';
  const everybodyLocal = members.length > 0 && members.every(member => member.startsWith(localNode));
  const localSender = sender => {
    if (viewingAsParticipant) return sender === operator;
    if (everybodyLocal && chat?.kind === 'direct') return sender === members[0];
    return !everybodyLocal && typeof sender === 'string' && sender.startsWith(localNode);
  };
  for (const message of thread.messages) {
    const date = dateFor(message.created_at);
    const day = date?.toDateString();
    if (day !== previousDay && date) fragment.append(node('div', 'day-divider', dayLabel(date)));
    const continuation = day === previousDay && message.from === previousAuthor;
    fragment.append(messageRow(message, chat, continuation, localSender));
    previousDay = day;
    previousAuthor = message.from;
  }
  historyContent.replaceChildren(fragment);
  if (follow) historyPanel.scrollTop = historyPanel.scrollHeight;
  else restoreAnchor(anchor);
  if (focusedEarlier) get('load-earlier')?.focus({ preventScroll: true });
  latestButton();
}

function conversationPath(id, before) {
  const query = before ? '?' + new URLSearchParams({ before }) : '';
  return '/api/conversations/' + encodeURIComponent(id) + query;
}

function checkedPage(response) {
  if (!Array.isArray(response?.messages)) throw new Error('Invalid conversation');
  return { messages: response.messages, next: typeof response.next_cursor === 'string' ? response.next_cursor : null };
}

async function loadLatest(thread) {
  if (thread.draft || thread.loading) return;
  thread.loading = true;
  try {
    const { messages, next } = checkedPage(await request(conversationPath(thread.id)));
    if (thread !== state.thread) return;
    const follow = thread.followNext || !thread.ready || nearLatest();
    thread.followNext = false;
    const previous = new Set(thread.latest.map(messageKey));
    if (follow) thread.newCount = 0;
    else thread.newCount += messages.filter(message => !previous.has(messageKey(message))).length;
    if (thread.didPage || (thread.ready && !follow && next)) {
      const incoming = new Set(messages.map(messageKey));
      thread.older = uniqueMessages([...thread.older, ...thread.latest.filter(message => !incoming.has(messageKey(message)))]);
    } else if (!thread.didPage) thread.older = [];
    thread.latest = messages;
    thread.messages = uniqueMessages([...thread.older, ...messages]);
    if (!thread.didPage) thread.next = next;
    thread.ready = true;
    if (mobile.matches && workspace.dataset.pane === 'content') thread.revealed = true;
    thread.error = '';
    renderHistory(thread, { follow });
  } catch (error) {
    if (thread !== state.thread) return;
    if (error.status === 401) lock('Your browser session ended. Sign in with the reusable code.');
    else {
      thread.error = error.status === 404 ? 'This conversation is no longer available.' : 'Could not load messages. Retrying…';
      renderHistory(thread);
    }
  } finally {
    thread.loading = false;
  }
}

async function loadEarlier(thread) {
  if (!thread?.next || thread.loadingEarlier) return;
  thread.loadingEarlier = true;
  renderHistory(thread);
  try {
    const { messages, next } = checkedPage(await request(conversationPath(thread.id, thread.next)));
    if (thread !== state.thread) return;
    thread.older = uniqueMessages([...messages, ...thread.older]);
    thread.messages = uniqueMessages([...thread.older, ...thread.latest]);
    thread.next = next;
    thread.didPage = true;
    thread.error = '';
  } catch (error) {
    if (thread !== state.thread) return;
    if (error.status === 401) lock('Your browser session ended. Sign in with the reusable code.');
    else thread.error = 'Could not load earlier messages. Try again.';
  } finally {
    thread.loadingEarlier = false;
    renderHistory(thread);
  }
}

function switchView(view) {
  if (view === state.view) return;
  state.view = view;
  search.value = '';
  renderDirectory();
  renderSelection();
  if (state.thread) void loadLatest(state.thread);
}

function openSelection(key) {
  const revealing = mobile.matches && workspace.dataset.pane === 'list';
  if (state.view === 'chats') state.chatId = key;
  else state.sessionId = key;
  workspace.dataset.pane = 'content';
  renderDirectory();
  renderSelection();
  if (state.thread) void loadLatest(state.thread);
  if (revealing && state.thread?.ready && !state.thread.revealed) {
    historyPanel.scrollTop = historyPanel.scrollHeight;
    state.thread.revealed = true;
  }
  if (mobile.matches) {
    get('selection-name').tabIndex = -1;
    get('selection-name').focus({ preventScroll: true });
  }
}

function setDetails(open, returnFocus = false) {
  state.detailsOpen = open;
  updateDetails(state.view === 'chats' ? selectedChat() : null);
  if (open && compact.matches) get('details-close').focus();
  else if (!open && returnFocus) detailsToggle.focus();
}

get('login-form').addEventListener('submit', event => {
  event.preventDefault();
  const field = get('login-code');
  const token = field.value.trim();
  field.value = '';
  void signIn(token);
});

get('logout').addEventListener('click', async () => {
  const token = state.token;
  lock(signInInstructions);
  get('login-code').focus();
  if (token) {
    try { await request('/api/logout', { method: 'POST', token }); }
    catch { /* The browser has already discarded the session. */ }
  }
});

get('chats-tab').addEventListener('click', () => switchView('chats'));
get('sessions-tab').addEventListener('click', () => switchView('sessions'));
search.addEventListener('input', renderDirectory);
get('chat-filters').addEventListener('click', event => {
  const button = event.target.closest('button[data-filter]');
  if (!button) return;
  state.filter = button.dataset.filter;
  renderDirectory();
});

directory.addEventListener('click', event => {
  const button = event.target.closest('button[data-key]');
  if (button) openSelection(button.dataset.key);
});

get('session-profile').addEventListener('click', event => {
  const button = event.target.closest('button');
  if (!button) return;
  if (button.dataset.messageTo) startDirect(button.dataset.messageTo);
  else if (button.dataset.chat) openChat(button.dataset.chat);
});

get('details-content').addEventListener('click', event => {
  const button = event.target.closest('button[data-profile]');
  if (button) openProfile(button.dataset.profile);
});

get('join-button').addEventListener('click', () => void joinSelectedGroup());
composer.addEventListener('submit', event => {
  event.preventDefault();
  void sendSelectedMessage();
});
messageDraft.addEventListener('input', () => {
  const key = composer.dataset.draftKey;
  if (!key) return;
  updateDraftText(editDraft(key), messageDraft.value);
  renderComposer();
});
messageDraft.addEventListener('focus', renderMentionMenu);
messageDraft.addEventListener('click', renderMentionMenu);
messageDraft.addEventListener('keyup', renderMentionMenu);
messageDraft.addEventListener('blur', dismissMentionMenu);
mentionSuggestions.addEventListener('mousedown', event => event.preventDefault());
mentionSuggestions.addEventListener('click', event => {
  const option = event.target.closest('[data-index]');
  if (option) insertMention(Number(option.dataset.index));
});
messageDraft.addEventListener('keydown', event => {
  if (event.isComposing) return;
  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
    event.preventDefault();
    composer.requestSubmit();
  } else if (mentionMenu && ['ArrowDown', 'ArrowUp', 'Enter', 'Escape'].includes(event.key)) {
    event.preventDefault();
    if (event.key === 'Enter') insertMention(mentionMenu.index);
    else if (event.key === 'Escape') {
      dismissedMention = mentionMenu.context;
      dismissMentionMenu();
    } else {
      const { index, options } = mentionMenu;
      const step = event.key === 'ArrowDown' ? 1 : -1;
      highlightMention((index + step + options.length) % options.length, true);
    }
  }
});

get('back').addEventListener('click', () => {
  workspace.dataset.pane = 'list';
  const button = directory.querySelector('[aria-current="true"]');
  if (button) button.focus();
  else search.focus();
});

detailsToggle.addEventListener('click', () => setDetails(!state.detailsOpen));
get('details-close').addEventListener('click', () => setDetails(false, true));
get('details-backdrop').addEventListener('click', () => setDetails(false, true));
compact.addEventListener('change', () => {
  state.detailsOpen = !compact.matches;
  updateDetails(state.view === 'chats' ? selectedChat() : null);
});

historyContent.addEventListener('click', event => {
  const button = event.target.closest('button');
  if (button?.dataset.profile) openProfile(button.dataset.profile);
  else if (button?.id === 'load-earlier') void loadEarlier(state.thread);
});

historyPanel.addEventListener('scroll', () => {
  cancelAnimationFrame(announcementFrame);
  announcementFrame = requestAnimationFrame(() => {
    if (state.thread?.newCount && nearLatest()) {
      state.thread.newCount = 0;
      latestButton();
    }
  });
});

get('jump-latest').addEventListener('click', () => {
  historyPanel.scrollTop = historyPanel.scrollHeight;
  if (state.thread) state.thread.newCount = 0;
  historyPanel.focus({ preventScroll: true });
  latestButton();
});

document.addEventListener('keydown', event => {
  if (!state.overview) return;
  if (event.key === 'Escape' && !details.hidden && compact.matches) setDetails(false, true);
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    if (compact.matches && !details.hidden) setDetails(false);
    workspace.dataset.pane = 'list';
    search.focus();
  }
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && state.token) {
    clearTimeout(pollTimer);
    void refresh();
  }
});

const fragment = new URLSearchParams(location.hash.slice(1));
const startupCode = fragment.get('token');
if (location.hash) history.replaceState(null, '', location.pathname + location.search);
if (startupCode) void signIn(startupCode);
else if (state.token) void refresh(true);
else lock(signInInstructions);
