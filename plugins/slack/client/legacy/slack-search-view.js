// Ask Slack renders untrusted messages/answers as text. Source URLs come only
// from retrieved evidence; model prose never becomes HTML or a navigation URL.
const byId = (id) => document.getElementById(`slackSearch${id}`);
function node(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text != null) el.textContent = String(text);
  return el;
}
function button(text, action, className = 'slack-search-action') {
  const el = node('button', className, text);
  el.type = 'button';
  el.addEventListener('click', action);
  return el;
}
function dateLabel(ts) {
  const n = Number(ts);
  const date = new Date(n > 1e12 ? n : n * 1000);
  return Number.isFinite(date.getTime())
    ? date.toLocaleString([], { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' })
    : '';
}
function sourceUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}
function conversationLabel(match) {
  if (match.conversationLabel) return match.conversationLabel;
  const name = match.channelName || match.channelId || 'Slack conversation';
  if (match.conversationType === 'im' || /^D/.test(match.channelId || '')) return `Direct message · ${name}`;
  if (match.conversationType === 'mpim') return `Group DM · ${name}`;
  if (match.conversationType === 'private_channel') return `Private channel · #${name}`;
  if (match.conversationType === 'public_channel') return `#${name}`;
  return `Conversation · ${name}`;
}
const searchScopes = {
  'search:read.public': 'Public channels', 'search:read.private': 'Private channels',
  'search:read.im': 'DMs', 'search:read.mpim': 'Group DMs',
};
function renderCoverage(state) {
  const access = state.searchAccess || state.status;
  const coverage = access?.coverage || (state.booting ? 'Checking search coverage…' : 'Search not connected');
  byId('Coverage').textContent = `${state.status?.teamName ? state.status.teamName + ' · ' : ''}Search scope: ${coverage}`;
  byId('Coverage').title = 'Conversation types requested from Slack. Slack controls access to individual conversations.';
  byId('Channel').placeholder = access?.channelTypes?.includes('private_channel') ? 'Filter by channel' : 'Filter by public channel';
  const missing = (access?.missingScopes || []).filter((scope) => searchScopes[scope]);
  const root = byId('Setup');
  root.hidden = !missing.length;
  root.querySelector('summary').textContent = missing.length ? `${missing.map((scope) => searchScopes[scope]).join(', ')} not included · Set up search` : '';
  root.querySelector('p').textContent = missing.length
    ? `In your Slack app’s OAuth & Permissions, add ${missing.join(', ')} under User Token Scopes. Reinstall the app, then reconnect Slack here with the updated user token. Slack also requires in-client consent for DM and private-channel search.`
    : '';
}
function sourceButton(match, index, selectedId, actions) {
  const el = button(`[${index + 1}]`, () => actions.select(match.id), 'slack-search-source-button');
  el.dataset.sourceId = match.id;
  el.setAttribute('aria-label', `Source ${index + 1}: ${conversationLabel(match)}`);
  el.setAttribute('aria-pressed', String(match.id === selectedId));
  return el;
}
// A sender the server could not name arrives as the raw id (or no name); the
// people directory loaded for the From filter usually knows them already.
function senderName(message, actions) {
  const named = message.userName && message.userName !== message.userId ? message.userName : '';
  return named || actions.userLabel?.(message.userId) || message.userName || message.userId || 'Slack user';
}
function contextMessage(message, actions, matched = false) {
  const row = node('article', `slack-search-context-message${matched ? ' is-match' : ''}`);
  if (matched) row.append(node('div', 'slack-search-match-label', 'Selected source'));
  const header = node('div', 'slack-search-message-meta');
  header.append(node('strong', '', senderName(message, actions)));
  header.append(node('time', '', dateLabel(message.ts)));
  row.append(header, node('p', 'slack-search-message-text', message.text));
  return row;
}
function renderContext(state, actions) {
  const root = byId('Context');
  root.replaceChildren();
  const match = state.matches.find((item) => item.id === state.selectedId);
  if (!match) {
    root.append(node('p', 'slack-search-placeholder', 'Select a message or citation to read its context.'));
    return;
  }
  const nav = node('div', 'slack-search-source-nav');
  nav.append(node('span', '', `Sources · ${state.matches.length} messages loaded`));
  const buttons = node('div', 'slack-search-source-buttons');
  state.matches.forEach((item, index) => buttons.append(sourceButton(item, index, state.selectedId, actions)));
  nav.append(buttons);
  const header = node('header', 'slack-search-context-header');
  header.append(node('h3', '', `${conversationLabel(match)} · Conversation context`));
  header.append(node('div', 'slack-search-subtle', dateLabel(match.ts)));
  const controls = node('div', 'slack-search-context-actions');
  controls.append(button('Open conversation', () => actions.openConversation(match.id), 'slack-search-action is-primary'));
  const url = sourceUrl(match.permalink);
  if (url) {
    const link = node('a', 'slack-search-action', 'Open in Slack ↗');
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.addEventListener('click', (event) => actions.openInSlack?.(match, url, event));
    controls.append(link, button('Copy link', () => actions.copy(url)));
  }
  header.append(controls);
  const scroll = node('div', 'slack-search-context-scroll');
  const messages = Array.isArray(match.context) ? [...match.context] : [];
  const index = messages.findIndex((item) => item.ts === match.ts);
  if (index < 0) messages.push(match);
  else messages[index] = { ...messages[index], ...match };
  messages.sort((a, b) => Number(a.ts) - Number(b.ts));
  messages.forEach((item) => scroll.append(contextMessage(item, actions, item.ts === match.ts)));
  root.append(nav, header, scroll, node('footer', 'slack-search-context-footer', 'Context may be partial. Open in Slack for the complete conversation.'));
}
function historyRow(entry, actions, removable) {
  const row = node('div', 'slack-search-history-row');
  const open = button(entry.query, () => actions.loadHistory(entry), 'slack-search-history-question');
  const when = new Date(entry.updatedAt || entry.createdAt);
  const resultLabel = entry.hasResult ? `${entry.resultKind === 'answer' ? 'Saved answer' : 'Saved messages'} · ${entry.messageCount || 0} sources` : 'Question only';
  open.append(node('small', '', `${Number.isFinite(when.getTime()) ? when.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' · ' : ''}${resultLabel}`));
  row.append(open);
  if (removable) {
    const remove = button('×', () => actions.removeHistory(entry.id), 'slack-search-history-delete');
    remove.setAttribute('aria-label', `Delete saved question and results: ${entry.query}`);
    remove.disabled = stateHistoryBusy;
    row.append(remove);
  }
  return row;
}
let stateHistoryBusy = false;
export function renderSlackSearchHistory(state, actions) {
  stateHistoryBusy = state.historyBusy;
  const root = byId('HistoryPanel');
  root.replaceChildren();
  const head = node('header', 'slack-search-history-header');
  head.append(node('strong', '', 'Recent questions'));
  if (state.history.length) {
    const clear = button('Clear history', actions.clearHistory, 'slack-search-history-clear');
    clear.disabled = state.historyBusy;
    head.append(clear);
  }
  root.append(head);
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const yesterday = new Date(today); yesterday.setDate(yesterday.getDate() - 1);
  let previousGroup = '';
  for (const entry of state.history) {
    const time = new Date(entry.updatedAt || entry.createdAt).getTime();
    const group = time >= today.getTime() ? 'Today' : time >= yesterday.getTime() ? 'Yesterday' : 'Earlier';
    if (group !== previousGroup) root.append(node('div', 'slack-search-history-group', group));
    root.append(historyRow(entry, actions, true));
    previousGroup = group;
  }
  if (!state.history.length) root.append(node('p', 'slack-search-history-empty', state.historyError || 'No saved questions yet.'));
  root.append(node('footer', 'slack-search-history-note', 'Questions, answers and source messages are saved on this Mac. Open a question to revisit its results, or run it again for fresh messages. Older results may expire to limit storage.'));
}
function renderAnswer(state, actions) {
  const root = byId('Answer');
  root.replaceChildren();
  if (state.phase === 'restoring') {
    root.append(node('h2', '', 'Opening saved result…'));
  } else if (state.phase === 'searching' || state.phase === 'answering') {
    root.append(node('h2', '', state.phase === 'searching' ? 'Searching Slack…' : 'Investigating Slack…'));
    root.append(node('p', '', state.phase === 'searching' ? 'Finding messages that relate to your question.' : 'Codex can search again and read conversation context to investigate your question. You can browse the messages already found.'));
  } else if (state.answer) {
    root.append(node('div', 'slack-search-answer-label', state.answer.insufficientEvidence ? 'The retrieved messages may not settle this question.' : 'Answer from your Slack conversations'));
    for (const paragraph of state.answer.paragraphs || []) {
      const p = node('p', 'slack-search-answer-paragraph', paragraph.text);
      for (const id of [...new Set(paragraph.sourceIds || [])]) {
        if (!state.answerSourceIds.has(id)) continue;
        const index = state.matches.findIndex((item) => item.id === id);
        if (index < 0) continue;
        const cite = sourceButton(state.matches[index], index, state.selectedId, actions);
        cite.classList.add('slack-search-citation');
        p.append(' ', cite);
      }
      root.append(p);
    }
    if (state.sourceIdsUsed && state.sourceIdsUsed.length < state.matches.length) {
      root.append(node('small', 'slack-search-subtle', `Answer based on ${state.sourceIdsUsed.length} of ${state.matches.length} loaded messages.`));
    }
    if (state.research?.limited) root.append(node('p', 'slack-search-subtle', 'Research reached its limit; this answer may be incomplete.'));
  } else if (state.requestId) {
    root.append(node('h2', '', state.error || (state.matches.length ? 'Your matching messages are ready.' : 'No matching messages in the first search.')));
    root.append(node('p', '', 'Let Codex investigate further with Slack searches and conversation context.'));
    const get = button(state.answerExpired ? 'Search again' : state.error ? 'Try answer again' : 'Get answer', state.answerExpired ? actions.rerun : actions.ask, 'slack-search-action is-primary');
    get.id = 'slackSearchGetAnswer';
    get.disabled = state.retryAt > Date.now() || state.loadingMore;
    root.append(get);
  } else if (state.phase === 'empty') {
    root.append(node('h2', '', 'No matching messages found.'));
    root.append(node('p', '', 'Try another description or remove a filter. Only conversations available within the search scope above can be returned.'));
  } else if (state.error) {
    root.append(node('h2', '', 'Search is unavailable.'));
    root.append(node('p', '', state.error));
  } else {
    root.append(node('h2', '', 'Ask about a conversation you remember.'));
    root.append(node('p', '', 'Find a decision or discussion, or reopen a recent question and its saved results.'));
    state.history.slice(0, 4).forEach((entry) => root.append(historyRow(entry, actions, false)));
  }
}
function renderMatches(state, actions) {
  const root = byId('Results');
  root.replaceChildren();
  for (const [index, match] of state.matches.entries()) {
    const row = button('', () => actions.select(match.id), 'slack-search-result');
    row.dataset.sourceId = match.id;
    row.setAttribute('aria-pressed', String(match.id === state.selectedId));
    const meta = node('div', 'slack-search-result-meta');
    meta.append(node('strong', '', `[${index + 1}] ${conversationLabel(match)}`), node('time', '', dateLabel(match.ts)));
    row.append(meta, node('strong', '', senderName(match, actions)), node('p', '', match.text));
    root.append(row);
  }
  if (!state.matches.length) root.append(node('p', 'slack-search-placeholder', state.phase === 'searching' ? 'Searching Slack…' : state.error || 'Matching messages will appear here.'));
  byId('More').hidden = !state.nextCursor;
  byId('More').disabled = state.loadingMore || ['searching', 'answering'].includes(state.phase) || state.retryAt > Date.now();
  byId('More').textContent = state.loadingMore ? 'Loading…' : 'Load more messages';
}
export function renderSlackSearch(state, actions) {
  const busy = ['searching', 'answering', 'restoring'].includes(state.phase);
  byId('View').classList.toggle('is-verifying', state.verifying);
  byId('View').setAttribute('aria-busy', String(state.verifying));
  byId('History').disabled = state.verifying;
  byId('Answer').hidden = state.mode !== 'answer';
  byId('MessagePanel').hidden = state.mode !== 'messages';
  byId('FollowupForm').hidden = state.mode !== 'answer' || (!state.matches.length && !state.answer);
  for (const mode of ['answer', 'messages']) {
    const tab = byId(mode === 'answer' ? 'AnswerTab' : 'MessagesTab');
    tab.setAttribute('aria-selected', String(state.mode === mode));
  }
  byId('Submit').textContent = state.mode === 'messages' ? 'Search' : 'Ask Slack';
  byId('Submit').disabled = !state.status?.configured || state.status?.searchable === false || state.retryAt > Date.now() || state.booting || state.verifying;
  byId('Followup').disabled = busy || state.loadingMore || state.retryAt > Date.now();
  byId('FollowupSubmit').disabled = byId('Followup').disabled;
  byId('Cancel').hidden = !busy && !state.loadingMore;
  byId('Count').textContent = String(state.matches.length);
  byId('MatchCount').textContent = `${state.matches.length} matches loaded`;
  const saved = state.savedResultAt ? new Date(state.savedResultAt) : null;
  const savedLabel = saved && Number.isFinite(saved.getTime())
    ? `Saved ${saved.toLocaleString([], { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' })}` : '';
  byId('Progress').textContent = busy ? state.phase === 'restoring' ? 'Opening saved result…' : state.phase === 'searching' ? 'Searching Slack…' : 'Investigating Slack…' : state.booting ? 'Checking connection…' : savedLabel;
  const error = state.error || state.historyWarning || state.historyError || state.historyNote || '';
  byId('Notice').hidden = !state.verifying && !error;
  byId('Notice').textContent = state.verifying ? state.connectionError || 'Checking Slack connection…'
    : error + (state.retryAt > Date.now() ? ` Try again after ${new Date(state.retryAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' })}.` : '');
  if (state.verifying && state.connectionError) {
    byId('Notice').append(' ', button('Retry connection', actions.retryConnection));
  }
  renderCoverage(state);
  byId('Codex').textContent = state.status?.codex?.authenticated === false ? 'Sign in to Codex to enable answers' : 'Uses your Codex login';
  const prior = byId('Prior');
  prior.hidden = !state.priorQuestions.length;
  prior.replaceChildren();
  if (state.priorQuestions.length) {
    prior.append(node('strong', '', 'Earlier questions used as context'));
    const list = node('ol');
    state.priorQuestions.forEach((question) => list.append(node('li', '', question)));
    prior.append(list);
  }
  renderAnswer(state, actions);
  renderMatches(state, actions);
  renderContext(state, actions);
  renderSlackSearchHistory(state, actions);
}
