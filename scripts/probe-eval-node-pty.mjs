// Unit probe for scripts/eval-node-pty.mjs (phase 5 increment 5.25a): the spec
// parser and the refusal that keeps its probe swap out of any install but a
// worktree's own (a symlinked node_modules is the live root install).
import { APP_PTY_PACKAGE, parseSpec, refusal, swapRefusal } from "./eval-node-pty.mjs";
import { check, finish } from "./probe-lib.mjs";

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
check("parseSpec: an unscoped and a scoped name with their versions",
  same(parseSpec("node-pty@1.1.0"), { name: "node-pty", version: "1.1.0" })
    && same(parseSpec("@homebridge/node-pty-prebuilt-multiarch@0.14.1"), { name: "@homebridge/node-pty-prebuilt-multiarch", version: "0.14.1" }));
check("parseSpec: no version, a bare scope, an empty version or a path name is refused",
  ["node-pty", "@homebridge/node-pty-prebuilt-multiarch", "node-pty@", "../x@1", "", null].every((spec) => parseSpec(spec) === null));
check("parseSpec: a range or a dist-tag is a version; a path, link:, file: or URL in the version slot is refused",
  parseSpec("node-pty@^1.1.0")?.version === "^1.1.0" && parseSpec("node-pty@beta")?.version === "beta"
    && ["node-pty@/abs/dir", "node-pty@link:x", "node-pty@file:../x", "node-pty@git+https://h/x.git", "node-pty@./x", "node-pty@ 1.1.0"]
      .every((spec) => parseSpec(spec) === null));
check("the app's import name is the fork's", APP_PTY_PACKAGE === "@homebridge/node-pty-prebuilt-multiarch");

const own = { exists: true, isSymlink: false, real: "/w/t/node_modules", expected: "/w/t/node_modules", isMainCheckout: false, ci: false, githubActions: false };
check("refusal: a worktree's own real node_modules may be swapped", refusal(own) === null);
check("refusal: a missing node_modules", /missing/.test(refusal({ ...own, exists: false, real: null })));
check("refusal: a symlinked node_modules (the root install)", /symlink/.test(refusal({ ...own, isSymlink: true, real: "/root/node_modules" })));
check("refusal: a node_modules that resolves outside this checkout", /resolves to \/root\/node_modules/.test(refusal({ ...own, real: "/root/node_modules" })));
check("refusal: the main checkout, even with --ci outside GitHub Actions or GITHUB_ACTIONS without --ci",
  [{ ...own, isMainCheckout: true }, { ...own, isMainCheckout: true, ci: true }, { ...own, isMainCheckout: true, githubActions: true }]
    .every((state) => /main checkout/.test(refusal(state))));
check("refusal: a GitHub Actions checkout given --ci may run", refusal({ ...own, isMainCheckout: true, ci: true, githubActions: true }) === null);

const base = "node-pty-prebuilt-multiarch";
check("swapRefusal: an untouched scope dir may be swapped", swapRefusal({ base, entries: [base, "other"], targetIsLink: false }) === null);
check("swapRefusal: a run killed mid-swap (the name still linked, the original aside) is refused with how to put it back",
  /remove the node-pty-prebuilt-multiarch link and rename/.test(
    swapRefusal({ base, entries: [base, `${base}.eval-orig-123`, `${base}.eval-lock`], targetIsLink: true }) ?? ""));
check("swapRefusal: a held lock alone (a run in progress) or a stray original alone is refused",
  swapRefusal({ base, entries: [base, `${base}.eval-lock`], targetIsLink: false }) !== null
    && swapRefusal({ base, entries: [`${base}.eval-orig-9`], targetIsLink: false }) !== null);

finish("probe-eval-node-pty");
