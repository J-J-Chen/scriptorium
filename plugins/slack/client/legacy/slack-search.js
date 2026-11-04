// Dedicated Ask Slack page. In-memory research outlives surface navigation;
// durable history saves answers and sources in the identity-scoped local store.
import { renderSlackSearch, renderSlackSearchHistory } from './slack-search-view.js';
import { copyText } from '/js/core/util.js';
import { integrationOffNotice } from '/js/core/integrations.js';
import { slackAppLinkClick } from './slack-app-open.js';

const el = (name) => document.getElementById(`slackSearch${name}`);
const state = {
  open: false, mode: 'answer', phase: 'ready', status: null, searchAccess: null, identityKey: null,
  matches: [], selectedId: null, answer: null, answerSourceIds: new Set(),
  requestId: null, snapshot: null, nextCursor: null, loadingMore: false,
  priorQuestions: [], history: [], historyBusy: false, historyError: '', error: '', retryAt: 0, booting: false,
  verifying: false, connectionError: '', savedResultAt: null, historyWarning: '', historyNote: '',
};
let generation = 0;
let visit = 0;
let work = null;
let boot = null;
let historyWork = null;
let historyRead = 0;
let retryTimer = null;
let previousFocus = null;
let entryFocus = null;
let covered = [];
let initialized = false;
const channelNames = new Map();
const userNames = new Map();
// id -> label from this identity's people directory (memory only). Sources whose
// server sender name is missing or still the raw id read the known name instead.
const userLabels = new Map();
const actions = {
  select: selectSource, ask: () => void ask(), rerun, loadHistory,
  openConversation,
  retryConnection: () => void loadStatus(),
  removeHistory: (id) => void mutateHistory('/remove', { id }),
  clearHistory: () => void mutateHistory('/clear', {}),
  copy: (text) => copyText(text).then(() => announce('Link copied.')).catch(() => announce('Could not copy the link.')),
  // The source's Open in Slack: the desktop app first, its https permalink as
  // the fallback; a modified click keeps the browser's new tab.
  openInSlack: (match, url, event) => slackAppLinkClick(event, {
    conversationId: match?.channelId, ts: match?.ts, threadTs: match?.threadTs,
  }, url),
  userLabel: (id) => userLabels.get(id) || '',
};
function announce(message) { el('Live').textContent = message; }
function render() { if (state.open) renderSlackSearch(state, actions); }
function release(requestId) {
  if (!requestId) return;
  void fetch('/api/slack/search/release', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ requestId }), keepalive: true,
  }).catch(() => {});
}
function clearEvidence() {
  generation += 1;
  if (el('Return')) el('Return').hidden = true;
  work?.abort(); work = null;
  release(state.requestId);
  Object.assign(state, { matches: [], selectedId: null, answer: null,
    answerSourceIds: new Set(), requestId: null, snapshot: null, priorQuestions: [], nextCursor: null,
    loadingMore: false, phase: 'ready', error: '', answerExpired: false, sourceIdsUsed: null, searchAccess: null,
    research: null, savedResultAt: null, historyWarning: '', historyNote: '' });
}
async function json(path, { body, signal } = {}) {
  const response = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST', signal,
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  let payload;
  try { payload = await response.json(); } catch { payload = {}; }
  if (!response.ok || payload.ok === false) {
    // A plugin or feature stub's error is { code, feature, reason }, not text.
    const stub = payload.error && typeof payload.error === 'object' ? payload.error : null;
    const text = !stub ? payload.error : stub.feature === 'askSlack' ? 'Answers need the Codex CLI, which this install does not have.'
      : /^plugin_(feature_)?disabled$/.test(stub.code) ? 'Slack search is turned off on this install.' : 'Slack is unavailable right now.';
    const error = new Error(text || `Request failed (${response.status}).`);
    Object.assign(error, { code: stub ? stub.code : payload.code, status: response.status, identityKey: payload.identityKey,
      retryAfterMs: Number(payload.retryAfterMs) || Number(response.headers.get('retry-after')) * 1000 || 0 });
    throw error;
  }
  return payload;
}
// Navigation only hides the view. Supersession, cancellation and identity
// changes own the lifetime of a search, including its automatic answer step.
function current(token, identity) { return token === generation && identity === state.identityKey; }
function verifyIdentity(payload) {
  if (payload.identityKey && state.identityKey && payload.identityKey !== state.identityKey) {
    const error = new Error('Slack connection changed. Search again.');
    error.code = 'slack_identity_changed';
    throw error;
  }
}
function fail(error) {
  if (error.name === 'AbortError') return;
  if (['slack_auth_required', 'slack_search_access', 'not_configured'].includes(error.code)) {
    visit += 1; historyRead += 1; boot?.abort(); historyWork?.abort();
    clearConnection(); state.status = { configured: false };
    state.error = error.message; render(); return;
  }
  if (error.code === 'search_expired') state.answerExpired = true;
  if (error.code === 'slack_identity_changed' ||
      (error.identityKey && state.identityKey && error.identityKey !== state.identityKey)) {
    resetIdentity();
    return;
  }
  state.error = error.message || 'The request could not be completed.';
  if (error.retryAfterMs > 0) {
    state.retryAt = Date.now() + error.retryAfterMs;
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => { state.retryAt = 0; if (state.open) render(); }, error.retryAfterMs);
  }
  state.phase = state.matches.length ? 'results' : 'error';
  state.loadingMore = false;
  render();
}
function coverPreviousSurface() {
  previousFocus = entryFocus?.isConnected ? entryFocus : document.activeElement;
  entryFocus = null;
  const surfaces = [['slackMessagesView', 'Messages'], ['linearPlanView', 'Plan'], ['linearInboxView', 'Linear'], ['reviewsView', 'Reviews'], ['requestsView', 'Requests']];
  const prior = surfaces.find(([id]) => document.getElementById(id)?.hidden === false);
  el('Back').textContent = `← Back to ${prior ? prior[1] : 'workspace'}`;
  covered = [...document.querySelectorAll('.app-shell > main, .app-shell > section, .app-shell > div')]
    .filter((node) => node !== el('View') && node.id !== 'toastStack')
    .map((node) => ({ node, visibility: node.style.visibility, inert: node.inert }));
  // Keep every layout box intact, especially xterm's geometry. The inert flag
  // also makes the existing Messages read-visibility gate return false.
  for (const item of covered) {
    item.node.dataset.slackSearchCovered = 'true'; item.node.style.visibility = 'hidden'; item.node.inert = true;
  }
}
export function openSlackSearch() {
  if (state.open) { el('Query').focus(); return; }
  // Slack off (/api/config integrations, 2.9c): `?` toasts instead of opening.
  if (!integrationOffNotice('slack')) return;
  coverPreviousSurface();
  state.open = true; document.body.classList.add('slack-search-open');
  visit += 1;
  el('View').hidden = false;
  el('Toggle').setAttribute('aria-pressed', 'true');
  el('Toggle').classList.add('active');
  el('Back').focus();
  window.dispatchEvent(new CustomEvent('service-view:changed'));
  void loadStatus();
}
export function closeSlackSearch({ restoreFocus = true } = {}) {
  if (!state.open) return;
  state.open = false; document.body.classList.remove('slack-search-open'); visit += 1;
  historyRead += 1;
  // Stop only the view's refreshes. Keep work, evidence, drafts and cooldowns
  // so returning to Ask Slack resumes the same question without another run.
  boot?.abort(); historyWork?.abort();
  state.historyBusy = false; state.booting = false;
  toggleHistory(false);
  el('View').hidden = true;
  el('Toggle').classList.remove('active'); el('Toggle').setAttribute('aria-pressed', 'false');
  for (const item of covered) {
    delete item.node.dataset.slackSearchCovered; item.node.style.visibility = item.visibility;
    item.node.inert = item.node.id === 'slackMessagesView' ? item.node.classList.contains('is-verifying') : item.inert;
  }
  covered = [];
  window.dispatchEvent(new CustomEvent('service-view:changed'));
  render();
  if (restoreFocus) {
    const target = previousFocus?.isConnected && !previousFocus.closest('[inert]') && previousFocus.getClientRects().length
      ? previousFocus : document.querySelector('#keyboardSink');
    target?.focus({ preventScroll: true });
  }
}
async function loadStatus() {
  boot?.abort(); boot = new AbortController();
  const token = visit, signal = boot.signal;
  state.booting = true; state.verifying = true; state.connectionError = ''; render();
  try {
    const payload = await json('/api/slack/search/status', { signal });
    if (!state.open || token !== visit) return;
    // Retained private content is revealed only after the connection and its
    // grants are checked again. A transient status failure keeps it masked.
    if (state.status && (payload.identityKey !== state.identityKey || accessKey(payload) !== accessKey(state.status))) clearConnection();
    state.status = payload; state.identityKey = payload.identityKey || null;
    state.verifying = false;
    if (!payload.configured) state.error = 'Connect Slack to get started.';
    else if (payload.searchable === false) state.error = 'Enable the search:read.public user permission to get started.';
    void loadHistoryList(signal, token).then(() => { if (state.open && token === visit) render(); });
    if (payload.configured) void loadSuggestions(signal, token);
  } catch (error) {
    if (state.open && token === visit && error.name !== 'AbortError') {
      if (['slack_identity_changed', 'slack_auth_required', 'slack_search_access', 'not_configured'].includes(error.code)) fail(error);
      else state.connectionError = error.message || 'The Slack connection could not be checked.';
    }
  } finally {
    if (state.open && token === visit) {
      state.booting = false; render();
      if (!state.verifying && document.activeElement === el('Back')) el('Query').focus();
    }
  }
}
function accessKey(status) {
  return JSON.stringify([status.configured, status.searchable, status.capabilitiesKnown, [...(status.channelTypes || [])].sort()]);
}
async function loadHistoryList(signal, token = visit) {
  const read = ++historyRead;
  try {
    const payload = await json('/api/slack/search/history', { signal });
    if (!state.open || token !== visit || read !== historyRead) return;
    verifyIdentity(payload);
    state.history = Array.isArray(payload.entries) ? payload.entries.slice(0, 50) : [];
    state.historyError = '';
  } catch (error) {
    if (!state.open || token !== visit || read !== historyRead || error.name === 'AbortError') return;
    if (error.code === 'slack_identity_changed') { resetIdentity(); return; }
    if (['slack_auth_required', 'slack_search_access', 'not_configured'].includes(error.code)) { fail(error); return; }
    state.historyError = 'Recent questions could not be loaded.';
  }
}
function clearConnection() {
  clearEvidence();
  state.identityKey = null; state.history = []; state.status = null; state.historyBusy = false;
  state.historyError = ''; state.booting = false; state.verifying = false; state.connectionError = '';
  clearTimeout(retryTimer); state.retryAt = 0;
  restoredPriorQuestions = [];
  channelNames.clear(); userNames.clear(); userLabels.clear();
  el('Channels').replaceChildren(); el('People').replaceChildren();
  el('Query').value = ''; el('Followup').value = ''; fillFilters({});
}
function resetIdentity() {
  visit += 1; historyRead += 1;
  boot?.abort(); historyWork?.abort(); clearConnection();
  if (state.open) { announce('Slack connection changed. Previous search content cleared.'); void loadStatus(); }
}
function populateOptions(id, entries, names) {
  const options = [];
  names.clear();
  for (const [value, label] of entries) {
    if (!value || names.has(label)) continue;
    names.set(label, value); names.set(value, value);
    const option = document.createElement('option'); option.value = label; option.label = value;
    options.push(option);
  }
  el(id).replaceChildren(...options);
}
async function loadSuggestions(signal, token) {
  const identity = state.identityKey;
  const requests = [
    json('/api/slack/messages/conversations?limit=100', { signal }),
    json('/api/slack/messages/directory', { signal }),
  ];
  const results = await Promise.allSettled(requests);
  if (!state.open || token !== visit || identity !== state.identityKey || signal.aborted) return;
  const conversations = results[0].status === 'fulfilled' ? results[0].value.conversations : [];
  const users = results[1].status === 'fulfilled' ? results[1].value.users : [];
  const types = new Set(state.status?.channelTypes || ['public_channel']);
  populateOptions('Channels', (conversations || []).filter((c) => {
    if (c.isIm || c.isMpim || ['im', 'mpim'].includes(c.type) || !/^[CG]/.test(c.id)) return false;
    if (c.isPrivate || c.type === 'private_channel') return types.has('private_channel');
    return types.has('public_channel') && /^C/.test(c.id) && (c.type === 'channel' || c.isPrivate === false);
  }).map((c) => [c.id, `${c.isPrivate || c.type === 'private_channel' ? 'Private · ' : ''}#${c.name || c.id}`]), channelNames);
  populateOptions('People', (users || []).map((u) => [u.id, `@${u.displayName || u.realName || u.name || u.id}`]), userNames);
  // A failed read keeps the labels already known for this identity (fail-open);
  // clearConnection drops them on an identity change.
  if (results[1].status === 'fulfilled') {
    userLabels.clear();
    for (const u of users || []) {
      const label = u?.displayName || u?.realName || u?.name;
      if (typeof u?.id === 'string' && label) userLabels.set(u.id, label);
    }
  }
  // Repaint only when a shown sender actually gains a name, so a late directory
  // does not rebuild the result list (and its focus) for nothing.
  const healed = (m) => (!m?.userName || m.userName === m.userId) && userLabels.has(m?.userId);
  if (state.matches.some((m) => healed(m) || (Array.isArray(m.context) && m.context.some(healed)))) render();
}
function readFilters() {
  const channelInput = el('Channel').value.trim(), fromInput = el('From').value.trim();
  const channel = channelNames.get(channelInput) || channelInput;
  const from = userNames.get(fromInput) || fromInput;
  if (channel && !/^[CG][A-Z0-9]+$/.test(channel)) throw new Error('Choose a channel from the list, or paste its Slack channel ID. Leave this filter empty to include DMs.');
  if (/^G/.test(channel) && !state.status?.channelTypes?.includes('private_channel')) throw new Error('Private-channel search is not enabled for this connection.');
  if (from && !/^[UW][A-Z0-9]+$/.test(from)) throw new Error('Choose a sender from the list, or paste their Slack user ID.');
  const after = el('After').value, before = el('Before').value;
  if (after && before && after >= before) throw new Error('The start date must come before the end date.');
  return { channel, from, after, before };
}
function fillFilters(filters) {
  el('Channel').value = filters.channel || ''; el('From').value = filters.from || '';
  el('After').value = filters.after || ''; el('Before').value = filters.before || '';
  el('Date').value = filters.after || filters.before ? 'custom' : 'all';
  el('CustomDates').hidden = el('Date').value !== 'custom';
}
function changeDates() {
  const value = el('Date').value;
  el('CustomDates').hidden = value !== 'custom';
  if (value === 'custom') return;
  el('Before').value = '';
  if (value === 'all') { el('After').value = ''; return; }
  const date = new Date(); date.setDate(date.getDate() - Number(value));
  el('After').value = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
function normalizeMatches(matches) {
  return (Array.isArray(matches) ? matches : []).filter((m) => m && typeof m.id === 'string' && typeof m.text === 'string')
    .map((m) => ({ ...m, context: Array.isArray(m.context) ? m.context.filter((c) => typeof c?.text === 'string') : [] }));
}
function boundPriorQuestions(questions) {
  const kept = questions.filter((q) => typeof q === 'string' && q.trim()).map((q) => q.slice(0, 4000)).slice(-4);
  while (kept.length && kept.join('\n').length > 8000) kept.shift();
  return kept;
}
async function search({ followup = false, more = false } = {}) {
  if (state.verifying || state.booting || !state.status?.configured || state.status?.searchable === false || state.retryAt > Date.now() || (more && state.loadingMore)) return;
  let snapshot;
  try {
    if (more) {
      if (!state.snapshot || !state.nextCursor || ['searching', 'answering'].includes(state.phase)) return;
      snapshot = { ...state.snapshot, cursor: state.nextCursor };
    } else {
      const query = (followup ? el('Followup') : el('Query')).value.trim();
      if (!query) return;
      const priorQuestions = boundPriorQuestions(followup && state.snapshot ? [...state.snapshot.priorQuestions, state.snapshot.query] : restoredPriorQuestions);
      snapshot = { query, filters: followup ? { ...state.snapshot.filters } : readFilters(), mode: followup ? 'answer' : state.mode, priorQuestions };
      clearEvidence(); state.snapshot = snapshot; state.priorQuestions = [...snapshot.priorQuestions]; state.mode = snapshot.mode;
      el('Query').value = query; el('Followup').value = ''; toggleHistory(false);
    }
  } catch (error) { state.error = error.message; render(); return; }
  const token = generation, identity = state.identityKey;
  work?.abort(); work = new AbortController();
  const signal = work.signal;
  state.error = ''; state.loadingMore = more; state.phase = more ? 'results' : 'searching'; render();
  try {
    const payload = await json('/api/slack/search', { body: snapshot, signal });
    if (!current(token, identity)) { if (payload.requestId !== state.requestId) release(payload.requestId); return; }
    verifyIdentity(payload);
    if (payload.coverage) state.searchAccess = { coverage: payload.coverage, channelTypes: payload.channelTypes, missingScopes: payload.missingScopes };
    if (state.requestId && state.requestId !== payload.requestId) release(state.requestId);
    state.requestId = payload.requestId;
    const matches = more ? new Map(state.matches.map((m) => [m.id, m])) : new Map();
    normalizeMatches(payload.matches).forEach((m) => { if (!matches.has(m.id)) matches.set(m.id, m); });
    state.matches = [...matches.values()]; state.nextCursor = payload.nextCursor || null;
    state.selectedId ||= state.matches[0]?.id || null;
    state.loadingMore = false; state.phase = state.matches.length ? 'results' : 'empty';
    state.historyWarning = String(payload.historyWarning || '');
    render();
    if (state.open) void loadHistoryList(boot?.signal).then(() => { if (state.open && current(token, identity)) renderSlackSearchHistory(state, actions); });
    if (!more && snapshot.mode === 'answer') await ask(token, identity);
  } catch (error) { if (current(token, identity)) fail(error); }
}
async function ask(token = generation, identity = state.identityKey) {
  if (!state.requestId || state.retryAt > Date.now() || state.loadingMore || state.phase === 'answering') return;
  work?.abort(); work = new AbortController();
  const requestId = state.requestId;
  const signal = work.signal;
  state.phase = 'answering'; state.error = ''; state.savedResultAt = null; state.historyNote = ''; render();
  try {
    const payload = await json('/api/slack/ask', { body: { requestId }, signal });
    if (!current(token, identity) || requestId !== state.requestId || signal.aborted) return;
    verifyIdentity(payload);
    if (!Array.isArray(payload.answer?.paragraphs)) throw new Error('The answer could not be read. Try again.');
    // Research can discover new sources or expand a previously retrieved
    // source's context. Preserve citation order while accepting server evidence.
    const matches = new Map(state.matches.map((match) => [match.id, match]));
    normalizeMatches(payload.matches).forEach((match) => matches.set(match.id, match));
    state.matches = [...matches.values()];
    state.selectedId ||= state.matches[0]?.id || null;
    const sourceIds = Array.isArray(payload.sourceIdsUsed) ? payload.sourceIdsUsed : [...matches.keys()];
    state.answerSourceIds = new Set(sourceIds.filter((id) => matches.has(id)));
    state.sourceIdsUsed = Array.isArray(payload.sourceIdsUsed) ? [...state.answerSourceIds] : null;
    state.answer = { ...payload.answer, paragraphs: payload.answer.paragraphs.filter((p) => typeof p?.text === 'string') };
    state.research = payload.research || null;
    state.historyWarning = String(payload.historyWarning || '');
    state.phase = 'results'; render();
    if (state.open) void loadHistoryList(boot?.signal).then(() => { if (state.open && current(token, identity)) renderSlackSearchHistory(state, actions); });
  } catch (error) { if (current(token, identity) && requestId === state.requestId && !signal.aborted) fail(error); }
}
function rerun() {
  if (!state.snapshot) return;
  el('Query').value = state.snapshot.query; fillFilters(state.snapshot.filters);
  restoredPriorQuestions = [...state.snapshot.priorQuestions]; state.mode = state.snapshot.mode;
  void search();
}
function cancel() {
  generation += 1; work?.abort(); work = null;
  state.loadingMore = false; state.phase = state.matches.length ? 'results' : 'ready';
  state.error = ''; render(); announce('Search canceled.');
}
function selectSource(id) {
  if (!state.matches.some((m) => m.id === id)) return;
  const focused = document.activeElement;
  const focusClass = ['slack-search-result', 'slack-search-citation', 'slack-search-source-button']
    .find((name) => focused?.classList.contains(name));
  state.selectedId = id; render();
  if (focusClass) {
    [...el('View').querySelectorAll(`.${focusClass}`)].find((node) => node.dataset.sourceId === id)?.focus({ preventScroll: true });
  }
  el('Context').querySelector('.is-match')?.scrollIntoView({ block: 'nearest' });
}
function openConversation(id) {
  if (!state.open || state.verifying || state.booting) return;
  const match = state.matches.find((source) => source.id === id);
  if (!match || !/^[CGD][A-Z0-9]+$/.test(match.channelId) ||
      !/^\d{1,13}\.\d{1,9}$/.test(match.ts) ||
      (match.threadTs && !/^\d{1,13}\.\d{1,9}$/.test(match.threadTs))) return;
  const ref = { conversationId: match.channelId, ts: match.ts, threadTs: match.threadTs || null };
  if (el('Return')) el('Return').hidden = false;
  closeSlackSearch({ restoreFocus: false });
  // This opens the existing reader at the exact source. Only its ordinary
  // visibility-based read path may acknowledge messages, never this handoff.
  window.dispatchEvent(new CustomEvent('slack:notification-open', { cancelable: true, detail: { ref } }));
}
function toggleHistory(force) {
  const open = typeof force === 'boolean' ? force : el('HistoryPanel').hidden;
  el('HistoryPanel').hidden = !open;
  el('History').setAttribute('aria-expanded', String(open));
  if (open) renderSlackSearchHistory(state, actions);
}
function restoreHistoryInputs(entry) {
  state.mode = entry.mode === 'messages' ? 'messages' : 'answer';
  el('Query').value = entry.query || ''; el('Followup').value = '';
  fillFilters(entry.filters || {});
  // Follow-ups reuse prior user questions, never a saved answer as evidence.
  restoredPriorQuestions = boundPriorQuestions(Array.isArray(entry.priorQuestions) ? entry.priorQuestions : []);
  state.priorQuestions = [...restoredPriorQuestions];
  state.snapshot = { query: el('Query').value, filters: { ...(entry.filters || {}) },
    mode: state.mode, priorQuestions: [...restoredPriorQuestions] };
}
async function loadHistory(entry) {
  if (state.verifying || state.booting || !state.status?.configured) return;
  clearEvidence();
  restoreHistoryInputs(entry);
  const token = generation, identity = state.identityKey;
  work = new AbortController();
  const signal = work.signal;
  state.phase = 'restoring';
  toggleHistory(false); render(); el('Query').focus();
  try {
    const payload = await json('/api/slack/search/history/open', { body: { id: entry.id }, signal });
    if (!current(token, identity) || signal.aborted) { release(payload.requestId); return; }
    verifyIdentity(payload);
    const result = payload.result;
    if (result) {
      state.matches = normalizeMatches(result.matches);
      state.requestId = payload.requestId || null;
      state.selectedId = state.matches[0]?.id || null;
      const ids = new Set(state.matches.map((match) => match.id));
      state.answerSourceIds = new Set((result.sourceIdsUsed || []).filter((id) => ids.has(id)));
      state.sourceIdsUsed = [...state.answerSourceIds];
      state.answer = Array.isArray(result.answer?.paragraphs) ? { ...result.answer,
        paragraphs: result.answer.paragraphs.filter((p) => typeof p?.text === 'string') } : null;
      state.research = result.research || null;
      state.searchAccess = { coverage: result.coverage, channelTypes: result.channelTypes, missingScopes: result.missingScopes };
      state.savedResultAt = result.savedAt;
      state.phase = state.matches.length || state.answer ? 'results' : 'empty';
      if (state.answer) { state.mode = 'answer'; state.snapshot.mode = 'answer'; }
    } else {
      state.phase = 'ready';
      state.historyNote = payload.resultUnavailable
        ? 'Saved results aren’t available with your current Slack access. Run this question again for fresh results.'
        : 'No saved result for this question. Run it again to save the answer and messages.';
    }
    render();
  } catch (error) { if (current(token, identity) && !signal.aborted) fail(error); }
}
let restoredPriorQuestions = [];
async function mutateHistory(path, body) {
  if (state.historyBusy) return;
  const token = visit, identity = state.identityKey;
  // Invalidate refreshes as soon as the mutation starts, including responses
  // that arrive before the authoritative post-mutation list is requested.
  historyRead += 1;
  historyWork?.abort(); historyWork = new AbortController();
  state.historyBusy = true; renderSlackSearchHistory(state, actions);
  try {
    const payload = await json(`/api/slack/search/history${path}`, { body, signal: historyWork.signal });
    if (!state.open || token !== visit || identity !== state.identityKey) return;
    verifyIdentity(payload);
    await loadHistoryList(historyWork.signal, token);
  } catch (error) { if (state.open && token === visit) fail(error); }
  finally { if (state.open && token === visit) { state.historyBusy = false; render(); } }
}
export function handleSlackSearchKeydown(event) {
  if (!state.open) return false;
  if (event.key === 'Escape') {
    event.preventDefault(); event.stopPropagation();
    closeSlackSearch();
    return true;
  }
  const row = event.target.closest?.('.slack-search-result');
  const resultsOwnFocus = row || event.target === el('Results');
  if (resultsOwnFocus && !event.metaKey && !event.ctrlKey && !event.altKey &&
      ['ArrowDown', 'ArrowUp', 'j', 'k'].includes(event.key)) {
    event.preventDefault();
    const down = ['ArrowDown', 'j'].includes(event.key);
    const rows = [...el('Results').querySelectorAll('.slack-search-result')];
    const index = row ? rows.indexOf(row) : down ? -1 : rows.length;
    rows[Math.max(0, Math.min(rows.length - 1, index + (down ? 1 : -1)))]?.focus();
  }
  return true;
}
export function initSlackSearch() {
  if (initialized) return; initialized = true;
  el('Toggle').addEventListener('pointerdown', () => { if (!state.open) entryFocus = document.activeElement; });
  el('Toggle').addEventListener('click', openSlackSearch);
  el('Return')?.addEventListener('click', openSlackSearch);
  el('Back').addEventListener('click', () => closeSlackSearch());
  el('Form').addEventListener('submit', (e) => { e.preventDefault(); void search(); });
  el('FollowupForm').addEventListener('submit', (e) => { e.preventDefault(); void search({ followup: true }); });
  el('AnswerTab').addEventListener('click', () => { state.mode = 'answer'; render(); });
  el('MessagesTab').addEventListener('click', () => { state.mode = 'messages'; render(); });
  el('History').addEventListener('click', () => toggleHistory());
  el('Cancel').addEventListener('click', cancel);
  el('More').addEventListener('click', () => void search({ more: true }));
  el('Date').addEventListener('change', changeDates);
  el('Query').addEventListener('input', () => {
    restoredPriorQuestions = [];
    if (!state.snapshot) { state.priorQuestions = []; render(); }
  });
  el('ClearFilters').addEventListener('click', () => fillFilters({}));
  el('View').addEventListener('pointerdown', (e) => {
    if (!el('HistoryPanel').contains(e.target) && !el('History').contains(e.target)) toggleHistory(false);
  });
  document.addEventListener('click', (e) => {
    if (!state.open || !e.target.closest('.top-bar') || !e.target.closest('button,a,.tab')) return;
    // Global service navigation owns its own close/open ordering. Slack's
    // Updates/settings controls also remain usable while reading an answer.
    if (e.target.closest('#slackServiceToggle,#linearServiceToggle,#serviceBack')) return;
    if (e.target.closest('#slackWidget')) return;
    if (e.target.closest('#linearWidget') && !e.target.closest('#linearToggle')) return;
    if (e.target.closest('#prReviewsWidget') && !e.target.closest('#reviewsServiceToggle')) return;
    if (e.target.closest('#slackServiceNavigation') && !e.target.closest('#slackMessagesToggle')) return;
    if (el('Toggle').contains(e.target) || el('Return')?.contains(e.target)) return;
    const surfaces = [['slackMessagesToggle', 'slackMessagesView'], ['linearPlanToggle', 'linearPlanView'], ['linearToggle', 'linearInboxView'], ['reviewsServiceToggle', 'reviewsView'], ['requestsToggle', 'requestsView']];
    const alreadyOpen = surfaces.some(([buttonId, viewId]) => document.getElementById(buttonId)?.contains(e.target) && document.getElementById(viewId)?.hidden === false);
    closeSlackSearch({ restoreFocus: alreadyOpen });
    if (alreadyOpen) { e.preventDefault(); e.stopImmediatePropagation(); }
  }, true);
  window.addEventListener('top-level-view:open', () => closeSlackSearch({ restoreFocus: false }));
  window.addEventListener('slack:notification-open', () => closeSlackSearch({ restoreFocus: false }));
  window.addEventListener('slack:identity-changed', resetIdentity);
  window.addEventListener('pagehide', () => { clearEvidence(); boot?.abort(); historyWork?.abort(); });
}
