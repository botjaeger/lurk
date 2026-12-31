// Facebook / Messenger / Instagram blocking in headless Chromium with the real extension: pnpm e2e
// The sites are faked with Playwright routes (pages, GraphQL endpoints and the chat WebSocket), so the
// real content scripts run on real origins while nothing reaches Meta.
// Frame shapes follow mautrix/meta (task labels "3" typing, "21" mark read) and Carrier's Lightspeed
// parser; they are not captured from a live session.
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const extDir = fileURLToPath(new URL("../../dist/chrome", import.meta.url));
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT || "playwright");
const userDir = mkdtempSync(path.join(tmpdir(), "lurk-social-e2e-"));
const DEBUG_PORT = 9300 + Math.floor(Math.random() * 500);
process.on("exit", () => rmSync(userDir, { recursive: true, force: true }));
const ctx = await chromium.launchPersistentContext(userDir, {
  executablePath: process.env.CHROME_BIN,
  headless: true,
  // The debugging port lets the test read the real toolbar popup, which Playwright does not expose.
  args: [
    `--remote-debugging-port=${DEBUG_PORT}`,
    `--disable-extensions-except=${extDir}`,
    `--load-extension=${extDir}`,
  ],
});
let [sw] = ctx.serviceWorkers();
if (!sw) sw = await ctx.waitForEvent("serviceworker");
const results = [];
const check = (name, ok, detail) => {
  results.push(ok);
  console.log(ok ? "PASS" : "FAIL", name, detail === undefined ? "" : JSON.stringify(detail));
};
const wait = (ms) =>
  new Promise((r) => {
    setTimeout(r, ms);
  });

// ---- Fake sites --------------------------------------------------------------------------------
const reached = []; // HTTP calls that got past the page
await ctx.route(/^https:\/\/(www\.)?(facebook|messenger|instagram)\.com\//, (route) => {
  const req = route.request();
  if (req.resourceType() === "document") {
    return route.fulfill({
      contentType: "text/html",
      body: "<!doctype html><title>t</title><p>fake",
    });
  }
  reached.push({
    url: req.url(),
    body: req.postData() || "",
    name: req.headers()["x-fb-friendly-name"] || "",
  });
  return route.fulfill({ contentType: "application/json", body: '{"data":{"real":true}}' });
});
const frames = []; // socket frames as they left the page
await ctx.routeWebSocket(/edge-chat|gateway|lightspeed/, (ws) =>
  ws.onMessage((m) => frames.push(m)),
);

// ---- Frame builders (run in Node, sent as bytes) ----------------------------------------------
const typingRequest = (isTyping, extra = "") =>
  JSON.stringify({
    app_id: "2220391788200892",
    payload: JSON.stringify({
      label: "3",
      payload:
        JSON.stringify({
          thread_key: 1234567,
          is_group_thread: 0,
          is_typing: isTyping,
          attribution: 0,
        }) + extra,
      version: "8965252033599985",
    }),
    request_id: 7,
    type: 4,
  }).replace("1234567", "9007199254740993"); // 64-bit id: would round if parsed
const markRead = (ts, extraTasks = []) =>
  JSON.stringify({
    app_id: "2220391788200892",
    payload: JSON.stringify({
      epoch_id: 7262871617430370,
      tasks: [
        {
          failure_count: null,
          label: "21",
          payload: JSON.stringify({
            thread_id: 100001234567890,
            last_read_watermark_ts: ts,
            sync_group: 1,
          }),
          queue_name: "100001234567890",
          task_id: 3,
        },
        ...extraTasks,
      ],
      version_id: "8965252033599985",
    }),
    request_id: 8,
    type: 3,
  });
