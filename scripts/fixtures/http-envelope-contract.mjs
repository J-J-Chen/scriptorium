// The HTTP envelope contract (phase 4 increment 4.5a): one row per core /api
// route, which probe-http-envelope checks against the route table a probe
// instance records (GET /api/_test/routes; the _test seams are left out). 4.5b
// migrates the rows area by area; a plugin's rows join with its commit.
//
// The envelope (src/server/http/route.js): {ok: false, code, error: "<human
// message>"} plus an optional retryAfterMs, details and a route's own extras. A
// route's existing codes stay byte-identical (kebab or snake); a code new in
// Phase 4 is snake_case.
//
// A row, keyed "METHOD /path" exactly as the table records it:
//   - codes: the `code` strings the route's own code answers; reasons: the
//     `reason` strings of its {ok: false, reason} answers (4.5b keeps them for
//     old tabs and adds a code);
//   - sideEffect: it can launch an app or a terminal, kill or type into a
//     process, restart the server, spend model quota or write upstream. The
//     probe sends such a route nothing but text/plain, and only when its stack
//     shows a JSON gate before the handler;
//   - jsonOnly: its recorded stack has that gate (route.js jsonOnly, the host's
//     postJson);
//   - legacyBodyless: a body-less caller is supported (an unreloaded tab's
//     Restart, the agent shims' posts), so no JSON gate may ever go in front of
//     it, and the probe sends it nothing;
//   - legacyObjectError: an answer carries an object-valued `error` (kept for
//     the readers written against it; 4.5b adds a top-level code and message);
//   - migrated: every error body the route writes itself is the envelope
//     (vacuously so when it writes none: a throw reaches the global handler,
//     which answers the envelope). The count of migrated:false rows that are
//     not legacyObjectError, core's and every plugin's, may only shrink
//     (probe-http-envelope compares it with the merge-base's), so a row joins
//     migrated unless it keeps the legacy object shape;
//   - invalid: {json, status}: a JSON body the route refuses with that status
//     before it changes anything, which the probe sends to check the shape.
//
// Import-free plain ESM: the probe imports the merge-base's copy too (git show
// into a data: URL), so nothing here may touch node:* or the DOM.

export const CODE_RE = /^[a-z][a-z0-9_-]*$/;
export const ROW_FIELDS = Object.freeze([
  "codes", "reasons", "sideEffect", "jsonOnly", "legacyBodyless", "legacyObjectError", "migrated", "invalid",
]);
// The global error handler's answer to a malformed JSON body (body-parser's
// own message, which quotes the body, is never sent).
export const MALFORMED_JSON = Object.freeze({ status: 400, body: { ok: false, code: "invalid_request", error: "Invalid JSON request body." } });
// The malformed body the probe sends: short enough that V8's parse error
// quotes it whole, so an answer that passed that message on would carry it.
export const MALFORMED_BODY = '{"zq-marker":x}';
// Routes whose malformed JSON is answered by their own handler, not the global
// one, with its own code and text, compared whole: /api/settings's path-scoped
// handler (the envelope since 4.5b, its kebab code kept), and the pr-reviews
// plugin's body-error mapper on every /api/pr-reviews path (the envelope since
// 4.5b, its kebab code and text kept), listed for the rows the probe sends
// malformed JSON (no GET, side effect or legacyBodyless).
const PR_REVIEWS_BODY_ERROR = { status: 400, body: { ok: false, code: "invalid-request", error: "The request body is not valid JSON." } };
export const LEGACY_BODY_ERRORS = Object.freeze({
  "PATCH /api/settings": { status: 400, body: { ok: false, error: "The request body is not valid JSON.", code: "invalid-request" } },
  "POST /api/pr-reviews/ignore": PR_REVIEWS_BODY_ERROR,
  "POST /api/pr-reviews/runs/:id/ack": PR_REVIEWS_BODY_ERROR,
  "POST /api/pr-reviews/skip": PR_REVIEWS_BODY_ERROR,
});
// The plugin host's 503 for a path of a plugin that is not on (every
// routePrefixes and legacyPaths entry): {ok: false, error: {code, plugin,
// reason}, code, message}, no-store. The object stays for its readers; the
// top-level code (the object's) and message are 4.5b's.
export const PLUGIN_STUB = Object.freeze({
  status: 503, codes: ["plugin_disabled", "plugin_failed", "plugin_unavailable"], legacyObjectError: true, migrated: false,
});

const row = (fields = {}) => ({
  codes: [], reasons: [], sideEffect: false, jsonOnly: false, legacyBodyless: false, legacyObjectError: false,
  migrated: false, invalid: null, ...fields,
});

