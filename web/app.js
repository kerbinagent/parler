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
const maxFiles = 8;
const maxFileBytes = 10 * 1024 ** 2;
const maxMessageBytes = 32 * 1024 ** 2;
const inlineImages = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp']);
const attachmentUrls = new Map();
const trayInput = get('file-input');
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

const iconPaths = {
  file: ['M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z', 'M14 3v5h5'],
  check: ['M5 12.5 9.5 17 19 7.5'],
  checks: ['M1.5 12.5 6 17l9.5-9.5', 'M11.5 16l1 1L22 7.5'],
  clock: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z', 'M12 7.5V12l3 2'],
  alert: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z', 'M12 7.5v5.5', 'M12 16.4v.1'],
  client: ['M4 17.5 10 12 4 6.5', 'M12.5 18.5H20'],
  host: ['M4 4.5h16v6H4z', 'M4 13.5h16v6H4z', 'M7.5 7.5h.1', 'M7.5 16.5h.1'],
  presence: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z', 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z'],
  address: ['M5 9h15', 'M4 15h15', 'M10.5 3.5 8.5 20.5', 'M15.5 3.5l-2 17'],
  download: ['M12 4v11.5', 'M7.5 11 12 15.5 16.5 11', 'M5 19.5h14'],
  close: ['m6 6 12 12', 'M18 6 6 18'],
  removeMember: ['M15.5 19.5v-1a4 4 0 0 0-4-4h-5a4 4 0 0 0-4 4v1', 'M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Z', 'M16 11h5.5'],
  task: ['M9 4.5H7a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-13a2 2 0 0 0-2-2h-2', 'M9 3.5h6v3H9z', 'M8.5 12h7', 'M8.5 16h5'],
};

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  for (const data of iconPaths[name] ?? []) {
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', data);
    svg.append(path);
  }
  return svg;
}