const sendMessage = JSON.stringify({
  payload: JSON.stringify({
    tasks: [
      {
        label: "46",
        payload: JSON.stringify({
          text: '"is_typing":1 and "last_read_watermark_ts":1763290000123 in a message 😀',
          thread_id: 1,
        }),
      },
    ],
  }),
  type: 3,
});
// Lightspeed binary part: 0x0d, 2 bytes, 24-bit LE length (JSON + 2), 2 bytes, JSON.
const lightspeed = (json) => {
  const body = Buffer.from(json, "utf8");
  const len = body.length + 2;
  return Buffer.concat([
    Buffer.from([0x0d, 0, 0, len & 0xff, (len >> 8) & 0xff, len >> 16, 0, 0]),
    body,
  ]);
};
// MQTT PUBLISH (QoS 1) to /ls_req.
const mqtt = (json) => {
  const topic = Buffer.from("/ls_req");
  const payload = Buffer.from(json, "utf8");
  const rest = Buffer.concat([
    Buffer.from([0, topic.length]),
    topic,
    Buffer.from([0, 42]),
    payload,
  ]);
  const lenBytes = [];
  let n = rest.length;
  do {
    let b = n % 128;
    n = Math.floor(n / 128);
    if (n) b |= 128;
    lenBytes.push(b);
  } while (n);
  return Buffer.concat([Buffer.from([0x32, ...lenBytes]), rest]);
};

// ---- Page helpers --------------------------------------------------------------------------------
const pages = {};
async function site(origin) {
  if (pages[origin]) return pages[origin];
  const page = await ctx.newPage();
  page.on("pageerror", (e) => check(`no page error on ${origin}`, false, String(e)));
  await page.goto(`${origin}/`);
  await page.evaluate(
    (url) =>
      new Promise((resolve) => {
        window.__ws = new WebSocket(url);
        window.__ws.binaryType = "arraybuffer";
        window.__ws.onopen = resolve;
      }),
    origin.includes("instagram")
      ? "wss://edge-chat.instagram.com/chat"
      : "wss://edge-chat.facebook.com/chat",
  );
  pages[origin] = page;
  return page;
}
// Sends one frame from the page and returns it as it left (Buffer or string).
async function sendFrame(origin, frame) {
  const page = await site(origin);
  const before = frames.length;
  await page.evaluate(
    ([data, binary]) => window.__ws.send(binary ? new Uint8Array(data) : data),
    [typeof frame === "string" ? frame : [...frame], typeof frame !== "string"],
  );
  for (let i = 0; i < 50 && frames.length === before; i++) await wait(20);
  return frames[before];
}
const asText = (f) => (typeof f === "string" ? f : Buffer.from(f).toString("utf8"));

// HTTP: returns { reached: bool, status, text } for a request made by the page.
async function http(origin, { url, form, header, xhr = false }) {
  const page = await site(origin);
  const before = reached.length;
  const result = await page.evaluate(
    ([u, f, h, x]) => {
      const body = new FormData();
      for (const [k, v] of Object.entries(f || {})) body.append(k, v);
      const headers = h ? { "X-FB-Friendly-Name": h } : {};
      if (!x)
        return fetch(u, { method: "POST", body, headers }).then(async (r) => ({
          status: r.status,
          text: await r.text(),
        }));
      return new Promise((resolve) => {
        const req = new XMLHttpRequest();
        req.open("POST", u);
        for (const [k, v] of Object.entries(headers)) req.setRequestHeader(k, v);
        req.onload = () => resolve({ status: req.status, text: req.responseText });
        req.onerror = () => resolve({ status: -1, text: "" });
        req.send(body);
      });
    },
    [url, form, header, xhr],
  );
  await wait(150);
  return { ...result, reached: reached.length > before };
}
const setLocal = (values) => sw.evaluate((v) => chrome.storage.local.set(v), values);
const settle = () => wait(300);

const FB = "https://www.facebook.com";
const MSG = "https://www.messenger.com";
const IG = "https://www.instagram.com";

