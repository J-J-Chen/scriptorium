// DOM-free regression probe for the Slack FE leaves that stay in public/js
// (phase 4 increment 4.28b): slack-message-text.js (directory normalization,
// safe custom-emoji rendering, mention matching and bindings, the composer's
// list gestures, submit serialization) and the emoji picker's model, which
// Linear's reactions share. Split from probe-slack-messages-frontend, which
// moved into the slack plugin's probes/ with the Messages modules it tests.

import {
  buildSlackEmojiPickerEntries,
  filterSlackEmojiPickerEntries,
  loadSlackEmojiCatalog,
} from "../public/js/slack-emoji-picker-model.js";
import {
  createCustomEmojiIndex,
  editSlackBulletList,
  filterSlackMentionCandidates,
  insertSlackMention,
  normalizeSlackDirectory,
  reconcileSlackMentionBindings,
  resolveSlackMentionText,
  serializeSlackMentionBindings,
  slackLinkedTextParts,
  slackMentionQueryAt,
  slackTextHtml,
  slackTextParts,
} from "../public/js/slack-message-text.js";

let checks = 0;
let failures = 0;
function check(name, ok) {
  checks += 1;
  if (ok) return;
  failures += 1;
  console.error(`not ok - ${name}`);
}
function finish(label) {
  if (failures) {
    console.error(`${label}: ${failures}/${checks} checks failed`);
    process.exitCode = 1;
    return;
  }
  console.log(`${label}: ${checks}/${checks} checks passed`);
}