function tone(identity) {
  let shade = 0;
  for (const letter of identity) shade = (shade * 31 + letter.codePointAt(0)) % 7;
  return String(shade);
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

async function request(path, { method = 'GET', body, form, token = state.token } = {}) {
  const headers = {};
  if (token) headers.authorization = 'Bearer ' + token;
  if (body) headers['content-type'] = 'application/json';
  const response = await fetch(path, {
    method, headers, body: form ?? (body ? JSON.stringify(body) : undefined),
    cache: 'no-store', referrerPolicy: 'same-origin', signal: AbortSignal.timeout(form ? 120000 : 10000),
  });
  if (!response.ok) throw Object.assign(new Error('Request failed'), { status: response.status });
  return response.status === 204 ? null : response.json();
}

function mediaType(value) {
  return typeof value === 'string' ? value.split(';')[0].trim().toLowerCase() : '';
}

// Attachment bytes need the console bearer token, so they load through fetch
// into blob URLs that are cached per content hash and revoked on sign-out.
function attachmentUrl(hash) {
  if (!attachmentUrls.has(hash)) {
    const loading = fetch('/api/attachments/' + hash, {
      headers: { authorization: 'Bearer ' + state.token }, cache: 'no-store', referrerPolicy: 'same-origin',
    }).then(response => {
      if (!response.ok) throw Object.assign(new Error('Attachment unavailable'), { status: response.status });
      return response.blob();
    }).then(blob => URL.createObjectURL(blob));
    loading.catch(error => { if (error.status !== 404) attachmentUrls.delete(hash); });
    attachmentUrls.set(hash, loading);
  }
  return attachmentUrls.get(hash);
}

function releaseAttachments() {
  for (const loading of attachmentUrls.values()) loading.then(url => URL.revokeObjectURL(url), () => {});
  attachmentUrls.clear();
  for (const draft of state.drafts.values()) clearDraftFiles(draft);
  closeLightbox();
}

function clearDraftFiles(draft) {
  for (const item of draft.files ?? []) if (item.url) URL.revokeObjectURL(item.url);
  draft.files = [];
}

async function downloadAttachment(hash, name, card) {
  try {
    const link = document.createElement('a');
    link.href = await attachmentUrl(hash);
    link.download = name || 'attachment';
    document.body.append(link);
    link.click();
    link.remove();
  } catch (error) {
    // The file was cleared, or it is stored only on a paired computer.
    const caption = card?.querySelector('.attachment-size');
    if (caption) caption.textContent = error.status === 404 ? 'Not on this computer' : 'Could not download. Try again.';
  }
}

let lightbox;
function closeLightbox() {
  if (!lightbox) return;
  const { element, returnFocus } = lightbox;
  lightbox = undefined;
  element.remove();
  returnFocus?.focus({ preventScroll: true });
}

async function openLightbox(hash, name, returnFocus) {
  let url;
  try { url = await attachmentUrl(hash); } catch { return; }
  closeLightbox();
  const element = node('div', 'lightbox');
  element.setAttribute('role', 'dialog');
  element.setAttribute('aria-modal', 'true');
  element.setAttribute('aria-label', name || 'Image');
  const image = node('img');
  image.src = url;
  image.alt = name || 'Image';
  const bar = node('div', 'lightbox-bar');
  for (const [action, label] of [['download', 'Download'], ['close', 'Close']]) {
    const button = node('button', 'icon-button');
    button.type = 'button';
    button.dataset.action = action;
    button.setAttribute('aria-label', label);
    button.append(icon(action));
    bar.append(button);
  }
  element.append(image, bar);
  element.addEventListener('click', event => {
    if (event.target.closest('[data-action="download"]')) void downloadAttachment(hash, name);
    else closeLightbox();
  });
  document.body.append(element);
  lightbox = { element, returnFocus };
  bar.lastElementChild.focus();
}

// Confirmation before removing a group member. Sessions that Parler has not
// seen close get a warning, since they may still be running.
let dialog;
function closeDialog() {
  if (!dialog) return;
  const { element, returnFocus } = dialog;
  dialog = undefined;
  element.remove();
  if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
}

function trapFocus(panel) {
  panel.addEventListener('keydown', event => {
    if (event.key !== 'Tab') return;
    const focusable = [...panel.querySelectorAll('input:not(:disabled), button:not(:disabled)')].filter(item => item.offsetParent);
    const first = focusable[0], last = focusable.at(-1);
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  });
}

function lastSeen(session) {
  const date = dateFor(session?.last_seen_at);
  if (!date) return '';
  const minutes = Math.round((Date.now() - date.getTime()) / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return minutes + (minutes === 1 ? ' minute ago' : ' minutes ago');
  const hours = Math.round(minutes / 60);
  if (hours < 24) return hours + (hours === 1 ? ' hour ago' : ' hours ago');
  return 'on ' + dayFormat.format(date) + ' at ' + timeFormat.format(date);
}

function removalWarning(session, name) {
  if (session?.presence === 'closed') return '';
  if (!session) return `This host can't see ${name}'s session status, so it may still be running.`;
  if (session.presence === 'online') {
    return `${name} is online${session.activity === 'working' ? ' and working' : ''} right now. It may still be using this group.`;
  }
  const seen = lastSeen(session);
  return `${name} was last seen ${seen || 'a while ago'}. Its client may have exited without reporting it, or the session may come back.`;
}

function removalError(error) {
  if (error?.status === 401) return 'Your console sign-in expired. Sign in again.';
  if (error?.status === 409) return 'Choose a new owner first.';
  if (error?.status === 400) return 'Choose another current member as the new owner.';
  if (error?.status === 403) return 'This console can\'t remove members from this group.';
  if (error?.status === 404) return 'That session is no longer in this group.';
  if (error?.status === 503 || !error?.status) return 'Couldn\'t reach the host for this group. Try again when it\'s online.';
  return 'Couldn\'t remove this member. Try again.';
}

function openRemoval(chat, member, returnFocus) {
  closeDialog();
  const session = memberSession(chat, member);
  const name = nameFor(member, chat);
  const warning = removalWarning(session, name);
  const owner = member === chat.owner;
  const element = node('div', 'dialog-backdrop');
  const panel = node('div', 'dialog');
  panel.setAttribute('role', 'alertdialog');
  panel.setAttribute('aria-modal', 'true');
  panel.setAttribute('aria-labelledby', 'dialog-title');
  panel.setAttribute('aria-describedby', 'dialog-body');
  const heading = node('div', 'dialog-heading');
  const title = node('h2', '', 'Remove ' + name + '?');
  title.id = 'dialog-title';
  heading.append(avatar(name, { identity: member, size: 'medium', presence: session?.presence }), title);
  const body = node('p', 'dialog-body',
    `${name} will stop receiving messages in \u201c${displayChatTitle(chat)}\u201d. Messages it already sent stay in the history.`
    + (owner ? ` ${name} owns this group, so choose who owns it next. The new owner can invite and remove members.` : ''));
  body.id = 'dialog-body';
  panel.append(heading, body);
  // Removing the owner hands the group to another member.
  let newOwner = '';
  const picker = owner ? node('fieldset', 'owner-picker') : null;
  if (picker) {
    picker.append(node('legend', '', 'New owner'));
    const candidates = (chat.members ?? []).filter(entry => entry !== member);
    const eligible = candidates.filter(entry => memberSession(chat, entry)?.presence !== 'closed');
    if (!candidates.length) picker.append(node('p', 'owner-empty', 'There\u2019s no one else in this group to take over.'));
    for (const candidate of candidates) {
      const candidateSession = memberSession(chat, candidate);
      const candidateName = nameFor(candidate, chat);
      const closed = candidateSession?.presence === 'closed';
      const option = node('label', 'owner-option');
      const input = node('input');
      input.type = 'radio';
      input.name = 'new-owner';
      input.value = candidate;
      input.disabled = closed;
      if (eligible.length === 1 && eligible[0] === candidate) {
        input.checked = true;
        newOwner = candidate;
      }
      const copy = node('span', 'owner-copy');
      copy.append(node('span', 'owner-name', candidateName), node('span', 'owner-detail', memberDetail(candidateSession)));
      option.append(input, avatar(candidateName, { identity: candidate, size: 'small', presence: candidateSession?.presence }), copy);
      picker.append(option);
    }
    panel.append(picker);
  }
  if (warning) {
    const callout = node('div', 'dialog-warning');
    const copy = node('div');
    copy.append(node('strong', '', 'Not marked as closed yet'), node('span', '', warning));
    callout.append(icon('alert'), copy);
    panel.append(callout);
  }
  const failure = node('p', 'dialog-error');
  failure.setAttribute('role', 'alert');
  failure.hidden = true;
  const actions = node('div', 'dialog-actions');
  const cancel = node('button', 'button button-text', 'Cancel');
  cancel.type = 'button';
  cancel.dataset.dismiss = '';
  const confirmLabel = warning ? 'Remove anyway' : 'Remove';
  const confirm = node('button', 'button button-danger', confirmLabel);
  confirm.type = 'button';
  confirm.disabled = owner && !newOwner;
  picker?.addEventListener('change', event => {
    newOwner = event.target.value;
    confirm.disabled = false;
  });
  actions.append(cancel, confirm);
  panel.append(failure, actions);
  element.append(panel);

  const epoch = state.epoch;
  async function submit() {
    if (owner && !newOwner) return;
    cancel.disabled = confirm.disabled = true;
    if (picker) picker.disabled = true;
    confirm.textContent = 'Removing\u2026';
    failure.hidden = true;
    try {
      const result = await request('/api/groups/remove', {
        method: 'POST', body: { group_id: chat.group_id, member, ...(owner && { new_owner: newOwner }) },
      });
      if (epoch !== state.epoch) return;
      const current = state.overview?.conversations.find(item => item.id === chat.id);
      if (current && Array.isArray(result?.members)) current.members = result.members;
      if (current && typeof result?.owner === 'string') current.owner = result.owner;
      closeDialog();
      renderSelection();
      refreshAfterAction();
    } catch (error) {
      if (epoch !== state.epoch || dialog?.element !== element) return;
      failure.textContent = removalError(error);
      failure.hidden = false;
      cancel.disabled = false;
      confirm.disabled = owner && !newOwner;
      if (picker) picker.disabled = false;
      confirm.textContent = confirmLabel;
    }
  }
  element.addEventListener('click', event => {
    if (event.target === element && !confirm.disabled) closeDialog();
  });
  cancel.addEventListener('click', closeDialog);
  confirm.addEventListener('click', () => void submit());
  trapFocus(panel);
  document.body.append(element);
  dialog = { element, returnFocus };
  const firstChoice = picker?.querySelector('input:checked') ?? picker?.querySelector('input:not(:disabled)');
  (firstChoice ?? (warning || confirm.disabled ? cancel : confirm)).focus();
}

const fileCount = count => count.toLocaleString() + (count === 1 ? ' file' : ' files');
const dayCount = count => count === 1 ? '1 day' : count.toLocaleString() + ' days';

// Settings for this computer's daemon. Clearing files can't be undone, so both
// clearing now and turning on automatic clearing ask first when files would go.
function openSettings(returnFocus) {
  closeDialog();
  const epoch = state.epoch;
  const element = node('div', 'dialog-backdrop');
  const panel = node('div', 'dialog');
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-modal', 'true');
  panel.setAttribute('aria-labelledby', 'dialog-title');
  const heading = node('div', 'dialog-heading');
  const title = node('h2', '', 'Settings');
  title.id = 'dialog-title';
  heading.append(title);
  const section = node('h3', 'settings-section', 'Attachments');
  const usage = node('p', 'dialog-body', 'Checking storage\u2026');
  const ageRow = node('label', 'settings-row');
  const days = node('input', 'settings-days');
  days.type = 'number';
  days.min = '1';
  days.max = '3650';
  days.step = '1';
  days.required = true;
  days.value = '7';
  days.inputMode = 'numeric';
  ageRow.append(node('span', '', 'Clear files older than'), days, node('span', '', 'days'));
  const autoRow = node('label', 'settings-row settings-check');
  const auto = node('input');
  auto.type = 'checkbox';
  autoRow.append(auto, node('span', '', 'Keep clearing automatically'));
  const preview = node('p', 'settings-note');
  preview.setAttribute('role', 'status');
  const failure = node('p', 'dialog-error');
  failure.setAttribute('role', 'alert');
  failure.hidden = true;
  const actions = node('div', 'dialog-actions');
  const dismiss = node('button', 'button button-text', 'Close');
  dismiss.type = 'button';
  dismiss.dataset.dismiss = '';
  const act = node('button', 'button button-danger', 'Clear files');
  act.type = 'button';
  actions.append(dismiss, act);
  panel.append(heading, section, usage, ageRow, autoRow, preview, failure, actions);
  element.append(panel);

  let storage, pending = '', busy = false, note = '', lookup = 0;
  const current = () => epoch === state.epoch && dialog?.element === element;
  const age = () => days.validity.valid ? days.valueAsNumber : null;
  // With automatic clearing on, a new age is a new setting to save.
  const unsaved = () => !pending && auto.checked && matches() && age() !== storage.auto_clear_days;
  const matches = () => storage && storage.clearable.days === age();

  function render() {
    const ready = matches(), clearable = ready ? storage.clearable : null;
    if (storage) {
      usage.textContent = storage.files
        ? `${fileCount(storage.files)} (${sizeLabel(storage.bytes)}) stored on this computer. There is no size limit.`
        : 'No files stored on this computer. There is no size limit.';
    }
    days.disabled = busy || !!pending || !storage;
    auto.disabled = busy || !!pending || !ready;
    dismiss.disabled = busy;
    dismiss.textContent = pending ? 'Cancel' : 'Close';
    act.disabled = busy || !(clearable?.files || unsaved());
    act.textContent = busy ? 'Working\u2026' : pending ? (clearable ? 'Delete ' + fileCount(clearable.files) : 'Delete')
      : unsaved() ? 'Save' : clearable?.files ? 'Clear ' + fileCount(clearable.files) : 'Clear files';
    preview.dataset.confirm = String(!!pending);
    if (pending) {
      preview.textContent = `This permanently deletes ${fileCount(clearable.files)} (${sizeLabel(clearable.bytes)}) from this computer`
        + (pending === 'auto' ? `, then keeps deleting files once they are ${dayCount(clearable.days)} old.` : '.')
        + ' Messages stay in the chat.';
    } else if (age() === null) preview.textContent = 'Enter a number of days from 1 to 3,650.';
    else if (note) preview.textContent = note;
    else if (clearable) {
      preview.textContent = (clearable.files
        ? `${fileCount(clearable.files)} (${sizeLabel(clearable.bytes)}) can be cleared.`
        : `No files older than ${dayCount(clearable.days)} can be cleared.`)
        + ' Files in messages that are still waiting to be delivered or read are kept.';
    } else preview.textContent = '';
  }

  function failed(error, text) {
    if (!current()) return;
    if (error.status === 401) { lock('Your browser session ended. Sign in with the reusable code.'); return; }
    failure.textContent = text;
    failure.hidden = false;
  }

  async function load(first = false) {
    const wanted = first ? 7 : age(), id = ++lookup;
    if (wanted === null) return;
    try {
      let result = await request('/api/storage?days=' + wanted);
      if (first && result.auto_clear_days && result.auto_clear_days !== wanted) {
        result = await request('/api/storage?days=' + result.auto_clear_days);
      }
      if (!current() || id !== lookup) return;
      storage = result;
      if (first) {
        days.value = String(result.clearable.days);
        auto.checked = result.auto_clear_days !== null;
      }
      failure.hidden = true;
    } catch (error) { if (id === lookup) failed(error, 'Could not check storage. Close this and try again.'); }
    if (current()) render();
  }

  async function apply(kind) {
    busy = true;
    failure.hidden = true;
    render();
    try {
      const chosen = age();
      if (kind !== 'clear') await request('/api/storage/auto', { method: 'POST', body: { auto_clear_days: kind === 'auto' ? chosen : null } });
      const cleared = kind === 'off' ? null : await request('/api/storage/clear', { method: 'POST', body: { older_than_days: chosen } });
      note = kind === 'off' ? 'Automatic clearing is off. Files are kept until you clear them.'
        : (cleared.files ? `Cleared ${fileCount(cleared.files)} (${sizeLabel(cleared.bytes)}).` : '')
          + (kind === 'auto' ? ` Files will be cleared once they are ${dayCount(chosen)} old.` : '');
    } catch (error) { failed(error, 'That did not finish. Try again.'); }
    if (!current()) return;
    busy = false;
    pending = '';
    await load();
    if (!current()) return;
    auto.checked = storage.auto_clear_days !== null;
    render();
    dismiss.focus();
  }

  // Ask first when files would be deleted right away.
  function choose(kind) {
    if (!matches()) return;
    note = '';
    if (storage.clearable.files) { pending = kind; render(); dismiss.focus(); }
    else if (kind === 'auto') void apply(kind);
  }

  function back() {
    if (busy) return;
    if (!pending) { closeDialog(); return; }
    pending = '';
    auto.checked = storage.auto_clear_days !== null;
    if (auto.checked && age() !== storage.auto_clear_days) {
      days.value = String(storage.auto_clear_days);
      void load();
    }
    render();
    act.focus();
  }

  days.addEventListener('input', () => { note = ''; render(); void load(); });
  auto.addEventListener('change', () => { if (auto.checked) choose('auto'); else void apply('off'); });
  act.addEventListener('click', event => {
    // The second half of a double click must not confirm a deletion.
    if (event.detail > 1) return;
    if (pending) void apply(pending); else choose(unsaved() ? 'auto' : 'clear');
  });
  dismiss.addEventListener('click', back);
  element.addEventListener('click', event => { if (event.target === element) back(); });
  trapFocus(panel);
  document.body.append(element);
  dialog = { element, returnFocus };
  render();
  dismiss.focus();
  void load(true);
}

function lock(message) {
  closeDialog();
  releaseAttachments();
  state.epoch++;
  state.busy = false;
  state.refreshAgain = false;
  saveSession(null);
  clearTimeout(pollTimer);
  cancelAnimationFrame(announcementFrame);
  workspace.hidden = true;
  workspace.dataset.pane = 'list';
  setMenu(false);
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
  get('connection-state').textContent = retrying ? 'Reconnecting…' : 'Connected';
  get('connection-banner').hidden = !retrying;
  workspace.dataset.connection = retrying ? 'retrying' : 'live';
}

function setMenu(open) {
  get('menu').hidden = !open;
  get('menu-toggle').setAttribute('aria-expanded', String(open));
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
  const ended = chat?.ended_members?.includes(address) ? 'Ended session ' + address.split('/').at(-1).slice(0, 8) : '';
  return alias || state.sessions.get(address)?.title || ended || address || 'Session';
}

// A member whose session no longer exists on this host, such as one retired
// when the session directory filled, is closed for good.
function memberSession(chat, member) {
  const session = state.sessions.get(member);
  if (session || !chat?.ended_members?.includes(member)) return session;
  return { address: member, presence: 'closed', ended: true };
}

function memberDetail(session) {
  if (session?.ended) return 'session ended';
  return session ? presenceDisplay(session).toLocaleLowerCase() + ' \u00b7 ' + clientDisplay(session) : 'session';
}

function authorKind(message) {
  return message.author_kind ?? state.sessions.get(message.from)?.client_kind;
}

function clientDisplay(session) {
  return clients.get(session?.client_kind) ?? 'Agent';
}

function presenceAccent(session) {
  return session?.presence === 'online' && session.address !== state.overview?.operator?.address;
}

function presenceDisplay(session) {
  if (session?.presence === 'closed') return 'Closed';
  if (session?.address && session.address === state.overview?.operator?.address) return 'You';
  if (session?.presence === 'stale') return 'Last seen ' + (lastSeen(session) || 'earlier');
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
  const children = title.trim().split(/[\s_/·-]+/u).filter(part => /[\p{L}\p{N}]/u.test(part)).slice(0, 2);
  const initials = children.map(part => [...part.replace(/^[^\p{L}\p{N}]+/u, '')][0]?.toUpperCase()).join('') || '•';
  const result = node('span', 'avatar' + (size ? ' avatar-' + size : ''), initials);
  result.dataset.tone = tone(identity);
  if (group) result.dataset.group = 'true';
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
  return Boolean(operator?.address && session && session.address !== operator.address && session.can_message !== false);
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

function plainPreview(text) {
  if (typeof text !== 'string') return '';
  return text.replace(/^ {0,3}(?:#{1,6}[ \t]+|>[ \t]?|[-+*][ \t]+(?:\[[ xX]\][ \t]+)?)/gmu, '')
    .replace(/(\*\*|__|~~|\x60+)/gu, '')
    .replace(/!?\[([^\]\n]+)\]\([^)\n]*\)/gu, '$1')
    .replace(/\s+/gu, ' ').trim();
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
    const preview = plainPreview(item.last_message?.text);
    let subtitle = 'Direct chat';
    let author = '';
    let accent = false;
    if (sessionView) {
      subtitle = presenceDisplay(item) + ' · ' + clientDisplay(item) + (item.host_label ? ' · ' + item.host_label : '');
      accent = presenceAccent(item);
    } else if (item.draft) subtitle = 'New direct message';
    else if (item.kind === 'group' && item.membership === 'discoverable' && !preview) subtitle = item.operator_joined ? 'Joined group' : 'Discoverable group';
    else if (preview) {
      const from = item.last_message.from;
      subtitle = preview;
      if (from === state.overview?.operator?.address) author = 'You';
      else if (from !== directRecipient(item)) author = nameFor(from, item) + (authorKind(item.last_message) === 'human' ? ' (Human)' : '');
    }
    else if (item.kind === 'group') subtitle = (item.members?.length ?? 0) + ' members';
    const extra = sessionView
      ? [item.task_summary, item.address]
      : (item.members ?? []).map(member => nameFor(member, item));
    const haystack = [title, author, subtitle, ...extra].join(' ').toLocaleLowerCase();
    if (!words.every(word => haystack.includes(word))) continue;
    rows.push({
      key, title, subtitle, author, accent,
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
  const searchLabel = sessionView ? 'Search sessions' : 'Search chats';
  get('search-label').textContent = searchLabel;
  for (const folder of get('chat-filters').querySelectorAll('button')) {
    const pressed = folder.dataset.view === 'sessions' ? sessionView : !sessionView && folder.dataset.filter === state.filter;
    folder.setAttribute('aria-pressed', String(pressed));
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
    const description = node('span', 'row-description');
    if (row.author) description.append(node('span', 'row-author', row.author + ': '));
    description.append(row.subtitle);
    if (row.accent) description.dataset.accent = 'true';
    copy.append(heading, description);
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
  if (chat.kind !== 'group') {
    const recipient = state.sessions.get(directRecipient(chat));
    if (recipient) return { text: presenceDisplay(recipient).toLocaleLowerCase(), accent: presenceAccent(recipient) };
    return { text: chat.draft ? 'new direct message' : 'private chat between agents', accent: false };
  }
  const count = chat.members?.length ?? 0;
  const online = (chat.members ?? []).filter(member => presenceAccent(state.sessions.get(member))).length;
  let text = count + (count === 1 ? ' member' : ' members');
  if (online) text += ', ' + online + ' online';
  if (chat.membership === 'discoverable' && !chat.operator_joined) text = 'discoverable group · ' + text;
  return { text, accent: false };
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
  const summary = showingChat ? chatSummary(selected)
    : { text: presenceDisplay(selected).toLocaleLowerCase() + ' · ' + clientDisplay(selected), accent: presenceAccent(selected) };
  const subtitle = summary.text;
  const profileChats = showingChat ? [] : chatList().filter(chat => chat.members?.includes(identity));
  const signature = JSON.stringify([state.view, identity, title, subtitle, !showingChat && selected,
    !showingChat && canMessage(selected), profileChats.map(chat => [chat.id, displayChatTitle(chat)])]);
  if (state.selectionKey !== signature) {
    state.selectionKey = signature;
    const presence = showingChat ? state.sessions.get(directRecipient(selected))?.presence : selected.presence;
    get('heading-avatar').replaceChildren(avatar(title, { identity, size: 'medium', group: selected.kind === 'group', presence }));
    get('selection-name').textContent = title;
    get('selection-subtitle').textContent = subtitle;
    get('selection-subtitle').dataset.accent = String(summary.accent);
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

function infoRow(list, iconName, label, value, mono = false) {
  if (!value) return;
  const row = node('div', 'info-row');
  if (mono) row.dataset.mono = 'true';
  const copy = node('div', 'info-copy');
  copy.append(node('span', 'info-value', value), node('span', 'info-label', label));
  row.append(icon(iconName), copy);
  list.append(row);
}

function renderProfile(session, chats) {
  const profile = get('session-profile');
  const column = node('div', 'profile-column');
  const title = session.title || session.address;
  const hero = node('section', 'profile-card profile-hero');
  const status = node('p', '', presenceDisplay(session).toLocaleLowerCase());
  status.dataset.accent = String(presenceAccent(session));
  hero.append(avatar(title, { identity: session.address, size: 'large', presence: session.presence }), node('h2', '', title), status);
  if (canMessage(session)) {
    const message = node('button', 'button button-primary', 'Send message');
    message.type = 'button';
    message.dataset.messageTo = session.address;
    message.setAttribute('aria-label', 'Message ' + nameFor(session.address));
    hero.append(message);
  }
  const info = node('section', 'profile-card');
  info.setAttribute('aria-label', 'Session details');
  infoRow(info, 'task', 'Current task', session.task_summary);
  infoRow(info, 'client', 'Client', clientDisplay(session));
  infoRow(info, 'host', 'Host', session.host_label || (session.address.split('/')[0] === state.overview.node_id ? state.overview.label : 'Paired host'));
  infoRow(info, 'presence', 'Presence', presenceDisplay(session));
  infoRow(info, 'address', 'Address', session.address, true);
  const active = node('section', 'profile-card');
  active.append(node('h2', 'detail-heading', 'Conversations'));
  if (!chats.length) active.append(node('p', 'profile-empty', 'No conversations yet.'));
  else {
    const list = node('ul', 'member-list');
    for (const chat of chats) {
      const entry = node('li');
      const name = displayChatTitle(chat);
      const button = node('button', 'member');
      button.type = 'button';
      button.dataset.chat = chat.id;
      const copy = node('span', 'member-copy');
      const summary = chatSummary(chat);
      copy.append(node('span', 'member-name', name), node('span', 'member-subtitle', chat.kind === 'group' ? summary.text : 'direct chat'));
      button.append(avatar(name, { identity: chat.id, size: 'medium', group: chat.kind === 'group' }), copy);
      entry.append(button);
      list.append(entry);
    }
    active.append(list);
  }
  column.append(hero, info, active);
  profile.replaceChildren(column);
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

  const operator = state.overview?.operator?.address;
  const members = (chat.members ?? []).map(member => {
    const session = memberSession(chat, member);
    return { member, name: nameFor(member, chat), presence: session?.presence, accent: presenceAccent(session),
      detail: (member === chat.owner ? 'owner · ' : '') + memberDetail(session),
      removable: Boolean(chat.can_remove && member !== operator) };
  });
  const title = displayChatTitle(chat);
  const overview = chatSummary(chat);
  const signature = JSON.stringify([chat.id, title, chat.kind, chat.message_count, overview, members]);
  if (signature === state.detailsKey) return;
  state.detailsKey = signature;
  get('details-title').textContent = chat.kind === 'group' ? 'Group info' : 'Chat info';
  const summary = node('section', 'detail-summary');
  const presence = state.sessions.get(directRecipient(chat))?.presence;
  summary.append(avatar(title, { identity: chat.id, size: 'large', group: chat.kind === 'group', presence }), node('h3', '', title));
  const facts = [overview.text];
  if (Number.isSafeInteger(chat.message_count)) {
    const count = chat.message_count;
    facts.push(count + (count === 1 ? ' message' : ' messages'));
  }
  summary.append(node('p', '', facts.join(' · ')));
  const section = node('section', 'detail-section');
  const list = node('ul', 'member-list');
  for (const member of members) {
    const entry = node('li', 'member-row');
    entry.dataset.presence = member.presence ?? 'unknown';
    const button = profileButton(member.member, member.name, 'member');
    const text = node('span', 'member-copy');
    const detail = node('span', 'member-subtitle', member.detail);
    detail.dataset.accent = String(member.accent);
    text.append(node('span', 'member-name', member.name), detail);
    button.append(avatar(member.name, { identity: member.member, size: 'medium', presence: member.presence }), text);
    entry.append(button);
    if (member.removable) {
      const remove = node('button', 'icon-button member-remove');
      remove.type = 'button';
      remove.dataset.removeMember = member.member;
      remove.setAttribute('aria-label', 'Remove ' + member.name + ' from the group');
      remove.title = 'Remove from group';
      remove.append(icon('removeMember'));
      entry.append(remove);
    }
    list.append(entry);
  }
  const count = members.length;
  section.append(node('h3', 'detail-heading', count + (count === 1 ? ' member' : ' members')));
  const closed = members.filter(member => member.removable && member.presence === 'closed').length;
  if (closed) {
    section.append(node('p', 'member-note', closed === 1
      ? 'One member\u2019s session is closed. New messages wait for it to reopen. Remove it if it won\u2019t come back.'
      : closed + ' members\u2019 sessions are closed. New messages wait for them to reopen. Remove any that won\u2019t come back.'));
  }
  section.append(list);
  get('details-content').replaceChildren(summary, section);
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
    messageDraft.placeholder = 'Message';
    get('send-message').disabled = sending || (!messageDraft.value.trim() && !info?.files?.length);
    get('attach-button').disabled = sending;
    get('send-message-label').textContent = sending ? 'Sending…' : 'Send';
  }
  renderTray(canCompose ? info : undefined);
  const feedback = get('chat-feedback');
  feedback.dataset.failed = String(Boolean(info?.failed));
  feedback.textContent = info?.feedback || '';
  renderMentionMenu();
}

function renderTray(draft) {
  const tray = get('attachment-tray');
  const files = draft?.files ?? [];
  const signature = JSON.stringify([composer.dataset.draftKey, files.map(item => item.id), draft?.pending]);
  if (tray.dataset.signature === signature) return;
  tray.dataset.signature = signature;
  tray.hidden = !files.length;
  tray.replaceChildren(...files.map(item => {
    const entry = node('li', 'tray-item');
    if (item.url) {
      const image = node('img', 'tray-image');
      image.src = item.url;
      image.alt = item.name;
      entry.append(image);
    } else {
      const card = node('div', 'tray-file');
      const badge = node('span', 'attachment-icon');
      badge.append(icon('file'));
      const copy = node('span', 'attachment-copy');
      copy.append(node('span', 'attachment-name', item.name), node('span', 'attachment-size', sizeLabel(item.file.size)));
      card.append(badge, copy);
      entry.append(card);
    }
    const remove = node('button', 'tray-remove');
    remove.type = 'button';
    remove.dataset.remove = item.id;
    remove.disabled = Boolean(draft.pending);
    remove.setAttribute('aria-label', 'Remove ' + item.name);
    remove.append(icon('close'));
    entry.append(remove);
    return entry;
  }));
}

function uploadName(file, pasted) {
  let name = String(file.name || '');
  if (pasted && (!name || /^image\.[a-z0-9]+$/iu.test(name))) {
    const stamp = new Date().toISOString().slice(0, 19).replace(/[T:]/gu, '-');
    name = 'pasted-image-' + stamp + '.' + (mediaType(file.type).split('/')[1] || 'png').replace(/[^a-z0-9]/gu, '');
  }
  name = name.replace(/[\u0000-\u001f\u007f/\\]/gu, '_').trim();
  if ([...name].length > 200) name = [...name].slice(-200).join('');
  return !name || name === '.' || name === '..' ? 'attachment' : name;
}

function addFiles(files, { pasted = false } = {}) {
  const target = actionTarget();
  if (!target || target.needsJoin || !files.length) return;
  const draft = editDraft(target.key);
  if (draft.pending) return;
  draft.files ??= [];
  const problems = [];
  for (const file of files) {
    if (draft.files.length >= maxFiles) {
      problems.push('You can send up to ' + maxFiles + ' files at once.');
      break;
    }
    if (file.size > maxFileBytes) {
      problems.push((file.name || 'That file') + ' is larger than 10 MB.');
      continue;
    }
    draft.files.push({
      id: uuid(), file, name: uploadName(file, pasted),
      url: inlineImages.has(mediaType(file.type)) ? URL.createObjectURL(file) : '',
    });
  }
  Object.assign(draft, { feedback: problems[0] ?? '', failed: problems.length > 0 });
  renderComposer();
  messageDraft.focus({ preventScroll: true });
}

function removeFile(id) {
  const draft = state.drafts.get(composer.dataset.draftKey);
  const index = draft?.files?.findIndex(item => item.id === id) ?? -1;
  if (index < 0 || draft.pending) return;
  const [item] = draft.files.splice(index, 1);
  if (item.url) URL.revokeObjectURL(item.url);
  renderComposer();
  messageDraft.focus({ preventScroll: true });
}

// Over plain HTTP on a tailnet (WireGuard-encrypted, but not a browser "secure
// context"), crypto.subtle and crypto.randomUUID are missing; these fall back.
function uuid() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  if (globalThis.crypto?.getRandomValues) crypto.getRandomValues(bytes);
  else for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  bytes[6] = bytes[6] & 0x0f | 0x40;
  bytes[8] = bytes[8] & 0x3f | 0x80;
  const hex = [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256Bytes(input) {
  const length = input.length, total = Math.ceil((length + 9) / 64) * 64;
  const data = new Uint8Array(total);
  data.set(input);
  data[length] = 0x80;
  const view = new DataView(data.buffer);
  view.setUint32(total - 8, Math.floor(length / 0x20000000));
  view.setUint32(total - 4, length * 8 >>> 0);
  const hash = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const words = new Uint32Array(64);
  const rotate = (value, bits) => value >>> bits | value << (32 - bits);
  for (let offset = 0; offset < total; offset += 64) {
    for (let i = 0; i < 16; i++) words[i] = view.getUint32(offset + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotate(words[i - 15], 7) ^ rotate(words[i - 15], 18) ^ words[i - 15] >>> 3;
      const s1 = rotate(words[i - 2], 17) ^ rotate(words[i - 2], 19) ^ words[i - 2] >>> 10;
      words[i] = words[i - 16] + s0 + words[i - 7] + s1;
    }
    let [a, b, c, d, e, f, g, h] = hash;
    for (let i = 0; i < 64; i++) {
      const t1 = h + (rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25)) + (e & f ^ ~e & g) + SHA256_K[i] + words[i] >>> 0;
      const t2 = (rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22)) + (a & b ^ a & c ^ b & c) >>> 0;
      h = g; g = f; f = e; e = d + t1 >>> 0; d = c; c = b; b = a; a = t1 + t2 >>> 0;
    }
    hash[0] += a; hash[1] += b; hash[2] += c; hash[3] += d; hash[4] += e; hash[5] += f; hash[6] += g; hash[7] += h;
  }
  return [...hash].map(word => word.toString(16).padStart(8, '0')).join('');
}

async function sha256Hex(file) {
  const bytes = await file.arrayBuffer();
  if (!globalThis.crypto?.subtle) return sha256Bytes(new Uint8Array(bytes));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return [...digest].map(byte => byte.toString(16).padStart(2, '0')).join('');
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
  if (error.status === 413) return 'This message or its files are too large. Remove something and try again.';
  if (error.status === 507) return 'This computer\u2019s disk is full. Clear old attachments in Settings or free up space, then try again.';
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
  if (!target || target.needsJoin) return;
  const draft = editDraft(target.key);
  const files = draft.files ?? [];
  if (draft.pending || (!messageDraft.value.trim() && !files.length)) return;
  const text = messageDraft.value;
  const mentions = draft.mentions;
  const epoch = state.epoch;
  if (files.reduce((sum, item) => sum + item.file.size, 0) > maxMessageBytes) {
    Object.assign(draft, { feedback: 'Files in one message can total at most 32 MB.', failed: true });
    renderComposer();
    return;
  }
  Object.assign(draft, { value: text, pending: 'send', feedback: '', failed: false });
  renderComposer();
  try {
    const destination = target.to ? { to: target.to } : { group_id: target.group_id };
    const input = { ...destination, text, ...(target.group_id && mentions.length && { mentions }) };
    let response;
    if (files.length) {
      const attachments = await Promise.all(files.map(async item => ({
        id: item.id, filename: item.name, media_type: (mediaType(item.file.type) || 'application/octet-stream').slice(0, 128),
        size_bytes: item.file.size, sha256: await sha256Hex(item.file),
      })));
      const form = new FormData();
      form.append('envelope', new Blob([JSON.stringify({ ...input, attachments })], { type: 'application/json' }), 'envelope.json');
      for (const item of files) form.append('attachment:' + item.id, item.file, 'file');
      response = await request('/api/messages', { method: 'POST', form });
    } else response = await request('/api/messages', { method: 'POST', body: input });
    if (epoch !== state.epoch) return;
    if (draft.value === text && draft.mentions === mentions) {
      draft.value = '';
      draft.mentions = [];
      if (composer.dataset.draftKey === target.key) messageDraft.value = '';
    }
    if (draft.files === files) clearDraftFiles(draft);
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
  if (bytes >= 1024 ** 3) return (bytes / 1024 ** 3).toLocaleString(undefined, { maximumFractionDigits: 1 }) + ' GB';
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
  const marker = '\uE000' + uuid() + ':';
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

function attachmentCard(attachment, hash) {
  const name = attachment.filename || 'Attachment';
  const card = node(hash ? 'button' : 'div', 'attachment');
  if (hash) {
    card.type = 'button';
    card.dataset.download = hash;
    card.dataset.filename = name;
    card.setAttribute('aria-label', 'Download ' + name);
  }
  const badge = node('span', 'attachment-icon');
  badge.append(icon(hash ? 'download' : 'file'));
  const copy = node('span', 'attachment-copy');
  copy.append(node('span', 'attachment-name', name), node('span', 'attachment-size', sizeLabel(attachment.size_bytes)));
  card.append(badge, copy);
  return card;
}

const statusIcons = new Map([
  ['queued', 'clock'], ['retry', 'clock'], ['persisted_remote', 'check'],
  ['acknowledged', 'checks'], ['expired', 'alert'], ['rejected', 'alert'],
]);

function nameList(addresses, chat) {
  const names = addresses.map(address => nameFor(address, chat));
  if (names.length > 3) return names.slice(0, 2).join(', ') + ' and ' + (names.length - 2) + ' others';
  return names.length > 1 ? names.slice(0, -1).join(', ') + ' and ' + names.at(-1) : names[0];
}

// Says who missed a message. The status icon shows only the best outcome.
function deliveryNote(message, chat) {
  const recipient = chat?.kind === 'direct' ? chat.members?.find(member => member !== message.from) : undefined;
  const deliveries = message.deliveries ?? (recipient ? [{ to: recipient, status: message.status }] : []);
  const withStatus = test => deliveries.filter(test).map(({ to }) => to);
  const missed = message.deliveries ? withStatus(({ status }) => status === 'rejected') : [];
  const unread = message.deliveries ? withStatus(({ status }) => status === 'expired') : [];
  const waiting = withStatus(({ to, status }) => ['queued', 'retry', 'persisted_remote'].includes(status)
    && state.sessions.get(to)?.presence === 'closed');
  if (!missed.length && !unread.length && !waiting.length) return null;
  const read = message.deliveries ? withStatus(({ status }) => status === 'acknowledged') : [];
  const parts = [];
  if (read.length) parts.push('read by ' + nameList(read, chat));
  if (waiting.length) parts.push('waiting for ' + nameList(waiting, chat) + ' to reopen');
  if (unread.length) parts.push('expired unread by ' + nameList(unread, chat));
  if (missed.length) parts.push('not delivered to ' + nameList(missed, chat));
  const text = parts.join(' \u00b7 ');
  return { text: text[0].toLocaleUpperCase() + text.slice(1), failed: missed.length > 0 || unread.length > 0 };
}

function messageRow(message, chat, { first, last, own, showName, showAvatar }) {
  const authorName = nameFor(message.from, chat);
  const row = node('article', 'message-row');
  row.dataset.entry = messageKey(message);
  row.dataset.side = own ? 'own' : 'peer';
  row.dataset.first = String(first);
  row.dataset.last = String(last);
  if (showAvatar) {
    row.append(last
      ? avatar(authorName, { identity: message.from || authorName, size: 'small' })
      : node('span', 'message-avatar-space'));
  }
  const bubble = node('div', 'bubble');
  const kind = messageKinds.get(message.kind);
  const human = !own && authorKind(message) === 'human';
  if ((first && showName) || kind || (first && human)) {
    const heading = node('p', 'bubble-heading');
    if (first && showName) {
      const author = profileSession(message.from)
        ? profileButton(message.from, authorName, 'message-author profile-trigger', authorName)
        : node('span', 'message-author', authorName);
      author.dataset.tone = tone(message.from || authorName);
      heading.append(author);
    }
    if (first && human) heading.append(node('span', 'message-chip', 'Human'));
    if (kind) {
      const chip = node('span', 'message-chip', kind);
      chip.dataset.kind = message.kind;
      heading.append(chip);
    }
    bubble.append(heading);
  }
  // Media leads and the text follows as its caption, as in messenger apps.
  const body = typeof message.body?.text === 'string' && message.body.text.trim() ? renderMessageBody(message.body) : null;
  if (message.attachments?.length) {
    const list = node('ul', 'attachments');
    list.setAttribute('aria-label', 'Attachments');
    for (const attachment of message.attachments) {
      const item = node('li');
      const name = attachment.filename || 'Attachment';
      const hash = typeof attachment.sha256 === 'string' && /^[a-f0-9]{64}$/.test(attachment.sha256) ? attachment.sha256 : '';
      if (hash && inlineImages.has(mediaType(attachment.media_type))) {
        const photo = node('button', 'attachment-photo');
        photo.type = 'button';
        photo.dataset.photo = hash;
        photo.dataset.filename = name;
        photo.setAttribute('aria-label', 'Open image ' + name);
        const image = node('img');
        image.alt = name;
        image.decoding = 'async';
        photo.append(image);
        item.append(photo);
        attachmentUrl(hash).then(url => {
          // Keep the view pinned to the newest message as images gain height.
          const pinned = nearLatest();
          image.addEventListener('load', () => { if (pinned) historyPanel.scrollTop = historyPanel.scrollHeight; }, { once: true });
          image.src = url;
        }, () => item.replaceChildren(attachmentCard(attachment, '')));
      } else item.append(attachmentCard(attachment, hash));
      list.append(item);
    }
    bubble.append(list);
  }
  if (body) bubble.append(body);
  const delivery = own ? deliveryNote(message, chat) : null;
  const note = delivery && node('p', 'delivery-note', delivery.text);
  if (note) {
    note.dataset.failed = String(delivery.failed);
    bubble.append(note);
  }
  const metadata = node('div', 'message-meta');
  const date = dateFor(message.created_at);
  if (date) {
    const time = node('time', '', timeFormat.format(date));
    time.dateTime = date.toISOString();
    time.title = date.toLocaleString();
    metadata.append(time);
  }
  const showStatus = own && statusLabels.has(message.status);
  if (showStatus) {
    const status = node('span', 'message-status');
    status.append(icon(statusIcons.get(message.status)));
    status.title = statusLabels.get(message.status);
    status.setAttribute('role', 'img');
    status.setAttribute('aria-label', statusLabels.get(message.status));
    status.dataset.failed = String(message.status === 'rejected' || message.status === 'expired');
    metadata.append(status);
  }
  // Reserve room on the last text line so the time sits inside the bubble,
  // bottom-right, without overlapping the message.
  const lastBlock = note ?? body?.lastElementChild;
  const inline = lastBlock?.tagName === 'P';
  const spacer = node(inline ? 'span' : 'div', 'meta-spacer');
  spacer.setAttribute('aria-hidden', 'true');
  if (inline) spacer.dataset.width = showStatus ? 'status' : 'time';
  (inline ? lastBlock : bubble).append(spacer);
  bubble.append(metadata);
  row.append(bubble);
  return row;
}

function latestButton() {
  const button = get('jump-latest');
  const count = state.thread?.newCount ?? 0;
  button.hidden = !count;
  get('jump-badge').textContent = count ? String(count) : '';
  button.setAttribute('aria-label', count === 1 ? '1 new message' : count + ' new messages');
}

function renderHistory(thread, { follow = false } = {}) {
  if (thread !== state.thread) return;
  const chat = selectedChat();
  const operator = state.overview.operator?.address;
  const members = chat?.members ?? [];
  const viewingAsParticipant = Boolean(operator && (members.includes(operator) || chat?.operator_joined));
  const signature = JSON.stringify([thread.id, chat?.membership, viewingAsParticipant, thread.ready, thread.next, thread.error, thread.loadingEarlier, thread.missing,
    thread.messages.map(message => [messageKey(message), message.status, nameFor(message.from, chat), authorKind(message), deliveryNote(message, chat)])]);
  if (signature === thread.rendered) {
    latestButton();
    return;
  }
  thread.rendered = signature;
  const anchor = follow ? null : scrollAnchor();
  const focusedEarlier = document.activeElement?.id === 'load-earlier';
  const fragment = document.createDocumentFragment();
  if (thread.next) {
    const earlier = node('button', 'history-action', thread.loadingEarlier ? 'Loading…' : 'Load earlier messages');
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
  const dayOf = message => dateFor(message.created_at)?.toDateString();
  const isGroup = chat?.kind === 'group';
  for (const [index, message] of thread.messages.entries()) {
    const date = dateFor(message.created_at);
    const day = date?.toDateString();
    if (day !== previousDay && date) fragment.append(node('div', 'day-divider', dayLabel(date)));
    const next = thread.messages[index + 1];
    const first = !(day === previousDay && message.from === previousAuthor);
    const last = !next || next.from !== message.from || dayOf(next) !== day;
    const own = localSender(message.from);
    // Like a messenger: names and avatars identify peers in groups; your own
    // side and a one-to-one chat you take part in need neither.
    const showName = viewingAsParticipant ? isGroup && !own : true;
    const showAvatar = isGroup && !own;
    fragment.append(messageRow(message, chat, { first, last, own, showName, showAvatar }));
    previousDay = day;
    previousAuthor = message.from;
  }
  if (thread.missing) fragment.append(node('p', 'history-notice', thread.missing));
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
  const missing = Array.isArray(response.unavailable_hosts) ? response.unavailable_hosts.filter(host => typeof host === 'string') : [];
  return { messages: response.messages, next: typeof response.next_cursor === 'string' ? response.next_cursor : null, missing };
}

function missingNotice(hosts) {
  if (!hosts.length) return '';
  const names = hosts.length === 1 ? hosts[0] : hosts.slice(0, -1).join(', ') + ' and ' + hosts.at(-1);
  return 'Some messages may be missing. Couldn\u2019t load the copies held by ' + names + '.';
}

async function loadLatest(thread) {
  if (thread.draft || thread.loading) return;
  thread.loading = true;
  try {
    const { messages, next, missing } = checkedPage(await request(conversationPath(thread.id)));
    if (thread !== state.thread) return;
    thread.missing = missingNotice(missing);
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

get('open-settings').addEventListener('click', () => {
  setMenu(false);
  openSettings(get('menu-toggle'));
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

search.addEventListener('input', renderDirectory);
get('chat-filters').addEventListener('click', event => {
  const button = event.target.closest('button');
  if (!button) return;
  if (button.dataset.view === 'sessions') {
    switchView('sessions');
    return;
  }
  state.filter = button.dataset.filter;
  if (state.view === 'chats') renderDirectory();
  else switchView('chats');
});

get('menu-toggle').addEventListener('click', event => {
  event.stopPropagation();
  setMenu(get('menu').hidden);
});
document.addEventListener('click', event => {
  if (!get('menu').hidden && !get('menu').contains(event.target)) setMenu(false);
});
get('header-info').addEventListener('click', () => {
  if (state.view === 'chats' && selectedChat()) setDetails(!state.detailsOpen);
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
  const remove = event.target.closest('button[data-remove-member]');
  const chat = selectedChat();
  if (remove && chat?.can_remove) {
    openRemoval(chat, remove.dataset.removeMember, remove);
    return;
  }
  const button = event.target.closest('button[data-profile]');
  if (button) openProfile(button.dataset.profile);
});

get('join-button').addEventListener('click', () => void joinSelectedGroup());
get('attach-button').addEventListener('click', () => trayInput.click());
trayInput.addEventListener('change', () => {
  addFiles([...trayInput.files]);
  trayInput.value = '';
});
get('attachment-tray').addEventListener('click', event => {
  const button = event.target.closest('button[data-remove]');
  if (button) removeFile(button.dataset.remove);
});
const carriesFiles = event => [...(event.dataTransfer?.types ?? [])].includes('Files');
const canAttach = () => state.view === 'chats' && !composer.hidden;
let dragDepth = 0;
get('content').addEventListener('dragenter', event => {
  if (!carriesFiles(event) || !canAttach()) return;
  event.preventDefault();
  dragDepth++;
  get('drop-zone').hidden = false;
});
get('content').addEventListener('dragover', event => {
  if (!carriesFiles(event) || !canAttach()) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'copy';
});
get('content').addEventListener('dragleave', event => {
  if (!carriesFiles(event)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) get('drop-zone').hidden = true;
});
get('content').addEventListener('drop', event => {
  dragDepth = 0;
  get('drop-zone').hidden = true;
  if (!carriesFiles(event) || !canAttach()) return;
  event.preventDefault();
  addFiles([...event.dataTransfer.files]);
});
// Dropping a file elsewhere must not navigate away from the console.
document.addEventListener('dragover', event => { if (carriesFiles(event)) event.preventDefault(); });
document.addEventListener('drop', event => { if (carriesFiles(event)) event.preventDefault(); });
document.addEventListener('paste', event => {
  const files = [...(event.clipboardData?.files ?? [])];
  if (!files.length || !canAttach()) return;
  if (event.target !== messageDraft && event.target.closest?.('input, textarea')) return;
  addFiles(files, { pasted: true });
  if (!event.clipboardData.getData('text/plain')) event.preventDefault();
});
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
  if (event.key === 'Enter' && !event.shiftKey && !event.altKey && !mentionMenu) {
    // Enter sends and Shift+Enter starts a new line, as in messenger apps.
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
  if (button?.dataset.photo) void openLightbox(button.dataset.photo, button.dataset.filename, button);
  else if (button?.dataset.download) void downloadAttachment(button.dataset.download, button.dataset.filename, button);
  else if (button?.dataset.profile) openProfile(button.dataset.profile);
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
  if (event.key === 'Escape' && dialog) {
    if (!dialog.element.querySelector('[data-dismiss]:disabled')) closeDialog();
    return;
  }
  if (event.key === 'Escape' && lightbox) {
    closeLightbox();
    return;
  }
  if (event.key === 'Escape' && !get('menu').hidden) {
    setMenu(false);
    get('menu-toggle').focus();
    return;
  }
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