// ---- Typing --------------------------------------------------------------------------------------
{
  const text = await sendFrame(FB, typingRequest(1));
  check(
    "typing (text frame): is_typing 1 -> 0, same length",
    text === typingRequest(0),
    text.length,
  );
  check("typing: 64-bit thread id kept verbatim", text.includes("9007199254740993"));

  const bin = await sendFrame(FB, lightspeed(typingRequest(1)));
  check(
    "typing (Lightspeed binary): edited, header and length intact",
    Buffer.compare(Buffer.from(bin), lightspeed(typingRequest(0))) === 0,
  );

  const ig = await sendFrame(IG, mqtt(typingRequest(1)));
  check(
    "typing (Instagram MQTT): edited",
    Buffer.compare(Buffer.from(ig), mqtt(typingRequest(0))) === 0,
  );

  const stop = await sendFrame(FB, typingRequest(0));
  check("typing stopped frame passes unchanged", stop === typingRequest(0));

  const other = '{"is_typing_enabled":1,"is_typing_x":1}';
  check("similar keys untouched", (await sendFrame(FB, other)) === other);

  const msgPage = await site(MSG);
  check(
    "typing blocked on messenger.com too",
    asText(await sendFrame(MSG, typingRequest(1))) === typingRequest(0),
    !!msgPage,
  );

  const idle = await (
    await site(FB)
  ).evaluate(
    () =>
      new Promise((resolve) => {
        const { port1, port2 } = new MessageChannel();
        port2.onmessage = (e) => resolve(e.data);
        port1.postMessage([
          {
            type: "request",
            content: { name: "sendChatStateFromComposer", arg: { state: "typing", thread: "1" } },
          },
          { type: "request", content: { name: "sendMessage", arg: { text: "hi" } } },
        ]);
      }),
  );
  check(
    "typing (encrypted chat worker port): state forced idle, other requests untouched",
    idle[0].content.arg.state === "idle" &&
      idle[0].content.arg.thread === "1" &&
      idle[1].content.arg.text === "hi",
    idle,
  );
}

// ---- Seen ----------------------------------------------------------------------------------------
{
  const ts = 1763290000123;
  const out = asText(await sendFrame(FB, markRead(ts)));
  const task = JSON.parse(JSON.parse(JSON.parse(out).payload).tasks[0].payload);
  check(
    "seen (label 21): watermark moved to the oldest same-length time",
    task.last_read_watermark_ts === 1000000000000,
    task,
  );
  check(
    "seen: thread id and the rest of the task kept",
    task.thread_id === 100001234567890 && task.sync_group === 1,
  );
  check("seen: frame length unchanged", out.length === markRead(ts).length);

  const mq = Buffer.from(await sendFrame(FB, mqtt(markRead(ts))));
  check(
    "seen (MQTT binary): edited in place, header intact",
    Buffer.compare(mq, mqtt(markRead(1000000000000))) === 0,
  );

  const igSeen = asText(await sendFrame(IG, lightspeed(markRead(ts))));
  check(
    "seen on Instagram socket edited",
    igSeen.includes("1000000000000") && !igSeen.includes(String(ts)),
  );

  const msg = await sendFrame(FB, Buffer.from(sendMessage, "utf8"));
  check(
    "ordinary message frame passes byte-for-byte (emoji kept)",
    Buffer.compare(Buffer.from(msg), Buffer.from(sendMessage, "utf8")) === 0,
  );

  // One batch: a real read mark plus a message whose text quotes the same key.
  const text = 'I typed "last_read_watermark_ts":1763290000123 on purpose 😀';
  const mixed = markRead(1763290000123, [
    { label: "46", payload: JSON.stringify({ text, thread_id: 1 }) },
  ]);
  const mixedOut = Buffer.from(await sendFrame(FB, lightspeed(mixed)))
    .subarray(8)
    .toString("utf8");
  const tasks = JSON.parse(JSON.parse(mixedOut).payload).tasks;
  check(
    "mixed batch: read mark rewritten, message text left exactly as typed",
    JSON.parse(tasks[0].payload).last_read_watermark_ts === 1000000000000 &&
      JSON.parse(tasks[1].payload).text === text,
    tasks.map((t) => t.payload),
  );
  check(
    "mixed batch: byte length unchanged",
    Buffer.byteLength(mixedOut) === Buffer.byteLength(mixed),
  );
}