// Workspace directory data stays inert until a display/composer helper uses
// it. Only valid Slack IDs and HTTP(S) image URLs can produce markup.
{
  const directory = normalizeSlackDirectory({
    users: [
      { id: "U42", name: "ada", displayName: "Ada", realName: "Ada Lovelace", avatarUrl: "https://img.test/ada.png" },
      { id: "U42", name: "duplicate" },
      { id: "<bad>", displayName: "Injected" },
      { id: "U43", displayName: "Unsafe Avatar", avatarUrl: "javascript:alert(1)" },
    ],
    userGroups: [
      { id: "S1", handle: "platform", name: "Platform Team" },
      { id: "bad", handle: "attack" },
    ],
    customEmojis: [
      { name: "party_parrot", url: "https://emoji.test/parrot.gif" },
      { name: "parrot_alias", aliasFor: "party_parrot" },
      { name: "nested_alias", aliasFor: "parrot_alias" },
      { name: "unsafe", url: "javascript:alert(1)" },
      { name: "cycle_a", aliasFor: "cycle_b" },
      { name: "cycle_b", aliasFor: "cycle_a" },
    ],
    truncated: true,
  });
  const emoji = createCustomEmojiIndex(directory);
  check("directory normalization dedupes and validates submit-capable Slack IDs",
    directory.users.length === 2 && directory.userGroups.length === 1 && directory.truncated);
  check("directory normalization rejects unsafe avatar URLs",
    directory.users.find((user) => user.id === "U43")?.avatarUrl === null);
  check("custom emoji aliases resolve through safe canonical images",
    emoji.get("party_parrot")?.url === "https://emoji.test/parrot.gif" &&
      emoji.get("nested_alias")?.url === "https://emoji.test/parrot.gif");
  check("unsafe and cyclic custom emoji never resolve to an image",
    !emoji.has("unsafe") && !emoji.has("cycle_a") && !emoji.has("cycle_b"));

  const standardEmojiPayload = [
    {
      name: "EYES",
      unified: "1F440",
      short_name: "eyes",
      short_names: ["eyes", "look"],
      category: "Smileys & Emotion",
      subcategory: "face-neutral-skeptical",
      sort_order: 2,
    },
    {
      name: "THUMBS UP",
      unified: "1F44D",
      short_name: "+1",
      short_names: ["+1", "thumbsup"],
      category: "People & Body",
      subcategory: "hand-fingers-closed",
      sort_order: 1,
    },
    {
      name: "INDEX POINTING UP",
      unified: "261D-FE0F",
      short_name: "point_up",
      short_names: ["point_up"],
      category: "People & Body",
      sort_order: 3,
    },
    {
      name: "BACKHAND INDEX POINTING UP",
      unified: "1F446",
      short_name: "point_up_2",
      short_names: ["point_up_2"],
      category: "People & Body",
      sort_order: 4,
    },
    {
      name: "MEMO",
      unified: "1F4DD",
      short_name: "memo",
      short_names: ["memo", "pencil"],
      category: "Objects",
      sort_order: 5,
    },
    {
      name: "PENCIL",
      unified: "270F-FE0F",
      short_name: "pencil2",
      short_names: ["pencil2"],
      category: "Objects",
      sort_order: 6,
    },
    {
      name: "SKIN TONE",
      unified: "1F3FB",
      short_name: "skin-tone-2",
      short_names: ["skin-tone-2"],
      category: "Component",
      sort_order: 0,
    },
    {
      name: "INVALID",
      unified: "not-hex",
      short_name: "unsafe",
      short_names: ["unsafe"],
      category: "Smileys & Emotion",
      sort_order: 3,
    },
  ];
  let emojiCatalogRequest = null;
  const standardEmoji = await loadSlackEmojiCatalog(async (url, options) => {
    emojiCatalogRequest = { url, options };
    return { ok: true, json: async () => standardEmojiPayload };
  });
  check("the visual picker catalog keeps canonical Slack names and valid native glyphs",
    standardEmoji.length === 6 &&
      standardEmoji[0].name === "+1" && standardEmoji[0].glyph === "👍" &&
      standardEmoji[1].name === "eyes" && standardEmoji[1].glyph === "👀");
  check("the full emoji catalog is fetched lazily from the local credential-free vendor route",
    emojiCatalogRequest?.url === "/vendor/emoji-datasource/emoji.json" &&
      emojiCatalogRequest.options?.headers?.Accept === "application/json");
  const pickerEntries = buildSlackEmojiPickerEntries(directory, standardEmoji);
  check("the picker combines safe workspace aliases with standard emoji",
    pickerEntries.find((entry) => entry.name === "nested_alias")?.imageUrl ===
      "https://emoji.test/parrot.gif" &&
      pickerEntries.find((entry) => entry.name === "eyes")?.glyph === "👀" &&
      !pickerEntries.some((entry) => entry.name === "unsafe"));
  check("picker search matches standard aliases and category browsing stays visual",
    filterSlackEmojiPickerEntries(pickerEntries, { query: "thumbsup" })[0]?.name === "+1" &&
      filterSlackEmojiPickerEntries(pickerEntries, { category: "smileys" })[0]?.name ===
        "eyes");
  check("picker search ranks canonical and alias exact matches ahead of longer prefixes",
    filterSlackEmojiPickerEntries(pickerEntries, { query: "point_up" })[0]?.name ===
      "point_up" &&
      filterSlackEmojiPickerEntries(pickerEntries, { query: "pencil" })[0]?.name ===
        "memo");
  const loadedFrequentNames = filterSlackEmojiPickerEntries(pickerEntries)
    .map((entry) => entry.name);
  const fallbackFrequentNames = filterSlackEmojiPickerEntries(
    buildSlackEmojiPickerEntries(directory),
  )
    .map((entry) => entry.name)
    .filter((name) => loadedFrequentNames.includes(name));
  check("the immediate and loaded catalogs keep common reaction cells in stable order",
    JSON.stringify(loadedFrequentNames) === JSON.stringify(fallbackFrequentNames));

  const display = "Hi <@U42> <!subteam^S1|@old> <!here> :parrot_alias: :unknown:";
  check("Slack mention markup resolves through the directory and built-ins",
    resolveSlackMentionText(display, directory).startsWith("Hi @Ada @platform @here"));
  const parts = slackTextParts(display, directory);
  check("known custom emoji becomes one image while unknown shortcodes stay text",
    parts.filter((part) => part.type === "emoji").length === 1 &&
      parts.map((part) => part.text).join("").includes(":unknown:"));
  const unsafeHtml = slackTextHtml('<img src=x onerror="boom"> :party_parrot:', directory);
  check("Slack text HTML escapes arbitrary markup and emits only allow-listed emoji images",
    unsafeHtml.includes("&lt;img src=x onerror=&quot;boom&quot;&gt;") &&
      unsafeHtml.includes('src="https://emoji.test/parrot.gif"') &&
      !unsafeHtml.includes('<img src=x onerror="boom">'));
  const linkedDisplay = "Read docs :parrot_alias: and unsafe";
  const safeStart = linkedDisplay.indexOf("docs");
  const safeEnd = linkedDisplay.indexOf(" and");
  const unsafeStart = linkedDisplay.indexOf("unsafe");
  const linkedParts = slackLinkedTextParts(linkedDisplay, directory, [
    {
      start: safeStart,
      end: safeEnd,
      url: "https://example.test/request?a=1&b=2",
    },
    {
      start: unsafeStart,
      end: linkedDisplay.length,
      url: "javascript:alert(1)",
    },
  ]);
  check("safe display ranges retain link destinations across custom emoji parts",
    linkedParts.filter((part) => part.linkUrl).length === 2 &&
      linkedParts.filter((part) => part.linkUrl)
        .every((part) => part.linkUrl === "https://example.test/request?a=1&b=2") &&
      linkedParts.some((part) =>
        part.type === "emoji" &&
        part.text === ":parrot_alias:" &&
        part.linkUrl === "https://example.test/request?a=1&b=2"
      ));
  check("invalid schemes and ranges leave their display text inert",
    linkedParts.map((part) => part.text).join("") === linkedDisplay &&
      linkedParts.find((part) => part.text.includes("unsafe"))?.linkUrl === null &&
      slackLinkedTextParts("whole", directory, [
        { start: -1, end: 5, url: "https://example.test" },
        { start: 0, end: 99, url: "https://example.test" },
        { start: 0, end: 5, url: "data:text/html,bad" },
      ]).every((part) => part.linkUrl === null));
  const mentionDisplay = "Ping @Probe User, cc @Ada; literal @Ada";
  const mentionParts = slackLinkedTextParts(mentionDisplay, directory, [], [
    { start: 5, end: 16, kind: "user", id: "UBROWSER" },
    { start: 21, end: 25, kind: "user", id: "U42" },
  ]);
  const annotatedMentions = mentionParts.filter((part) => part.mention);
  check("semantic mention ranges preserve exact IDs without styling literal @ text",
    mentionParts.map((part) => part.text).join("") === mentionDisplay &&
      JSON.stringify(annotatedMentions.map((part) => ({
        text: part.text,
        kind: part.mention.kind,
        id: part.mention.id,
      }))) === JSON.stringify([
        { text: "@Probe User", kind: "user", id: "UBROWSER" },
        { text: "@Ada", kind: "user", id: "U42" },
      ]) &&
      mentionParts.at(-1)?.text === "; literal @Ada" &&
      mentionParts.at(-1)?.mention === null);
  const guardedMentionParts = slackLinkedTextParts("😀 @Ada", directory, [], [
    { start: 0, end: 1, kind: "user", id: "U77" },
    { start: 3, end: 7, kind: "user", id: "U42" },
    { start: 4, end: 7, kind: "user", id: "U77" },
    { start: 0, end: 2, kind: "unknown", id: "U42" },
  ]);
  check("mention validation rejects split Unicode, overlap, and unknown identities",
    JSON.stringify(guardedMentionParts.filter((part) => part.mention).map((part) => ({
      text: part.text,
      mention: part.mention,
    }))) === JSON.stringify([{
      text: "@Ada",
      mention: { kind: "user", id: "U42" },
    }]));
  const emojiMentionText = "@Ada :parrot_alias:";
  const emojiMentionParts = slackLinkedTextParts(emojiMentionText, directory, [], [{
    start: 0,
    end: emojiMentionText.length,
    kind: "user",
    id: "U42",
  }]);
  check("one semantic mention shares its identity across text and custom-emoji parts",
    emojiMentionParts.some((part) => part.type === "emoji") &&
      emojiMentionParts.every((part) => part.mention === emojiMentionParts[0].mention));

  const styledParts = slackLinkedTextParts("aa bb cc", directory, [], [], [
    { start: 0, end: 2, bold: true },
    { start: 3, end: 5, italic: true, code: true },
    { start: 6, end: 999, bold: true },
    { start: 7, end: 8 },
  ], []);
  check("inline style ranges annotate covered runs, drop out-of-range/flagless spans",
    JSON.stringify(styledParts.map((part) => ({ t: part.text, s: part.style }))) ===
      JSON.stringify([
        { t: "aa", s: { bold: true } },
        { t: " ", s: null },
        { t: "bb", s: { italic: true, code: true } },
        { t: " cc", s: null },
      ]));
  const segParts = slackLinkedTextParts("0123456789", directory, [], [], [], [
    { start: 0, end: 3, type: "quote" },
    { start: 3, end: 6, type: "bad" },
    { start: 6, end: 10, type: "pre" },
  ]);
  check("block segments annotate covered runs and honor type validation",
    segParts.every((part) => part.text) &&
      segParts.filter((part) => part.segment?.type === "quote").map((part) => part.text).join("") === "012" &&
      segParts.filter((part) => part.segment?.type === "pre").map((part) => part.text).join("") === "6789" &&
      segParts.filter((part) => part.segment === null).map((part) => part.text).join("") === "345");
  const overlapSegParts = slackLinkedTextParts("abcdef", directory, [], [], [], [
    { start: 0, end: 4, type: "quote" },
    { start: 2, end: 6, type: "pre" },
  ]);
  check("overlapping block segments keep only the first, non-overlapping cover",
    overlapSegParts.filter((part) => part.segment?.type === "pre").length === 0 &&
      overlapSegParts.filter((part) => part.segment?.type === "quote").map((part) => part.text).join("") === "abcd");

  const directoryTraversals = { users: 0, groups: 0, emojis: 0 };
  const countedCollection = (values, key) => new Proxy([...values], {
    get(target, property) {
      if (property === "map") {
        return (...args) => {
          directoryTraversals[key] += 1;
          return target.map(...args);
        };
      }
      if (property === Symbol.iterator) {
        return () => {
          directoryTraversals[key] += 1;
          return target[Symbol.iterator]();
        };
      }
      return Reflect.get(target, property, target);
    },
  });
  const countedDirectory = {
    users: countedCollection(directory.users, "users"),
    userGroups: countedCollection(directory.userGroups, "groups"),
    customEmojis: countedCollection(directory.customEmojis, "emojis"),
  };
  const manyMentionLabels = Array.from({ length: 200 }, () => "@Ada");
  const manyMentionText = manyMentionLabels.join(" ");
  const manyMentionRanges = manyMentionLabels.map((_label, index) => ({
    start: index * 5,
    end: index * 5 + 4,
    kind: "user",
    id: "U42",
  }));
  const manyMentionParts = slackLinkedTextParts(
    manyMentionText,
    countedDirectory,
    [],
    manyMentionRanges,
  );
  check("range splitting never rebuilds the Slack directory per mention",
    manyMentionParts.filter((part) => part.mention).length === 200 &&
      Object.values(directoryTraversals).every((count) => count <= 1),
    JSON.stringify(directoryTraversals));
  const surrogateParts = slackLinkedTextParts("😀x", directory, [
    { start: 0, end: 1, url: "https://example.test/split" },
  ]);
  const junkThenValidParts = slackLinkedTextParts("valid", directory, [
    ...Array.from({ length: 500 }, () => ({
      start: -1,
      end: 1,
      url: "https://example.test/junk",
    })),
    { start: 0, end: 5, url: "https://example.test/valid" },
  ]);
  check("link validation preserves Unicode boundaries and does not let junk consume the cap",
    surrogateParts.map((part) => part.text).join("") === "😀x" &&
      surrogateParts.every((part) => part.linkUrl === null) &&
      junkThenValidParts.some((part) =>
        part.text === "valid" &&
        part.linkUrl === "https://example.test/valid"
      ));

  const candidates = filterSlackMentionCandidates(directory, "ad");
  check("mention completion fuzzy-matches people and keeps human-readable labels",
    candidates[0]?.key === "user:U42" && candidates[0]?.label === "@Ada");
  check("mention queries are cursor-aware and do not trigger inside email addresses",
    JSON.stringify(slackMentionQueryAt("hello\n@ad tail", 9)) ===
      JSON.stringify({ start: 6, end: 9, query: "ad" }) &&
      slackMentionQueryAt("ada@example.com", 11) === null);

  const inserted = insertSlackMention("hello @ad world", { start: 6, end: 9 }, candidates[0]);
  check("completion insertion preserves surrounding text and returns the next caret",
    inserted.text === "hello @Ada world" && inserted.cursor === 10 &&
      inserted.binding.markup === "<@U42>");
  let bindings = [inserted.binding];
  const prefixed = `Say ${inserted.text}`;
  bindings = reconcileSlackMentionBindings(inserted.text, prefixed, bindings);
  bindings = reconcileSlackMentionBindings(prefixed, `${prefixed}!`, bindings);
  check("ordinary edits before and after a selected mention shift but preserve its binding",
    bindings.length === 1 && bindings[0].start === 10 && bindings[0].end === 14);
  const edited = "Say hello @Ava world!";
  check("editing the selected label invalidates its Slack binding",
    reconcileSlackMentionBindings(`Say ${inserted.text}!`, edited, bindings).length === 0);
  const group = filterSlackMentionCandidates(directory, "plat")[0];
  const groupInserted = insertSlackMention("cc @plat", { start: 3, end: 8 }, group);
  const here = filterSlackMentionCandidates(directory, "here")[0];
  const hereInserted = insertSlackMention("ping @here", { start: 5, end: 10 }, here);
  check("only intact selected mentions serialize to Slack ID/control markup",
    serializeSlackMentionBindings(inserted.text, [inserted.binding]) === "hello <@U42> world" &&
      serializeSlackMentionBindings(groupInserted.text, [groupInserted.binding]) ===
        "cc <!subteam^S1> " &&
      serializeSlackMentionBindings(hereInserted.text, [hereInserted.binding]) ===
        "ping <!here> ");
  check("a human-looking mention without a selected intact binding stays literal",
    serializeSlackMentionBindings("hello @Ada", []) === "hello @Ada" &&
      serializeSlackMentionBindings("hello @AdaX", [inserted.binding]) === "hello @AdaX");
}