export const ROUTES = {
  "POST /api/agents/continue-stopped": row({ codes: ["invalid_request", "json-required"], sideEffect: true, jsonOnly: true, migrated: true }),
  "GET /api/agents/support": row({ migrated: true }),
  "GET /api/capabilities": row({ migrated: true }),
  "GET /api/config": row({ migrated: true }),
  "POST /api/csp-report": row({ migrated: true }),
  "GET /api/diagnostics": row({ codes: ["diagnostics_failed"], migrated: true }),
  "GET /api/files/content": row({ codes: ["binary_file", "file_not_found", "file_too_large", "forbidden", "invalid_request", "path_is_directory"], migrated: true }),
  "GET /api/files/list": row({ codes: ["forbidden", "invalid_request", "path_not_found"], migrated: true }),
  "POST /api/integrations/:id/disconnect": row({
    codes: ["credential-overridden", "error", "integration_not_found", "json-required", "secrets-corrupt", "secrets-locked", "secrets-newer", "secrets-value"],
    jsonOnly: true, migrated: true, invalid: { json: {}, status: 404 },
  }),
  "GET /api/notifications": row({ migrated: true }),
  "POST /api/notifications/ack": row({ codes: ["internal", "invalid_request"], sideEffect: true, migrated: true }),
  "POST /api/notifications/bulk": row({ codes: ["internal", "invalid_request"], sideEffect: true, migrated: true }),
  "POST /api/notifications/clean-leaked-daemons": row({ codes: ["busy", "internal", "json-required", "leak_monitor_not_running", "not_flagged", "not_probe_residue", "scan_failed", "unverified"], reasons: ["busy", "not-flagged", "not-probe-residue", "scan-failed", "unverified"], sideEffect: true, jsonOnly: true, migrated: true }),
  "GET /api/notifications/config": row({ migrated: true }),
  "POST /api/notifications/config": row({ migrated: true }),
  "GET /api/notifications/history": row({ migrated: true }),
  "POST /api/notifications/kill-process": row({ codes: ["bad_pid", "internal", "kill_failed", "leak_monitor_not_running", "not_flagged", "pid_reused", "scan_failed"], reasons: ["bad-pid", "kill-failed", "not-flagged", "pid-reused", "scan-failed"], sideEffect: true, migrated: true }),
  "POST /api/notifications/open": row({ codes: ["invalid_target", "open_failed", "unavailable"], reasons: ["unavailable"], sideEffect: true, migrated: true }),
  "POST /api/notifications/report-error": row({ migrated: true }),
  "GET /api/plugins": row({ migrated: true }),
  "POST /api/server/restart": row({ codes: ["not_primary", "not_supervised", "preflight_failed"], sideEffect: true, legacyBodyless: true, migrated: true }),
  "GET /api/settings": row({ migrated: true }),
  "PATCH /api/settings": row({
    codes: ["invalid-request", "json-required", "setting-invalid", "setting-overridden", "setting-unknown", "settings-error", "settings-locked", "settings-newer", "settings-not-ready"],
    jsonOnly: true, migrated: true, invalid: { json: [], status: 400 },
  }),
  "GET /api/settings/status": row({ migrated: true }),
  "GET /api/storage": row({ codes: ["storage-error"], migrated: true }),
  "POST /api/storage/apply": row({ codes: ["boot-pending", "invalid-request", "json-required", "scan-changed", "stopping", "storage-error", "unknown-provider"], jsonOnly: true, migrated: true, invalid: { json: [], status: 400 } }),
  "GET /api/tasks": row({ migrated: true }),
  "POST /api/tasks/:command": row({ codes: ["backstop_required", "invalid_date", "invalid_request", "no_proposal", "not_waiting", "nudge_exhausted", "owned_cool", "parole_required", "persist_failed", "review_session", "smolder_bare_resleep_blocked", "terminal_not_found", "unknown_task_command", "watermark_persist_failed"], reasons: ["backstop-required", "invalid-date", "no-proposal", "not-waiting", "nudge-exhausted", "owned-cool", "parole-required", "persist-failed", "review-session", "smolder-bare-resleep-blocked", "terminal-not-found", "watermark-persist-failed"], migrated: true, invalid: { json: {}, status: 404 } }),
  "GET /api/terminals": row({ migrated: true }),
  "POST /api/terminals": row({ codes: ["ptyhost_socket_path_too_long", "terminal-cap", "unavailable"], sideEffect: true, migrated: true }),
  "DELETE /api/terminals/:id": row({ codes: ["read-only", "terminal_not_found"], sideEffect: true, migrated: true }),
  "POST /api/terminals/:id/claude-accounts": row({ codes: ["account_identity_changed", "account_list_stale", "account_routing_refused", "account_routing_unavailable", "accounts_cooling_down", "accounts_disabled", "local_process_only", "no_available_account", "no_available_account_credential", "plugin_disabled", "plugin_failed", "plugin_unavailable", "routing_unavailable"], reasons: ["account-identity-changed", "account-list-stale", "accounts-cooling-down", "accounts-disabled", "no-available-account", "no-available-account-credential", "routing-unavailable"], legacyBodyless: true, legacyObjectError: true }),
  "POST /api/terminals/:id/describe": row({ codes: ["described", "disabled", "json-required", "missing", "not_agent", "running"], sideEffect: true, jsonOnly: true, migrated: true }),
  "POST /api/terminals/:id/fork": row({
    codes: [
      "blocked", "changed", "cwd_unavailable", "gone", "identity_drift", "in_flight", "invalid_request", "json-required", "no_session",
      "not_owner", "restarting", "restoring", "review", "source_not_in_workspace", "spawn_failed", "terminal_not_found",
      "unsupported_approval", "unsupported_provider", "zsh-missing",
    ],
    sideEffect: true, jsonOnly: true, migrated: true,
  }),
  // 5.22 (src/server/terminals/hibernation.js): the user's Hibernate ends a
  // daemon, a wake launches the recorded agent.
  "POST /api/terminals/:id/hibernate": row({
    codes: [
      "agent-busy", "busy", "changed", "exited", "hibernated", "json-required", "not-found", "not-ptyhost", "not-ready",
      "not-resumable", "read-only", "review", "stopping",
    ],
    sideEffect: true, jsonOnly: true, migrated: true,
  }),
  "POST /api/terminals/:id/wake": row({
    codes: ["exited", "hibernating", "json-required", "not-found", "not-hibernated", "read-only", "review", "stopping"],
    sideEffect: true, jsonOnly: true, migrated: true,
  }),
  "POST /api/terminals/:id/signal": row({
    codes: [
      "agent_state_unavailable", "invalid_signal_journal_key", "read-only", "signal_journal_unavailable", "signal_ordering_failed",
      "signal_persistence_failed", "terminal_not_found", "terminal_restoring", "unknown_signal_type",
    ],
    legacyBodyless: true, migrated: true,
  }),
  "GET /api/workspaces": row({ migrated: true }),
  "POST /api/workspaces/add-item": row({ codes: ["internal", "invalid_item", "invalid_path", "path_not_allowed", "workspace_not_found"], migrated: true, invalid: { json: { id: 42 }, status: 400 } }),
  "POST /api/workspaces/create": row({ codes: ["internal", "invalid_path", "path_not_allowed"], migrated: true, invalid: { json: { dir: 42 }, status: 400 } }),
  "POST /api/workspaces/delete": row({ codes: ["internal"], migrated: true }),
  "POST /api/workspaces/duplicate": row({ codes: ["internal", "invalid_path", "path_not_allowed", "workspace_not_found"], migrated: true, invalid: { json: { id: 42 }, status: 404 } }),
  "POST /api/workspaces/home-dir": row({ codes: ["workspace_not_found"], migrated: true, invalid: { json: { id: 42 }, status: 404 } }),
  "POST /api/workspaces/remove-item": row({ migrated: true }),
  "POST /api/workspaces/rename-item": row({ codes: ["item_not_found", "workspace_not_found"], migrated: true, invalid: { json: { id: 42, itemId: "x" }, status: 404 } }),
  "POST /api/workspaces/reorder": row({ migrated: true }),
  "POST /api/workspaces/reorder-items": row({ migrated: true }),
  "POST /api/workspaces/update": row({ codes: ["internal", "invalid_path", "path_not_allowed", "workspace_not_found"], migrated: true, invalid: { json: { id: 42 }, status: 404 } }),
};