// ---- Story views and HTTP seen ------------------------------------------------------------------
const STORY_FB = {
  url: `${FB}/api/graphql/`,
  form: { fb_api_req_friendly_name: "storiesUpdateSeenStateMutation", doc_id: "1" },
};
const STORY_IG_XHR = {
  url: `${IG}/graphql/query`,
  header: "PolarisStoriesV3SeenMutation",
  form: { doc_id: "2" },
  xhr: true,
};
const STORY_IG_REST = { url: `${IG}/api/v1/stories/reel/seen`, form: { reelMediaId: "1" } };
const DM_SEEN_IG = {
  url: `${IG}/api/graphql`,
  form: { fb_api_req_friendly_name: "usePolarisMarkThreadSeenMutation" },
};
const FEED = {
  url: `${FB}/api/graphql/`,
  form: { fb_api_req_friendly_name: "CometNewsFeedPaginationQuery", variables: '{"seen":1}' },
};
const SEND = {
  url: `${IG}/api/graphql`,
  form: { fb_api_req_friendly_name: "IGDirectTextSendMutation" },
};
{
  let r = await http(FB, STORY_FB);
  check("story view (Facebook fetch): never sent, fake 200", !r.reached && r.status === 200, r);
  r = await http(IG, STORY_IG_XHR);
  check(
    "story view (Instagram XHR, header name): never sent, load fires with 200",
    !r.reached && r.status === 200,
    r,
  );
  r = await http(IG, STORY_IG_REST);
  check("story view (Instagram REST reel/seen): never sent", !r.reached && r.status === 200, r);
  r = await http(IG, DM_SEEN_IG);
  check("DM seen (Instagram GraphQL): never sent", !r.reached, r);
  r = await http(FB, FEED);
  check(
    "feed query reaches the server with its real answer",
    r.reached && r.text.includes("real"),
    r,
  );
  r = await http(IG, SEND);
  check("sending a DM reaches the server", r.reached, r);
}

// ---- Google Chat typing (declarativeNetRequest) -------------------------------------------------
// Captured live 2026-11-16: typing in a DM sends batchexecute rpcids=uQwtvc with
// f.req [[["uQwtvc","[1,[[\"dm/<id>\",\"<id>\",5]]]",null,"generic"]]]; blocking it hides "is typing".
const chatRpc = (rpcids, host = "chat.google.com", prefix = "") =>
  `https://${host}${prefix}/u/0/_/DynamiteWebUi/data/batchexecute?rpcids=${rpcids}&source-path=%2Fu%2F0%2Fapp%2Fhome&hl=en&rt=c`;
// true when Chrome refused the request (ERR_BLOCKED_BY_CLIENT).
async function chatBlocked(url) {
  const page = await site(FB);
  const failed = new Promise((resolve) => {
    const onFail = (req) =>
      req.url() === url && (ctx.off("requestfailed", onFail), resolve(req.failure()?.errorText));
    ctx.on("requestfailed", onFail);
    setTimeout(() => (ctx.off("requestfailed", onFail), resolve("none")), 3000);
  });
  await page.evaluate(
    (u) => fetch(u, { method: "POST", mode: "no-cors", body: "f.req=x" }).catch(() => {}),
    url,
  );
  return (await failed) === "net::ERR_BLOCKED_BY_CLIENT";
}
await ctx.route(/^https:\/\/(chat|mail)\.google\.com\//, (route) =>
  route.fulfill({ body: ")]}'\n" }),
);
{
  check("Chat typing (uQwtvc) blocked", await chatBlocked(chatRpc("uQwtvc")));
  check(
    "Chat typing blocked for another account (/u/2)",
    await chatBlocked(chatRpc("uQwtvc").replace("/u/0/", "/u/2/")),
  );
  check(
    "Chat typing blocked in Gmail's Chat path",
    await chatBlocked(chatRpc("uQwtvc", "mail.google.com", "/chat")),
  );
  check("other batchexecute call passes", !(await chatBlocked(chatRpc("qL7xZc"))));
  check(
    "batch that also carries other calls passes",
    !(await chatBlocked(chatRpc("uQwtvc,qL7xZc"))),
  );
  check("look-alike rpc id passes", !(await chatBlocked(chatRpc("uQwtvcX"))));
}

