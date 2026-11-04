// probe-wechat.mjs — the wechat plugin's unit probe (phase 3 increment 3.7;
// scripts/probe-wechat.mjs until then). The WeChat unread chip's backend
// (server/reader.js): the lsappinfo output parser over the shapes captured from
// real apps (macOS 26.7.1 and 27.0.1), the badge label parser, the reader's
// states (ok / stale / absent / error) and its single-flight + TTL cache, the
// fixture seam, and the open command; then the manifest's enable surface (its
// resolver truth table is probe-config-env's "wechat plugin" block) and
// server/index.js (openLogPath, config.js's old wechatOpenLogPath; register(ctx)
// over a fake ctx: both routes and their answers, the platform's execAsync
// injected). Injected lsappinfo and stat only: no server, no browser, never the
// real WeChat.
// Run: node plugins/wechat/probes/probe-wechat.mjs (unit tier: the manifest's
// probes.unit)
import fs from "node:fs";
import path from "node:path";
import { check, finish, tmpDir } from "../../../scripts/probe-lib.mjs";
import manifest from "../manifest.js";
import { openLogPath, register } from "../server/index.js";
import {
  WECHAT_BUNDLE_ID,
  combineBadges,
  createWechatReader,
  openWechat,
  parseBadgeLabel,
  parseFindAsns,
  parseLsappinfo,
  wechatFixtureSource,
} from "../server/reader.js";

const tmp = tmpDir("wechat");
const quietLog = { warn() {} };

// Real `lsappinfo info -only pid -only StatusLabel <target>` output, byte for
// byte (od -c), captured 2026-10-07 on macOS 26.7.1. The lines follow the -only
// order; [ NULL ] carries a trailing space. `find` is `lsappinfo find
// bundleid=<id>`: one line, ASNs separated by a space.
const REAL = {
  wechatNoBadge: '"pid"=4610\n"StatusLabel"={ "label"="" }\n', // WeChat 4.1.15
  slackDot: '"pid"=1234\n"StatusLabel"={ "label"="•" }\n', // Slack
  neverBadged: '"pid"=19500\n"StatusLabel"=[ NULL ] \n', // WhatsApp
  clearedBadge: '"pid"=14499\n"StatusLabel"={ "label"=kCFNULL }\n', // another chat app
  notRunning: "", // also what a bundle id with 2+ running instances prints
  findOne: 'ASN:0x0-0x293d93b-"WeChat":\n',
  findTwo: 'ASN:0x0-0x6dc6dc-"Open_and_Save_Panel_Service_(Preview)": ASN:0x0-0x2595593-"Open_and_Save_Panel_Service_(Google_Chrome)":\n',
  findNone: "\n",
};
// Real output captured 2026-10-08 on macOS 27.0.1 (26A434), WeChat 4.1.15.
// There `info -only …` ignores -only and prints `summary` (every field [ NULL ],
// an unquoted pid), so the reader sends `lsappinfo -all info -only pid -only
// StatusLabel <target>`: one dict line per record, keys sorted, then "---", and
// no StatusLabel key for an app that never badged. `twoRecords` is Slack +
// Finder asked in one call (the reader never does; the parser must refuse it).
// Labels print verbatim: `quoteInLabel` is a Dock badge `5"` set from JXA.
const REAL27 = {
  wechatNoBadge: '{ "LSASN"=ASN:0x0-0x9d09d:, "StatusLabel"={ "label"="" }, "pid"=13183 }\n---\n',
  notionCount: '{ "LSASN"=ASN:0x0-0x38038:, "StatusLabel"={ "label"="24" }, "pid"=2763 }\n---\n',
  slackDot: '{ "LSASN"=ASN:0x0-0x39039:, "StatusLabel"={ "label"="•" }, "pid"=2764 }\n---\n',
  neverBadged: '{ "LSASN"=ASN:0x0-0x43043:, "pid"=2774 }\n---\n', // Finder
  notRunning: "", // also the AutoFill helper's bundle id, 3 instances running
  findThree: 'ASN:0x0-0x7e07e-"AutoFill_(Notion)": ASN:0x0-0x81081-"AutoFill_(Google_Chrome)": ASN:0x0-0x9f09f-"AutoFill_(WeChat)":\n',
  instanceByAsn: '{ "LSASN"=ASN:0x0-0x7e07e:, "pid"=8615 }\n---\n', // the first of findThree
  twoRecords: '{ "LSASN"=ASN:0x0-0x17017:, "StatusLabel"={ "label"="•" }, "pid"=813 }\n---\n{ "LSASN"=ASN:0x0-0x23023:, "pid"=833 }\n---\n',
  quoteInLabel: '{ "LSASN"=ASN:0x0-0x156156:, "StatusLabel"={ "label"="5"" }, "pid"=52333 }\n---\n',
  summary:
    "[ NULL ]  ASN:0x0-0x9d09d: \n    bundleID=[ NULL ] \n    bundle path=[ NULL ] \n    executable path=[ NULL ] \n    pid = 13183 !cgsConnection !signalled type=[ NULL ]  flavor=[ NULL ]  Version=[ NULL ]  Arch=!!none \n\n",
};
// What the reader's call prints now (macOS 27), and what it printed on 26.7.1.
const badgeOut = (label) => `{ "LSASN"=ASN:0x0-0x9d09d:, "StatusLabel"={ "label"="${label}" }, "pid"=13183 }\n---\n`;
const badgeOut26 = (label) => `"pid"=4610\n"StatusLabel"={ "label"=${JSON.stringify(label)} }\n`;

