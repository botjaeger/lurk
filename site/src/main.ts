import "@fontsource-variable/bricolage-grotesque";
import "./style.css";
import { STORES, VERSION, type Browser } from "./release";

function detectBrowser(): Browser {
  const ua = navigator.userAgent.toLowerCase();
  if (ua.includes("firefox")) return "firefox";
  // Safari's user agent has "safari" but not "chrome"/"chromium"/"edg"; Chrome's has both.
  if (ua.includes("safari") && !/chrome|chromium|crios|edg/.test(ua)) return "safari";
  return "chrome";
}

// The HTML already links both live stores, with Chrome's button prominent. The visitor's own browser
// takes that place when its listing is live.
const browser = detectBrowser();
if (STORES[browser].state === "live") {
  const ctas = [...document.querySelectorAll<HTMLElement>("[data-cta]")];
  for (const link of ctas) {
    const mine = link.dataset.cta === browser;
    link.classList.toggle("btn-prime", mine);
    if (mine) link.parentElement?.prepend(link);
  }
  for (const row of document.querySelectorAll<HTMLElement>("[data-store]"))
    row
      .querySelector("[data-store-link]")
      ?.classList.toggle("btn-prime", row.dataset.store === browser);
}
const mine = document.querySelector<HTMLElement>(`[data-store="${browser}"] [data-this-browser]`);
if (mine) mine.hidden = false;

// "Send link to a computer" (phones and tablets): the system's share sheet, else a copied link, else
// the email the link itself opens.
for (const link of document.querySelectorAll<HTMLAnchorElement>("[data-share]")) {
  link.addEventListener("click", (event) => {
    const url = new URL("./", location.href).href;
    if ("share" in navigator) {
      event.preventDefault();
      navigator.share({ title: "Lurk", url }).catch(() => {
        // The visitor closed the share sheet.
      });
    } else if ("clipboard" in navigator) {
      event.preventDefault();
      (navigator as Navigator).clipboard.writeText(url).then(
        () => {
          const label = link.querySelector("[data-share-label]");
          if (label) label.textContent = "Link copied";
        },
        () => {
          location.href = link.href;
        },
      );
    }
  });
}

// The phone menu closes after a link in it is followed, on Escape, and on a tap outside it.
const menu = document.querySelector<HTMLDetailsElement>("[data-menu]");
if (menu) {
  menu.addEventListener("click", (event) => {
    if (event.target instanceof Element && event.target.closest("a")) menu.open = false;
  });
  document.addEventListener("click", (event) => {
    if (event.target instanceof Node && !menu.contains(event.target)) menu.open = false;
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !menu.open) return;
    menu.open = false;
    menu.querySelector("summary")?.focus();
  });
}

for (const el of document.querySelectorAll("[data-version]")) el.textContent = `v${VERSION}`;