// ---- Switches ----------------------------------------------------------------------------------
{
  await setLocal({ signals: { seen: true, stories: true, typing: false } });
  await settle();
  check(
    "typing switched off: typing frame passes",
    (await sendFrame(FB, typingRequest(1))) === typingRequest(1),
  );
  check(
    "typing switched off: seen still blocked",
    asText(await sendFrame(FB, markRead(1763290000123))).includes("1000000000000"),
  );
  const portState = await (
    await site(FB)
  ).evaluate(
    () =>
      new Promise((resolve) => {
        const { port1, port2 } = new MessageChannel();
        port2.onmessage = (e) => resolve(e.data[0].content.arg.state);
        port1.postMessage([
          {
            type: "request",
            content: { name: "sendChatStateFromComposer", arg: { state: "typing" } },
          },
        ]);
      }),
  );
  check("typing switched off: worker port passes", portState === "typing", portState);
  check("typing switched off: Chat typing passes", !(await chatBlocked(chatRpc("uQwtvc"))));

  await setLocal({ signals: { seen: true, stories: false, typing: true } });
  await settle();
  check("stories switched off: story view sent", (await http(FB, STORY_FB)).reached);
  check(
    "stories switched off: typing blocked again",
    (await sendFrame(FB, typingRequest(1))) === typingRequest(0),
  );

  await setLocal({ signals: { seen: false, stories: true, typing: true } });
  await settle();
  check(
    "seen switched off: mark-read passes",
    asText(await sendFrame(FB, markRead(1763290000123))).includes("1763290000123"),
  );
  check("seen switched off: IG DM seen sent", (await http(IG, DM_SEEN_IG)).reached);
  const onlyTyping = await sw.evaluate(() => chrome.declarativeNetRequest.getEnabledRulesets());
  check(
    "seen switched off: only the Chat typing ruleset stays on",
    onlyTyping.join() === "block_typing",
    onlyTyping,
  );
  check("seen switched off: Chat typing still blocked", await chatBlocked(chatRpc("uQwtvc")));
  check("seen switched off: story still blocked", !(await http(FB, STORY_FB)).reached);

  await setLocal({ signals: { seen: true, stories: true, typing: true }, enabled: false });
  await settle();
  check("master off: typing passes", (await sendFrame(FB, typingRequest(1))) === typingRequest(1));
  check("master off: story view sent", (await http(IG, STORY_IG_XHR)).reached);
  check("master off: Chat typing passes", !(await chatBlocked(chatRpc("uQwtvc"))));

  await setLocal({ enabled: true });
  await settle();
  check("master on: typing blocked", (await sendFrame(FB, typingRequest(1))) === typingRequest(0));
  const both = (await sw.evaluate(() => chrome.declarativeNetRequest.getEnabledRulesets())).sort();
  check(
    "master on: both Google Chat rulesets enabled",
    both.join() === "block_receipts,block_typing",
    both,
  );

  await sw.evaluate(() => chrome.storage.local.set({ pauseUntil: Date.now() + 2000 }));
  await settle();
  check("pause: typing passes", (await sendFrame(FB, typingRequest(1))) === typingRequest(1));
  check("pause: story view sent", (await http(FB, STORY_FB)).reached);
  await wait(2200);
  check(
    "pause over: typing blocked again",
    (await sendFrame(FB, typingRequest(1))) === typingRequest(0),
  );
  check("pause over: story blocked again", !(await http(FB, STORY_FB)).reached);
}

// New tab opened while switched off starts with the stored state, not the blocking default.
{
  await setLocal({ enabled: false });
  await settle();
  const page = await ctx.newPage();
  await page.goto(`${IG}/`);
  await wait(300);
  const sent = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const ws = new WebSocket("wss://edge-chat.instagram.com/chat");
        ws.onopen = () => resolve(ws.send('{"is_typing":1}'));
      }),
  );
  await wait(200);
  check("fresh tab while off: typing passes", frames.at(-1) === '{"is_typing":1}', sent);
  await page.close();
  await setLocal({ enabled: true });
}

// A faked XHR answer: the right response type, and a reused request object reports its next, real
// answer (not the fake one).
{
  const page = await site(FB);
  const r = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const x = new XMLHttpRequest();
        x.open("POST", "/api/graphql/");
        x.responseType = "arraybuffer";
        x.onloadend = () => {
          const type = Object.prototype.toString.call(x.response);
          x.onloadend = () => resolve({ type, real: x.responseText });
          x.open("POST", "/api/graphql/");
          x.responseType = "";
          x.send("fb_api_req_friendly_name=CometNewsFeedPaginationQuery");
        };
        x.send("fb_api_req_friendly_name=storiesUpdateSeenStateMutation&doc_id=1");
      }),
  );
  check(
    "faked XHR with responseType arraybuffer answers an ArrayBuffer",
    r.type === "[object ArrayBuffer]",
    r,
  );
  check(
    "a reused XHR reports its real answer after a faked one",
    r.real === '{"data":{"real":true}}',
    r,
  );
}