const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

// The envelope: ok false, a code, a string message.
// Per plugin (4.5b): the rows of the /api routes its ctx.router records (the
// table's `plugin` field), keyed and shaped like ROUTES; probe-http-envelope
// boots each plugin on alone (its manifest's probe.env) and checks its rows as
// it checks core's. A plugin that owns /api paths (routePrefixes, legacyPaths)
// has a table; one that registers no route (cswap-accounts, report-watcher,
// window-descriptions) has none.
export const PLUGIN_ROUTES = {
  google: {
    // Every route that reaches Google (a read with the refresh or access
    // token, a write, the token exchange) or steers the browser is a side
    // effect, as is Connect (it stores the OAuth client). The dismiss/clear
    // pair's 400 and read/trash's 409 integration-disabled are core's helpers'
    // (server.js registerWidgetDismissRoutes, refuseDisabledIntegration), as
    // are Connect's credential-overridden and the secrets store's codes
    // (refuseOverriddenConnect, storeConnectValues). auth/start and the OAuth
    // callback are pages a tab navigates to: a refusal is a sentence (text or
    // HTML) for the person, never a JSON body, so they stay not migrated. Soft 200
    // {ok: false} codes: mark_read_failed, trash_failed (a message Gmail
    // refused), open_disabled, open_failed (/open: the client window.open()s).
    "GET /api/gcal/events": row({ sideEffect: true, migrated: true }),
    "GET /api/gmail/auth/start": row({}),
    "POST /api/gmail/connect": row({
      codes: [
        "client_secret_required", "credential-overridden", "error", "invalid_client_id", "invalid_client_secret", "secrets-corrupt",
        "secrets-locked", "secrets-newer", "secrets-value", "setting-overridden",
      ],
      sideEffect: true, migrated: true,
    }),
    "GET /api/gmail/notifications": row({ sideEffect: true, migrated: true }),
    "POST /api/gmail/notifications/clear": row({ sideEffect: true, migrated: true }),
    "POST /api/gmail/notifications/dismiss": row({ codes: ["invalid_request"], migrated: true }),
    "POST /api/gmail/notifications/read": row({
      codes: ["integration-disabled", "invalid_request", "mark_read_failed", "not_connected", "upstream_error"], sideEffect: true, migrated: true,
    }),
    "POST /api/gmail/notifications/trash": row({
      codes: ["integration-disabled", "invalid_request", "not_connected", "trash_failed", "upstream_error"], sideEffect: true, migrated: true,
    }),
    "GET /api/gmail/oauth/callback": row({ sideEffect: true }),
    "POST /api/gmail/open": row({ codes: ["invalid_url", "open_disabled", "open_failed"], sideEffect: true, migrated: true }),
  },
  linear: {
    // Every route that reaches Linear with the key (a read, a write, Connect's
    // check of the pasted key) or launches the app is a side effect; writes
    // are never retried (resilient:false). The dismiss/clear pair's 400,
    // read/comment/reaction's 409 integration-disabled and Connect's
    // credential-overridden, settings store and secrets store codes are core's
    // helpers' (server.js registerWidgetDismissRoutes,
    // refuseDisabledIntegration, refuseOverriddenConnect,
    // enableIntegrationsForConnect, storeConnectValues). request_failed: a
    // throw with no code of ours keeps its status (400 when none). Soft 200
    // {ok: false} codes: mark_read_failed (read: an id Linear refused);
    // integration-disabled (the issue detail, Linear off); record_failed,
    // open_disabled, app_missing, unavailable, open_failed (/open, reasons kept).
    "GET /api/linear/emoji/:name": row({ codes: ["emoji_not_found", "integration-disabled", "invalid_emoji"], sideEffect: true, migrated: true }),
    "GET /api/linear/emojis": row({ sideEffect: true, migrated: true }),
    "GET /api/linear/inbox": row({ sideEffect: true, migrated: true }),
    "POST /api/linear/issue": row({ codes: ["invalid_ticket", "request_failed"], sideEffect: true, migrated: true }),
    "GET /api/linear/notifications": row({ sideEffect: true, migrated: true }),
    "POST /api/linear/notifications/clear": row({ sideEffect: true, migrated: true }),
    "POST /api/linear/notifications/connect": row({
      codes: [
        "credential-overridden", "error", "invalid_key", "key_rejected", "key_required", "secrets-corrupt", "secrets-locked", "secrets-newer",
        "secrets-value", "setting-overridden", "settings-error", "settings-locked", "settings-newer", "settings-not-ready", "upstream_unreachable",
      ],
      sideEffect: true, migrated: true,
    }),
    "POST /api/linear/notifications/dismiss": row({ codes: ["invalid_request"], migrated: true }),
    "POST /api/linear/notifications/read": row({
      codes: ["integration-disabled", "invalid_request", "mark_read_failed", "not_connected"], sideEffect: true, migrated: true,
    }),
    "POST /api/linear/open": row({
      codes: ["app_missing", "invalid_url", "json-required", "open_disabled", "open_failed", "record_failed", "unavailable"],
      reasons: ["app-missing", "off", "unavailable"], sideEffect: true, jsonOnly: true, migrated: true,
    }),
    "GET /api/linear/plan": row({ sideEffect: true, migrated: true }),
    "GET /api/linear/plan/issue/:identifier": row({
      codes: ["integration-disabled", "invalid_ticket", "issue_not_found", "not_configured", "request_failed", "upstream_error"],
      sideEffect: true, migrated: true,
    }),
    "POST /api/linear/plan/issue/:identifier/comment": row({
      codes: [
        "comment_required", "comment_too_long", "integration-disabled", "invalid_ticket", "issue_not_found", "not_configured",
        "parent_not_found", "request_failed", "upstream_error",
      ],
      sideEffect: true, migrated: true,
    }),
    "POST /api/linear/plan/issue/:identifier/reaction": row({
      codes: [
        "comment_not_found", "integration-disabled", "invalid_action", "invalid_comment_id", "invalid_emoji", "invalid_ticket",
        "issue_not_found", "json-required", "not_configured", "request_failed", "upstream_error", "upstream_unreachable",
      ],
      sideEffect: true, jsonOnly: true, migrated: true,
    }),
  },
  notion: {
    // The opener's soft 200 {ok:false, code, error} answers are codes too:
    // app_unavailable, open_disabled, record_failed (the helpers' own
    // invalid_request and not_notion_link never reach this route).
    "POST /api/notion/open": row({
      codes: [
        "app_unavailable", "invalid_url", "json-required", "not_notion_page", "open_disabled", "record_failed",
      ],
      sideEffect: true, jsonOnly: true, migrated: true,
    }),
  },
  // Every route's wrapper answers 500 internal, and its body-error mapper 400
  // invalid-request (LEGACY_BODY_ERRORS), on every path; "disabled" is the
  // service's only when built off, never over HTTP (the plugin is on).
  "pr-reviews": {
    "GET /api/pr-reviews": row({ codes: ["internal", "invalid-request"], migrated: true }),
    "GET /api/pr-reviews/cleanup-checkouts": row({ codes: ["internal", "invalid-request"], migrated: true }),
    "POST /api/pr-reviews/cleanup-checkouts": row({ codes: ["internal", "invalid-request"], sideEffect: true, migrated: true }),
    "POST /api/pr-reviews/ignore": row({
      codes: ["internal", "invalid-request", "not-ignorable", "not-tracked"], migrated: true, invalid: { json: {}, status: 400 },
    }),
    "POST /api/pr-reviews/refresh": row({ codes: ["internal", "invalid-request"], sideEffect: true, migrated: true }),
    "POST /api/pr-reviews/runs": row({
      codes: [
        "concurrency-limit", "gh-error", "identity-changed", "internal", "invalid-request", "json-required", "not-connected", "not-tracked",
        "repository-unmapped", "zsh-missing",
      ],
      sideEffect: true, jsonOnly: true, migrated: true,
    }),
    "GET /api/pr-reviews/runs/:id": row({ codes: ["internal", "invalid-request", "not-found"], migrated: true }),
    "POST /api/pr-reviews/runs/:id/ack": row({
      codes: ["internal", "invalid-request", "not-ackable", "not-found"], migrated: true, invalid: { json: {}, status: 400 },
    }),
    "POST /api/pr-reviews/runs/:id/close": row({ codes: ["internal", "invalid-request", "not-found"], sideEffect: true, migrated: true }),
    "POST /api/pr-reviews/runs/:id/restart": row({
      codes: [
        "concurrency-limit", "internal", "invalid-request", "json-required", "not-connected", "not-found", "repository-unmapped",
        "send-in-progress", "zsh-missing",
      ],
      sideEffect: true, jsonOnly: true, migrated: true,
    }),
    "POST /api/pr-reviews/runs/:id/restore": row({
      codes: ["internal", "invalid-request", "not-found", "not-restorable", "unsupported-media-type"], sideEffect: true, jsonOnly: true, migrated: true,
    }),
    "POST /api/pr-reviews/runs/:id/resume": row({
      codes: ["input-rejected", "internal", "invalid-request", "json-required", "not-found", "not-resumable", "send-in-progress", "shell-not-ready"],
      sideEffect: true, jsonOnly: true, migrated: true,
    }),
    "POST /api/pr-reviews/runs/:id/send": row({
      codes: [
        "asking", "composer-unknown", "exited", "head-moved", "input-rejected", "internal", "invalid-phrase", "invalid-request", "json-required",
        "mid-turn", "no-session", "not-found", "not-started", "nothing-to-approve", "paste-mode-off", "posting", "screen-unknown",
        "send-in-progress", "unsent-text",
      ],
      sideEffect: true, jsonOnly: true, migrated: true,
    }),
    // Its agent-settings keys rerun the agent preview (a process).
    "PATCH /api/pr-reviews/settings": row({ codes: ["internal", "invalid-request", "invalid-settings"], sideEffect: true, migrated: true }),
    "POST /api/pr-reviews/skip": row({
      codes: ["internal", "invalid-request", "not-skippable", "not-tracked"], migrated: true, invalid: { json: {}, status: 400 },
    }),
  },
  // A throw reaches the global handler (next): its 500 internal is core's.
  requests: {
    "GET /api/requests": row({ migrated: true }),
    "POST /api/requests": row({ codes: ["title_required"], sideEffect: true, migrated: true }),
    "GET /api/requests/events": row({ migrated: true }),
    "DELETE /api/requests/:id": row({
      codes: ["json-required", "request-busy", "request-delete-failed", "request-not-found"], reasons: ["merge-queue", "run-active", "status"],
      sideEffect: true, jsonOnly: true, migrated: true,
    }),
    "GET /api/requests/:id": row({ codes: ["request-not-found"], migrated: true }),
    "POST /api/requests/:id/cancel": row({ codes: ["request-not-found"], sideEffect: true, migrated: true }),
    "POST /api/requests/:id/complete": row({ codes: ["request-not-found"], migrated: true, invalid: { json: {}, status: 404 } }),
    "POST /api/requests/:id/message": row({ codes: ["message_required", "request-not-found"], sideEffect: true, migrated: true }),
    "POST /api/requests/:id/retry": row({ codes: ["request-not-found"], sideEffect: true, migrated: true }),
  },
  // The slack plugin (4.5b). Every error body is the envelope: the Messages
  // routes through sendSlackMessageError, where a Slack Web API error code
  // passes through as the code (SLACK_API: the ones it maps to a status; any
  // other answers 502 as itself), Ask Slack's through route() (a
  // SlackSearchError as itself, anything else 500 search_unavailable). Its
  // body-error mapper answers malformed JSON on /search*, /ask and /messages/*
  // exactly as the global handler does. /api/slack/open is jsonOnly() before
  // its handler, but desktopOpen is off on a probe instance (not the primary),
  // so the table records the host's feature stub there: jsonOnly false (its
  // 415s: probe-slack-desktop-link, on the _LOG seam). The Ask Slack MCP bridge
  // (slack-search-research.js) is a per-answer loopback http server, never a
  // ctx.router route, so it has no row; its JSON-RPC bodies stay the protocol's.
  // The Connect route's credential-overridden, setting-overridden, secrets-*
  // and settings-* answers are core's helpers' (server.js).
  slack: (() => {
    const codes = (...lists) => [...new Set(lists.flat())].sort();
    const SLACK_API = [
      "access_denied", "account_inactive", "cannot_reply_to_message", "cant_update_message", "channel_not_found",
      "edit_window_closed", "ekm_access_denied", "file_deleted", "file_not_found", "file_type_not_allowed",
      "file_upload_size_restricted", "file_uploads_disabled", "file_uploads_except_images_disabled", "invalid_arg_name",
      "invalid_arguments", "invalid_auth", "invalid_channel", "invalid_cursor", "invalid_ts_latest", "is_archived",
      "message_not_found", "missing_scope", "no_permission", "not_authed", "not_in_channel", "not_visible",
      "posting_to_channel_denied", "rate_limited", "ratelimited", "restricted_action", "restricted_action_thread_locked",
      "snippet_too_large", "storage_limit_reached", "team_access_not_granted", "thread_locked", "thread_not_found",
      "token_expired", "token_revoked",
    ];
    const MESSAGES = codes(SLACK_API, ["not_configured", "request_failed", "slack_credentials_changed", "slack_unavailable"]);
    const READ = codes(MESSAGES, [
      "invalid_boolean", "invalid_conversation_id", "invalid_limit", "invalid_request", "invalid_slack_response",
      "slack_api_error", "slack_identity_changed", "slack_view_changed",
    ]);
    const WRITE = codes(MESSAGES, [
      "command_id_conflict", "command_outcome_unknown", "invalid_command_id", "invalid_conversation_id", "invalid_request",
      "invalid_slack_response", "slack_api_error", "slack_identity_changed",
    ]);
    const WAKE = codes(MESSAGES, ["invalid_request", "slack_identity_changed", "slack_wake_error", "wake_disabled"]);
    const SEARCH = [
      "not_configured", "rate_limited", "request_cancelled", "search_expired", "search_unavailable", "slack_auth_required",
      "slack_identity_changed", "slack_search_access", "slack_search_unavailable",
    ];
    const SEARCH_BODY = ["invalid_request", "request_failed", "request_too_large"];
    const HISTORY = ["history_unavailable", "invalid_history_id"];
    return {
      "POST /api/slack/ask": row({
        codes: codes(SEARCH, SEARCH_BODY, [
          "answer_busy", "codex_auth_required", "codex_busy", "codex_cancelled", "codex_configuration", "codex_failed",
          "codex_invalid_answer", "codex_model_unavailable", "codex_output_limit", "codex_quota", "codex_stopped",
          "codex_timeout", "codex_tools_disallowed", "codex_unavailable", "invalid_answer", "invalid_answer_input",
          "invalid_search", "research_limit", "search_scope_unavailable", "slack_mcp_unavailable",
        ]),
        sideEffect: true, migrated: true,
      }),
      "GET /api/slack/messages/conversations": row({ codes: READ, migrated: true }),
      "GET /api/slack/messages/conversations/:conversationId": row({ codes: READ, migrated: true }),
      "POST /api/slack/messages/conversations/:conversationId/files": row({
        codes: codes(WRITE, [
          "cross_origin_request", "file_upload_busy", "file_upload_too_large", "invalid_content_length", "invalid_file",
          "invalid_file_bytes", "invalid_file_destination", "invalid_file_name", "invalid_file_url", "invalid_multipart",
          "invalid_text", "invalid_thread_ts", "message_too_long", "unsafe_file_redirect", "unsafe_file_url",
          "upload_transport_unavailable",
        ]),
        sideEffect: true, migrated: true,
      }),
      "GET /api/slack/messages/conversations/:conversationId/history": row({ codes: READ, migrated: true }),
      "POST /api/slack/messages/conversations/:conversationId/post": row({
        codes: codes(WRITE, ["invalid_reply_broadcast", "invalid_text", "invalid_thread_ts", "message_too_long"]),
        sideEffect: true, migrated: true,
      }),
      "POST /api/slack/messages/conversations/:conversationId/read": row({
        codes: codes(MESSAGES, ["invalid_request", "slack_identity_changed"]), sideEffect: true, migrated: true,
      }),
      "GET /api/slack/messages/conversations/:conversationId/threads/:threadTs": row({
        codes: codes(READ, ["invalid_thread_ts"]), migrated: true,
      }),
      "POST /api/slack/messages/conversations/:conversationId/update": row({
        codes: codes(WRITE, ["invalid_message_ts", "invalid_text", "message_too_long"]), sideEffect: true, migrated: true,
      }),
      "GET /api/slack/messages/directory": row({
        codes: codes(MESSAGES, ["invalid_slack_response", "slack_api_error", "slack_identity_changed"]), migrated: true,
      }),
      "GET /api/slack/messages/files/:fileId/preview": row({
        codes: codes(MESSAGES, [
          "file_preview_too_large", "file_preview_unavailable", "invalid_file_id", "invalid_file_preview",
          "invalid_file_redirect", "invalid_file_url", "invalid_request", "invalid_slack_response", "slack_api_error",
          "slack_identity_changed", "slack_media_key_changed", "too_many_file_redirects", "unexpected_file_not_modified",
          "unsafe_file_url",
        ]),
        migrated: true,
      }),
      "POST /api/slack/messages/reaction": row({
        codes: codes(WRITE, ["invalid_message_ts", "invalid_reaction_action", "invalid_reaction_name"]),
        sideEffect: true, migrated: true,
      }),
      "POST /api/slack/messages/search": row({
        codes: codes(SEARCH, ["invalid_request", "invalid_search", "invalid_slack_response"]), sideEffect: true, migrated: true,
      }),
      "GET /api/slack/messages/status": row({ codes: MESSAGES, migrated: true }),
      "GET /api/slack/messages/threads": row({ codes: READ, migrated: true }),
      "DELETE /api/slack/messages/wakes": row({ codes: codes(WAKE, ["wake_unwatch_persist_failed"]), sideEffect: true, migrated: true }),
      "GET /api/slack/messages/wakes": row({ codes: MESSAGES, migrated: true }),
      "POST /api/slack/messages/wakes": row({
        codes: codes(WAKE, [
          "invalid_sleep_at", "invalid_slack_watch_ref", "slack_identity_unavailable", "slack_wake_cursor_stalled",
          "invalid_slack_watch_fingerprint", "slack_wake_thread_too_large", "slack_watch_persist_failed", "slack_watch_probe_incomplete",
          "task_watch_flush_failed", "task_watch_rejected", "wake_readback_failed",
        ]),
        sideEffect: true, migrated: true,
      }),
      "GET /api/slack/notifications": row({ codes: ["snapshot_not_ready"], migrated: true }),
      "GET /api/slack/notifications/channel-directory": row({ codes: codes(MESSAGES, ["slack_api_error"]), migrated: true }),
      "GET /api/slack/notifications/channels": row({ migrated: true }),
      "POST /api/slack/notifications/clear": row({ codes: ["slack_identity_changed"], sideEffect: true, migrated: true }),
      "POST /api/slack/notifications/connect": row({
        codes: [
          "credential-overridden", "error", "invalid_token", "non_loopback_socket", "secrets-corrupt",
          "secrets-locked", "secrets-newer", "secrets-value", "setting-overridden", "settings-error", "settings-locked",
          "settings-newer", "settings-not-ready", "slack_unavailable", "token_rejected", "token_required", "upstream-refused",
        ],
        sideEffect: true, migrated: true,
      }),
      "POST /api/slack/notifications/dismiss": row({ codes: ["invalid_request"], sideEffect: true, migrated: true }),
      "POST /api/slack/notifications/mode": row({ codes: ["invalid_request", "too_many_channel_levels"], sideEffect: true, migrated: true }),
      "GET /api/slack/notifications/stream": row({ migrated: true }),
      "POST /api/slack/notifications/thread": row({
        codes: codes(MESSAGES, ["integration-disabled", "invalid_request", "slack_identity_changed", "too_many_followed_threads"]),
        sideEffect: true, migrated: true,
      }),
      "GET /api/slack/notifications/threads": row({ migrated: true }),
      "POST /api/slack/open": row({
        codes: ["desktop_open_disabled", "integration-disabled", "invalid_request", "json-required", "not_configured", "open_failed", "record_failed"],
        sideEffect: true, migrated: true,
      }),
      "POST /api/slack/search": row({
        codes: codes(SEARCH, SEARCH_BODY, ["invalid_cursor", "invalid_search", "invalid_slack_response", "search_busy", "search_scope_unavailable"]),
        sideEffect: true, migrated: true,
      }),
      "GET /api/slack/search/history": row({ codes: codes(SEARCH, HISTORY), migrated: true }),
      "POST /api/slack/search/history/clear": row({ codes: codes(SEARCH, SEARCH_BODY, HISTORY), sideEffect: true, migrated: true }),
      "POST /api/slack/search/history/open": row({ codes: codes(SEARCH, SEARCH_BODY, HISTORY, ["history_not_found", "invalid_search"]), migrated: true }),
      "POST /api/slack/search/history/remove": row({ codes: codes(SEARCH, SEARCH_BODY, HISTORY), sideEffect: true, migrated: true }),
      "POST /api/slack/search/release": row({ codes: codes(SEARCH, SEARCH_BODY), migrated: true }),
      "GET /api/slack/search/status": row({ codes: SEARCH, migrated: true }),
    };
  })(),
  "ticket-worktrees": {
    "POST /api/ticket-worktrees/repo": row({
      codes: [
        "bad_team", "bad_workspace", "json-required", "repo_not_a_directory", "repo_not_a_string", "repo_not_absolute", "repos_newer",
        "workspace_id_or_team", "workspace_not_found",
      ],
      jsonOnly: true, migrated: true, invalid: { json: { repo: 7 }, status: 400 },
    }),
    "GET /api/ticket-worktrees/repos": row({ migrated: true }),
  },
  usage: {
    // A read, but it sends the Claude OAuth token and the admin key upstream
    // and may spawn `codex app-server`: a side effect, so nothing is sent.
    "GET /api/usage": row({ sideEffect: true, migrated: true }),
  },
  wechat: {
    "POST /api/wechat/open": row({ codes: ["invalid_target", "json-required", "open_failed"], sideEffect: true, jsonOnly: true, migrated: true }),
    "GET /api/wechat/unread": row({ migrated: true }),
  },
  whatsapp: {
    "POST /api/whatsapp/open": row({
      codes: ["chat_not_found", "invalid_request", "invalid_target", "json-required", "open_failed"], sideEffect: true, jsonOnly: true, migrated: true,
    }),
    "GET /api/whatsapp/unread": row({ migrated: true }),
  },
};