// The plain textarea mirrors Slack's rich composer list gestures while using
// inert glyph text that survives the existing text-only post contract.
{
  const edit = (text, key, options = {}) => editSlackBulletList(text, {
    key,
    selectionStart: options.selectionStart ?? text.length,
    selectionEnd: options.selectionEnd ?? options.selectionStart ?? text.length,
    ...options,
  });
  const star = edit("*", " ");
  const dash = edit("-", " ");
  check("asterisk or dash plus Space starts a Slack-style bullet at the line boundary",
    star?.text === "• " && star.selectionStart === 2 &&
      dash?.text === "• " && edit("\n*", " ")?.text === "\n• " &&
      edit("inline *", " ") === null);

  // Plain Enter sends the draft, so list continuation rides the newline key.
  const continued = edit("• Parent", "Enter", { shiftKey: true });
  check("Shift+Enter continues the current bullet while plain Enter leaves the key to send",
    continued?.text === "• Parent\n• " && continued.selectionStart === 11 &&
      edit("  ◦ Child", "Enter") === null && edit("• Parent", "Enter") === null);

  const indented = edit("• Parent\n• Child", "Tab");
  const outdented = edit(indented.text, "Tab", { shiftKey: true });
  check("Tab and Shift+Tab create and remove a Slack sub-bullet at the caret",
    indented?.text === "• Parent\n  ◦ Child" && indented.selectionStart === 18 &&
      outdented?.text === "• Parent\n• Child" && outdented.selectionStart === 16);

  const nestedEmpty = edit("• Parent\n  ◦ ", "Enter", { shiftKey: true });
  const rootEmpty = edit("• Parent\n• ", "Enter", { shiftKey: true });
  check("Shift+Enter outdents an empty sub-bullet and exits an empty top-level bullet",
    nestedEmpty?.text === "• Parent\n• " && rootEmpty?.text === "• Parent\n");

  const selected = edit("• One\n• Two", "Tab", {
    selectionStart: 0,
    selectionEnd: 11,
    selectionDirection: "backward",
  });
  const toggled = edit("One\nTwo", "*", {
    code: "Digit8",
    metaKey: true,
    shiftKey: true,
    selectionStart: 0,
    selectionEnd: 7,
  });
  const untoggled = edit(toggled.text, "*", {
    code: "Digit8",
    ctrlKey: true,
    shiftKey: true,
    selectionStart: 0,
    selectionEnd: toggled.text.length,
  });
  check("selected list rows indent together and the Slack list shortcut toggles selected rows",
    selected?.text === "  ◦ One\n  ◦ Two" && selected.selectionEnd === 15 &&
      selected.selectionDirection === "backward" &&
      toggled?.text === "• One\n• Two" && untoggled?.text === "One\nTwo");

  const maxDepth = `${"  ".repeat(8)}▪ Deep`;
  const cappedDepth = edit(maxDepth, "Tab");
  check("list handling leaves prose, IME input, and root outdent to existing key behavior",
    edit("Plain text", "Tab") === null &&
      edit("• Root", "Tab", { shiftKey: true }) === null &&
      edit("• Root", "Tab", { isComposing: true }) === null);
  check("the deepest Slack list level keeps Tab local without exceeding the depth cap",
    cappedDepth?.text === maxDepth && cappedDepth.edits.length === 0);
  const fullList = "• Full";
  const cappedLength = edit(fullList, "Tab", { maxLength: fullList.length });
  check("list rewrites honor the composer limit without leaking a blocked Tab to focus",
    edit(fullList, "Enter", { maxLength: fullList.length }) === null &&
      cappedLength?.text === fullList && cappedLength.edits.length === 0);

  const repeatedMentionText = "• @Alex\n• @Alex";
  const repeatedMentionBindings = [
    { key: "user:U88", start: 2, end: 7, label: "@Alex", markup: "<@U88>" },
    { key: "user:U89", start: 10, end: 15, label: "@Alex", markup: "<@U89>" },
  ];
  const mentionIndent = edit(repeatedMentionText, "Tab", {
    selectionStart: 0,
    selectionEnd: repeatedMentionText.length,
  });
  let reconciledText = repeatedMentionText;
  let reconciledBindings = repeatedMentionBindings;
  for (const listEdit of mentionIndent.edits) {
    const nextText = `${reconciledText.slice(0, listEdit.start)}${listEdit.replacement}${
      reconciledText.slice(listEdit.end)
    }`;
    reconciledBindings = reconcileSlackMentionBindings(
      reconciledText,
      nextText,
      reconciledBindings,
      listEdit,
    );
    reconciledText = nextText;
  }
  check("exact list-prefix edits preserve duplicate visible mention bindings and Slack IDs",
    reconciledText === mentionIndent.text && reconciledBindings.length === 2 &&
      serializeSlackMentionBindings(reconciledText, reconciledBindings) ===
        "  ◦ <@U88>\n  ◦ <@U89>");
}