// Stats: two different story views whose form bodies open with the same 200+ characters of
// session fields count twice.
{
  const page = await site(FB);
  await setLocal({ stats: { since: Date.now(), sites: {} } });
  await settle();
  await page.evaluate(async () => {
    const head = `av=1000&__user=1000&__a=1&__req=1a&__dyn=${"7xeUmwlE".repeat(40)}&fb_dtsg=x`;
    for (const story of ["111", "222"]) {
      const variables = encodeURIComponent(JSON.stringify({ input: { story_id: story } }));
      await fetch("/api/graphql/", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: `${head}&fb_api_req_friendly_name=storiesUpdateSeenStateMutation&variables=${variables}`,
      });
    }
  });
  await wait(600);
  const stats = (await sw.evaluate(() => chrome.storage.local.get("stats"))).stats;
  check("two different story views count as two", stats?.sites?.meta?.stories === 2, stats);
}

// Popup checkboxes write storage.
{
  const id = new URL(sw.url()).host;
  const popup = await ctx.newPage();
  await popup.goto(`chrome-extension://${id}/popup.html`);
  await wait(300);
  // Opened as a page, the popup names no site; show it as if opened on Instagram (all three apply).
  const onInstagram = () => popup.evaluate(() => renderSite("https://www.instagram.com/"));
  await onInstagram();
  const initial = await popup.$$eval("[data-signal]", (els) => els.map((e) => e.checked));
  check("popup: all three signals ticked", initial.every(Boolean) && initial.length === 3, initial);
  await popup.getByLabel("Story views").uncheck();
  await wait(200);
  const stored = await sw.evaluate(() => chrome.storage.local.get("signals"));
  check(
    "popup: unticking Story views stores it",
    stored.signals?.stories === false && stored.signals?.seen === true,
    stored,
  );
  await popup.reload();
  await wait(300);
  await onInstagram();
  check("popup: state survives reopening", !(await popup.getByLabel("Story views").isChecked()));
  await popup.getByLabel("Story views").focus();
  await popup.keyboard.press("Space");
  await wait(200);
  check(
    "popup: keyboard ticks it back",
    (await sw.evaluate(() => chrome.storage.local.get("signals"))).signals.stories === true,
  );

  // Status line and badge follow the Hide switches.
  const status = async () => (await popup.locator("#status").textContent()).trim();
  const badge = () => sw.evaluate(() => chrome.action.getBadgeText({}));
  check(
    "status with every switch on",
    (await status()) === "Hiding Seen, typing, stories" && (await badge()) === "",
    await status(),
  );
  await setLocal({ signals: { seen: true, stories: false, typing: true } });
  await wait(300);
  check(
    "status names what is hidden",
    (await status()) === "Hiding Seen and typing",
    await status(),
  );
  await setLocal({ signals: { seen: false, stories: false, typing: true } });
  await wait(300);
  check("status with one switch", (await status()) === "Hiding typing", await status());
  await setLocal({ signals: { seen: false, stories: false, typing: false } });
  await wait(300);
  const none = {
    status: await status(),
    hero: await popup.locator("#hero").getAttribute("data-state"),
    pass: await popup.locator("#pass").isVisible(),
    badge: await badge(),
  };
  check(
    "nothing switched on: status says so, header steps back, no pass button, OFF badge",
    none.status === "On. All switches are off." &&
      none.hero === "idle" &&
      !none.pass &&
      none.badge === "OFF",
    none,
  );
  await setLocal({ signals: { seen: true, stories: true, typing: true } });
  await wait(300);
  check("ticked again: badge clears", (await badge()) === "");

  // Each kind of page: the status, the notes, each row's switch, the pass button and the Open list.
  const heights = {};
  const view = async (url) => {
    await popup.evaluate((u) => renderSite(u), url);
    await wait(100);
    const shown = await popup.evaluate(() => ({
      status: document.getElementById("status").textContent.trim(),
      hero: document.getElementById("hero").dataset.state,
      seenNote: document.querySelector('[data-note="seen"]').textContent,
      footnote: document.getElementById("signals-note").textContent,
      pass: document.getElementById("pass").offsetWidth > 0,
      open: [...document.querySelectorAll("#open a")]
        .filter((a) => a.offsetWidth > 0)
        .map((a) => a.textContent),
      height: document.documentElement.getBoundingClientRect().height,
      boxes: Object.fromEntries(
        [...document.querySelectorAll("[data-signal]")].map((e) => [
          e.dataset.signal,
          {
            disabled: e.disabled,
            checked: e.checked,
            shown: e.offsetWidth > 0,
            why: e.closest("label").querySelector(".unsupported").textContent,
          },
        ]),
      ),
    }));
    heights[`${shown.status} ${url}`] = shown.height;
    return shown;
  };
  const usable = (b) => Object.values(b).every((x) => !x.disabled && x.shown && x.why === "");
  const APPLY = "These switches apply to every app.";
  let v = await view("https://www.instagram.com/direct/t/1/");
  check(
    "Instagram: all three hidden, every switch usable, pass button, no Open list",
    v.status === "Hiding Seen, typing, stories" &&
      v.hero === "hiding" &&
      v.footnote === APPLY &&
      v.pass &&
      !v.open.length &&
      usable(v.boxes),
    v,
  );
  v = await view("https://www.messenger.com/t/1");
  check(
    "Messenger: names the encrypted-chat gap under Seen",
    v.seenNote === "Not in end-to-end encrypted chats" && usable(v.boxes),
    v,
  );
  v = await view("https://chat.google.com/u/2/app");
  check(
    "Google Chat: Seen and typing hidden; Story views says why, no switch, setting kept",
    v.status === "Hiding Seen and typing" &&
      v.seenNote === "" &&
      v.boxes.stories.disabled &&
      !v.boxes.stories.shown &&
      v.boxes.stories.why === "Not in Google Chat" &&
      v.boxes.stories.checked &&
      !v.boxes.seen.disabled,
    v,
  );
  v = await view("https://mail.google.com/chat/u/0/");
  check("Chat in Gmail counts as Google Chat", v.boxes.stories.why === "Not in Google Chat", v);
  v = await view("https://web.whatsapp.com/");
  check(
    "WhatsApp: all three hidden, what Seen covers, phone note",
    v.status === "Hiding Seen, typing, stories" &&
      usable(v.boxes) &&
      v.seenNote === "Blue ticks and voice notes" &&
      /phone still shows/.test(v.footnote),
    v,
  );
  for (const host of ["teams.microsoft.com", "teams.live.com", "teams.cloud.microsoft"]) {
    v = await view(`https://${host}/v2/`);
    check(
      `Teams (${host}): Seen and typing hidden, Story views locked`,
      v.status === "Hiding Seen and typing" && v.boxes.stories.why === "Not in Teams",
      v,
    );
  }
  // Pages Lurk does nothing on: TikTok and Slack (their web chats have nothing to hide), any other
  // site, a look-alike domain, a browser page, and a page Chrome will not share.
  for (const url of [
    "https://www.tiktok.com/messages",
    "https://app.slack.com/client/T1/D1",
    "https://example.com/",
    "https://notfacebook.com/",
    "chrome://newtab/",
    undefined,
  ]) {
    v = await view(url);
    check(
      `${url ?? "unknown page"}: links the five apps, switches usable, no pass button`,
      v.status === "On. Open a chat app to use it." &&
        v.hero === "idle" &&
        v.open.join() === "Google Chat,Instagram,Messenger,Teams,WhatsApp" &&
        !v.pass &&
        usable(v.boxes),
      v,
    );
  }
  const links = await popup.$$eval("#open a", (as) => as.map((a) => [a.href, a.target]));
  check(
    "Open list: every link is a supported app, in a new tab",
    links.length === 5 &&
      links.every(([href, target]) => href.startsWith("https://") && target === "_blank"),
    links,
  );

  await view("https://chat.google.com/u/0/");
  await popup.getByLabel("Typing").uncheck();
  await wait(200);
  const kept = (await sw.evaluate(() => chrome.storage.local.get("signals"))).signals;
  check(
    "changing a switch on Google Chat keeps the locked Story views setting",
    kept.stories === true && kept.typing === false,
    kept,
  );
  check("Google Chat with typing off: status names only Seen", (await status()) === "Hiding Seen");
  await popup.getByLabel("Seen on messages").uncheck();
  await wait(200);
  check(
    "Google Chat with only Story views on: nothing to hide there",
    (await status()) === "On. Nothing to hide in Google Chat.",
    await status(),
  );
  await popup.getByLabel("Seen on messages").check();
  await wait(200);
  await popup.getByLabel("Typing").check();
  await wait(200);

  await setLocal({ enabled: false });
  await wait(300);
  v = await view("https://www.instagram.com/");
  check(
    "switched off: status, header steps back, switches kept, no pass button",
    v.status === "Off. People see you read." &&
      v.hero === "off" &&
      v.footnote === "These apply again when you turn on Lurk mode." &&
      !v.pass &&
      usable(v.boxes),
    v,
  );
  await view(undefined);
  await setLocal({ enabled: true });
  await wait(300);

  // Chrome gives a popup at most 800x600: every state above, and the largest Stats, must fit.
  const big = { seen: 123456, typing: 123456, stories: 123456 };
  await setLocal({
    stats: {
      since: 1,
      sites: { gchat: big, meta: big, instagram: big, whatsapp: big, teams: big },
    },
  });
  await wait(300);
  await popup.locator("#open-stats").click();
  heights.stats = await popup.evaluate(
    () => document.documentElement.getBoundingClientRect().height,
  );
  const wide = await popup.evaluate(() => document.documentElement.scrollWidth);
  check(
    "popup: every state fits 600 px of height, and 380 px of width",
    Object.values(heights).every((h) => h > 200 && h <= 600) &&
      wide <= Math.max(380, await popup.evaluate(() => innerWidth)) &&
      (await popup.evaluate(() => document.body.scrollWidth)) === 380,
    heights,
  );
}

