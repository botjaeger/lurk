// The apps Lurk works on: one list for the popup (switches, "Open", Stats) and the background worker
// (which app a blocked signal came from). Keep in step with rules.json, rules-typing.json, the
// manifest's content_scripts and the README table.
import type { Kind } from "./shared";

export interface Site {
  id: string;
  hosts: RegExp;
  name: string;
  /** true = Lurk hides it there, false = not yet, null = the app has no such thing. */
  covers: Record<Kind, boolean | null>;
  /** The app's web address, for the popup's "Open" list. */
  open: { name: string; url: string };
  /** What Lurk does or does not cover there, under the popup's "Seen on messages" switch. */
  seenNote?: string;
  /** A sentence added under the popup's switches. */
  footnote?: string;
}

// In alphabetical order: Stats lists them this way.
export const SITES: readonly Site[] = [
  {
    id: "meta",
    hosts: /(^|\.)(facebook|messenger)\.com$/,
    name: "Facebook and Messenger",
    covers: { seen: true, typing: true, stories: true },
    open: { name: "Messenger", url: "https://www.messenger.com/" },
    seenNote: "Not in end-to-end encrypted chats",
  },
  {
    id: "gchat",
    hosts: /^(chat|mail)\.google\.com$/,
    name: "Google Chat",
    covers: { seen: true, typing: true, stories: null },
    open: { name: "Google Chat", url: "https://chat.google.com/" },
  },
  {
    id: "instagram",
    hosts: /(^|\.)instagram\.com$/,
    name: "Instagram",
    covers: { seen: true, typing: true, stories: true },
    open: { name: "Instagram", url: "https://www.instagram.com/direct/inbox/" },
  },
  {
    id: "teams",
    hosts: /^(teams\.microsoft\.com|teams\.live\.com|teams\.cloud\.microsoft)$/,
    name: "Teams",
    covers: { seen: true, typing: true, stories: null },
    open: { name: "Teams", url: "https://teams.microsoft.com/" },
  },
  {
    id: "whatsapp",
    hosts: /^web\.whatsapp\.com$/,
    name: "WhatsApp",
    covers: { seen: true, typing: true, stories: true },
    open: { name: "WhatsApp", url: "https://web.whatsapp.com/" },
    seenNote: "Blue ticks and voice notes",
    footnote: "Your phone still shows these chats as read.",
  },
];

export const siteFor = (host: string): Site | null =>
  SITES.find((site) => site.hosts.test(host)) ?? null;