// A scripted lsappinfo: `out` is the next stdout, or an Error to throw.
function fakeLsappinfo() {
  const fake = {
    out: badgeOut("3"),
    calls: [],
    impl: async (cmd, args, opts) => {
      fake.calls.push({ cmd, args, opts });
      if (fake.out instanceof Error) throw fake.out;
      return { stdout: fake.out, stderr: "" };
    },
  };
  return fake;
}
const statPresent = async () => ({});
const statMissing = async () => {
  throw Object.assign(new Error("missing"), { code: "ENOENT" });
};

try {
  // --- lsappinfo output parser ------------------------------------------------
  check("real: WeChat running with no badge", JSON.stringify(parseLsappinfo(REAL.wechatNoBadge)) === '{"running":true,"label":""}');
  check("real: a dot badge (Slack's '•')", parseLsappinfo(REAL.slackDot)?.label === "•");
  check("real: an app that never badged ([ NULL ] + trailing space)", JSON.stringify(parseLsappinfo(REAL.neverBadged)) === '{"running":true,"label":null}');
  check("real: a cleared badge (kCFNULL) is no badge, not a format error", JSON.stringify(parseLsappinfo(REAL.clearedBadge)) === '{"running":true,"label":null}');
  check("real: not running prints nothing", JSON.stringify(parseLsappinfo(REAL.notRunning)) === '{"running":false,"label":null}');
  check("whitespace-only output is not running", parseLsappinfo("  \n")?.running === false);
  check("label line first parses too (the order follows -only)", parseLsappinfo('"StatusLabel"={ "label"="12" }\n"pid"=9')?.label === "12");
  check("a quoted \"kCFNULL\" is a label, not a null", parseLsappinfo('"pid"=9\n"StatusLabel"={ "label"="kCFNULL" }')?.label === "kCFNULL");
  check("a pid with no StatusLabel line reads as no badge", JSON.stringify(parseLsappinfo('"pid"=9\n')) === '{"running":true,"label":null}');
  check("escaped quotes in a label are unescaped", parseLsappinfo('"pid"=9\n"StatusLabel"={ "label"="a\\"b" }')?.label === 'a"b');
  check("extra keys beside the label still parse", parseLsappinfo('"pid"=9\n"StatusLabel"={ "other"="x", "label"="4" }')?.label === "4");
  check("output without a pid is an unknown shape", parseLsappinfo('"StatusLabel"={ "label"="4" }') === null);
  check("an unknown StatusLabel value is an unknown shape", parseLsappinfo('"pid"=9\n"StatusLabel"=<garbled>') === null);
  check("unrelated text is an unknown shape", parseLsappinfo("lsappinfo: usage error") === null);
  check("two pid lines are an unknown shape (never pick one)", parseLsappinfo('"pid"=9\n"StatusLabel"={ "label"="1" }\n"pid"=10\n') === null);
  check("the 26.7.1 lines followed by a '---' line parse too", parseLsappinfo('"pid"=9\n"StatusLabel"={ "label"="5" }\n---\n')?.label === "5");

  // macOS 27.0.1 (-all): one dict line per record.
  check("real 27: WeChat running with no badge", JSON.stringify(parseLsappinfo(REAL27.wechatNoBadge)) === '{"running":true,"label":""}');
  check("real 27: a count badge (Notion's '24')", JSON.stringify(parseLsappinfo(REAL27.notionCount)) === '{"running":true,"label":"24"}');
  check("real 27: a dot badge (Slack's '•')", parseLsappinfo(REAL27.slackDot)?.label === "•");
  check("real 27: never badged = no StatusLabel key (Finder)", JSON.stringify(parseLsappinfo(REAL27.neverBadged)) === '{"running":true,"label":null}');
  check("real 27: an instance read by ASN", JSON.stringify(parseLsappinfo(REAL27.instanceByAsn)) === '{"running":true,"label":null}');
  check("real 27: not running prints nothing", JSON.stringify(parseLsappinfo(REAL27.notRunning)) === '{"running":false,"label":null}');
  check("real 27: find lists each instance", parseFindAsns(REAL27.findThree).join(" ") === "ASN:0x0-0x7e07e ASN:0x0-0x81081 ASN:0x0-0x9f09f");
  check(
    "real 27: the summary record (no -all) is an unknown shape, its leading [ NULL ] no null badge",
    parseLsappinfo(REAL27.summary) === null,
  );
  check("real 27: two records in one output are an unknown shape (never pick or sum one)", parseLsappinfo(REAL27.twoRecords) === null);
  check("27: the dict without its '---' line parses too", parseLsappinfo('{ "LSASN"=ASN:0x0-0x1:, "StatusLabel"={ "label"="3" }, "pid"=9 }')?.label === "3");
  check(
    "27: kCFNULL or [ NULL ] in the dict is no badge",
    JSON.stringify(parseLsappinfo('{ "StatusLabel"={ "label"=kCFNULL }, "pid"=9 }\n---\n')) === '{"running":true,"label":null}' &&
      JSON.stringify(parseLsappinfo('{ "StatusLabel"=[ NULL ] , "pid"=9 }\n---\n')) === '{"running":true,"label":null}',
  );
  check("27: extra keys inside the StatusLabel dict still parse", parseLsappinfo('{ "LSASN"=ASN:0x0-0x1:, "StatusLabel"={ "other"="x, y", "label"="4" }, "pid"=9 }\n---\n')?.label === "4");
  check("27: a comma or brace inside a label stays in it", parseLsappinfo('{ "StatusLabel"={ "label"="1,2}" }, "pid"=9 }\n---\n')?.label === "1,2}");
  check("real 27: a quote in a label prints unescaped and unbalances the dict: unknown shape", parseLsappinfo(REAL27.quoteInLabel) === null);
  check("27: a dict without a pid is an unknown shape", parseLsappinfo('{ "LSASN"=ASN:0x0-0x1:, "StatusLabel"={ "label"="4" } }\n---\n') === null);
  check("27: a pid that isn't a number is an unknown shape", parseLsappinfo('{ "pid"=[ NULL ] }\n---\n') === null);
  check("27: an unknown StatusLabel value is an unknown shape", parseLsappinfo('{ "StatusLabel"=<garbled>, "pid"=9 }\n---\n') === null);
  check("27: unbalanced braces are an unknown shape", parseLsappinfo('{ "StatusLabel"={ "label"="4", "pid"=9 }\n---\n') === null);
  check("27: two dicts with no separator are an unknown shape", parseLsappinfo('{ "pid"=9 }\n{ "pid"=10 }\n---\n') === null);

  // --- find + combining instances -------------------------------------------------
  check("find: one instance", JSON.stringify(parseFindAsns(REAL.findOne)) === '["ASN:0x0-0x293d93b"]');
  check("find: two instances on one line", JSON.stringify(parseFindAsns(REAL.findTwo)) === '["ASN:0x0-0x6dc6dc","ASN:0x0-0x2595593"]');
  check("find: none", parseFindAsns(REAL.findNone).length === 0 && parseFindAsns("").length === 0);
  const combine = (...labels) => JSON.stringify(combineBadges(labels.map(parseBadgeLabel)));
  check("combine: counts add up", combine("3", "4") === '{"kind":"exact","count":7}');
  check("combine: a capped badge makes the sum a lower bound", combine("99+", "2") === '{"kind":"atLeast","count":101}');
  check("combine: a dot beside a count makes it a lower bound", combine("•", "2") === '{"kind":"atLeast","count":2}');
  check("combine: only dots stay a dot", combine("•", "") === '{"kind":"dot","count":null}');
  check("combine: nothing anywhere is none", combine("", null) === '{"kind":"none","count":0}');

  // --- badge label parser ------------------------------------------------------
  const badge = (label) => JSON.stringify(parseBadgeLabel(label));
  check("empty label = nothing unread", badge("") === '{"kind":"none","count":0}');
  check("null label = nothing unread", badge(null) === '{"kind":"none","count":0}');
  check("'0' = nothing unread", badge("0") === '{"kind":"none","count":0}');
  check("'5' = exactly 5", badge("5") === '{"kind":"exact","count":5}');
  check("' 12 ' = exactly 12", badge(" 12 ") === '{"kind":"exact","count":12}');
  check("'99+' = at least 99", badge("99+") === '{"kind":"atLeast","count":99}');
  check("'•' = unread, count unknown", badge("•") === '{"kind":"dot","count":null}');
  check("other text = unread, count unknown", badge("New") === '{"kind":"dot","count":null}');
  check("'0+' is a mark, not a count", badge("0+") === '{"kind":"dot","count":null}');
  check("an absurd number is a mark, not a count", badge("12345678") === '{"kind":"dot","count":null}');

  // --- reader states -----------------------------------------------------------
  let clock = 1_000_000;
  const now = () => clock;
  const fake = fakeLsappinfo();
  const reader = createWechatReader({ execFileImpl: fake.impl, statFile: statPresent, now, log: quietLog });
  let snap = await reader.read();
  check("running with a badge: ok + exact count", snap.state === "ok" && snap.countKind === "exact" && snap.count === 3 && snap.appRunning === true && snap.error === null, JSON.stringify(snap));
  check(
    "asks lsappinfo for WeChat's pid + StatusLabel only, -all before info (macOS 27), with a timeout",
    fake.calls[0].cmd === "lsappinfo" &&
      fake.calls[0].args[0] === "-all" &&
      fake.calls[0].args[1] === "info" &&
      fake.calls[0].args.join(" ") === `-all info -only pid -only StatusLabel ${WECHAT_BUNDLE_ID}` &&
      fake.calls[0].opts.timeout > 0,
    JSON.stringify(fake.calls[0]),
  );
  check("snapshot carries checkedAt", snap.checkedAt === clock);

  // TTL + fresh floor + single-flight
  fake.out = badgeOut("4");
  clock += 1000;
  snap = await reader.read();
  check("within the 5s TTL: cached, no second lsappinfo call", fake.calls.length === 1 && snap.count === 3);
  snap = await reader.read({ fresh: true });
  check("fresh past the 1s floor: re-reads", fake.calls.length === 2 && snap.count === 4);
  clock += 500;
  await reader.read({ fresh: true });
  check("fresh inside the 1s floor: cached", fake.calls.length === 2);
  clock += 10_000;
  const [a, b] = await Promise.all([reader.read(), reader.read()]);
  check("concurrent reads share one lsappinfo call", fake.calls.length === 3 && a === b);

  fake.out = REAL.wechatNoBadge;
  clock += 10_000;
  snap = await reader.read();
  check("running, no badge: ok with nothing unread", snap.state === "ok" && snap.countKind === "none" && snap.count === 0);
  fake.out = badgeOut("•");
  clock += 10_000;
  snap = await reader.read();
  check("a dot badge: ok, unread with no count", snap.state === "ok" && snap.countKind === "dot" && snap.count === null);
  fake.out = badgeOut("99+");
  clock += 10_000;
  snap = await reader.read();
  check("a capped badge: ok, at least 99", snap.countKind === "atLeast" && snap.count === 99);
  fake.out = REAL27.notionCount;
  clock += 10_000;
  snap = await reader.read();
  check("real macOS 27 dict output: ok + its count", snap.state === "ok" && snap.appRunning === true && snap.countKind === "exact" && snap.count === 24, JSON.stringify(snap));
  fake.out = REAL27.wechatNoBadge;
  clock += 10_000;
  snap = await reader.read();
  check("real macOS 27 WeChat with no badge: ok with nothing unread", snap.state === "ok" && snap.appRunning === true && snap.countKind === "none", JSON.stringify(snap));
  fake.out = badgeOut26("6");
  clock += 10_000;
  snap = await reader.read();
  check("the macOS 26.7.1 lines still read: ok + count", snap.state === "ok" && snap.countKind === "exact" && snap.count === 6, JSON.stringify(snap));
  fake.out = REAL27.summary;
  clock += 10_000;
  snap = await reader.read();
  check("the macOS 27 summary record: format error at once, never a 0", snap.state === "error" && snap.error?.kind === "format", JSON.stringify(snap));

  fake.out = REAL.notRunning;
  clock += 10_000;
  snap = await reader.read();
  check("installed but not running: stale, never a stale count", snap.state === "stale" && snap.appRunning === false && snap.countKind === "none" && snap.count === 0 && snap.error === null, JSON.stringify(snap));

  const missing = createWechatReader({ execFileImpl: async () => ({ stdout: "" }), statFile: statMissing, now, log: quietLog });
  snap = await missing.read();
  check("not running and not installed: absent", snap.state === "absent" && snap.error === null);
  const statted = [];
  const second = createWechatReader({
    appPaths: ["/nope/WeChat.app", "/also/WeChat.app"],
    execFileImpl: async () => ({ stdout: "" }),
    statFile: async (file) => {
      statted.push(file);
      if (file.startsWith("/nope")) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return {};
    },
    now,
    log: quietLog,
  });
  snap = await second.read();
  check("installed under a second app path: stale, not absent", snap.state === "stale" && statted.join(",") === "/nope/WeChat.app,/also/WeChat.app");
  const deniedStat = createWechatReader({
    execFileImpl: async () => ({ stdout: "" }),
    statFile: async () => {
      throw Object.assign(new Error("denied"), { code: "EACCES" });
    },
    now,
    log: quietLog,
  });
  check("an unreadable app path is never reported absent (stale instead)", (await deniedStat.read()).state === "stale");

  // --- WeChat running twice (a second account) --------------------------------------
  // The real lsappinfo prints nothing for a bundle id with 2+ instances, so an
  // empty read must ask `find` before calling WeChat closed.
  const multi = { find: REAL.findTwo, byTarget: {}, calls: [] };
  multi.impl = async (cmd, args) => {
    multi.calls.push(args.join(" "));
    if (args[0] === "find") return { stdout: multi.find };
    return { stdout: multi.byTarget[args.at(-1)] ?? "" };
  };
  multi.byTarget["ASN:0x0-0x6dc6dc"] = badgeOut("3");
  multi.byTarget["ASN:0x0-0x2595593"] = badgeOut("2");
  const twice = createWechatReader({ execFileImpl: multi.impl, statFile: statPresent, now, ttlMs: 0, log: quietLog });
  const readTwice = async () => {
    clock += 2000;
    return twice.read({ fresh: true });
  };
  snap = await readTwice();
  check("two instances: running, badges summed (never stale)", snap.state === "ok" && snap.countKind === "exact" && snap.count === 5, JSON.stringify(snap));
  check(
    "two instances: bundle-id read, then find, then one read per ASN",
    JSON.stringify(multi.calls) ===
      JSON.stringify([
        `-all info -only pid -only StatusLabel ${WECHAT_BUNDLE_ID}`,
        `find bundleid=${WECHAT_BUNDLE_ID}`,
        "-all info -only pid -only StatusLabel ASN:0x0-0x6dc6dc",
        "-all info -only pid -only StatusLabel ASN:0x0-0x2595593",
      ]),
    JSON.stringify(multi.calls),
  );
  multi.byTarget["ASN:0x0-0x2595593"] = "";
  snap = await readTwice();
  check("an instance that quit between the calls is skipped", snap.state === "ok" && snap.count === 3);
  multi.byTarget["ASN:0x0-0x6dc6dc"] = "";
  snap = await readTwice();
  check("every listed instance gone: stale (closed)", snap.state === "stale");
  multi.byTarget["ASN:0x0-0x6dc6dc"] = "lsappinfo 9: new";
  snap = await readTwice();
  check("an unknown shape from an instance read: format error", snap.state === "error" && snap.error?.kind === "format");
  multi.find = Array.from({ length: 9 }, (_, i) => `ASN:0x0-0x${(i + 1).toString(16)}-"WeChat":`).join(" ");
  multi.calls.length = 0;
  await readTwice();
  check("instance reads are capped at 4", multi.calls.filter((c) => c.includes("ASN:")).length === 4, JSON.stringify(multi.calls));
  multi.find = REAL.findNone;
  multi.calls.length = 0;
  snap = await readTwice();
  check("closed costs exactly two calls (info + find)", snap.state === "stale" && multi.calls.length === 2);

  // --- failures ------------------------------------------------------------------
  const flaky = fakeLsappinfo();
  const flakyReader = createWechatReader({ execFileImpl: flaky.impl, statFile: statPresent, now, log: quietLog });
  await flakyReader.read();
  flaky.out = Object.assign(new Error("Command failed: lsappinfo"), { code: 1, stderr: "" });
  const tick = async () => {
    clock += 10_000;
    return flakyReader.read();
  };
  const f1 = await tick();
  const f2 = await tick();
  check("1st/2nd transient failure keep the last reading", f1.state === "ok" && f1.count === 3 && f2.state === "ok" && f2.count === 3);
  check("a kept reading is re-stamped (no hammering at the TTL)", f2.checkedAt === clock);
  const f3 = await tick();
  check("3rd consecutive failure: red read error", f3.state === "error" && f3.error?.kind === "read" && f3.countKind === "none", JSON.stringify(f3));
  flaky.out = badgeOut("2");
  const f4 = await tick();
  check("a success clears the error and the streak", f4.state === "ok" && f4.count === 2);
  flaky.out = new Error("again");
  const f5 = await tick();
  check("the streak restarts from zero after a success", f5.state === "ok");

  const cold = createWechatReader({
    execFileImpl: async () => {
      throw new Error("spawn lsappinfo ENOENT");
    },
    statFile: statPresent,
    now,
    log: quietLog,
  });
  snap = await cold.read();
  check("a failure before any reading: ok with nothing shown, not an error yet", snap.state === "ok" && snap.countKind === "none" && snap.appRunning === null);

  const garbled = createWechatReader({ execFileImpl: async () => ({ stdout: "lsappinfo 2.0: new format" }), statFile: statPresent, now, log: quietLog });
  snap = await garbled.read();
  check("unknown output shape: format error at once (never a wrong 0)", snap.state === "error" && snap.error?.kind === "format", JSON.stringify(snap));

  // --- fixture seam ----------------------------------------------------------------
  const fxPath = path.join(tmp, "wechat-fixture.json");
  const writeFx = (value) => fs.writeFileSync(fxPath, JSON.stringify(value));
  const fx = wechatFixtureSource(fxPath);
  const fxReader = createWechatReader({ ...fx, now, ttlMs: 0, log: quietLog });
  const fxRead = async () => {
    clock += 2000;
    return fxReader.read({ fresh: true });
  };
  writeFx({ label: "7" });
  check("fixture: a label badges through the real parser", (await fxRead()).count === 7);
  const fxInfo = async () => (await fx.execFileImpl("lsappinfo", ["-all", "info", "-only", "pid", "-only", "StatusLabel", WECHAT_BUNDLE_ID])).stdout;
  check("fixture: an info read prints the macOS 27 dict shape", (await fxInfo()) === '{ "LSASN"=ASN:0x0-0x4240:, "StatusLabel"={ "label"="7" }, "pid"=4240 }\n---\n', JSON.stringify(await fxInfo()));
  writeFx({ label: null });
  check("fixture: label null = never badged", (await fxRead()).countKind === "none");
  check("fixture: never badged prints no StatusLabel key (like Finder)", (await fxInfo()) === '{ "LSASN"=ASN:0x0-0x4240:, "pid"=4240 }\n---\n', JSON.stringify(await fxInfo()));
  writeFx({ running: false });
  check("fixture: running false = closed", (await fxRead()).state === "stale");
  writeFx({ running: false, installed: false });
  check("fixture: installed false = absent", (await fxRead()).state === "absent");
  writeFx({ instances: ["2", "•"] });
  check("fixture: instances run WeChat twice through find", JSON.stringify(await fxRead()).includes('"countKind":"atLeast","count":2'));
  writeFx({ instances: [] });
  check("fixture: no instances = closed", (await fxRead()).state === "stale");
  writeFx({ stdout: "garbage" });
  check("fixture: raw stdout reaches the parser", (await fxRead()).error?.kind === "format");
  writeFx({ fail: true });
  await fxRead();
  await fxRead();
  check("fixture: fail makes lsappinfo exit non-zero", (await fxRead()).error?.kind === "read");

  // --- open --------------------------------------------------------------------------
  const opened = [];
  await openWechat({ execFileImpl: async (cmd, argv) => opened.push([cmd, ...argv]) });
  check("open brings WeChat forward by bundle id", JSON.stringify(opened) === JSON.stringify([["open", "-b", WECHAT_BUNDLE_ID]]));
  const logPath = path.join(tmp, "open.log");
  let launched = false;
  await openWechat({ logPath, execFileImpl: async () => (launched = true) });
  check("open log seam records argv and launches nothing", !launched && fs.readFileSync(logPath, "utf8").trim() === JSON.stringify(["-b", WECHAT_BUNDLE_ID]));

  // --- manifest.js: the enable surface -------------------------------------------
  check("manifest: macOS only, default off, enabled by its Phase 2 row and the owner's =1 (not shell-only)",
    manifest.id === "wechat" && JSON.stringify(manifest.platforms) === JSON.stringify(["darwin"]) &&
      manifest.defaultEnabled === false && manifest.settingsKey === "integrations.wechat.enabled" &&
      JSON.stringify(manifest.enableAliases) === JSON.stringify([{ env: "REPORT_VIEWER_WECHAT", when: "1" }]),
    JSON.stringify({ platforms: manifest.platforms, settingsKey: manifest.settingsKey, enableAliases: manifest.enableAliases }));
  check("manifest: config.js's old isolated rule is liveData's fixture (no guard); lsappinfo is required unless the fixture stands in; the app is soft",
    JSON.stringify(manifest.liveData) === JSON.stringify({ fixtureEnv: ["SCRIPTORIUM_WECHAT_FIXTURE"] }) && manifest.guard === undefined &&
      JSON.stringify(manifest.requires) === JSON.stringify({ tools: [{ name: "lsappinfo", unlessEnv: ["SCRIPTORIUM_WECHAT_FIXTURE"] }] }) &&
      JSON.stringify(manifest.optional) === JSON.stringify({ capabilities: ["app:WeChat"] }),
    JSON.stringify({ liveData: manifest.liveData, requires: manifest.requires, optional: manifest.optional }));
  check("manifest: owns /api/wechat; the open log keeps its state-dir name; its client, styles and unit probe; no notification source",
    JSON.stringify(manifest.routePrefixes) === JSON.stringify(["/api/wechat"]) &&
      JSON.stringify(manifest.stateFiles) === JSON.stringify(["wechat-open.log"]) && manifest.notifications === undefined &&
      manifest.client?.entry === "client/index.js" && manifest.styles === "styles.css" &&
      JSON.stringify(manifest.probes) === JSON.stringify({ unit: ["wechat"] }),
    JSON.stringify({ routePrefixes: manifest.routePrefixes, stateFiles: manifest.stateFiles, probes: manifest.probes }));
  const probeEnv = manifest.probe?.env || {};
  check("manifest: probe.env turns it on with the =1 and a fixture (none exists), its open recorded, never launched",
    probeEnv.REPORT_VIEWER_WECHAT === "1" && /^\/var\/empty\//.test(probeEnv.REPORT_VIEWER_WECHAT_FIXTURE || "") &&
      /^\/var\/empty\//.test(probeEnv.REPORT_VIEWER_WECHAT_OPEN_LOG || ""),
    JSON.stringify(manifest.probe));

  // --- server/index.js: openLogPath and register(ctx) -----------------------------
  const rowsOf = (rows) => (key) => rows[key];
  const statePath = (name) => path.join("/state", name);
  check("openLogPath: live (no fixture) launches for real", openLogPath(rowsOf({}), statePath) === "");
  check("openLogPath: an explicit log wins",
    openLogPath(rowsOf({ "integrations.wechat.openLogPath": "/x.log", "integrations.wechat.fixturePath": "/fx.json" }), statePath) === "/x.log");
  check("openLogPath: a fixture without a log records under the state dir (never a real launch)",
    openLogPath(rowsOf({ "integrations.wechat.fixturePath": "/fx.json" }), statePath) === path.join("/state", "wechat-open.log"));

  // A fake ctx: the router records its routes, the platform's execAsync every
  // child (lsappinfo answers from `lsappinfo`; `open` never runs for real).
  function fakeCtx(rows, { lsappinfo = () => "", openFails = false } = {}) {
    const routes = { get: [], postJson: [] };
    const execs = [];
    const statePaths = [];
    const ctx = {
      config: { value: (key) => rows[key] },
      platform: {
        execAsync: async (file, args) => {
          execs.push({ file, args });
          if (openFails && file === "open") throw new Error("open: no application");
          return { stdout: file === "lsappinfo" ? lsappinfo(args) : "", stderr: "" };
        },
      },
      statePath: (name) => (statePaths.push(name), path.join(tmp, "state", name)),
      logger: quietLog,
      router: {
        get: (routePath, ...handlers) => routes.get.push({ routePath, handlers }),
        postJson: (routePath, ...handlers) => routes.postJson.push({ routePath, handlers }),
      },
    };
    return { ctx, routes, execs, statePaths };
  }
  async function call(route, req) {
    const res = {
      statusCode: 200,
      body: undefined,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(value) {
        this.body = value;
        return this;
      },
    };
    await route.handlers.at(-1)(req, res);
    return { status: res.statusCode, body: res.body };
  }
  const live = fakeCtx({}, { lsappinfo: () => '{ "LSASN"=ASN:0x0-0x4240:, "StatusLabel"={ "label"="4" }, "pid"=4240 }\n---\n' });
  const returned = register(live.ctx);
  check("register: synchronous; GET /api/wechat/unread and a JSON-only POST /api/wechat/open, one handler each",
    !(returned instanceof Promise) &&
      live.routes.get.length === 1 && live.routes.get[0].routePath === "/api/wechat/unread" && live.routes.get[0].handlers.length === 1 &&
      live.routes.postJson.length === 1 && live.routes.postJson[0].routePath === "/api/wechat/open" && live.routes.postJson[0].handlers.length === 1,
    JSON.stringify({ get: live.routes.get.map((r) => r.routePath), postJson: live.routes.postJson.map((r) => r.routePath) }));
  const liveUnread = await call(live.routes.get[0], { query: {} });
  check("route GET unread (live, no fixture): {enabled:true, ...the snapshot}, lsappinfo through the platform's execAsync",
    liveUnread.status === 200 && liveUnread.body?.enabled === true && liveUnread.body.state === "ok" && liveUnread.body.count === 4 &&
      live.execs.length === 1 && live.execs[0].file === "lsappinfo" && live.execs[0].args.at(-1) === WECHAT_BUNDLE_ID,
    JSON.stringify({ liveUnread, execs: live.execs }));
  const liveOpen = await call(live.routes.postJson[0], { body: { target: "app" } });
  check("route POST open (live, no fixture, no log): `open -b` through the platform's execAsync; no state-dir log",
    liveOpen.status === 200 && JSON.stringify(liveOpen.body) === JSON.stringify({ ok: true }) &&
      JSON.stringify(live.execs.at(-1)) === JSON.stringify({ file: "open", args: ["-b", WECHAT_BUNDLE_ID] }) && live.statePaths.length === 0,
    JSON.stringify({ liveOpen, execs: live.execs, statePaths: live.statePaths }));

  fs.mkdirSync(path.join(tmp, "state"), { recursive: true });
  const seamFx = path.join(tmp, "route-fixture.json");
  fs.writeFileSync(seamFx, JSON.stringify({ label: "12" }));
  const seamed = fakeCtx({ "integrations.wechat.fixturePath": seamFx });
  register(seamed.ctx);
  const seamUnread = await call(seamed.routes.get[0], { query: { fresh: "1" } });
  check("route GET unread (fixture): the badge comes from the fixture file, no lsappinfo runs",
    seamUnread.body?.enabled === true && seamUnread.body.count === 12 && seamed.execs.length === 0, JSON.stringify({ seamUnread, execs: seamed.execs }));
  const seamOpen = await call(seamed.routes.postJson[0], { body: { target: "app" } });
  const seamLog = path.join(tmp, "state", "wechat-open.log");
  check("route POST open (fixture, no log row): recorded in ctx.statePath('wechat-open.log'); nothing launched",
    seamOpen.status === 200 && seamed.statePaths.join() === "wechat-open.log" && seamed.execs.length === 0 &&
      fs.readFileSync(seamLog, "utf8").trim() === JSON.stringify(["-b", WECHAT_BUNDLE_ID]),
    JSON.stringify({ seamOpen, statePaths: seamed.statePaths, execs: seamed.execs }));
  // The HTTP kit's envelope (4.5b): {ok:false, code, error}, the old texts kept.
  for (const [label, body, status, code, error] of [
    ["a JSON array", [], 415, "json-required", "expected a JSON body"],
    ["no body", undefined, 415, "json-required", "expected a JSON body"],
    ["an empty object", {}, 400, "invalid_target", "unknown target"],
    ["an unknown target", { target: "privacy" }, 400, "invalid_target", "unknown target"],
  ]) {
    const answer = await call(seamed.routes.postJson[0], { body });
    check(`route POST open: ${status} ${code} for ${label}, in the envelope`,
      answer.status === status && JSON.stringify(answer.body) === JSON.stringify({ ok: false, code, error }), JSON.stringify(answer));
  }
  check("route POST open: a refused body records and launches nothing",
    fs.readFileSync(seamLog, "utf8").trim().split("\n").length === 1 && seamed.execs.length === 0);
  const failing = fakeCtx({}, { openFails: true });
  register(failing.ctx);
  const failed = await call(failing.routes.postJson[0], { body: { target: "app" } });
  check("route POST open: an `open` that fails answers 500 open_failed with its message, in the envelope",
    failed.status === 500 && JSON.stringify(failed.body) === JSON.stringify({ ok: false, code: "open_failed", error: "open: no application" }),
    JSON.stringify(failed));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

finish("probe-wechat");