// The real toolbar popup, opened on an Instagram tab without a click: Chrome shares no URL then, so
// the site comes from Lurk's page script.
{
  const tab = await site(IG);
  await tab.bringToFront();
  await sw.evaluate(() => chrome.action.openPopup());
  let popupText = null;
  for (let i = 0; i < 20 && !popupText; i++) {
    await wait(150);
    const targets = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json();
    const target = targets.find((t) => t.url.endsWith("/popup.html"));
    if (!target) continue;
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((r) => {
      ws.onopen = r;
    });
    const reply = await new Promise((resolve) => {
      ws.onmessage = (m) => resolve(JSON.parse(m.data));
      ws.send(
        JSON.stringify({
          id: 1,
          method: "Runtime.evaluate",
          params: {
            expression:
              "new Promise((r) => setTimeout(r, 400)).then(() => document.getElementById('open').hidden + ' | ' + document.getElementById('status').textContent.trim())",
            awaitPromise: true,
            returnByValue: true,
          },
        }),
      );
    });
    ws.close();
    popupText = reply.result?.result?.value ?? null;
  }
  check(
    "real popup on an Instagram tab shows Instagram",
    popupText === "true | Hiding Seen, typing, stories",
    popupText,
  );

  // Every painted frame from the moment it opens shows that state, never "Open a chat app" or
  // unticked switches first (C11). Reloaded with a recorder of each visible frame.
  const targets = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json();
  const target = targets.find((t) => t.url.endsWith("/popup.html"));
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => {
    ws.onopen = r;
  });
  let id = 0;
  const cdp = (method, params = {}) =>
    new Promise((resolve) => {
      const mine = ++id;
      ws.addEventListener("message", function on(m) {
        const msg = JSON.parse(m.data);
        if (msg.id !== mine) return;
        ws.removeEventListener("message", on);
        resolve(msg.result);
      });
      ws.send(JSON.stringify({ id: mine, method, params }));
    });
  await cdp("Page.enable");
  await cdp("Page.addScriptToEvaluateOnNewDocument", {
    source: `window.__frames = [];
      const frame = () => {
        const b = document.body;
        if (b && getComputedStyle(b).visibility !== "hidden") {
          const v = document.getElementById("open").hidden + " | " +
            document.getElementById("status").textContent.trim() + " | " + document.getElementById("enabled").checked;
          if (window.__frames.at(-1) !== v) window.__frames.push(v);
        }
        if (window.__frames.length < 20) requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);`,
  });
  await cdp("Page.reload");
  await wait(1000);
  const painted = (
    await cdp("Runtime.evaluate", { expression: "window.__frames", returnByValue: true })
  ).result.value;
  ws.close();
  check(
    "real popup: the first painted frame is already the Instagram state",
    painted.length === 1 && painted[0] === "true | Hiding Seen, typing, stories | true",
    painted,
  );
}

await ctx.close();
const passed = results.filter(Boolean).length;
console.log(
  passed === results.length
    ? `ALL PASS ${passed}/${results.length}`
    : `FAILED ${results.length - passed}/${results.length}`,
);
process.exitCode = passed === results.length ? 0 : 1;
