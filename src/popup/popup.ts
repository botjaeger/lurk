// The toolbar popup: main switch, one switch per signal, pass-through, and the Stats view.
import {
  KINDS,
  KIND_WORDS,
  PAUSE_MS,
  listWords,
  readLocal,
  type Kind,
  type PopupMessage,
  type Signals,
  type Stats,
} from "../shared";
import { SITES, siteFor, type Site } from "../sites";

// Pauses and resets are written by the background worker, on its queue (see PopupMessage).
const ask = (message: PopupMessage) =>
  chrome.runtime.sendMessage(message).catch((error: unknown) => {
    console.error("Lurk: the background worker did not answer", error);
  });

const byId = <T extends Element = HTMLElement>(id: string) =>
  document.getElementById(id) as unknown as T;
const enabledEl = byId<HTMLInputElement>("enabled");
// The status is a live region: its words, plus a countdown kept aria-hidden so a pause is announced
// once, not every second.
const statusTextEl = byId("status-text");
const statusCountEl = byId("status-count");
const passEl = byId<HTMLButtonElement>("pass");
passEl.textContent = `Let receipts through for ${PAUSE_MS / 1000} seconds`;
const runningEl = byId("pass-running");
const signalEls = [...document.querySelectorAll<HTMLInputElement>("[data-signal]")];
const signalOf = (box: HTMLInputElement) => box.dataset.signal as Kind;

const ICONS = {
  check: "M20 6 9 17l-5-5",
  clock: "M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18z M12 7v5l3 2",
  off: "M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18z M5.6 5.6l12.8 12.8",
  info: "M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18z M12 11v5 M12 8h.01",
  external: "M7 17 17 7 M9 7h8v8",
};

byId("version").textContent = `Lurk ${chrome.runtime.getManifest().version}`;

// The "Open" lists: every app's web address, in a new tab.
function openList() {
  const svg = (name: string, attributes: Record<string, string>) => {
    const el = document.createElementNS("http://www.w3.org/2000/svg", name);
    for (const [key, value] of Object.entries(attributes)) el.setAttribute(key, value);
    return el;
  };
  return SITES.map((site) => site.open)
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(({ name, url }) => {
      const link = document.createElement("a");
      link.href = url;
      link.target = "_blank";
      link.rel = "noreferrer";
      const icon = svg("svg", {
        width: "16",
        height: "16",
        viewBox: "0 0 24 24",
        "aria-hidden": "true",
      });
      icon.append(svg("path", { d: ICONS.external }));
      link.append(name, icon);
      const item = document.createElement("li");
      item.append(link);
      return item;
    });
}
for (const list of document.querySelectorAll("[data-open-list]")) list.append(...openList());

// ---- The open site ----------------------------------------------------------------------------
// The supported app in the open tab; null on any other page, or when the browser would not share
// the address.
let site: Site | null = null;
// Nothing is drawn until the open site is known (popup.html starts with html[data-loading], which
// hides the page): drawn before, the first frame says "Open a chat app", with the switches still in
// their unticked HTML state, then changes.
let siteKnown = false;

// `url` is the tab's address, or undefined when it could not be found out. Chrome shares the address
// of every site Lurk supports (on the icon click, or through Lurk's page script), so an unknown
// address is a page Lurk does nothing on, like a chrome:// page.
function renderSite(url: string | undefined) {
  let host = "";
  try {
    const parsed = new URL(url ?? "");
    if (parsed.protocol === "https:" || parsed.protocol === "http:") host = parsed.hostname;
  } catch {
    // No URL, or a browser page.
  }
  site = host ? siteFor(host) : null;
  siteKnown = true;
  return refresh();
}
// The e2e tests call renderSite to show the popup as it looks on a given site.
Object.assign(globalThis, { renderSite });

// ---- Settings ---------------------------------------------------------------------------------
// Each switch writes the whole signals object from the switches' current state.
for (const box of signalEls) {
  box.addEventListener("change", () => {
    const signals = Object.fromEntries(signalEls.map((el) => [signalOf(el), el.checked]));
    void chrome.storage.local.set({ signals });
  });
}

interface Status {
  text: string;
  icon: keyof typeof ICONS;
  state: "hiding" | "paused" | "off" | "idle";
}

