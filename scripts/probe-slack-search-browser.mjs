#!/usr/bin/env node
// Ask Slack's actual frontend over an isolated server. Search/answer transport is
// intercepted at the browser boundary; no live credentials or Codex process.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bootProbeServer, launchBrowser, sleep } from './probe-lib.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// A codex path, so the slack plugin's askSlack (the page, `?` and its tab) is
// on on a machine without one; nothing here runs it.
const harness = await bootProbeServer({ env: { REPORT_VIEWER_ENV_FILES: '', REPORT_VIEWER_LEAK_SWEEP: '0', REPORT_VIEWER_NOTIF_OS: '0', REPORT_VIEWER_REAL_CODEX: '/dev/null' } });
let browser;
let identity = 'T1:U1', sequence = 0, asks = 0, failAnswer = false;
let held = null;
let holdNextHistory = false, heldHistory = null;
let holdNextHistoryOpen = false, heldHistoryOpen = null;
let holdNextAnswer = false, heldAnswer = null;
let holdNextSearch = false, heldSearch = null;
let holdNextStatus = false, heldStatus = null, failNextStatus = false;
let access = { coverage: 'Public channels', channelTypes: ['public_channel'], searchable: true, missingScopes: ['search:read.private', 'search:read.im', 'search:read.mpim'], capabilitiesKnown: true, consentStatus: 'managed_by_slack' };
const searches = [], answerRequests = [], answeredRequests = [], historyOpens = [], releases = [], errors = [], readWrites = [];
// POST /api/slack/open (the desktop-app open) is answered here, never by the server.
const slackOpens = [];
let slackOpenAnswer = { status: 200, payload: { ok: true } };
const requestQueries = new Map(), requestMatches = new Map();
const historyResults = new Map(), unavailableHistoryResults = new Set();
const histories = [{ id: 'h1', query: 'Where was the decision?', filters: { channel: 'C1', from: '', after: '', before: '' }, mode: 'messages', priorQuestions: ['Earlier question'], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }];
const matches = [
  { id: 'm1', channelId: 'C1', channelName: 'product', userId: 'U1', userName: 'Maya Chen', ts: '1790086440.000100', text: 'New teammates start as Members. Role changes stay in settings.', permalink: 'https://example.slack.com/archives/C1/p1790086440000100', context: [{ userName: 'Theo Brooks', userId: 'U2', ts: '1790086200.000100', text: 'Should the invite flow choose permissions?' }] },
  { id: 'm2', channelId: 'C2', channelName: 'engineering', userId: 'U2', userName: 'Theo Brooks', ts: '1790086500.000100', text: '<img id="searchXss" src=x onerror="window.searchXss=1"> Keep permissions on the settings route.', permalink: 'javascript:alert(1)', context: [] },
];
const expandedMatches = [
  { ...matches[0], id: 'dm', channelId: 'D1', channelName: 'Maya Chen', conversationType: 'im', conversationLabel: 'Direct message · Maya Chen' },
  { ...matches[0], id: 'group', channelId: 'G2', channelName: 'Maya and Theo', conversationType: 'mpim', conversationLabel: 'Group DM · Maya and Theo' },
  { ...matches[0], id: 'private', channelId: 'G3', channelName: 'planning', conversationType: 'private_channel', conversationLabel: 'Private channel · #planning' },
  { ...matches[0], id: 'unknown', channelId: 'G4', channelName: 'Restricted discussion' },
];
const researchMatch = { ...matches[0], id: 'research1', text: 'A later Slack search found the decision in this conversation.', context: [{ userName: 'Theo Brooks', userId: 'U2', ts: '1790086200.000100', text: 'Additional context read during research.' }] };
async function fill(page, selector, value) {
  await page.$eval(selector, (e, text) => { e.value = text; e.dispatchEvent(new Event('input', { bubbles: true })); }, value);
}
async function idle(page) { await page.waitForFunction(() => !document.querySelector('#slackSearchSubmit').disabled); }
async function openAsk(page) {
  if (!await page.$eval('#slackSearchToggle', (e) => e.getClientRects().length > 0)) await page.click('#slackServiceToggle');
  await page.click('#slackSearchToggle');
}
async function submit(page, query) { await fill(page, '#slackSearchQuery', query); await page.click('#slackSearchSubmit'); }
async function openHistory(page, query) {
  if (await page.$eval('#slackSearchHistoryPanel', (e) => e.hidden)) await page.click('#slackSearchHistory');
  await page.waitForFunction((text) => [...document.querySelectorAll('#slackSearchHistoryPanel .slack-search-history-question')].some((e) => e.firstChild.textContent === text), {}, query);
  await page.$$eval('#slackSearchHistoryPanel .slack-search-history-question', (rows, text) => rows.find((e) => e.firstChild.textContent === text).click(), query);
}
async function waitForFixture(getValue) {
  for (let tries = 0; tries < 200; tries += 1) {
    if (getValue()) return;
    await sleep(10);
  }
  assert.fail('Expected intercepted request was not received.');
}
try {
  // Under the harness dir, so its sweep reaps Chrome with the server.
  browser = await launchBrowser({ dir: harness.baseDir, headless: true, args: ['--no-first-run', '--disable-background-networking'] });
  const page = await browser.newPage(); await page.setViewport({ width: 1440, height: 960 });
  page.on('pageerror', (e) => errors.push(e.message));
  await page.setRequestInterception(true);
  page.on('request', async (request) => {
    const url = new URL(request.url());
    const respond = (payload, status = 200, headers = {}) => request.respond({ status, contentType: 'application/json', headers, body: JSON.stringify(payload) }).catch(() => {});
    let body = {}; try { body = JSON.parse(request.postData() || '{}'); } catch {}
    try {
      if (url.pathname.endsWith('/read') || url.pathname === '/api/notifications/ack') readWrites.push(url.pathname);
      if (url.pathname === '/api/slack/search/status') {
        if (failNextStatus) { failNextStatus = false; return void await respond({ ok: false, error: 'Connection check temporarily unavailable.' }, 503); }
        const payload = { ok: true, configured: true, identityKey: identity, teamName: 'Fixture', semanticEnabled: true, ...access, codex: { configured: true, authenticated: true, model: 'gpt-6-luna' } };
        if (holdNextStatus) { holdNextStatus = false; heldStatus = () => respond(payload); return; }
        return void await respond(payload);
      }
      if (url.pathname === '/api/slack/search/history') {
        const payload = { ok: true, identityKey: identity, entries: structuredClone(histories) };
        if (holdNextHistory) { holdNextHistory = false; heldHistory = () => respond(payload); return; }
        return void await respond(payload);
      }
      if (url.pathname === '/api/slack/search/history/open') {
        historyOpens.push(body);
        const entry = histories.find((h) => h.id === body.id);
        if (!entry) return void await respond({ ok: false, error: 'Saved question no longer exists.' }, 404);
        const resultUnavailable = unavailableHistoryResults.has(body.id);
        const result = resultUnavailable ? null : structuredClone(historyResults.get(body.id) || null);
        const requestId = result ? `history-request-${++sequence}` : null;
        if (requestId) { requestQueries.set(requestId, entry.query); requestMatches.set(requestId, result.matches); }
        const payload = { ok: true, identityKey: identity, entry: structuredClone(entry), result, requestId, nextCursor: null, ...(resultUnavailable ? { resultUnavailable: true } : {}) };
        if (holdNextHistoryOpen) { holdNextHistoryOpen = false; heldHistoryOpen = () => respond(payload); return; }
        return void await respond(payload);
      }
      if (url.pathname === '/api/slack/search/history/remove') { const index = histories.findIndex((h) => h.id === body.id); if (index >= 0) histories.splice(index, 1); historyResults.delete(body.id); return void await respond({ ok: true, identityKey: identity }); }
      if (url.pathname === '/api/slack/search/history/clear') { histories.length = 0; historyResults.clear(); return void await respond({ ok: true, identityKey: identity }); }
      if (url.pathname === '/api/slack/open') {
        slackOpens.push({ method: request.method(), contentType: request.headers()['content-type'] || '', body: request.postData() || '' });
        return void await respond(slackOpenAnswer.payload, slackOpenAnswer.status);
      }
      if (url.pathname === '/api/slack/search/release') { releases.push(body.requestId); return void await respond({ ok: true }); }
      if (url.pathname === '/api/slack/messages/conversations') return void await respond({ ok: true, conversations: [
        { id: 'C1', name: 'product', isPrivate: false }, { id: 'C2', name: 'engineering', isPrivate: false },
        { id: 'G3', name: 'planning', isPrivate: true, type: 'private_channel' },
        { id: 'C3', name: 'new-private', isPrivate: true, type: 'private_channel' },
        { id: 'D1', name: 'Maya Chen', isIm: true, type: 'im' },
        { id: 'G2', name: 'Maya and Theo', isMpim: true, isPrivate: true, type: 'mpim' },
        { id: 'G4', name: 'ambiguous' },
      ] });
      if (url.pathname === '/api/slack/messages/directory') return void await respond({ ok: true, users: [{ id: 'U1', displayName: 'Maya Chen' }] });
      if (url.pathname === '/api/slack/search') {
        searches.push(body); const requestId = body.cursor ? 'request-pages' : `request-${++sequence}`;
        if (body.query === 'slow') { held = () => respond({ ok: true, identityKey: identity, requestId, matches: [{ ...matches[0], text: 'STALE RESPONSE' }] }); return; }
        if (body.query === 'switch') { identity = 'T2:U2'; histories.length = 0; return void await respond({ ok: false, code: 'slack_identity_changed', error: 'Slack connection changed.' }, 409); }
        if (body.query === 'access lost') return void await respond({ ok: false, code: 'slack_search_access', error: 'Search access removed.' }, 403);
        if (body.query === 'throttle') return void await respond({ ok: false, code: 'rate_limited', error: 'Wait before searching again.', retryAfterMs: 250 }, 429);
        const pageMatches = body.query === 'Source navigation' ? [{ ...matches[0], threadTs: '1790086200.000100' }]
          : body.query === 'expanded' ? expandedMatches : body.query === 'private filter' ? [expandedMatches[2]] : body.query.startsWith('empty') ? [] : body.cursor ? [matches[1], { ...matches[0], id: 'm3', text: 'More context' }] : matches;
        const id = body.query === 'pages' ? 'request-pages' : requestId;
        requestQueries.set(id, body.query); requestMatches.set(id, pageMatches);
        const payload = { ok: true, identityKey: identity, requestId: id, query: body.query, filters: body.filters, ...access, matches: pageMatches, nextCursor: body.query === 'pages' && !body.cursor ? 'next' : null };
        if (holdNextSearch) { holdNextSearch = false; heldSearch = () => respond(payload); return; }
        return void await respond(payload);
      }
      if (url.pathname === '/api/slack/ask') {
        asks += 1;
        answerRequests.push(body);
        // 'stub': askSlack off (no codex; 3.20b), /ask is the host's feature stub.
        if (failAnswer === 'stub') { failAnswer = false; return void await respond({ ok: false, error: { code: 'plugin_feature_disabled', plugin: 'slack', feature: 'askSlack', reason: 'missing tool codex' } }, 503); }
        if (failAnswer) { failAnswer = false; return void await respond({ ok: false, code: 'codex_auth_required', error: 'Sign in to Codex.' }, 401); }
        const research = requestQueries.get(body.requestId)?.startsWith('empty');
        const payload = research
          ? { ok: true, identityKey: identity, matches: [researchMatch], sourceIdsUsed: ['research1'], research: { calls: 2, searches: 1, reads: 1, limited: false }, answer: { paragraphs: [{ text: 'Research found the decision after another search.', sourceIds: ['research1', 'missing'] }], insufficientEvidence: false } }
          : { ok: true, identityKey: identity, matches: requestMatches.get(body.requestId)?.map((match) => match.id === 'm1' ? { ...match, context: [...match.context, { userName: 'Maya Chen', ts: '1790086300.000100', text: 'Expanded context returned by research.' }] } : match), sourceIdsUsed: ['m1'], research: { calls: 0, searches: 0, reads: 0, limited: false }, answer: { paragraphs: [{ text: 'New teammates start as Members. Role changes stay in settings.', sourceIds: ['m1', 'm2', 'missing'] }], insufficientEvidence: false } };
        if (holdNextAnswer) {
          holdNextAnswer = false;
          payload.answer.paragraphs[0].text = 'LATE RESEARCH RESPONSE';
          heldAnswer = async () => { await respond(payload); answeredRequests.push(body.requestId); }; return;
        }
        await sleep(70);
        await respond(payload); answeredRequests.push(body.requestId); return;
      }
      await request.continue();
    } catch { if (!request.isInterceptResolutionHandled()) await request.continue().catch(() => {}); }
  });
  await page.goto(`http://127.0.0.1:${harness.port}`, { waitUntil: 'load' });
  await page.waitForFunction(() => window.__slackMessages && window.__workspaces?.ready());
  await page.click('#slackServiceToggle');
  await page.waitForFunction(() => !window.__slackMessages.state.initializing && !document.querySelector('#slackMessagesView').inert);
  // A retained Messages draft is a real DOM input; opening Ask must not close
  // the surface or delete it. Geometry is measured before and after covering.
  const before = await page.evaluate(() => {
    const view = document.querySelector('#slackMessagesView'); view.hidden = false;
    const draft = document.createElement('textarea'); draft.id = 'askProbeDraft'; draft.value = 'Unsent draft'; view.append(draft); draft.focus();
    const main = document.querySelector('main.workspace').getBoundingClientRect();
    return { width: main.width, height: main.height };
  });
  await page.keyboard.type('?'); assert.equal(await page.$eval('#slackSearchView', (e) => e.hidden), true);
  await openAsk(page); await idle(page);
  assert.match(await page.$eval('#slackSearchCoverage', (e) => e.textContent), /Search scope: Public channels/);
  assert.match(await page.$eval('#slackSearchSetup', (e) => e.textContent), /DMs.*not included/);
  assert.match(await page.$eval('#slackSearchSetup p', (e) => e.textContent), /search:read.im.*User Token Scopes.*Reinstall/);
  await page.waitForSelector('#slackSearchChannels option');
  assert.deepEqual(await page.$$eval('#slackSearchChannels option', (rows) => rows.map((e) => e.value)), ['#product', '#engineering']);
  assert.equal(await page.$eval('#slackMessagesView', (e) => e.inert), true);
  assert.match(await page.$eval('#slackSearchBack', (e) => e.textContent), /Back to Messages/);
  assert.equal(await page.$eval('#slackMessagesView', (e) => e.hidden), false);
  const during = await page.$eval('main.workspace', (e) => { const r = e.getBoundingClientRect(); return { width: r.width, height: r.height }; });
  assert.deepEqual(during, before);
  assert.equal(await page.evaluate(async () => (await import('/js/notifications/toasts.js')).isWorkspaceWindowPoolVisible()), false);
  // The cover leaves the toast stack out (coverPreviousSurface names it by its
  // id, #toastStack since 4.36): a toast raised meanwhile is seen and clickable.
  const stack = await page.evaluate(() => {
    const el = document.getElementById('toastStack');
    return { found: el?.parentElement?.matches('.app-shell') ?? false, covered: el?.dataset.slackSearchCovered ?? null, inert: el?.inert ?? null, visibility: el ? getComputedStyle(el).visibility : null };
  });
  assert.deepEqual(stack, { found: true, covered: null, inert: false, visibility: 'visible' }, 'Ask Slack covers the toast stack');
  await submit(page, 'onboarding'); await page.waitForSelector('#slackSearchAnswer .slack-search-citation');
  assert.equal(asks, 1); assert.equal(await page.$$eval('#slackSearchAnswer .slack-search-citation', (els) => els.length), 1);
  assert.match(await page.$eval('#slackSearchContext', (e) => e.textContent), /Expanded context returned by research/);
  await page.click('#slackSearchMessagesTab'); await page.focus('#slackSearchResults');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'slackSearchResults');
  await page.keyboard.type('j'); assert.equal(await page.evaluate(() => document.activeElement.dataset.sourceId), 'm1');
  await page.keyboard.type('j'); assert.equal(await page.evaluate(() => document.activeElement.dataset.sourceId), 'm2');
  await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(() => document.activeElement.dataset.sourceId), 'm2');
  await page.keyboard.type('k'); assert.equal(await page.evaluate(() => document.activeElement.dataset.sourceId), 'm1');
  await page.keyboard.type('j');
  assert.equal(await page.$('#searchXss'), null); assert.equal(await page.$eval('#slackSearchContext', (e) => e.querySelectorAll('a').length), 0);
  const readsBefore = readWrites.length;
  await submit(page, 'pages'); await page.waitForSelector('#slackSearchMore:not([hidden])'); const answerCount = asks;
  await fill(page, '#slackSearchQuery', 'draft changed'); await page.click('#slackSearchMore');
  await page.waitForFunction(() => document.querySelectorAll('.slack-search-result').length === 3);
  assert.equal(searches.at(-1).query, 'pages'); assert.equal(asks, answerCount);
  await page.click('#slackSearchAnswerTab'); await page.click('#slackSearchGetAnswer'); await page.waitForSelector('#slackSearchAnswer .slack-search-citation');
  assert.equal(readWrites.length, readsBefore);
  const legacySearches = searches.length, legacyAsks = asks;
  await page.click('#slackSearchHistory'); await page.click('.slack-search-history-question');
  assert.equal(await page.$eval('#slackSearchQuery', (e) => e.value), 'Where was the decision?');
  assert.equal(await page.$('#slackSearchAnswer .slack-search-citation'), null);
  assert.match(await page.$eval('#slackSearchPrior', (e) => e.textContent), /Earlier question/);
  await page.waitForFunction(() => /no saved result/i.test(document.querySelector('#slackSearchNotice').textContent));
  assert.equal(historyOpens.at(-1).id, 'h1'); assert.equal(searches.length, legacySearches); assert.equal(asks, legacyAsks);
  await page.click('#slackSearchSubmit'); await page.waitForSelector('.slack-search-result');
  assert.deepEqual(searches.at(-1).priorQuestions, ['Earlier question']);
  assert.equal(searches.at(-1).mode, 'messages');
  await page.click('#slackSearchAnswerTab'); failAnswer = true; await page.click('#slackSearchGetAnswer');
  await page.waitForFunction(() => document.querySelector('#slackSearchNotice').textContent.includes('Sign in to Codex'));
  assert.equal(await page.$$eval('.slack-search-result', (rows) => rows.length), 2);
  failAnswer = 'stub'; await page.click('#slackSearchGetAnswer');
  await page.waitForFunction(() => document.querySelector('#slackSearchNotice').textContent.includes('Answers need the Codex CLI'));
  assert(!(await page.$eval('#slackSearchNotice', (e) => e.textContent)).includes('[object Object]'));
  const noNewSearch = searches.length; await page.click('#slackSearchGetAnswer'); await page.waitForSelector('#slackSearchAnswer .slack-search-citation'); assert.equal(searches.length, noNewSearch);
  // An older refresh must not resurrect questions after a clear completes.
  holdNextHistory = true;
  await submit(page, 'history refresh'); await page.waitForSelector('#slackSearchAnswer .slack-search-citation');
  assert(heldHistory);
  await page.click('#slackSearchHistory'); await page.click('.slack-search-history-clear');
  await page.waitForSelector('.slack-search-history-empty');
  await heldHistory(); await sleep(80);
  assert.equal(await page.$$('.slack-search-history-question').then((rows) => rows.length), 0);
  await page.focus('#slackSearchHistory'); await page.keyboard.press('Escape');
  assert.equal(await page.$eval('#slackSearchView', (e) => e.hidden), true);
  await openAsk(page); await idle(page);
  assert.equal(await page.$eval('#slackSearchHistoryPanel', (e) => e.hidden), true);
  assert.equal(await page.$eval('#slackSearchQuery', (e) => e.value), 'history refresh');
  const beforeEmpty = asks; await submit(page, 'empty'); await page.waitForSelector('.slack-search-citation[data-source-id="research1"]'); assert.equal(asks, beforeEmpty + 1);
  assert.equal(await page.$$eval('.slack-search-citation', (rows) => rows.length), 1);
  await page.click('.slack-search-citation[data-source-id="research1"]');
  assert.match(await page.$eval('#slackSearchContext', (e) => e.textContent), /later Slack search.*Additional context|Additional context.*later Slack search/s);
  assert.equal(await page.$$eval('.slack-search-result', (rows) => rows.length), 1);
  // A failed or canceled research run with no initial evidence can retry its
  // existing context. Late canceled evidence must not replace the new answer.
  failAnswer = true;
  await submit(page, 'empty retry'); await page.waitForSelector('#slackSearchGetAnswer');
  assert.match(await page.$eval('#slackSearchNotice', (e) => e.textContent), /Sign in to Codex/);
  const retryRequest = answerRequests.at(-1).requestId, beforeRetrySearches = searches.length;
  await page.click('#slackSearchGetAnswer'); await page.waitForSelector('.slack-search-citation[data-source-id="research1"]');
  assert.equal(searches.length, beforeRetrySearches); assert.equal(answerRequests.at(-1).requestId, retryRequest);
  holdNextAnswer = true;
  await submit(page, 'empty cancel'); await page.waitForFunction(() => document.querySelector('#slackSearchProgress').textContent.includes('Investigating Slack'));
  const cancelRequest = answerRequests.at(-1).requestId, beforeCancelSearches = searches.length;
  assert(heldAnswer); await page.click('#slackSearchCancel');
  await page.click('#slackSearchGetAnswer'); await page.waitForSelector('.slack-search-citation[data-source-id="research1"]');
  await heldAnswer(); await sleep(80);
  assert.equal(searches.length, beforeCancelSearches); assert.equal(answerRequests.at(-1).requestId, cancelRequest);
  assert.equal(await page.$eval('#slackSearchView', (e) => e.textContent.includes('LATE RESEARCH RESPONSE')), false);
  await submit(page, 'slow'); await page.waitForFunction(() => document.querySelector('#slackSearchProgress').textContent.includes('Searching'));
  await submit(page, 'newer'); await page.waitForSelector('#slackSearchAnswer .slack-search-citation'); await held?.(); await sleep(80);
  assert.equal(await page.$eval('#slackSearchView', (e) => e.textContent.includes('STALE RESPONSE')), false);
  // Escape from the query closes Ask directly while retrieval stays alive and
  // starts the answer stage when messages arrive while Ask is hidden.
  holdNextSearch = true;
  const beforeHiddenSearchAsks = asks;
  await submit(page, 'navigation search'); await waitForFixture(() => heldSearch);
  const navigationSearchCount = searches.length, navigationSearchReleases = releases.length;
  await page.focus('#slackSearchQuery'); await page.keyboard.press('Escape');
  assert.equal(await page.$eval('#slackSearchView', (e) => e.hidden), true);
  await heldSearch();
  await waitForFixture(() => asks === beforeHiddenSearchAsks + 1);
  await waitForFixture(() => answeredRequests.includes(answerRequests.at(-1).requestId));
  assert.equal(await page.$eval('#slackSearchView', (e) => e.hidden), true);
  assert.equal(releases.length, navigationSearchReleases);
  await openAsk(page); await idle(page);
  await page.waitForSelector('#slackSearchAnswer .slack-search-citation');
  assert.equal(await page.$eval('#slackSearchQuery', (e) => e.value), 'navigation search');
  assert.equal(await page.$eval('#slackSearchAnswerTab', (e) => e.getAttribute('aria-selected')), 'true');
  assert(await page.$('#slackSearchAnswer .slack-search-citation'));
  assert.equal(searches.length, navigationSearchCount); assert.equal(asks, beforeHiddenSearchAsks + 1);
  // Switching directly to Messages and reopening mid-answer must neither
  // cancel nor duplicate it. Its later completion remains available on return.
  holdNextAnswer = true; heldAnswer = null;
  await fill(page, '#slackSearchChannel', '#product');
  await submit(page, 'navigation answer'); await waitForFixture(() => heldAnswer);
  const navigationAnswerCount = asks, navigationAnswerSearches = searches.length, navigationAnswerReleases = releases.length;
  await fill(page, '#slackSearchQuery', 'Unsubmitted next question');
  await fill(page, '#slackSearchFollowup', 'Unsubmitted follow-up');
  await page.click('#slackMessagesToggle');
  assert.equal(await page.$eval('#slackSearchView', (e) => e.hidden), true);
  await openAsk(page); await idle(page);
  assert.match(await page.$eval('#slackSearchProgress', (e) => e.textContent), /Investigating Slack/);
  assert.equal(asks, navigationAnswerCount); assert.equal(searches.length, navigationAnswerSearches);
  await page.focus('#slackSearchChannel'); await page.keyboard.press('Escape'); await heldAnswer();
  assert.equal(await page.$eval('#slackSearchView', (e) => e.hidden), true);
  assert.equal(releases.length, navigationAnswerReleases);
  await openAsk(page); await idle(page);
  await page.waitForFunction(() => document.querySelector('#slackSearchAnswer').textContent.includes('LATE RESEARCH RESPONSE'));
  assert.match(await page.$eval('#slackSearchAnswer', (e) => e.textContent), /LATE RESEARCH RESPONSE/);
  assert.equal(await page.$eval('#slackSearchQuery', (e) => e.value), 'Unsubmitted next question');
  assert.equal(await page.$eval('#slackSearchFollowup', (e) => e.value), 'Unsubmitted follow-up');
  assert.equal(await page.$eval('#slackSearchChannel', (e) => e.value), '#product');
  assert.equal(await page.$eval('#slackSearchAnswerTab', (e) => e.getAttribute('aria-selected')), 'true');
  await page.click('#slackSearchMessagesTab'); await page.click('.slack-search-result[data-source-id="m2"]');
  holdNextStatus = true;
  await page.click('#slackSearchBack'); await openAsk(page); await waitForFixture(() => heldStatus);
  assert.equal(await page.$eval('#slackSearchView', (e) => e.classList.contains('is-verifying')), true);
  for (const selector of ['#slackSearchQuery', '#slackSearchResults', '#slackSearchContext']) {
    assert.equal(await page.$eval(selector, (e) => getComputedStyle(e).visibility), 'hidden');
  }
  await heldStatus(); await idle(page);
  assert.equal(await page.$eval('#slackSearchMessagesTab', (e) => e.getAttribute('aria-selected')), 'true');
  assert.equal(await page.$eval('.slack-search-result[data-source-id="m2"]', (e) => e.getAttribute('aria-pressed')), 'true');
  assert.match(await page.$eval('#slackSearchContext', (e) => e.textContent), /Keep permissions on the settings route/);
  assert.equal(asks, navigationAnswerCount); assert.equal(searches.length, navigationAnswerSearches);
  failNextStatus = true;
  await page.click('#slackSearchBack'); await openAsk(page);
  await page.waitForSelector('#slackSearchNotice button');
  assert.match(await page.$eval('#slackSearchNotice', (e) => e.textContent), /Connection check temporarily unavailable/);
  assert.equal(await page.$eval('#slackSearchContext', (e) => getComputedStyle(e).visibility), 'hidden');
  assert.equal(releases.length, navigationAnswerReleases);
  await page.click('#slackSearchNotice button'); await idle(page);
  assert.equal(await page.$eval('#slackSearchQuery', (e) => e.value), 'Unsubmitted next question');
  assert.equal(await page.$eval('.slack-search-result[data-source-id="m2"]', (e) => e.getAttribute('aria-pressed')), 'true');
  assert.equal(asks, navigationAnswerCount); assert.equal(searches.length, navigationAnswerSearches);
  await page.click('#slackSearchAnswerTab'); await page.click('#slackSearchClearFilters');
  await submit(page, 'throttle'); await page.waitForFunction(() => document.querySelector('#slackSearchSubmit').disabled); await idle(page);
  await submit(page, 'switch'); await page.waitForFunction(() => document.querySelector('#slackSearchQuery').value === '' && !document.querySelector('#slackSearchSubmit').disabled);
  assert.equal(await page.$('#slackSearchAnswer .slack-search-citation'), null);
  await submit(page, 'fresh identity'); await page.waitForSelector('#slackSearchAnswer .slack-search-citation');
  await page.click('#slackSearchBack'); assert.equal(await page.$eval('#slackMessagesView', (e) => e.inert), false);
  assert.equal(await page.$eval('#askProbeDraft', (e) => e.value), 'Unsent draft?');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'askProbeDraft');
  assert(releases.length > 0);
  await page.evaluate(() => { document.querySelector('#slackMessagesView').hidden = true; document.querySelector('#keyboardSink').focus(); });
  await page.evaluate(() => { const dialog = document.createElement('div'); dialog.id = 'askProbeDialog'; dialog.setAttribute('role', 'dialog'); dialog.style.cssText = 'position:fixed;inset:100px;z-index:100'; const button = document.createElement('button'); button.textContent = 'Dialog button'; dialog.append(button); document.body.append(dialog); button.focus(); });
  await page.keyboard.type('?'); assert.equal(await page.$eval('#slackSearchView', (e) => e.hidden), true);
  await page.evaluate(() => { document.querySelector('#askProbeDialog').remove(); document.querySelector('#keyboardSink').focus(); });
  await page.keyboard.type('?'); await idle(page); assert.equal(await page.$eval('#slackSearchView', (e) => e.hidden), false);
  await submit(page, 'Where did we decide how onboarding permissions should work?'); await page.waitForSelector('#slackSearchAnswer .slack-search-citation');
  if (process.argv.includes('--screenshot')) {
    fs.mkdirSync(path.join(root, 'docs/designs/slack-search'), { recursive: true });
    await page.screenshot({ path: path.join(root, 'docs/designs/slack-search/implemented.png') });
  }
  await page.setViewport({ width: 850, height: 900 });
  assert.equal(await page.$eval('.slack-search-content', (e) => getComputedStyle(e).flexDirection), 'column');
  assert.equal(await page.$eval('#slackSearchView', (e) => e.scrollWidth <= e.clientWidth), true);
  await page.setViewport({ width: 1440, height: 960 });
  await submit(page, 'access lost'); await page.waitForFunction(() => document.querySelector('#slackSearchNotice').textContent.includes('Search access removed'));
  assert.equal(await page.$$eval('.slack-search-result', (rows) => rows.length), 0); assert.equal(await page.$('#slackSearchAnswer .slack-search-citation'), null);
  // Metadata verification may finish under Ask. Its own inert writer must
  // not re-enable the covered page; the read gate independently checks Ask.
  await page.click('#slackSearchBack');
  await page.evaluate(async () => {
    const view = document.querySelector('#slackMessagesView'); view.hidden = false;
    window.__slackMessages.state.open = true;
    (await import('/plugins/slack/client/legacy/slack-messages-metadata.js')).setSlackMessagesVerifying(true);
  });
  await openAsk(page); await idle(page);
  await page.evaluate(async () => (await import('/plugins/slack/client/legacy/slack-messages-metadata.js')).setSlackMessagesVerifying(false));
  assert.equal(await page.$eval('#slackMessagesView', (e) => e.inert), true);
  const projection = await page.evaluate(async () => {
    const { queueVisibleSlackRead } = await import('/plugins/slack/client/legacy/slack-read-sync.js');
    const view = document.querySelector('#slackMessagesView');
    const element = document.createElement('section');
    element.style.cssText = 'position:fixed;left:300px;top:180px;width:320px;height:100px';
    const timeline = document.createElement('div'); timeline.style.cssText = 'width:300px;height:90px';
    const row = document.createElement('div'); row.className = 'slack-message-row'; row.dataset.messageTs = '1790086440.000100'; row.textContent = 'Visible geometry fixture'; row.style.cssText = 'width:280px;height:50px';
    timeline.append(row); element.append(timeline); view.append(element);
    const fixture = { id: 'ask-read-guard', ref: { conversationId: 'C1' }, element, timelineEl: timeline, readAckAuthoritative: true };
    let projected = 0; const listener = () => { projected += 1; };
    window.addEventListener('slack:message-read', listener);
    view.inert = false; // Simulate an independent stale writer; the read gate still wins.
    queueVisibleSlackRead(fixture); const coveredCount = projected;
    document.querySelector('#slackSearchView').hidden = true;
    queueVisibleSlackRead(fixture); const controlCount = projected;
    document.querySelector('#slackSearchView').hidden = false;
    clearTimeout(fixture.readAckTimer); element.remove();
    window.removeEventListener('slack:message-read', listener);
    (await import('/plugins/slack/client/legacy/slack-messages-metadata.js')).setSlackMessagesVerifying(false);
    return { coveredCount, controlCount };
  });
  assert.deepEqual(projection, { coveredCount: 0, controlCount: 1 });
  await page.click('#slackMessagesToggle');
  assert.equal(await page.$eval('#slackSearchView', (e) => e.hidden), true);
  assert.equal(await page.$eval('#slackMessagesView', (e) => e.hidden), false);
  assert.equal(await page.$eval('#slackMessagesView', (e) => e.inert), false);
  assert.equal(await page.evaluate(() => window.__slackMessages.state.open), true);
  access = { coverage: 'Public channels, private channels, DMs, group DMs', channelTypes: ['public_channel', 'private_channel', 'im', 'mpim'], searchable: true, missingScopes: [], capabilitiesKnown: true, consentStatus: 'managed_by_slack' };
  await openAsk(page); await idle(page);
  await page.waitForFunction(() => [...document.querySelectorAll('#slackSearchChannels option')].some((e) => e.value === 'Private · #planning'));
  assert.equal(await page.$eval('#slackSearchSetup', (e) => e.hidden), true);
  assert.match(await page.$eval('#slackSearchCoverage', (e) => e.textContent), /private channels, DMs, group DMs/);
  assert.deepEqual(await page.$$eval('#slackSearchChannels option', (rows) => rows.map((e) => e.value)), ['#product', '#engineering', 'Private · #planning', 'Private · #new-private']);
  await page.click('#slackSearchMessagesTab'); await submit(page, 'expanded');
  await page.waitForFunction(() => document.querySelectorAll('.slack-search-result').length === 4);
  assert.equal(searches.at(-1).channelTypes, undefined); // The server requests all granted types by default.
  const labels = await page.$$eval('.slack-search-result-meta strong', (rows) => rows.map((e) => e.textContent));
  assert.deepEqual(labels, ['[1] Direct message · Maya Chen', '[2] Group DM · Maya and Theo', '[3] Private channel · #planning', '[4] Conversation · Restricted discussion']);
  const readsBeforeExpanded = readWrites.length;
  for (const id of ['dm', 'group', 'private', 'unknown']) {
    await page.click(`.slack-search-result[data-source-id="${id}"]`);
    const label = labels[['dm', 'group', 'private', 'unknown'].indexOf(id)].replace(/^\[\d\] /, '');
    assert.equal(await page.$eval('.slack-search-context-header h3', (e) => e.textContent), `${label} · Conversation context`);
  }
  assert.equal(readWrites.length, readsBeforeExpanded);
  await fill(page, '#slackSearchChannel', 'Private · #planning'); await submit(page, 'private filter');
  await page.waitForFunction(() => document.querySelectorAll('.slack-search-result').length === 1);
  assert.equal(searches.at(-1).filters.channel, 'G3');
  await page.setViewport({ width: 850, height: 900 });
  assert.equal(await page.$eval('#slackSearchView', (e) => e.scrollWidth <= e.clientWidth), true);
  await page.setViewport({ width: 1440, height: 960 });
  await page.click('#slackSearchClearFilters');
  const beforeEmptyMessages = asks;
  await submit(page, 'empty messages'); await page.waitForFunction(() => document.querySelector('#slackSearchProgress').textContent === '');
  assert.equal(asks, beforeEmptyMessages); assert.equal(await page.$$eval('.slack-search-result', (rows) => rows.length), 0);
  await page.click('#slackSearchAnswerTab'); await page.waitForSelector('#slackSearchGetAnswer');
  assert.equal(asks, beforeEmptyMessages);
  await page.click('#slackSearchGetAnswer'); await page.waitForSelector('.slack-search-citation[data-source-id="research1"]');
  assert.equal(await page.$eval('#slackSearchAnswer', (e) => e.textContent.includes('searches public channels')), false);
  // Retaining a visit cannot expose earlier private evidence after permissions
  // change. Reopening masks both drafts and results until status is verified.
  const beforeScopeRequest = answerRequests.at(-1).requestId;
  await page.click('#slackSearchBack');
  access = { coverage: 'Public channels', channelTypes: ['public_channel'], searchable: true, missingScopes: ['search:read.private', 'search:read.im', 'search:read.mpim'], capabilitiesKnown: true, consentStatus: 'managed_by_slack' };
  holdNextStatus = true; heldStatus = null;
  await openAsk(page); await waitForFixture(() => heldStatus);
  assert.equal(await page.$eval('#slackSearchAnswer', (e) => getComputedStyle(e).visibility), 'hidden');
  assert.equal(await page.$eval('#slackSearchQuery', (e) => getComputedStyle(e).visibility), 'hidden');
  await heldStatus(); await idle(page);
  assert.equal(await page.$eval('#slackSearchQuery', (e) => e.value), '');
  assert.equal(await page.$$eval('.slack-search-result', (rows) => rows.length), 0);
  assert.equal(await page.$('#slackSearchAnswer .slack-search-citation'), null);
  assert(releases.includes(beforeScopeRequest));
  // An answer from the old identity must stay canceled even if its response
  // arrives after a hidden visit has been reopened under another Slack user.
  await page.click('#slackSearchAnswerTab');
  holdNextAnswer = true; heldAnswer = null;
  await submit(page, 'hidden identity'); await waitForFixture(() => heldAnswer);
  const oldIdentityRequest = answerRequests.at(-1).requestId;
  await page.click('#slackSearchBack'); identity = 'T3:U3';
  await openAsk(page); await idle(page);
  assert.equal(await page.$eval('#slackSearchQuery', (e) => e.value), '');
  assert(releases.includes(oldIdentityRequest));
  await heldAnswer(); await sleep(80);
  assert.equal(await page.$$eval('.slack-search-result', (rows) => rows.length), 0);
  assert.equal(await page.$eval('#slackSearchView', (e) => e.textContent.includes('LATE RESEARCH RESPONSE')), false);
  // The server keeps result snapshots; a completely new page can reopen an
  // answer and its exact source context without invoking Slack or Codex again.
  const savedAt = '2026-09-28T18:00:00.000Z';
  const savedEntry = { id: 'saved-answer', query: 'Saved onboarding decision', mode: 'messages',
    filters: { channel: 'C1', from: 'U1', after: '2026-09-01', before: '2026-09-29' },
    priorQuestions: ['Original context question'], createdAt: savedAt, updatedAt: savedAt,
    hasResult: true, resultSavedAt: savedAt, resultKind: 'answer', messageCount: 2 };
  const savedMessagesEntry = { ...savedEntry, id: 'saved-messages', query: 'Saved matching messages',
    filters: { channel: '', from: '', after: '', before: '' }, priorQuestions: [], resultKind: 'messages' };
  const unavailableEntry = { ...savedEntry, id: 'unavailable', query: 'Question with changed access', hasResult: false };
  const savedMatches = [{ ...matches[0], text: 'Saved source: Members remain the default.',
    context: [{ ...matches[0].context[0], text: 'Saved surrounding conversation.' }] }, matches[1]];
  const savedResult = { savedAt, matches: savedMatches, coverage: access.coverage,
    channelTypes: access.channelTypes, missingScopes: access.missingScopes,
    sourceIdsUsed: ['m1'], research: { calls: 2, searches: 1, reads: 1, limited: false },
    answer: { paragraphs: [{ text: 'Previously saved answer: use the Member role.', sourceIds: ['m1'] }], insufficientEvidence: false } };
  histories.push(savedEntry, savedMessagesEntry, unavailableEntry);
  historyResults.set(savedEntry.id, savedResult);
  historyResults.set(savedMessagesEntry.id, { ...savedResult, answer: null, sourceIdsUsed: [], research: null });
  unavailableHistoryResults.add(unavailableEntry.id);
  const savedSearchCount = searches.length, savedAskCount = asks, savedReadWrites = readWrites.length;
  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(() => window.__slackMessages && window.__workspaces?.ready());
  await openAsk(page); await idle(page);
  await page.click('#slackSearchHistory');
  await page.waitForFunction(() => document.querySelector('#slackSearchHistoryPanel').textContent.includes('Saved answer'));
  assert.match(await page.$eval('#slackSearchHistoryPanel', (e) => e.textContent), /Saved answer.*2 sources/s);
  await openHistory(page, savedEntry.query);
  await page.waitForFunction(() => document.querySelector('#slackSearchAnswer').textContent.includes('Previously saved answer'));
  assert.equal(historyOpens.at(-1).id, savedEntry.id);
  assert.equal(searches.length, savedSearchCount); assert.equal(asks, savedAskCount);
  assert.equal(await page.$eval('#slackSearchAnswerTab', (e) => e.getAttribute('aria-selected')), 'true');
  assert.equal(await page.$eval('#slackSearchQuery', (e) => e.value), savedEntry.query);
  assert.equal(await page.$eval('#slackSearchChannel', (e) => e.value), 'C1');
  assert.equal(await page.$eval('#slackSearchFrom', (e) => e.value), 'U1');
  assert.equal(await page.$eval('#slackSearchAfter', (e) => e.value), savedEntry.filters.after);
  assert.equal(await page.$eval('#slackSearchBefore', (e) => e.value), savedEntry.filters.before);
  assert.equal(await page.$eval('#slackSearchDate', (e) => e.value), 'custom');
  assert.match(await page.$eval('#slackSearchPrior', (e) => e.textContent), /Original context question/);
  assert.match(await page.$eval('#slackSearchProgress', (e) => e.textContent), /Saved/);
  await page.click('#slackSearchAnswer .slack-search-citation');
  assert.match(await page.$eval('#slackSearchContext', (e) => e.textContent), /Saved surrounding conversation.*Saved source/s);
  await page.click('#slackSearchMessagesTab');
  assert.equal(await page.$$eval('.slack-search-result', (rows) => rows.length), 2);
  assert.equal(await page.$eval('#slackSearchMore', (e) => e.hidden), true);
  await page.click('.slack-search-result[data-source-id="m2"]');
  assert.equal(await page.$('#searchXss'), null);
  assert.equal(await page.$eval('#slackSearchContext', (e) => e.querySelectorAll('a').length), 0);
  assert.equal(readWrites.length, savedReadWrites);
  // Follow-ups from saved results reuse the original user context and filters.
  await page.click('#slackSearchAnswerTab');
  await fill(page, '#slackSearchFollowup', 'What happened after that decision?');
  await page.click('#slackSearchFollowupSubmit');
  await page.waitForSelector('#slackSearchAnswer .slack-search-citation');
  assert.deepEqual(searches.at(-1).priorQuestions, [...savedEntry.priorQuestions, savedEntry.query]);
  assert.deepEqual(searches.at(-1).filters, savedEntry.filters);
  assert.equal(searches.at(-1).query, 'What happened after that decision?');
  // Message-only history can obtain an answer from the restored server context,
  // without paying for another initial search or losing the saved messages.
  const beforeSavedMessagesSearch = searches.length, beforeSavedMessagesAsk = asks;
  await openHistory(page, savedMessagesEntry.query);
  await page.waitForFunction(() => document.querySelector('#slackSearchProgress').textContent.startsWith('Saved'));
  assert.equal(await page.$eval('#slackSearchMessagesTab', (e) => e.getAttribute('aria-selected')), 'true');
  assert.equal(asks, beforeSavedMessagesAsk); assert.equal(searches.length, beforeSavedMessagesSearch);
  await page.click('#slackSearchAnswerTab'); await page.click('#slackSearchGetAnswer');
  await page.waitForSelector('#slackSearchAnswer .slack-search-citation');
  assert.equal(asks, beforeSavedMessagesAsk + 1); assert.equal(searches.length, beforeSavedMessagesSearch);
  assert.match(answerRequests.at(-1).requestId, /^history-request-/);
  // A saved body that is no longer allowed never leaves prior evidence visible.
  await openHistory(page, unavailableEntry.query);
  await page.waitForFunction(() => document.querySelector('#slackSearchNotice').textContent.includes('current Slack access'));
  assert.equal(await page.$eval('#slackSearchQuery', (e) => e.value), unavailableEntry.query);
  assert.equal(await page.$$eval('.slack-search-result', (rows) => rows.length), 0);
  assert.equal(await page.$('#slackSearchAnswer .slack-search-citation'), null);
  assert.equal(searches.length, beforeSavedMessagesSearch); assert.equal(asks, beforeSavedMessagesAsk + 1);
  // Opening history has the same background lifetime as search: Escape keeps
  // it alive, but a replacement question or changed identity discards it.
  holdNextHistoryOpen = true; heldHistoryOpen = null;
  await openHistory(page, savedEntry.query); await waitForFixture(() => heldHistoryOpen);
  assert.match(await page.$eval('#slackSearchProgress', (e) => e.textContent), /Opening saved result/);
  const beforeHistoryNavigationSearch = searches.length, beforeHistoryNavigationAsk = asks;
  await page.focus('#slackSearchQuery'); await page.keyboard.press('Escape'); await heldHistoryOpen();
  await sleep(80);
  assert.equal(await page.$eval('#slackSearchView', (e) => e.hidden), true);
  await openAsk(page); await idle(page);
  await page.waitForFunction(() => document.querySelector('#slackSearchAnswer').textContent.includes('Previously saved answer'));
  assert.equal(searches.length, beforeHistoryNavigationSearch); assert.equal(asks, beforeHistoryNavigationAsk);
  holdNextHistoryOpen = true; heldHistoryOpen = null;
  await openHistory(page, savedEntry.query); await waitForFixture(() => heldHistoryOpen);
  await page.click('#slackSearchAnswerTab'); await submit(page, 'Replacement for saved history');
  await page.waitForSelector('#slackSearchAnswer .slack-search-citation');
  await heldHistoryOpen(); await sleep(80);
  assert.equal(await page.$eval('#slackSearchQuery', (e) => e.value), 'Replacement for saved history');
  assert.equal(await page.$eval('#slackSearchAnswer', (e) => e.textContent.includes('Previously saved answer')), false);
  holdNextHistoryOpen = true; heldHistoryOpen = null;
  await openHistory(page, savedEntry.query); await waitForFixture(() => heldHistoryOpen);
  await page.click('#slackSearchBack'); identity = 'T4:U4'; histories.length = 0; historyResults.clear();
  await openAsk(page); await idle(page); await heldHistoryOpen(); await sleep(80);
  assert.equal(await page.$eval('#slackSearchQuery', (e) => e.value), '');
  assert.equal(await page.$$eval('.slack-search-result', (rows) => rows.length), 0);
  assert.equal(await page.$eval('#slackSearchAnswer', (e) => e.textContent.includes('Previously saved answer')), false);
  // Explicit source handoff retains the answer and drafts, targets the exact
  // source, and leaves acknowledgment to the ordinary Messages reader.
  await page.click('#slackSearchAnswerTab');
  await submit(page, 'Source navigation'); await page.waitForSelector('#slackSearchAnswer .slack-search-citation');
  await fill(page, '#slackSearchQuery', 'An unsent next question');
  await fill(page, '#slackSearchFollowup', 'An unsent follow-up');
  // Open in Slack goes app-first: an unmodified click POSTs the source's exact
  // target and opens no tab when the desktop app takes it, a non-ok answer opens
  // the https permalink, a modified click keeps the browser's own default, and
  // Copy link still copies the permalink. A window click listener (the last to
  // run) records whether the link's handler took the click, then cancels it.
  await page.evaluate(() => {
    window.askOpened = []; window.askCopied = []; window.askClicks = [];
    window.open = (...args) => { window.askOpened.push(args.map(String)); return null; };
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (value) => { window.askCopied.push(String(value)); } } });
    window.askClickNet = (event) => {
      const link = event.target?.closest?.('a[href]');
      if (!link) return;
      window.askClicks.push({ href: link.href, defaultPrevented: event.defaultPrevented });
      event.preventDefault();
    };
    window.addEventListener('click', window.askClickNet);
  });
  const askOpenLink = '#slackSearchContext .slack-search-context-actions a.slack-search-action';
  const askOpenBody = JSON.stringify({ conversationId: matches[0].channelId, ts: matches[0].ts, threadTs: '1790086200.000100' });
  assert.equal(await page.$eval(askOpenLink, (e) => [e.href, e.target, e.rel].join(' ')), `${matches[0].permalink} _blank noopener noreferrer`);
  slackOpens.length = 0; slackOpenAnswer = { status: 200, payload: { ok: true } };
  await page.click(askOpenLink); await waitForFixture(() => slackOpens.length === 1); await sleep(100);
  assert.deepEqual(slackOpens, [{ method: 'POST', contentType: 'application/json', body: askOpenBody }]);
  assert.deepEqual(await page.evaluate(() => [window.askOpened.length, window.askClicks.at(-1)?.defaultPrevented]), [0, true]);
  slackOpenAnswer = { status: 200, payload: { ok: false, error: "Slack desktop app isn't available." } };
  await page.click(askOpenLink); await waitForFixture(() => slackOpens.length === 2);
  await page.waitForFunction(() => window.askOpened.length === 1);
  assert.equal(slackOpens[1].body, askOpenBody);
  assert.deepEqual(await page.evaluate(() => window.askOpened[0]), [matches[0].permalink, '_blank', 'noopener,noreferrer']);
  await page.$eval(askOpenLink, (e) => e.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, metaKey: true })));
  await sleep(150);
  assert.equal(slackOpens.length, 2);
  assert.deepEqual(await page.evaluate(() => [window.askOpened.length, window.askClicks.at(-1)]), [1, { href: matches[0].permalink, defaultPrevented: false }]);
  await page.$$eval('#slackSearchContext .slack-search-context-actions button', (buttons) => buttons.find((e) => e.textContent === 'Copy link').click());
  await page.waitForFunction(() => window.askCopied.length === 1);
  assert.deepEqual(await page.evaluate(() => window.askCopied), [matches[0].permalink]);
  await page.evaluate(() => window.removeEventListener('click', window.askClickNet));
  slackOpenAnswer = { status: 200, payload: { ok: true } };
  const sourceSearches = searches.length, sourceAsks = asks, sourceReads = readWrites.length;
  await page.evaluate(() => window.addEventListener('slack:notification-open', (event) => {
    window.askSourceHandoff = structuredClone(event.detail);
  }, { once: true }));
  await page.click('#slackSearchContext .slack-search-context-actions button.is-primary');
  assert.deepEqual(await page.evaluate(() => window.askSourceHandoff), {
    ref: { conversationId: matches[0].channelId, ts: matches[0].ts, threadTs: '1790086200.000100' },
  });
  assert.equal(await page.$eval('#slackSearchView', (e) => e.hidden), true);
  assert.equal(await page.$eval('#slackMessagesView', (e) => e.hidden), false);
  assert.equal(await page.$eval('#slackSearchReturn', (e) => e.hidden), false);
  await page.click('#slackSearchReturn'); await idle(page);
  assert.equal(await page.$eval('#slackSearchQuery', (e) => e.value), 'An unsent next question');
  assert.equal(await page.$eval('#slackSearchFollowup', (e) => e.value), 'An unsent follow-up');
  assert(await page.$('#slackSearchAnswer .slack-search-citation'));
  assert.equal(searches.length, sourceSearches); assert.equal(asks, sourceAsks); assert.equal(readWrites.length, sourceReads);
  await submit(page, 'Replacement source navigation'); await page.waitForSelector('#slackSearchAnswer .slack-search-citation');
  assert.equal(await page.$eval('#slackSearchReturn', (e) => e.hidden), true);
  assert.deepEqual(errors, []);
  console.log('Ask Slack browser: PASS — Open in Slack asks the desktop app first (exact source/thread target; permalink fallback; modified clicks and Copy link keep the https URL), exact source/thread handoff without notification acknowledgment, return to retained answer and drafts without rerunning, saved history answers/sources after page reload without rerunning, saved-message answers and follow-ups, unavailable snapshots, history-open navigation/supersession/identity fences, background retrieval/research across navigation, retained drafts/filters/selection, masked reopen verification, identity/grant changes discard retained evidence, layout/draft preservation, normal-mode entry, safe text/links, citations and enriched context, research from empty results, cancel/retry by requestId, retrieval-only pagination, legacy history inputs/no autosubmit, supersession, rate limit, identity/access reset, release, scope coverage/setup, DM/group/private labels and channel filters.');
} finally {
  await browser?.close();
  await harness.shutdown();
}