export function isEnvelope(body) {
  return isPlainObject(body) && body.ok === false && typeof body.code === "string" && CODE_RE.test(body.code)
    && typeof body.error === "string" && body.error !== "";
}

// Any shape a route answered before the envelope: a string error or reason, or
// an object error with a code.
export function isLegacyError(body) {
  if (!isPlainObject(body)) return false;
  if (typeof body.error === "string" || typeof body.reason === "string") return true;
  return isPlainObject(body.error) && typeof body.error.code === "string";
}

export function isPluginStub(body, plugin) {
  return isPlainObject(body) && body.ok === false && isPlainObject(body.error) && PLUGIN_STUB.codes.includes(body.error.code)
    && body.error.plugin === plugin && typeof body.error.reason === "string"
    && body.code === body.error.code && typeof body.message === "string" && body.message !== "";
}

function typeProblems(key, value) {
  const problems = [];
  const fields = Object.keys(value ?? {});
  for (const field of ROW_FIELDS) if (!fields.includes(field)) problems.push(`${key}: no ${field}`);
  for (const field of fields) if (!ROW_FIELDS.includes(field)) problems.push(`${key}: unknown field ${field}`);
  for (const list of ["codes", "reasons"]) {
    if (!Array.isArray(value?.[list]) || value[list].some((code) => typeof code !== "string" || !CODE_RE.test(code))) {
      problems.push(`${key}: ${list} is not a list of codes`);
    }
  }
  for (const flag of ["sideEffect", "jsonOnly", "legacyBodyless", "legacyObjectError", "migrated"]) {
    if (typeof value?.[flag] !== "boolean") problems.push(`${key}: ${flag} is not a boolean`);
  }
  return problems;
}