// What is happening here and now.
function statusFor(enabled: boolean, paused: boolean, signals: Partial<Signals>): Status {
  if (!enabled) return { text: "Off. People see you read.", icon: "off", state: "off" };
  if (paused) return { text: "Letting receipts through", icon: "clock", state: "paused" };
  const on = KINDS.filter((key) => signals[key] !== false);
  if (!on.length) return { text: "On. All switches are off.", icon: "info", state: "idle" };
  if (!site) return { text: "On. Open a chat app to use it.", icon: "info", state: "idle" };
  const { covers, name } = site;
  const hiding = on.filter((key) => covers[key] === true);
  if (!hiding.length)
    return { text: `On. Nothing to hide in ${name}.`, icon: "info", state: "idle" };
  // All three in full would not fit on the line.
  const words =
    hiding.length === KINDS.length
      ? "Seen, typing, stories"
      : listWords(hiding.map((key) => KIND_WORDS[key]));
  return { text: `Hiding ${words}`, icon: "check", state: "hiding" };
}

function renderSignals(state: Status["state"], signals: Partial<Signals>) {
  for (const box of signalEls) {
    const key = signalOf(box);
    // A signal the open app does not have keeps its setting for the other apps.
    const supported = !site || site.covers[key] === true;
    box.checked = signals[key] !== false;
    box.disabled = !supported;
    const hint = box.closest("label")?.querySelector(".unsupported");
    if (hint) hint.textContent = supported ? "" : `Not in ${site?.name}`;
  }
  const seenNote = document.querySelector('[data-note="seen"]');
  if (seenNote) seenNote.textContent = site?.seenNote ?? "";
  byId("signals").dataset.idle = String(state === "off" || state === "paused");
  byId("signals-note").textContent =
    state === "off"
      ? "These apply again when you turn on Lurk mode."
      : site
        ? ["These switches apply to every app.", site.footnote].filter(Boolean).join(" ")
        : "";
}

// The button shows only where it does something: Lurk is hiding a signal of the open app. During a
// pause a sentence takes its place, and keyboard focus moves with it.
function renderPass(state: Status["state"], secondsLeft: number) {
  const hadFocus = document.activeElement === passEl || document.activeElement === runningEl;
  const paused = state === "paused" && site !== null;
  byId("pass-section").hidden = state !== "hiding";
  runningEl.hidden = !paused;
  byId("pass-running-text").textContent =
    `Reopen the chat now. Hiding starts again in ${secondsLeft} s.`;
  if (!hadFocus) return;
  const next = paused ? runningEl : state === "hiding" ? passEl : enabledEl;
  if (document.activeElement !== next) next.focus();
}

// Returns the pause end so the caller knows whether to keep ticking.
async function render() {
  const {
    enabled = true,
    signals = {},
    stats,
    pauseUntil = 0,
  } = await readLocal(["enabled", "signals", "stats", "pauseUntil"]);
  const secondsLeft = Math.ceil((pauseUntil - Date.now()) / 1000);
  const paused = enabled && secondsLeft > 0;
  const { text, icon, state } = statusFor(enabled, paused, signals);

  enabledEl.checked = enabled;
  byId("hero").dataset.state = state;
  // Written only when it changes: rewriting the same words would have the live region repeat them
  // on every stats update and every countdown tick.
  if (statusTextEl.textContent !== text) statusTextEl.textContent = text;
  statusCountEl.textContent = paused ? `: ${secondsLeft} s` : "";
  byId<SVGElement>("status-icon").firstElementChild?.setAttribute("d", ICONS[icon]);

  byId("open").hidden = site !== null;
  renderSignals(state, signals);
  renderPass(state, secondsLeft);
  renderStats(stats);
  return paused ? pauseUntil : 0;
}

// ---- Stats (local.stats = { since, sites: { <site id>: { seen, typing, stories } } }) ------------
type Counts = Partial<Record<Kind, number>>;
const homeEl = byId("home");
const statsEl = byId("stats");
const resetEl = byId<HTMLButtonElement>("reset-stats");
const resetDialog = byId<HTMLDialogElement>("reset-dialog");
const sumOf = (counts: Counts | undefined) =>
  KINDS.reduce((sum, key) => sum + (counts?.[key] || 0), 0);

function statsRow(name: string, values: (number | null)[], total = false) {
  const row = document.createElement("tr");
  if (total) row.className = "total";
  const head = document.createElement("th");
  head.scope = "row";
  head.textContent = name;
  row.append(head);
  for (const value of values) row.insertCell().textContent = value?.toLocaleString() ?? "–";
  return row;
}

