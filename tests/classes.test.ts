// Guards for the defect classes in docs/workstreams/project-defect-classes.md. Each test reads the
// source tree, so a new site of the same shape fails here instead of in a later sweep.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { SITES, siteFor } from "../src/sites";

const root = new URL("..", import.meta.url).pathname;
const read = (path: string) => readFileSync(join(root, path), "utf8");
const sources = (dir: string): string[] =>
  readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? sources(join(dir, entry.name))
      : entry.name.endsWith(".ts")
        ? [join(dir, entry.name)]
        : [],
  );

// ---- C1: read-then-write on shared storage off the worker's queue ------------------------------
const WRITE = /storage\.(local|session|sync)\.(set|remove|clear)\(/;

test("C1: outside the worker, scripts write only keys they set outright (no read first)", () => {
  // Keys the popup writes from what is on screen; nothing else may read-then-write them.
  const outright = new Set(["signals", "enabled"]);
  const offenders: string[] = [];
  for (const file of sources("src").filter((f) => f !== "src/background.ts")) {
    read(file)
      .split("\n")
      .forEach((line, i) => {
        if (!WRITE.test(line)) return;
        // One key, written in one line: `.set({ key })` or `.set({ key: value })`, no comma.
        const key = /\.set\(\{\s*(\w+)\s*(?::[^,]*)?\}\)/.exec(line)?.[1];
        const ok = key !== undefined && outright.has(key);
        if (!ok) offenders.push(`${file}:${i + 1}: ${line.trim()}`);
      });
  }
  expect(offenders, "send a PopupMessage and write it on the worker's queue").toEqual([]);
});

test("C1: every storage write in the worker runs on its queue", () => {
  const source = read("src/background.ts");
  const lines = source.split("\n");
  const offenders: string[] = [];
  lines.forEach((line, i) => {
    if (!WRITE.test(line)) return;
    // The enclosing function: the nearest named function or enqueue(async () => …) above.
    let owner = "";
    for (let j = i; j >= 0 && !owner; j--) {
      const named = /^(?:async )?function (\w+)/.exec(lines[j]);
      if (named) owner = named[1];
      else if (/enqueue\(async/.test(lines[j])) owner = "<enqueued>";
      else if (/^let queue\b/.test(lines[j])) owner = "<queue start>";
    }
    const queued =
      owner === "<enqueued>" ||
      owner === "<queue start>" ||
      (owner === "apply" && /enqueue\(apply\b/.test(source)) ||
      new RegExp(`enqueue\\((\\(\\) => )?${owner}\\b`).test(source);
    if (!queued) offenders.push(`background.ts:${i + 1} (${owner || "top level"})`);
  });
  expect(offenders).toEqual([]);
});

// ---- C3: a content script cut off by an extension update throws or strands the tab -------------
// The behaviour is tested in tests/e2e/restart.e2e.mjs; this keeps new code on the same path.
test("C3: only bridge.ts calls chrome.*, and its page-event handlers go through onPageEvent", () => {
  for (const file of sources("src/content").filter((f) => !f.endsWith("bridge.ts")))
    expect(/\bchrome\./.test(read(file)), `${file} runs in the page: no chrome.*`).toBe(false);
  const bridge = read("src/content/bridge.ts");
  const raw = [...bridge.matchAll(/document\.addEventListener\("([\w:]+)"/g)].map((m) => m[1]);
  // onPageEvent's own call has a variable type; the only direct one is lurk:ready (see bridge.ts).
  expect(raw).toEqual(["lurk:ready"]);
  expect(bridge).toMatch(/async function push\(\) \{\n(.*\n){0,2}\s*if \(alive\(\)\)/);
});

// ---- C5: popup colours below contrast ----------------------------------------------------------
const hex = (value: string) => {
  const m = /^#([0-9a-f]{6})$/i.exec(value.trim());
  if (!m) throw new Error(`not a 6-digit colour: ${value}`);
  return [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16));
};
const luminance = (rgb: number[]) => {
  const [r, g, b] = rgb.map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: string, b: string) => {
  const [x, y] = [luminance(hex(a)), luminance(hex(b))].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
};

// The custom properties of the `n`th rule that opens with `selector {` (0 = light, 1 = dark).
const tokensOf = (css: string, selector: string, n = 0) => {
  const at = [...css.matchAll(new RegExp(`(?:^|\\n)\\s*${selector} \\{`, "g"))][n]?.index ?? -1;
  expect(at, `${selector} #${n}`).toBeGreaterThanOrEqual(0);
  const body = css.slice(css.indexOf("{", at) + 1, css.indexOf("}", at));
  return Object.fromEntries(
    [...body.matchAll(/--([\w-]+):\s*(#[0-9a-f]{6});/gi)].map((m) => [m[1], m[2]]),
  );
};
const themesOf = (css: string, selector: string) => {
  const light = tokensOf(css, selector);
  return { light, dark: { ...light, ...tokensOf(css, selector, 1) } };
};

test("C5: popup token pairs meet contrast in light and dark", () => {
  const css = read("src/popup/popup.css");
  const heroTrack =
    /\.hero\[data-state="hiding"\] \.switch-hero \{\s*background: (#[0-9a-f]{6});/i.exec(
      css,
    )?.[1] ?? "";
  for (const [name, t] of Object.entries(themesOf(css, ":root"))) {
    // [foreground, background, minimum]
    const pairs: [string, string, number][] = [
      [t.ink, t.bg, 4.5],
      [t.ink, t.card, 4.5],
      [t.muted, t.bg, 4.5],
      [t.muted, t.card, 4.5],
      [t.accent, t.bg, 4.5], // the back button
      [t.accent, t.card, 4.5], // the pass button, and an on switch
      [t.accent, t.pressed, 4.5], // the pass button while pressed
      [t.red, t.card, 4.5], // Reset stats…
      [t.red, t.pressed, 4.5],
      [t.muted, t.pressed, 4.5], // the Stats row
      [t.ink, t.button, 4.5], // the dialog's buttons
      [t["hero-ink"], t.hero, 4.5],
      [t["track-off"], t.card, 3], // an off switch on its row
      [t["accent-idle"], t.card, 3], // an on switch while Lurk mode is off or paused
      [heroTrack, t.hero, 3], // the main switch on the green card
    ];
    for (const [fg, bg, min] of pairs)
      expect(contrast(fg, bg), `${name}: ${fg} on ${bg}`).toBeGreaterThanOrEqual(min);
  }
});

test("C5: website text colours meet contrast on every surface they sit on", () => {
  const css = read("site/src/style.css");
  for (const [name, t] of Object.entries(themesOf(css, ":root"))) {
    for (const ink of [t.ink, t["ink-2"], t.muted, t.accent])
      for (const surface of [t.bg, t.alt, t.card])
        expect(contrast(ink, surface), `${name}: ${ink} on ${surface}`).toBeGreaterThanOrEqual(4.5);
    expect(contrast(t.ink, t.button), `${name}: neutral button`).toBeGreaterThanOrEqual(4.5);
    expect(contrast(t["on-prime"], t.prime), `${name}: green button`).toBeGreaterThanOrEqual(4.5);
  }
  // A literal text colour on its own literal background (avatar, bubbles).
  for (const [, selector, body] of css.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    const literal = (prop: string) =>
      new RegExp(`(?:^|[;\\s])${prop}: (#[0-9a-f]{6});`, "i").exec(body)?.[1];
    const [fg, bg] = [literal("color"), literal("background")];
    if (fg && bg) expect(contrast(fg, bg), selector.trim()).toBeGreaterThanOrEqual(4.5);
    expect(body, `${selector.trim()}: no faded text`).not.toMatch(/(^|\s)opacity:/);
  }
});

test("C8: the website's picture of the popup uses the popup's own colours", () => {
  const popup = themesOf(read("src/popup/popup.css"), ":root");
  const replica = themesOf(read("site/src/style.css"), "\\.replica");
  for (const theme of ["light", "dark"] as const)
    for (const [name, value] of Object.entries(replica[theme]))
      expect(value, `${theme} --${name}`).toBe(popup[theme][name.replace(/^p-/, "")]);
});

// ---- C2: the app list drifts from the manifest and the privacy policy --------------------------
interface ContentScript {
  matches: string[];
  js: string[];
}
const manifest = JSON.parse(read("manifest.json")) as { content_scripts: ContentScript[] };
const hostOf = (pattern: string) => /^https:\/\/([^/]+)\//.exec(pattern)?.[1] ?? pattern;
// "*.facebook.com" stands for www.facebook.com and facebook.com.
const samples = (host: string) =>
  host.startsWith("*.") ? [host.slice(2), `www.${host.slice(2)}`] : [host];
const bridgeHosts = manifest.content_scripts
  .filter((c) => c.js.includes("content/bridge.js"))
  .flatMap((c) => c.matches.map(hostOf));
const pageScriptHosts = manifest.content_scripts
  .filter((c) => !c.js.includes("content/bridge.js"))
  .flatMap((c) => c.matches.map(hostOf));

// Every host each app is used on (README table). A host listed here must be one sites.ts knows.
const APP_HOSTS: Record<string, string[]> = {
  gchat: ["chat.google.com", "mail.google.com"],
  meta: ["www.facebook.com", "facebook.com", "www.messenger.com", "messenger.com"],
  instagram: ["www.instagram.com", "instagram.com"],
  whatsapp: ["web.whatsapp.com"],
  teams: ["teams.microsoft.com", "teams.live.com", "teams.cloud.microsoft"],
};
// Hosts where Lurk blocks with network rules only, so no script runs and Stats cannot count there.
const RULES_ONLY: Record<string, string> = {
  "mail.google.com":
    "Chat in Gmail: rules.json blocks it; a content script on Gmail would widen the permissions",
};

test("C2: the app list, its hosts and the test's host table agree", () => {
  expect(Object.keys(APP_HOSTS).sort()).toEqual(SITES.map((s) => s.id).sort());
  for (const [id, hosts] of Object.entries(APP_HOSTS))
    for (const host of hosts) expect(siteFor(host)?.id, host).toBe(id);
});

test("C2: every host an app is used on runs the bridge and a page script (or is rules-only)", () => {
  const covered = (list: string[], host: string) =>
    list.some((pattern) => samples(pattern).includes(host));
  for (const host of Object.values(APP_HOSTS).flat()) {
    if (host in RULES_ONLY) {
      expect(covered(bridgeHosts, host), `${host} is listed as rules-only`).toBe(false);
      continue;
    }
    expect(covered(bridgeHosts, host), `bridge.js on ${host}`).toBe(true);
    expect(covered(pageScriptHosts, host), `page script on ${host}`).toBe(true);
  }
});

test("C2: every manifest host is a supported app and named in the privacy policy", () => {
  const privacy = read("site/privacy.html").replace(/\s+/g, " ");
  for (const pattern of new Set([...bridgeHosts, ...pageScriptHosts])) {
    for (const host of samples(pattern)) expect(siteFor(host), host).not.toBeNull();
    const named = pattern.replace(/^\*\./, "");
    expect(privacy.includes(named), `privacy.html names ${named}`).toBe(true);
  }
});

// ---- C8: the website's static copy contradicts the store states in site/src/release.ts ----------
// The HTML holds the store links itself (main.ts only moves the green button), so it must match for
// every visitor, a crawler and a link preview.
test("C8: the store rows and the hero buttons match release.ts", () => {
  const release = read("site/src/release.ts");
  const stores = [...release.matchAll(/(\w+): \{([^}]*)\}/g)].map(([, id, body]) => ({
    id,
    state: /state: "(live|pending)"/.exec(body)?.[1] ?? "",
    url: /url: "([^"]+)"/.exec(body)?.[1],
  }));
  expect(stores.map((s) => s.id)).toEqual(["chrome", "firefox", "safari"]);
  const html = read("site/index.html").replace(/\s+/g, " ");
  for (const s of stores) {
    const row = new RegExp(`data-store="${s.id}"(.*?)</li>`).exec(html)?.[1] ?? "";
    const link = /<a ([^>]*data-store-link[^>]*)>/.exec(row)?.[1] ?? "";
    const cta = new RegExp(`<a ([^>]*data-cta="${s.id}"[^>]*)>`).exec(html)?.[1] ?? "";
    if (s.state === "live") {
      expect(s.url, `${s.id} url`).toMatch(/^https:\/\//);
      expect(link, `${s.id} row`).toContain(`href="${s.url}"`);
      expect(cta, `${s.id} hero button`).toContain(`href="${s.url}"`);
    } else {
      expect(row, `${s.id} row`).toContain("Coming after testing");
      expect(link + cta, `${s.id}: no link yet`).toBe("");
    }
  }
});

test("C2: every host a network rule acts on is named in the privacy policy", () => {
  const privacy = read("site/privacy.html").replace(/\s+/g, " ");
  interface Rule {
    condition: { regexFilter?: string; urlFilter?: string; requestDomains?: string[] };
  }
  const hosts = ["rules.json", "rules-typing.json"].flatMap((file) =>
    (JSON.parse(read(file)) as Rule[]).flatMap(({ condition: c }) => {
      if (c.requestDomains) return c.requestDomains;
      // "^https://(chat|mail)\.google\.com/…" names chat.google.com and mail.google.com.
      const m = /^\^https:\/\/(?:\(([\w|]+)\))?((?:\\\.|[\w-])+)\//.exec(c.regexFilter ?? "");
      expect(m, `a rule without a readable host: ${JSON.stringify(c)}`).not.toBeNull();
      const rest = m![2].replace(/\\\./g, ".");
      return m![1] ? m![1].split("|").map((sub) => sub + rest) : [rest];
    }),
  );
  expect(hosts).toContain("mail.google.com");
  for (const host of new Set(hosts))
    expect(privacy.includes(host), `privacy.html names ${host}`).toBe(true);
});

// ---- C9: website content wider than a zoomed phone, cut off by body's overflow-x: clip ----------
// At 200% zoom a 390 px phone is 195 CSS px wide. body clips overflow, so anything wider is lost
// without a scrollbar. Grid tracks must be able to shrink, long words must wrap, and nothing on a
// narrow screen may have a fixed width over 195 px.
test("C9: website layout shrinks to 195 CSS px", () => {
  const css = read("site/src/style.css");
  const tracks = [...css.matchAll(/grid-template-columns: ([^;]+);/g)].map((m) => m[1]);
  for (const value of tracks)
    expect(value.replace(/minmax\([^)]*\)/g, ""), `grid track "${value}"`).not.toMatch(/\dfr/);
  const body = /\nbody \{([^}]*)\}/.exec(css)?.[1] ?? "";
  expect(body).toMatch(/overflow-wrap: (break-word|anywhere);/);
  // Inside the narrow-screen media queries, no bare fixed width wider than the zoomed phone.
  for (const block of css.matchAll(/@media \(max-width: (\d+)px\) \{([\s\S]*?)\n\}/g))
    for (const m of block[2].matchAll(/(?:^|[\s;])(?:min-)?width: (\d+)px;/g))
      expect(+m[1], `@media ${block[1]}px: width ${m[1]}px`).toBeLessThanOrEqual(195);
});

// ---- C10: a native patch that rebuilds the caller's arguments ------------------------------------
// The page's natives (fetch, XHR, WebSocket.send, postMessage, crypto.subtle.encrypt, the page's own
// hooks) are called with the caller's arguments and `this` passed on as given: `native.apply(this,
// args)`. Rebuilding them (`native.call(this, a, b)`) turns `ws.send()` into a sent "undefined" and
// `open(method, url, undefined)` into a synchronous request.
test("C10: every patched native takes ...args and passes them on with apply", () => {
  const offenders: string[] = [];
  for (const file of sources("src/content")) {
    const lines = read(file).split("\n");
    lines.forEach((line, i) => {
      if (/\b(native\w*|chained\b.*)\.call\(/.test(line))
        offenders.push(`${file}:${i + 1}: ${line.trim()}`);
      // A patch: `x.y = function name(` (or a returned `function name(`) whose signature, within
      // the next lines, must take ...args.
      if (/(=|return|=>)\s*function \w+\(/.test(line) || /^\s+function \w+\(this/.test(line)) {
        const signature = lines.slice(i, i + 4).join(" ");
        if (!/\.\.\.args/.test(signature.slice(0, signature.indexOf("{") + 1 || undefined)))
          offenders.push(`${file}:${i + 1}: ${line.trim()}`);
      }
    });
  }
  expect(offenders, "take ...args and call native.apply(this, args)").toEqual([]);
});

// ---- C12: a request classified by what someone wrote, or by a call that only reads ---------------
test("C12: frames.ts classify() reads names and keys, never a body's free text", () => {
  const source = read("src/content/frames.ts");
  const classify = source.slice(source.indexOf("export function classify("));
  // Free-text searches of the body; TEAMS_TYPING is allowed only behind the Teams messages URL.
  expect(classify).not.toMatch(/body\.(toLowerCase\(\)\.)?includes\(|lowerBody/);
  expect(classify).toMatch(/TEAMS_MESSAGES\.test\(url\) && [^\n]*TEAMS_TYPING\.test\(body\)/);
  // URL checks for a marking call require its method.
  for (const m of classify.matchAll(/\/\\\/[^\n]*?\.test\(url\)/g))
    expect(classify.slice(Math.max(0, m.index - 40), m.index), m[0]).toMatch(/post &&|PUT/);
});