// Every row's problems (a missing or extra field, a wrong type, a flag that
// contradicts another), as strings.
export function rowProblems(routes = ROUTES) {
  const problems = [];
  for (const [key, value] of Object.entries(routes)) {
    if (!/^(GET|POST|PUT|PATCH|DELETE|ALL) \/api\/\S*$/.test(key)) problems.push(`${key}: not "METHOD /api/..."`);
    problems.push(...typeProblems(key, value));
    const invalid = value?.invalid;
    if (invalid !== null && !(Number.isInteger(invalid?.status) && invalid.status >= 400 && "json" in invalid)) {
      problems.push(`${key}: invalid is not null or {json, status}`);
    }
    if (invalid && (value.sideEffect || value.legacyBodyless)) problems.push(`${key}: an invalid body for a route the probe must not send it`);
    if (invalid && key.startsWith("GET ")) problems.push(`${key}: a GET has no body`);
    if (value?.legacyObjectError && value.migrated) problems.push(`${key}: an object error is not migrated`);
    if (value?.legacyBodyless && value.jsonOnly) problems.push(`${key}: a legacyBodyless route may not be JSON-gated`);
  }
  return problems;
}

// Every plugin's rows' problems, each prefixed with its plugin id.
export function pluginRowProblems(plugins = PLUGIN_ROUTES) {
  return Object.entries(plugins ?? {}).flatMap(([id, routes]) => rowProblems(routes).map((problem) => `${id}: ${problem}`));
}

// The rows not yet migrated, legacyObjectError ones aside (they keep the legacy
// shape by design), across core's and every plugin's.
export const unmigratedCount = (routes = ROUTES, plugins = PLUGIN_ROUTES) => [routes, ...Object.values(plugins ?? {})]
  .flatMap((rows) => Object.values(rows))
  .filter((value) => !value.migrated && !value.legacyObjectError).length;

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}
for (const value of [ROW_FIELDS, MALFORMED_JSON, LEGACY_BODY_ERRORS, PLUGIN_STUB, ROUTES, PLUGIN_ROUTES]) deepFreeze(value);