function renderStats(stats: Stats | undefined) {
  const counted = SITES.flatMap((app) => {
    const counts = stats?.sites?.[app.id];
    return counts && sumOf(counts) ? [{ app, counts }] : [];
  });
  const totals = KINDS.map((key) =>
    counted.reduce((sum, { counts }) => sum + (counts[key] || 0), 0),
  );
  const all = totals.reduce((sum, n) => sum + n, 0);
  byId("stats-sum").textContent = all ? `${all.toLocaleString()} hidden` : "None yet";
  byId("stats-full").hidden = !all;
  resetEl.hidden = !all;
  byId("stats-empty").hidden = all > 0;
  byId("stats-open").hidden = all > 0;

  const since = new Date(stats?.since || Date.now());
  const day = since.toLocaleDateString(undefined, {
    month: "long",
    day: "numeric",
    ...(since.getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" }),
  });
  byId("stats-since").textContent = `Hidden since ${day}`;
  byId("reset-text").textContent = `All counts since ${day} are removed. This can’t be undone.`;
  byId("stats-rows").replaceChildren(
    ...counted.map(({ app, counts }) =>
      // A dash where the app has no such signal.
      statsRow(
        app.name,
        KINDS.map((key) => (app.covers[key] === null ? null : counts[key] || 0)),
      ),
    ),
    statsRow("All apps", totals, true),
  );
}

function show(view: "home" | "stats") {
  homeEl.hidden = view !== "home";
  statsEl.hidden = view !== "stats";
  scrollTo(0, 0);
  byId(view === "stats" ? "back" : "open-stats").focus();
}
byId("open-stats").addEventListener("click", () => show("stats"));
byId("back").addEventListener("click", () => show("home"));

// The dialog opens with focus on Cancel, so a stray Enter cannot wipe the counts.
resetEl.addEventListener("click", () => {
  resetDialog.showModal();
  byId("reset-cancel").focus();
});
byId("reset-cancel").addEventListener("click", () => resetDialog.close());
byId("reset-confirm").addEventListener("click", async () => {
  resetDialog.close();
  // The Reset button hides once there is nothing to reset: keep keyboard focus in the view.
  byId("back").focus();
  await ask({ type: "lurk:reset-stats" });
});
// Handled here, not left to the browser: an unhandled Escape closes the whole popup.
resetDialog.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  event.preventDefault();
  resetDialog.close();
});

// ---- Main switch and pass-through -------------------------------------------------------------
// The background worker clears a running pause when blocking is switched off.
enabledEl.addEventListener("change", () => {
  void chrome.storage.local.set({ enabled: enabledEl.checked });
});

passEl.addEventListener("click", () => {
  void ask({ type: "lurk:pause" });
});

// Re-render only when stored state changes, plus once a second while a pause counts down.
// (Polling storage on a timer could read the old value mid-click and flip the switch back.)
let ticker = 0;
// A failed render is logged and the next change or tick draws again; it never stops the countdown
// with an unhandled rejection.
const redraw = () => {
  refresh().catch((error: unknown) => {
    console.error("Lurk: the popup could not draw", error);
    clearTimeout(ticker);
    ticker = setTimeout(redraw, 1000);
  });
};
async function refresh() {
  if (!siteKnown) return;
  let pauseUntil: number;
  try {
    pauseUntil = await render();
  } finally {
    // Shown even if a render failed, so the popup is never left blank.
    delete document.documentElement.dataset.loading;
  }
  clearTimeout(ticker);
  if (pauseUntil) ticker = setTimeout(redraw, 1000);
}

// activeTab shares the URL of the tab the popup was clicked open on; nothing else is read. When
// the popup opens some other way, Lurk's own page script answers with the site's host name.
async function detectSite() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return renderSite(undefined);
  if (tab.url) return renderSite(tab.url);
  try {
    if (tab.id !== undefined) {
      const host: unknown = await chrome.tabs.sendMessage(tab.id, "lurk:host", { frameId: 0 });
      if (typeof host === "string" && host) return renderSite(`https://${host}/`);
    }
  } catch {
    // No Lurk script in that tab.
  }
  return renderSite(undefined);
}

chrome.storage.onChanged.addListener(redraw);
// detectSite draws the popup once it knows the site (renderSite), on every path.
detectSite().catch(() => renderSite(undefined));