// Binding reconciliation uses the actual beforeinput edit range when labels
// repeat. It may discard ambiguous state, but must never retarget visible text
// from one Slack user ID to another.
{
  const repeated = "@Alex @Alex ";
  const bindings = [
    { key: "user:U88", start: 0, end: 5, label: "@Alex", markup: "<@U88>" },
    { key: "user:U89", start: 6, end: 11, label: "@Alex", markup: "<@U89>" },
  ];
  const afterFirstDelete = reconcileSlackMentionBindings(
    repeated,
    "@Alex ",
    bindings,
    { start: 0, end: 6, inputType: "deleteContentBackward" },
  );
  check("an explicit edit range keeps the intended surviving duplicate binding",
    afterFirstDelete.length === 1 && afterFirstDelete[0].key === "user:U89" &&
      afterFirstDelete[0].start === 0 && afterFirstDelete[0].end === 5);
  check("the surviving duplicate serializes only to its original Slack user ID",
    serializeSlackMentionBindings("@Alex ", afterFirstDelete) === "<@U89> ");
  check("ambiguous duplicate-label fallback drops bindings instead of guessing",
    reconcileSlackMentionBindings(repeated, "@Alex ", bindings).length === 0);
  const identicalReplacement = reconcileSlackMentionBindings(
    repeated,
    repeated,
    bindings,
    { start: 0, end: 5, inputType: "insertReplacementText" },
  );
  check("retyping identical visible mention text invalidates only the replaced binding",
    identicalReplacement.length === 1 && identicalReplacement[0].key === "user:U89");
}

// Completion accepts international Slack display names and folds accents for
// matching without weakening the displayed label or token-boundary checks.
{
  const directory = normalizeSlackDirectory({
    users: [
      { id: "U90", name: "jose", displayName: "José", realName: "José Alvarez" },
      { id: "U91", name: "zhang", displayName: "张伟", realName: "张伟" },
    ],
  });
  check("Unicode mention queries are detected at the textarea caret",
    JSON.stringify(slackMentionQueryAt("Say @José", 9)) ===
      JSON.stringify({ start: 4, end: 9, query: "josé" }) &&
      JSON.stringify(slackMentionQueryAt("@张", 2)) ===
        JSON.stringify({ start: 0, end: 2, query: "张" }));
  check("completion matches accented and CJK display names",
    filterSlackMentionCandidates(directory, "jose")[0]?.label === "@José" &&
      filterSlackMentionCandidates(directory, "张")[0]?.label === "@张伟");
  const jose = insertSlackMention(
    "@jose",
    { start: 0, end: 5 },
    filterSlackMentionCandidates(directory, "jose")[0],
  );
  check("Unicode letters adjacent to a mention invalidate its submit boundary",
    serializeSlackMentionBindings(`${jose.binding.label}界`, [jose.binding]) === "@José界");
}

finish("probe-slack-message-text");
