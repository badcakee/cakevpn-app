import { listen } from "@tauri-apps/api/event";
import { Account, Announcement, asApiError, backend, ConnectOptions, DayUsage, Location, Overview, PhoneApp } from "./backend";
import { LANGUAGES, locale, pickLanguage, setLanguage, t, watch } from "./i18n";
import { attachMap, drawMap, mapHtml, markCountries, setPlaces, showPlace } from "./map";
import { placeOf } from "./places";
import { companionsOf, withCompanions } from "./skip";

// ---------- state ----------

type Screen = "loading" | "code" | "home" | "setup" | "settings" | "forced";
type Theme = "system" | "light" | "dark";
type SettingsTab = "general" | "connection" | "notifications" | "protection" | "skip" | "account" | "messages" | "invites" | "help" | "about";
/** What is wrong with the connected location: nothing, it stopped responding, or it got slow from high load. */
type Trouble = "" | "down" | "slow";

const saved = {
  get: (key: string) => {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set: (key: string, value: string) => {
    try {
      localStorage.setItem(key, value);
    } catch {
      /* the setting just won't be remembered */
    }
  },
};

/**
 * One location's ping as measured: milliseconds, or null when it didn't
 * answer; when (ms since 1970); and on which network (its router, "" when
 * unknown), since another network has other pings.
 */
type PingReading = { ms: number | null; at: number; network: string };

/** A ping older than this is shown faded and doesn't choose "Best location". */
const PING_FRESH_FOR = 2 * 60_000;

/**
 * The pings measured last time, so the list isn't empty when the app opens;
 * they show as old until measured again. Bare numbers from before 1.9.4 are
 * dropped: they may have been measured inside the tunnel.
 */
function savedPings(): Record<string, PingReading> {
  const pings: Record<string, PingReading> = {};
  try {
    const all = JSON.parse(saved.get("pings") || "{}");
    for (const [id, r] of Object.entries(all && typeof all === "object" ? all : {})) {
      const reading = r as PingReading;
      if (
        reading &&
        typeof reading === "object" &&
        typeof reading.at === "number" &&
        typeof reading.network === "string" &&
        (reading.ms === null || typeof reading.ms === "number")
      ) {
        pings[id] = { ms: reading.ms, at: reading.at, network: reading.network };
      }
    }
  } catch {
    /* nothing saved that can be used */
  }
  return pings;
}

function savedList(key: string): string[] {
  try {
    const list = JSON.parse(saved.get(key) || "[]");
    return Array.isArray(list) ? list.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

const isMac = navigator.userAgent.includes("Mac");
/** Control+Option+V on a Mac; with Shift on Windows, where Ctrl+Alt is also AltGr for typing. */
const DEFAULT_SHORTCUT = isMac ? "Control+Alt+V" : "Control+Alt+Shift+V";

const state = {
  screen: "loading" as Screen,
  account: null as Account | null,
  overview: null as Overview | null,
  pings: savedPings(),
  /** The location "Best location" stands for now; it only changes for one that is clearly closer. */
  bestId: saved.get("bestLocation") || "",
  /** How far the update download is, 0 to 1; null while the size isn't known. */
  updateProgress: null as number | null,
  /** "best" or a location id; remembered between runs. */
  choice: saved.get("location") || "best",
  autoConnect: saved.get("autoConnect") === "1",
  theme: (saved.get("theme") as Theme) || "system",
  autostart: false,
  appVersion: "",
  busy: false,
  /**
   * A click on the big button, shown at once: asking the server for fresh
   * details and starting the tunnel take a few seconds before the service
   * says "connecting", and a button that doesn't change looks broken.
   */
  pending: "" as "" | "connect" | "disconnect",
  /** The button was pressed again while connecting: turn the VPN off once the connect is through. */
  cancelConnect: false,
  codeError: "",
  codeNotice: "",
  lockedUntil: 0,
  actionError: "",
  settingsError: "",
  /** "Reconnect now" (Protection, Skip the VPN) didn't work: why. */
  reconnectError: "",
  inviteError: "",
  /** An invite is being made or deleted (its own flag, so the VPN's buttons keep working meanwhile). */
  inviteBusy: false,
  /** The invite code made last, highlighted in the list. */
  newInvite: "",
  /** A newer version found on GitHub, if any. */
  update: null as { version: string } | null,
  updating: false,
  updateMessage: "",
  lastBytes: null as { at: number; up: number; down: number } | null,
  speed: { up: 0, down: 0 },
  /** Help: the problem being written, the details sent with it, and how sending went. */
  report: { text: "", details: "", showDetails: false, sending: false, sent: false, error: "" },
  /** Android: the phone's apps (once read) and the app chooser. */
  phoneApps: null as PhoneApp[] | null,
  choosingApps: false,
  /** The CakeVPN version the panel requires (the forced-update screen). */
  forcedVersion: "",
  /** The forced update was started by itself once; again only with the button. */
  forcedTried: false,
  /** What Windows says is wrong with the background service (fix screen). */
  helperProblem: null as { kind: string; detail: string } | null,
  /** Why CakeVPN moved to another location, shown under the button until moveNoticeUntil. */
  moveNotice: "",
  moveNoticeUntil: 0,
  /** The server can't be reached (some networks block it); the saved account is in use. */
  offline: false,
  /** Account checks in a row the server didn't answer; one miss on a bad link isn't "offline" yet. */
  offlineMisses: 0,
  /** Protection settings; they take effect at the next connect. */
  options: {
    blockAds: saved.get("blockAds") === "1",
    killSwitch: saved.get("killSwitch") === "1",
    bypassDomains: savedList("bypassDomains"),
    bypassApps: savedList("bypassApps"),
  } as ConnectOptions,
  /** The options the current connection was made with, to offer a reconnect after changes. */
  appliedOptions: "",
  skipError: "",
  /** The id of the panel message this person closed. */
  closedAnnouncement: Number(saved.get("closedAnnouncement") || 0),
  /** Announcements closed here. */
  closedAnnouncements: new Set<number>(savedList("closedAnnouncements").map(Number)),
  /** Announcements a notification was already shown for. */
  notifiedAnnouncements: new Set<number>(savedList("notifiedAnnouncements").map(Number)),
  shownAnnouncements: "",
  /** Messages for this person that they closed here (the server is told too, again until it knows). */
  closedMessages: new Set<number>(savedList("closedMessages").map(Number)),
  /** Messages a notification was already shown for. */
  notifiedMessages: new Set<number>(savedList("notifiedMessages").map(Number)),
  /** Which messages are on screen, to redraw them only when they change. */
  shownMessages: "",
  speedTest: { phase: "" as "" | "down" | "up", down: null as number | null, up: null as number | null, error: "" },
  /** "auto" follows the computer's language. */
  lang: saved.get("lang") || "auto",
  settingsTab: (saved.get("settingsTab") as SettingsTab) || "general",
  /** Connect by itself on Wi-Fi networks that aren't trusted. */
  autoWifi: saved.get("autoWifi") === "1",
  trustedWifi: savedList("trustedWifi"),
  /** The network this computer is on, read for the setting above. */
  network: null as { onWifi: boolean; name: string | null } | null,
  /** A network where the person turned the VPN off: not turned on again by itself there. */
  declinedNetwork: "",
  /** Connect again by itself when the connection drops. */
  autoReconnect: saved.get("autoReconnect") !== "0",
  /** Closing the window keeps CakeVPN in the tray, or quits it. */
  closeToTray: saved.get("closeToTray") !== "0",
  /** The keyboard shortcut that turns the VPN on and off; "" for none. */
  shortcut: saved.get("shortcut") ?? DEFAULT_SHORTCUT,
  recordingShortcut: false,
  shortcutError: "",
  notifyConnection: saved.get("notifyConnection") !== "0",
  notifyUpdates: saved.get("notifyUpdates") !== "0",
  notifyMessages: saved.get("notifyMessages") !== "0",
  /** Until when a change of the tunnel was asked for by the person or by CakeVPN itself, so it isn't taken for a drop. */
  expectedUntil: 0,
  /** The connection dropped by itself, and CakeVPN is bringing it back. */
  dropped: false,
  /** When the background service last said it started (see Status.helperStarted). */
  helperStarted: 0,
  lastConnectedId: "",
  /** When CakeVPN reconnected by itself lately, to stop after a few tries. */
  reconnects: [] as number[],
  /** The update version a notification was shown for. */
  notifiedUpdate: "",
  /** The last 30 days for the usage graph; null until Settings asked for it. */
  history: null as DayUsage[] | null,
  historyError: "",
  historyList: false,
  /** When things were last checked (ms), for the one ticker that paces everything. */
  last: { overview: 0, pings: 0, update: 0, network: 0, problem: 0 },
  /** When the account was last asked for, to ask less often while offline. */
  lastRefresh: 0,
  /** What is wrong with the connected location right now, and since when (ms). */
  trouble: { kind: "" as Trouble, since: 0 },
  /** The fastest checks of this connection so far, to see a sudden slowdown against. */
  baseline: { key: "", tunnel: 0, direct: 0 },
  /** The invite code whose Delete button was pressed once and now asks to confirm. */
  confirmDelete: "",
  /** When CakeVPN last moved away from a location by itself. */
  movedAt: 0,
};

const app = document.getElementById("app")!;
const isWindows = navigator.userAgent.includes("Windows");
/** A phone: no tray, no start at login, no keyboard shortcut; updates install through the browser. */
const isAndroid = navigator.userAgent.includes("Android");
/** How the settings speak of this device. */
const THIS_DEVICE = isAndroid ? "this phone" : "this computer";
document.documentElement.classList.toggle("phone", isAndroid);

// ---------- helpers ----------

function esc(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function $(selector: string): HTMLElement | null {
  return app.querySelector(selector);
}

/**
 * The English text last written into each element. The page shows it in the
 * chosen language (see i18n.ts), so comparing with what is on screen would
 * write it again every second, and the translation after it.
 */
const written = new WeakMap<Element, string>();

function setText(selector: string, text: string) {
  const el = $(selector);
  if (!el || written.get(el) === text) return;
  written.set(el, text);
  el.textContent = text;
}

/** Sets an element's classes only when they change, so nothing is redrawn for nothing. */
function setClass(el: Element, classes: string) {
  if (el.getAttribute("class") !== classes) el.setAttribute("class", classes);
}

function flag(country: string): string {
  const cc = (country || "").toUpperCase();
  if (!/^[A-Z]{2}$/.test(cc)) return `<span class="cc">🌐</span>`;
  // Windows has no flag emoji, so it gets the two letters instead.
  if (isWindows) return `<span class="cc">${cc}</span>`;
  const emoji = String.fromCodePoint(...[...cc].map((ch) => 0x1f1e6 + ch.charCodeAt(0) - 65));
  return `<span class="flag">${emoji}</span>`;
}

function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (bytes >= 1000 && i < units.length - 1) {
    bytes /= 1000;
    i++;
  }
  return `${bytes.toFixed(i === 0 ? 0 : bytes < 10 ? 2 : 1)} ${units[i]}`;
}

function formatRate(bytesPerSecond: number): string {
  const mbps = (bytesPerSecond * 8) / 1e6;
  return mbps >= 10 ? `${mbps.toFixed(0)} Mbps` : `${mbps.toFixed(1)} Mbps`;
}

// "Speed now" glides from one reading to the next (in 0.8 s) instead of
// jumping. It's drawn at most 20 times a second, only while the window is
// in front, and only when the text changes, so it costs next to nothing.
const shownSpeed = { up: 0, down: 0 };
let speedFrom = { up: 0, down: 0 };
let speedTo = { up: 0, down: 0 };
let speedStart = 0;
let speedMoving = false;
let speedDrawnAt = 0;
const SPEED_GLIDE_MS = 800;
const SPEED_FRAME_MS = 50;

/** Only while the window can be seen: covered, minimized or in the tray, nothing is drawn. */
function drawSpeed() {
  const el = $("#speed");
  if (!el || !windowVisible()) return;
  const html = tunnelState() === "connected" ? `↓ ${formatRate(shownSpeed.down)}<br>↑ ${formatRate(shownSpeed.up)}` : "—";
  if (written.get(el) === html) return;
  written.set(el, html);
  el.innerHTML = html;
}

function speedStep(now: number) {
  const t = Math.min(1, (now - speedStart) / SPEED_GLIDE_MS);
  const eased = 1 - Math.pow(1 - t, 3);
  shownSpeed.up = speedFrom.up + (speedTo.up - speedFrom.up) * eased;
  shownSpeed.down = speedFrom.down + (speedTo.down - speedFrom.down) * eased;
  const looking = windowVisible() && state.screen === "home";
  if (t >= 1 || !looking) {
    // Done, or nobody looks any more: straight to the reading.
    Object.assign(shownSpeed, speedTo);
    speedMoving = false;
    drawSpeed();
    return;
  }
  if (now - speedDrawnAt >= SPEED_FRAME_MS) {
    speedDrawnAt = now;
    drawSpeed();
  }
  requestAnimationFrame(speedStep);
}

/** Shows a new speed reading, gliding to it while the window can be seen. */
function showSpeed(target: { up: number; down: number }) {
  if (!windowVisible() || state.screen !== "home") {
    Object.assign(shownSpeed, target);
    speedTo = { ...target };
    speedMoving = false;
    return;
  }
  speedFrom = { ...shownSpeed };
  speedTo = { ...target };
  speedStart = performance.now();
  if (!speedMoving) {
    speedMoving = true;
    requestAnimationFrame(speedStep);
  }
}

function formatDuration(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function planLabel(account: Account): string {
  const p = account.plan;
  // speedMbps includes the invite bonus; older servers leave it out.
  const mbps = account.speedMbps || p.mbps;
  return p.mbps > 0 ? `${p.name} · ${mbps} Mbps` : `${p.name} · Max speed`;
}

/** A small "i" that shows its text on hover or tap. */
function infoTip(text: string): string {
  return `<span class="info" tabindex="0" role="note" aria-label="${esc(text)}" data-tip="${esc(text)}">i</span>`;
}

function moreSpeedTip(account: Account): string {
  const r = account.referral;
  return `More speed: every friend who joins with your invite code adds +${r.mbpsPerFriend} Mbps to your plan, for up to ${r.maxFriends} friends.`;
}

function invitesOn(account: Account | null): boolean {
  return !!account?.referral && account.referral.maxFriends > 0;
}

/** Lower is better: the closest location wins. One that wasn't measured comes after those that were. */
/** A location's ping when it was measured lately and answered; otherwise null. */
function freshPing(loc: Location): number | null {
  const r = state.pings[loc.id];
  return r && r.ms != null && Date.now() - r.at < PING_FRESH_FOR ? r.ms : null;
}

/** A location's last answered ping, however old; null when it has none. */
function lastPing(loc: Location): number | null {
  return state.pings[loc.id]?.ms ?? null;
}

/**
 * Locations closest first by `ping`, those without one last (in the list's
 * order). A location at high load only comes before the others when every
 * one of them is that busy.
 */
function closestFirst(locations: Location[], ping: (l: Location) => number | null = freshPing): Location[] {
  const calm = locations.filter((l) => !overloaded(l));
  const pool = calm.length ? calm : locations;
  const far = Number.MAX_SAFE_INTEGER;
  return [...pool].sort((a, b) => (ping(a) ?? far) - (ping(b) ?? far));
}

/**
 * Whether a ping of `next` is enough of a gain over `now` to change
 * locations: at least 15 ms and at least 20% less. Two locations that are
 * about as close then don't trade places with each small change.
 */
function clearlyCloser(next: number, now: number): boolean {
  return now - next >= 15 && next <= now * 0.8;
}

/** From this load (in percent) on, the server calls a location's load high. */
const OVERLOAD_PERCENT = 85;

function overloaded(loc: Location | undefined): boolean {
  return (loc?.load?.percent ?? 0) >= OVERLOAD_PERCENT;
}

/**
 * The best location: the online one with the lowest fresh ping that isn't
 * at high load (see closestFirst). It stays the same until another one is
 * clearly closer, so it doesn't jump between two that are about as close,
 * and old pings (from before, or another network) never decide.
 */
function bestLocation(): Location | undefined {
  const online = (state.account?.locations ?? []).filter((l) => l.online);
  const ranked = closestFirst(online);
  let best = ranked[0];
  const current = ranked.find((l) => l.id === state.bestId);
  if (best && current && current !== best) {
    const now = freshPing(current);
    const next = freshPing(best);
    const stay = now == null ? next == null : next == null || !clearlyCloser(next, now);
    if (stay) best = current;
  }
  if (best && best.id !== state.bestId) {
    state.bestId = best.id;
    saved.set("bestLocation", best.id);
  }
  return best;
}

/**
 * Where to go when `from` is in trouble: of the other locations that
 * answered their last ping, the closest one not at high load (as for
 * "Best location"). Fresh pings first; while CakeVPN sits in the tray
 * nothing is measured, so then the last ones decide.
 */
function otherLocation(from: Location): Location | undefined {
  const answering = (state.account?.locations ?? []).filter((l) => l.online && l.id !== from.id && state.pings[l.id]?.ms != null);
  const fresh = answering.filter((l) => freshPing(l) != null);
  return fresh.length ? closestFirst(fresh)[0] : closestFirst(answering, lastPing)[0];
}

/** The location on the home screen: the one the VPN is connected to, otherwise the chosen one. */
function shownLocation(): Location | undefined {
  const tstate = tunnelState();
  if (tstate === "connected" || tstate === "connecting") {
    const connected = (state.account?.locations ?? []).find((l) => l.id === state.overview?.locationId);
    if (connected) return connected;
  }
  return chosenLocation();
}

/** Moves the saved choice along when CakeVPN picked a location for someone. */
function followMove(to: Location) {
  if (state.choice !== "best") {
    state.choice = to.id;
    saved.set("location", to.id);
  }
}

function moveMessage(from: Location, to: Location, kind: Trouble): string {
  return kind === "down"
    ? `${from.name} stopped responding, so CakeVPN moved you to ${to.name}.`
    : `${from.name} slowed down from high load, so CakeVPN moved you to ${to.name}.`;
}

/** The note under the button goes away by itself after a while, or with its ×. */
const MOVE_NOTICE_FOR = 30_000;

function showMoveNotice(text: string) {
  state.moveNotice = text;
  state.moveNoticeUntil = Date.now() + MOVE_NOTICE_FOR;
}

function chosenLocation(): Location | undefined {
  const all = state.account?.locations ?? [];
  if (state.choice !== "best") {
    const picked = all.find((l) => l.id === state.choice && l.online);
    if (picked) return picked;
  }
  return bestLocation();
}

function tunnelState() {
  return state.overview?.status?.state ?? "disconnected";
}

/** What the big button shows: the tunnel's state, or the click being carried out. */
function shownState() {
  if (state.pending === "connect") return "connecting";
  if (state.pending === "disconnect") return "disconnecting";
  return tunnelState();
}

function applyTheme() {
  if (state.theme === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = state.theme;
}

// ---------- rendering ----------
//
// render() builds a screen from scratch; it runs when the screen or its
// layout changes. updateHome() only touches the parts that change every
// couple of seconds, so animations keep running instead of restarting.

function render() {
  app.dataset.screen = state.screen;
  if (state.screen === "loading") {
    app.innerHTML = `<div class="center screen"><div class="logo big">🍰</div><div class="muted">Loading…</div></div>`;
  } else if (state.screen === "code") {
    renderCode();
  } else if (state.screen === "setup") {
    renderSetup();
  } else if (state.screen === "settings") {
    renderSettings();
  } else if (state.screen === "forced") {
    renderForced();
  } else {
    renderHome();
  }
}

function header(right = ""): string {
  return `<header><div class="brand"><span class="logo">🍰</span> CakeVPN</div><div class="head-right">${right}</div></header>`;
}

function renderCode() {
  const locked = state.lockedUntil > Date.now();
  app.innerHTML = `
    ${header()}
    <main class="code-screen screen">
      <h1>Enter your code</h1>
      <p class="muted">Type the 5-character code you were given.</p>
      ${state.codeNotice ? `<div class="notice">${esc(state.codeNotice)}</div>` : ""}
      <form id="code-form" autocomplete="off">
        <div class="boxes">
          ${[0, 1, 2, 3, 4].map((i) => `<input class="box" data-i="${i}" maxlength="1" inputmode="text" ${locked || state.busy ? "disabled" : ""}>`).join("")}
        </div>
        <div class="error ${locked || state.codeError ? "" : "hidden"}" id="code-error"></div>
        <button class="primary" type="submit" ${locked || state.busy ? "disabled" : ""}>${state.busy ? "Checking…" : "Sign in"}</button>
      </form>
    </main>`;
  updateCodeMessage();
  const boxes = [...app.querySelectorAll<HTMLInputElement>(".box")];
  if (!locked) boxes[0]?.focus();
  boxes.forEach((box, i) => {
    box.addEventListener("input", () => {
      box.value = box.value.toUpperCase().replace(/[^A-Z0-9]/g, "");
      if (box.value && i < 4) boxes[i + 1].focus();
      if (boxes.every((b) => b.value)) submitCode(boxes.map((b) => b.value).join(""));
    });
    box.addEventListener("keydown", (e) => {
      if (e.key === "Backspace" && !box.value && i > 0) boxes[i - 1].focus();
    });
    box.addEventListener("paste", (e) => {
      const text = (e.clipboardData?.getData("text") ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 5);
      if (!text) return;
      e.preventDefault();
      text.split("").forEach((ch, j) => (boxes[j].value = ch));
      if (text.length === 5) submitCode(text);
      else boxes[text.length].focus();
    });
  });
  $("#code-form")!.addEventListener("submit", (e) => {
    e.preventDefault();
    const code = boxes.map((b) => b.value).join("");
    if (code.length === 5) submitCode(code);
  });
}

function updateCodeMessage() {
  const locked = state.lockedUntil > Date.now();
  const wait = Math.ceil((state.lockedUntil - Date.now()) / 1000);
  setText("#code-error", locked ? `Too many wrong codes. Try again in ${formatDuration(wait)}.` : state.codeError);
}

/** The panel requires a newer CakeVPN: a screen that updates it. */
async function enterForcedUpdate(version: string) {
  state.forcedVersion = version || state.forcedVersion;
  state.update = { version: state.forcedVersion };
  if (state.screen !== "forced") setScreen("forced");
  // A computer updates by itself; Android only installs what the person taps.
  if (isAndroid || state.updating || state.forcedTried) return;
  state.forcedTried = true;
  // An update tried by itself that left this same version installed must
  // not start again and again (a loop): the person is told instead.
  let current = state.appVersion;
  if (!current) current = await backend.settingsInfo().then((i) => i.version).catch(() => "");
  let tried: { from?: string; at?: number } = {};
  try {
    tried = JSON.parse(saved.get("forcedTried") || "{}");
  } catch {
    tried = {};
  }
  if (current && tried.from === current && Date.now() - (tried.at ?? 0) < 30 * 60_000) {
    state.updateMessage = `The update didn't install by itself. Press the button to try again, or download CakeVPN ${state.forcedVersion} from cakevpn.net and install it.`;
    render();
    return;
  }
  saved.set("forcedTried", JSON.stringify({ from: current, at: Date.now() }));
  void installUpdate();
}

function renderForced() {
  const v = state.forcedVersion;
  app.innerHTML = `
    ${header()}
    <main class="center setup screen">
      <div class="logo big">⬆️</div>
      <h1>Update required</h1>
      <p class="muted">${
        isAndroid
          ? `This version of CakeVPN is too old. Download version ${esc(v)} and install it to keep using CakeVPN.`
          : `This version of CakeVPN is too old. It is updating itself to version ${esc(v)}.`
      }</p>
      ${state.updating ? `<div class="progress-track"><i id="forced-fill" style="width:${Math.round((state.updateProgress ?? 0) * 100)}%"></i></div>` : ""}
      ${state.updateMessage ? `<p class="muted small">${esc(state.updateMessage)}</p>` : ""}
      <button class="primary" id="forced-update" ${state.updating ? "disabled" : ""}>${
        state.updating ? esc(updatingText()) : isAndroid ? "Download the update" : "Update now"
      }</button>
    </main>`;
  $("#forced-update")?.addEventListener("click", () => void installUpdate());
}

/** What is wrong with the Windows service, in words (see helper_problem). */
function windowsProblemText(): string {
  switch (state.helperProblem?.kind) {
    case "file_missing":
      return "A CakeVPN file is missing. Windows Security may have removed it: open Windows Security, then Virus & threat protection, then Protection history, allow CakeVPN there, and install CakeVPN again.";
    case "not_installed":
      return "CakeVPN's background service isn't installed. Press Fix it; Windows will ask for permission once.";
    case "stopped":
      return "CakeVPN's background service is stopped. Press Fix it to start it; Windows will ask for permission once.";
    case "starting":
      return "CakeVPN's background service is starting…";
    case "elsewhere":
      return "CakeVPN's background service belongs to another copy of CakeVPN. Press Fix it to use this one; Windows will ask for permission once.";
    case "outdated":
      return "CakeVPN was updated and its background service needs a restart. Press Fix it; Windows will ask for permission once.";
    case "not_answering":
      return "CakeVPN's background service is running but not answering. Press Fix it to restart it; Windows will ask for permission once.";
    case "crashed":
      return "CakeVPN's background service stopped unexpectedly. Press Fix it to start it again. If it keeps happening, send us the line below.";
    default:
      return "CakeVPN's background service isn't running. Fix it here; Windows will ask for permission once.";
  }
}

/** Asks Windows what is wrong with the service, and shows it (again only when it changed). */
async function readHelperProblem() {
  if (!isWindows) return;
  const was = JSON.stringify(state.helperProblem);
  try {
    state.helperProblem = await backend.helperProblem();
  } catch {
    state.helperProblem = null;
  }
  if (state.screen === "setup" && JSON.stringify(state.helperProblem) !== was) render();
}

let problemAsked = false;

function renderSetup() {
  if (isWindows && !problemAsked) {
    problemAsked = true;
    void readHelperProblem();
  }
  const outdated = state.overview?.helper === "outdated";
  app.innerHTML = `
    ${header()}
    <main class="center setup screen">
      <div class="logo big">🔧</div>
      <h1>${isWindows ? "One quick fix" : outdated ? "Update needed" : "One-time setup"}</h1>
      <p class="muted">${
        isWindows
          ? windowsProblemText()
          : outdated
            ? "CakeVPN was updated and its network helper needs updating too."
            : "CakeVPN needs to install a small network helper. Your Mac will ask for your password once."
      }</p>
      ${isWindows && state.helperProblem?.detail ? `<p class="muted small" data-keep>${esc(state.helperProblem.detail)}</p>` : ""}
      ${state.actionError ? `<div class="error">${esc(state.actionError)}</div>` : ""}
      ${state.account ? `<button class="link" id="report-from-setup">Report this problem</button>` : ""}
      <button class="primary" id="install" ${state.busy ? "disabled" : ""}>${
        isWindows ? (state.busy ? "Fixing…" : "Fix it") : state.busy ? "Setting up…" : "Set up"
      }</button>
    </main>`;
  $("#install")?.addEventListener("click", installHelper);
  $("#report-from-setup")?.addEventListener("click", openHelp);
}

const ENVELOPE = `<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"><rect x="3" y="5.5" width="18" height="13" rx="2.5"/><path d="M4 7.5l8 6 8-6" stroke-linecap="round"/></svg>`;

// Eight even teeth around the middle, so it stands straight.
const GEAR = `<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="currentColor" fill-rule="evenodd" d="M9.62 4.68 L10.09 1.98 L13.91 1.98 L14.38 4.68 L15.50 5.14 L17.73 3.56 L20.44 6.27 L18.86 8.50 L19.32 9.62 L22.02 10.09 L22.02 13.91 L19.32 14.38 L18.86 15.50 L20.44 17.73 L17.73 20.44 L15.50 18.86 L14.38 19.32 L13.91 22.02 L10.09 22.02 L9.62 19.32 L8.50 18.86 L6.27 20.44 L3.56 17.73 L5.14 15.50 L4.68 14.38 L1.98 13.91 L1.98 10.09 L4.68 9.62 L5.14 8.50 L3.56 6.27 L6.27 3.56 L8.50 5.14 Z M15.2 12 A3.2 3.2 0 1 0 8.8 12 A3.2 3.2 0 1 0 15.2 12 Z"/></svg>`;

/** How busy a location is: a small bar and the percentage. */
function loadBadge(l: Location): string {
  if (!l.load) return "";
  return `<span class="load ${l.load.level}" title="How busy this location's server is, from everyone using it">
      <span class="load-bar"><i style="width:${Math.max(4, l.load.percent)}%"></i></span>
      <span class="load-pct">${l.load.percent}%</span>
    </span>`;
}

/** "18 ms"; "—" when it didn't answer; "" when it wasn't measured. */
function pingText(l: Location): string {
  const r = state.pings[l.id];
  if (!r) return "";
  return r.ms != null ? `${r.ms} ms` : "—";
}

/** The ping shown is an old one (see PING_FRESH_FOR): it is drawn faded. */
function pingIsOld(l: Location): boolean {
  const r = state.pings[l.id];
  return !!r && Date.now() - r.at >= PING_FRESH_FOR;
}

function pingTitle(l: Location): string {
  const r = state.pings[l.id];
  if (!r) return "";
  if (pingIsOld(l)) return t("Measured a while ago");
  return r.ms == null ? t("Didn't answer") : "";
}

function locationRow(l: Location, selected: boolean, best = false): string {
  const city = placeOf(l)?.city;
  const live = !best && tunnelState() === "connected" && state.overview?.locationId === l.id;
  return `
    <button class="loc ${selected ? "selected" : ""} ${live ? "live" : ""}" data-loc="${best ? "best" : esc(l.id)}" ${l.online ? "" : "disabled"}>
      ${flag(l.country)}
      <span class="loc-name">${esc(best ? "Best location" : l.name)}<small>${
        live ? `<span class="live-note">Connected</span>` : esc(best ? l.name : (city ?? ""))
      }</small></span>
      <span class="loc-meta">${loadBadge(l)}<span class="ping${pingIsOld(l) ? " old" : ""}" title="${esc(pingTitle(l))}">${pingText(l)}</span></span>
    </button>`;
}

/** The list under the map: "Best location", then every location. */
function locationsHtml(): string {
  const best = bestLocation();
  return `${best ? locationRow(best, state.choice === "best", true) : ""}
    ${(state.account?.locations ?? []).map((l) => locationRow(l, state.choice === l.id)).join("")}`;
}

/**
 * The pins on the map, one per location that has a known place. The one the
 * VPN is connected to pulses; the chosen one is filled. With a few locations
 * every pin is named; with many, only the chosen one, so names don't pile up.
 * The map puts each pin at its place and keeps it the same size at any zoom.
 */
function pinsHtml(): string {
  const locations = state.account?.locations ?? [];
  const shown = shownLocation();
  const connected = tunnelState() === "connected" ? state.overview?.locationId : null;
  const nameAll = locations.length <= 4;
  // The chosen location is drawn last, so its pin and name are on top of its neighbors.
  return [...locations]
    .sort((a, b) => Number(a.id === shown?.id) - Number(b.id === shown?.id))
    .map((l) => {
      const place = placeOf(l);
      if (!place) return "";
      const isShown = l.id === shown?.id;
      const ping = pingText(l);
      const classes = ["pin", isShown ? "chosen" : "", l.id === connected ? "connected" : "", l.online ? "" : "offline"].join(" ");
      // The country, then the city (when known) and the ping under it.
      const where = `${esc(place.city ?? "")}${place.city && ping ? " · " : ""}${
        ping ? `<tspan class="${pingIsOld(l) ? "old" : ""}">${esc(ping)}</tspan>` : ""
      }`;
      const label =
        nameAll || isShown
          ? `<text class="pin-label" text-anchor="start">
              <tspan x="12" y="-1">${esc(l.name)}</tspan>
              <tspan class="pin-where" x="12" y="13">${where}</tspan>
            </text>`
          : "";
      const note = `${l.name}${place.city ? ` (${place.city})` : ""}${ping ? ` · ${ping}` : ""}${l.load ? ` · ${t("Load {n}%", { n: l.load.percent })}` : ""}${l.online ? "" : ` · ${t("offline")}`}`;
      return `<g class="${classes}" data-loc="${esc(l.id)}" data-x="${place.x.toFixed(2)}" data-y="${place.y.toFixed(2)}">
        <title>${esc(note)}</title>
        <circle class="pin-pulse" r="7"></circle>
        <circle class="pin-hit" r="15"></circle>
        <circle class="pin-dot" r="5"></circle>
        ${label}
      </g>`;
    })
    .join("");
}

function renderHome() {
  const account = state.account!;
  // The cards are drawn into a new, empty page: they must be drawn again.
  state.shownMessages = "";
  state.shownAnnouncements = "";
  app.innerHTML = `
    ${header(`<span class="plan ${account.plan.id}">${esc(planLabel(account))}</span>
      <button class="icon-btn inbox-btn" id="open-inbox" title="Messages">${ENVELOPE}<span class="inbox-count hidden" id="inbox-count"></span></button>
      <button class="icon-btn" id="open-settings" title="Settings">${GEAR}</button>`)}
    <main class="home screen">
      <div class="announcements" id="announcements"></div>
      <div class="personal-messages" id="personal-messages"></div>
      <div class="update-bar" id="update-bar">
        <span id="update-text"></span>
        <button id="update-now">Update now</button>
        <div class="progress-track" id="update-track"><i id="update-fill"></i></div>
      </div>
      <div class="home-grid">
        <section class="side">
          <button id="power" class="power">
            <svg class="ring" viewBox="0 0 120 120" aria-hidden="true">
              <circle class="ring-track" cx="60" cy="60" r="54"></circle>
              <circle class="ring-arc" cx="60" cy="60" r="54"></circle>
            </svg>
            <svg class="power-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5v8"/><path d="M6.6 6.9a7.6 7.6 0 1 0 10.8 0"/></svg>
            <span class="power-text" id="power-text"></span>
          </button>
          <div class="status-line" id="status-line"></div>
          <div class="error hidden" id="action-error"></div>
          <div class="notice move hidden" id="move-notice"><span id="move-text"></span><button class="notice-close" id="move-close" aria-label="Close">×</button></div>
          <div class="notice hidden" id="offline-notice">CakeVPN's sign-in server can't be reached on this network. You can still connect with your saved details.</div>
          <div class="banner" id="banner"><span class="banner-icon"></span><span class="banner-text"></span></div>

          <div class="card stats">
            <div><div class="card-label">Used this month</div><div class="big-number" id="usage"></div></div>
            <div><div class="card-label">Speed now</div><div class="big-number small" id="speed"></div></div>
          </div>
          <div class="speedtest hidden" id="speedtest">
            <button class="pill" id="run-speedtest">Run a speed test</button>
            <div class="progress-track hidden" id="speedtest-track"><i id="speedtest-fill"></i></div>
            <div class="speedtest-result" id="speedtest-result"></div>
          </div>
          <div class="muted small center-text" id="protection-line"></div>
          <div class="muted small center-text">Unlimited traffic on every plan</div>
          ${
            invitesOn(account) && account.plan.mbps > 0
              ? `<div class="invite-line">
                  <button class="link invite-link" id="invite-link">🎁 Invite friends · +${account.referral.mbpsPerFriend} Mbps each</button>
                  ${infoTip(moreSpeedTip(account))}
                </div>`
              : ""
          }
        </section>

        <section class="stage">
          <div class="card map-card">
            ${mapHtml(pinsHtml())}
            <div class="your-ip" id="your-ip"></div>
          </div>
          <div class="card locations" id="locations">${locationsHtml()}</div>
        </section>
      </div>
    </main>`;

  $("#power")!.addEventListener("click", togglePower);
  $("#move-close")!.addEventListener("click", () => {
    state.moveNotice = "";
    updateHome();
  });
  $("#open-settings")!.addEventListener("click", () => openSettings());
  $("#open-inbox")!.addEventListener("click", () => {
    state.settingsTab = "messages";
    openSettings();
  });
  $("#invite-link")?.addEventListener("click", () => openSettings(true));
  $("#update-now")!.addEventListener("click", installUpdate);
  $("#announcements")!.addEventListener("click", (e) => {
    const button = (e.target as HTMLElement).closest<HTMLButtonElement>(".announce-close");
    if (button) closeAnnouncement(Number(button.dataset.id));
  });
  $("#personal-messages")!.addEventListener("click", (e) => {
    const button = (e.target as HTMLElement).closest<HTMLButtonElement>(".message-close");
    if (button) closeMessage(Number(button.dataset.id));
  });
  $("#run-speedtest")!.addEventListener("click", runSpeedTest);
  updateLocations();
  $("#locations")!.addEventListener("click", (e) => {
    const row = (e.target as HTMLElement).closest<HTMLButtonElement>(".loc");
    if (row && !row.disabled) chooseLocation(row.dataset.loc!);
  });
  // A pin on the map picks its location, like its row in the list.
  attachMap(chooseLocation);
  updateHome();
}

/** What the map and list last showed, so they are redrawn when the VPN's state or the choice changes. */
let shownPlaces = "";
/** The location the map last moved to: null for the whole world, undefined before its first look. */
let mapFollows: string | null | undefined;

/**
 * The map goes to the location the VPN connects to, and back to the whole
 * world when the VPN is turned off. While the VPN is still connecting, or
 * moving to another location, it stays where it is.
 */
function followConnection() {
  const tstate = tunnelState();
  if (tstate === "connecting") return;
  const to = tstate === "connected" ? (state.overview?.locationId ?? null) : null;
  if (to === mapFollows) return;
  const first = mapFollows === undefined;
  mapFollows = to;
  const location = to ? state.account?.locations.find((l) => l.id === to) : undefined;
  const place = location ? placeOf(location) : null;
  if (place) showPlace(place, { glide: !first });
  else if (!first) showPlace(null, { onlyIfAutomatic: true });
}

/** Updates the home screen in place. */
function updateHome() {
  // The tray follows the button ("Connecting…" as soon as it's pressed); it's only sent when it changed.
  syncTray();
  if (state.screen !== "home" || !state.account) return;
  const places = `${tunnelState()}|${state.overview?.locationId}|${state.choice}`;
  if (places !== shownPlaces) {
    shownPlaces = places;
    updateLocations();
  }
  followConnection();
  const status = state.overview?.status;
  const tstate = tunnelState();
  const power = $("#power") as HTMLButtonElement | null;
  if (!power) return;
  const shown = shownState();
  setClass(power, `power ${shown}`);
  // While connecting the button stays pressable: a second press cancels.
  power.disabled = state.busy && state.pending !== "connect";
  setText(
    "#power-text",
    { disconnected: "Connect", connecting: "Connecting…", connected: "Connected", failed: "Try again", disconnecting: "Disconnecting…" }[shown],
  );

  const since = status?.connectedSince ? Date.now() / 1000 - status.connectedSince : 0;
  setClass($("#status-line")!, `status-line ${shown}`);
  setText(
    "#status-line",
    shown === "connected"
      ? `Protected · ${formatDuration(since)}`
      : shown === "connecting"
        ? // With the kill switch on, the helper says why it is still trying.
          (tstate === "connecting" && status?.error) || "Setting up a secure connection…"
        : shown === "disconnecting"
          ? "Turning the VPN off…"
          : shown === "failed"
            ? status?.error || "Could not connect."
            : "Not connected",
  );

  const error = $("#action-error")!;
  error.classList.toggle("hidden", !state.actionError);
  setText("#action-error", state.actionError);
  if (state.moveNotice && Date.now() > state.moveNoticeUntil) state.moveNotice = "";
  const moved = $("#move-notice")!;
  moved.classList.toggle("hidden", !state.moveNotice);
  setText("#move-text", state.moveNotice);
  // Once connected the server is reached through the VPN, so the note goes away.
  $("#offline-notice")!.classList.toggle("hidden", !state.offline || tstate === "connected" || tstate === "connecting");

  const b = state.overview?.banner;
  setClass($("#banner")!, `banner ${b ? `show ${b.kind}` : ""}`);
  if (b) {
    setText("#banner .banner-icon", { wifi: "📶", internet: "🌐", load: "🔥", vpn: "🛠️", dns: "🔎" }[b.kind] ?? "⚠️");
    setText("#banner .banner-text", b.message);
  }

  drawAnnouncements();

  drawMessages();
  const unread = openMessages().length + openAnnouncements().length;
  const count = $("#inbox-count");
  if (count) {
    count.classList.toggle("hidden", unread === 0);
    setText("#inbox-count", unread > 9 ? "9+" : String(unread));
  }

  // The speed test runs against the location this computer is connected to.
  const test = state.speedTest;
  const connectedTo = state.account.locations.find((l) => l.id === state.overview?.locationId);
  const canTest = tstate === "connected" && !!connectedTo?.speedTest;
  $("#speedtest")!.classList.toggle("hidden", !canTest && !test.phase);
  $("#speedtest-track")!.classList.toggle("hidden", !test.phase);
  const run = $("#run-speedtest") as HTMLButtonElement;
  run.disabled = !!test.phase;
  setText("#run-speedtest", test.phase === "down" ? "Testing download…" : test.phase === "up" ? "Testing upload…" : "Run a speed test");
  setText(
    "#speedtest-result",
    test.error
      ? test.error
      : test.down !== null
        ? `↓ ${formatMbps(test.down)}${test.up !== null ? ` · ↑ ${formatMbps(test.up)}` : ""}`
        : "",
  );
  $("#speedtest-result")!.classList.toggle("error-text", !!test.error);

  setText("#protection-line", tstate === "connected" ? protectionText() : "");

  const bar = $("#update-bar")!;
  bar.classList.toggle("show", !!state.update);
  if (state.update) {
    setText("#update-text", state.updating ? updatingText() : `CakeVPN ${state.update.version} is ready`);
    $("#update-now")!.classList.toggle("hidden", state.updating);
    bar.classList.toggle("updating", state.updating);
    ($("#update-fill") as HTMLElement).style.width = `${Math.round((state.updateProgress ?? 0) * 100)}%`;
  }

  setText("#usage", formatBytes(state.account.usage.bytes));
  drawSpeed();
}

/** "IPv4 1.2.3.4 · IPv6 2603:…" for the main location, or "" when unknown. */
function ipsText(account: Account | null): string {
  const ips = account?.ips;
  if (!ips) return "";
  return [ips.ipv4 && `IPv4 ${ips.ipv4}`, ips.ipv6 && `IPv6 ${ips.ipv6}`].filter(Boolean).join(" · ");
}

/** Redraws the location parts after the account, pings or choice changed. */
function updateLocations() {
  syncTray();
  if (state.screen !== "home") return;
  // Redrawn only when something in them changed: the map is large, and
  // the account and pings come back every few seconds mostly the same.
  const list = $("#locations");
  const pins = $("#map-pins");
  const listHtml = locationsHtml();
  if (list && written.get(list) !== listHtml) {
    written.set(list, listHtml);
    list.innerHTML = listHtml;
  }
  if (pins) {
    const pinHtml = pinsHtml();
    const connected = tunnelState() === "connected" ? state.account?.locations.find((l) => l.id === state.overview?.locationId) : undefined;
    const countries = [shownLocation()?.country, connected?.country];
    const drawn = `${countries.join("|")}|${pinHtml}`;
    if (written.get(pins) !== drawn) {
      written.set(pins, drawn);
      pins.innerHTML = pinHtml;
      setPlaces((state.account?.locations ?? []).flatMap((l) => placeOf(l) ?? []));
      markCountries(countries[0], countries[1]);
      drawMap();
    }
  }
  // The addresses belong to the main location; other locations use their own.
  const main = shownLocation()?.id === "main";
  setText("#your-ip", main ? ipsText(state.account) : "");
}

/** Small line icons for the Settings tabs. */
const TAB_ICONS: Record<SettingsTab, string> = {
  general: '<path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/>',
  connection: '<path d="M5 12.5a10 10 0 0 1 14 0M8 15.5a6 6 0 0 1 8 0"/><circle cx="12" cy="19" r="1.2"/><path d="M2 9.5a14 14 0 0 1 20 0"/>',
  notifications: '<path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15z"/><path d="M10 20a2 2 0 0 0 4 0"/>',
  protection: '<path d="M12 3l7 3v5c0 5-3 8-7 10-4-2-7-5-7-10V6z"/><path d="M9 12l2 2 4-4"/>',
  skip: '<path d="M4 12h9M13 12l-4-4M13 12l-4 4"/><path d="M17 5v14"/>',
  account: '<circle cx="12" cy="8" r="4"/><path d="M4 20c1.5-4 4.5-6 8-6s6.5 2 8 6"/>',
  invites: '<rect x="4" y="9" width="16" height="11" rx="2"/><path d="M12 9v11M4 13h16M12 9c-2-4-6-3-5 0M12 9c2-4 6-3 5 0"/>',
  about: '<circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16v.5"/>',
  messages: '<rect x="3" y="5.5" width="18" height="13" rx="2.5"/><path d="M4 7.5l8 6 8-6"/>',
  help: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6v.6M12 17v.5"/>',
};

function settingsTabs(): { id: SettingsTab; label: string }[] {
  const tabs: { id: SettingsTab; label: string }[] = [
    { id: "general", label: "General" },
    { id: "connection", label: "Connection" },
    ...(isAndroid ? [] : [{ id: "notifications" as SettingsTab, label: "Notifications" }]),
    { id: "protection", label: "Protection" },
    { id: "skip", label: "Skip the VPN" },
  ];
  if (state.account) tabs.push({ id: "account", label: "Account" }, { id: "messages", label: "Messages" });
  if (invitesOn(state.account)) tabs.push({ id: "invites", label: "Invite friends" });
  if (state.account) tabs.push({ id: "help", label: "Help" });
  tabs.push({ id: "about", label: "Updates & about" });
  return tabs;
}

function switchRow(id: string, title: string, note: string, on: boolean): string {
  return `<label class="row">
      <span><b>${title}</b><small>${note}</small></span>
      <input type="checkbox" class="switch" id="${id}" ${on ? "checked" : ""}>
    </label>`;
}

/** "⌃⌥V" on a Mac, "Ctrl+Alt+Shift+V" on Windows. */
function shortcutLabel(accelerator: string): string {
  if (!accelerator) return "Off";
  const parts = accelerator.split("+");
  if (isMac) {
    const mac: Record<string, string> = { Control: "⌃", Alt: "⌥", Shift: "⇧", Super: "⌘" };
    return parts.map((p) => mac[p] ?? p).join("");
  }
  const win: Record<string, string> = { Control: "Ctrl", Super: "Win" };
  return parts.map((p) => win[p] ?? p).join("+");
}

/** The shortcut for a key press, or "" when it isn't one: it needs a modifier and a letter, digit or F-key. */
function acceleratorOf(e: KeyboardEvent): string {
  const key = /^Key([A-Z])$/.exec(e.code)?.[1] ?? /^Digit([0-9])$/.exec(e.code)?.[1] ?? (/^F([1-9]|1[0-2])$/.test(e.code) ? e.code : "");
  const mods = [e.ctrlKey && "Control", e.altKey && "Alt", e.shiftKey && "Shift", e.metaKey && "Super"].filter(Boolean) as string[];
  if (!key || !mods.length || (mods.length === 1 && mods[0] === "Shift")) return "";
  return [...mods, key].join("+");
}

function generalTab(): string {
  const themeButton = (value: Theme, label: string) =>
    `<button class="seg ${state.theme === value ? "active" : ""}" data-theme="${value}">${label}</button>`;
  return `
    <div class="card list">
      <div class="row">
        <span><b>Language</b><small>The language CakeVPN is shown in</small></span>
        <select id="set-lang" class="select" data-keep>
          <option value="auto" ${state.lang === "auto" ? "selected" : ""}>${esc(t(`Same as ${THIS_DEVICE}`))}</option>
          ${LANGUAGES.map((l) => `<option value="${l.code}" ${state.lang === l.code ? "selected" : ""}>${esc(l.name)}</option>`).join("")}
        </select>
      </div>
      <div class="row">
        <span><b>Appearance</b><small>Light, dark, or the same as ${THIS_DEVICE}</small></span>
        <div class="segmented small" id="theme">${themeButton("system", "Automatic")}${themeButton("light", "Light")}${themeButton("dark", "Dark")}</div>
      </div>
    </div>
    ${isAndroid ? "" : computerCard()}
    ${state.settingsError ? `<div class="error">${esc(state.settingsError)}</div>` : ""}`;
}

/** Start at login, the close button and the keyboard shortcut: things only a computer has. */
function computerCard(): string {
  const closeButton = (value: boolean, label: string) =>
    `<button class="seg ${state.closeToTray === value ? "active" : ""}" data-close="${value ? "tray" : "quit"}">${label}</button>`;
  return `
    <div class="card list">
      ${switchRow("set-autostart", "Open at startup", "Start CakeVPN in the tray when your computer starts", state.autostart)}
      <div class="row">
        <span><b>Closing the window</b><small>What the window's close button does</small></span>
        <div class="segmented small" id="close">${closeButton(true, "Keep in the tray")}${closeButton(false, "Quit CakeVPN")}</div>
      </div>
      <div class="row">
        <span><b>Keyboard shortcut</b><small>${
          state.recordingShortcut ? "Press the keys you want, like Ctrl + Alt + V. Esc to cancel." : "Turns the VPN on and off from any app"
        }</small></span>
        <span class="shortcut">
          <kbd class="${state.recordingShortcut ? "recording" : ""}" data-keep>${state.recordingShortcut ? "…" : esc(shortcutLabel(state.shortcut))}</kbd>
          ${
            state.recordingShortcut
              ? ""
              : `<button class="outline small-btn" id="shortcut-change">${state.shortcut ? "Change" : "Set"}</button>
                 ${state.shortcut ? `<button class="link" id="shortcut-off">Turn off</button>` : ""}`
          }
        </span>
      </div>
      ${state.shortcutError ? `<div class="error">${esc(state.shortcutError)}</div>` : ""}
    </div>`;
}

function connectionTab(): string {
  const net = state.network;
  const here = net?.onWifi && net.name ? net.name : "";
  const trusted = state.trustedWifi;
  return `
    <div class="card list">
      ${switchRow("set-autoconnect", "Connect when CakeVPN opens", "Turns the VPN on as soon as CakeVPN starts", state.autoConnect)}
      ${switchRow("set-reconnect", "Reconnect by itself", "If the connection drops, CakeVPN connects again", state.autoReconnect)}
    </div>
    ${isAndroid ? "" : publicWifiCard(here, trusted, net)}`;
}

function publicWifiCard(here: string, trusted: string[], net: typeof state.network): string {
  return `
    <div class="card list">
      ${switchRow("set-autowifi", "Connect on public Wi-Fi", "Turns the VPN on by itself on any Wi-Fi that isn't in your trusted list, like in a café or hotel", state.autoWifi)}
      <div class="row column">
        <span><b>Trusted Wi-Fi networks</b><small>On these, CakeVPN doesn't turn on by itself</small></span>
        <div class="skip-list" data-keep>${
          trusted.length
            ? trusted
                .map((n) => `<span class="chip">📶 ${esc(n)}<button class="trust-remove" data-name="${esc(n)}" title="Remove" aria-label="Remove">×</button></span>`)
                .join("")
            : `<span class="muted small">${esc(t("None yet"))}</span>`
        }</div>
        ${
          here && !trusted.includes(here)
            ? `<button class="outline small-btn" id="trust-here">${esc(t("Trust {wifi}", { wifi: here }))}</button>`
            : net?.onWifi && !here
              ? `<span class="muted small">${
                  isWindows
                    ? "Windows only tells apps the Wi-Fi's name when Location is on: Settings › Privacy & security › Location › Let desktop apps access your location."
                    : isMac
                      ? "This Mac doesn't tell apps the Wi-Fi's name, so every Wi-Fi counts as public."
                      : ""
                }</span>`
              : ""
        }
      </div>
    </div>`;
}

function notificationsTab(): string {
  return `
    <div class="card list">
      ${switchRow("set-notify-connection", "The connection", "When the VPN drops, comes back, turns on by itself on public Wi-Fi, or moves you to another location", state.notifyConnection)}
      ${switchRow("set-notify-updates", "Updates", "When a new version of CakeVPN is ready", state.notifyUpdates)}
      ${switchRow("set-notify-messages", "Messages from CakeVPN", "When CakeVPN sends you a message", state.notifyMessages)}
    </div>
    <p class="muted small">Notifications only appear while the CakeVPN window isn't in front of you.</p>
    <button class="outline" id="test-notification">Send a test notification</button>`;
}

function reconnectNotice(): string {
  return optionsChanged()
    ? `<div class="notice reconnect">Reconnect to use your new settings.
         <button id="reconnect" ${state.busy ? "disabled" : ""}>Reconnect now</button></div>
       ${state.reconnectError ? `<div class="error">${esc(state.reconnectError)}</div>` : ""}`
    : "";
}

function protectionTab(): string {
  return `
    <div class="card list">
      ${switchRow("set-ads", "Block ads and trackers", `Stops known ad and tracking sites, in every app on ${THIS_DEVICE}`, state.options.blockAds)}
      ${isAndroid ? "" : switchRow("set-kill", "Kill switch", "If the VPN drops, your internet stays blocked until it reconnects or you disconnect", state.options.killSwitch)}
    </div>
    ${reconnectNotice()}`;
}

function skipTab(): string {
  return `
    <div class="card skip">
      <p class="muted small">These websites and apps use your normal internet instead of the VPN.</p>
      ${skipListHtml("domain", state.options.bypassDomains)}
      <form class="skip-add" id="add-domain">
        <input type="text" id="new-domain" placeholder="Website, like mybank.com" autocomplete="off" spellcheck="false">
        <button class="outline small-btn">Add</button>
      </form>
      ${
        isAndroid
          ? phoneAppsHtml()
          : `${skipListHtml("app", state.options.bypassApps)}
      <form class="skip-add" id="add-app">
        <input type="text" id="new-app" placeholder="${isWindows ? "App, like steam.exe" : "App, like Steam"}" autocomplete="off" spellcheck="false">
        <button class="outline small-btn">Add</button>
      </form>`
      }
      ${state.skipError ? `<div class="error">${esc(state.skipError)}</div>` : ""}
    </div>
    ${skipSetupNotice()}
    ${reconnectNotice()}`;
}

/** The background service that skips websites in games too (helper revision 10). */
const SKIPS_EVERYWHERE = 10;
/** The one whose skipped websites open on a network without IPv6 when the plan has IPv6 (revision 14). */
const SKIPS_WITHOUT_IPV6 = 14;
/** The one that finds skipped apps by their name, whatever the case, and a Mac app with its helpers (revision 15). */
const SKIPS_APPS_BY_NAME = 15;

/**
 * A Mac's background service only changes when "Set up" runs again (it asks
 * for the Mac's password), so older ones keep working but skip websites in
 * browsers only, or (with an IPv6 of one's own) fail to open some of them on
 * a network without IPv6. Windows updates it with the app, and Android has none.
 */
function skipSetupNotice(): string {
  const revision = state.overview?.status?.revision ?? SKIPS_APPS_BY_NAME;
  if (!isMac || isAndroid) return "";
  const sites = state.options.bypassDomains.length > 0;
  const apps = state.options.bypassApps.length > 0;
  let text: string;
  if (sites && revision < SKIPS_EVERYWHERE) {
    text = "Websites here skip the VPN in browsers. To make them skip it in games and other apps too, set up CakeVPN's background service again. Your Mac asks for your password once.";
  } else if (sites && revision < SKIPS_WITHOUT_IPV6 && state.account?.ips?.ipv6) {
    text = "Some websites here may not open on a network without IPv6. To fix it, set up CakeVPN's background service again. Your Mac asks for your password once.";
  } else if (apps && revision < SKIPS_APPS_BY_NAME) {
    text = "Apps here may still use the VPN. To make them skip it, set up CakeVPN's background service again. Your Mac asks for your password once.";
  } else {
    return "";
  }
  return `<div class="notice reconnect">${text}
      <button id="setup-again" ${state.busy ? "disabled" : ""}>Set up again</button></div>`;
}

/** Android: the apps that skip the VPN, and the chooser to pick them. */
function phoneAppsHtml(): string {
  const chosen = state.options.bypassApps;
  const nameOf = (id: string) => state.phoneApps?.find((a) => a.id === id)?.name ?? id;
  if (!state.choosingApps) {
    return `<div class="skip-list" data-keep>${chosen
      .map(
        (id) =>
          `<span class="chip">▣ ${esc(nameOf(id))}<button class="skip-remove" data-kind="app" data-value="${esc(id)}" title="Remove" aria-label="Remove">×</button></span>`,
      )
      .join("")}</div>
      <button class="outline small-btn" id="choose-apps">${chosen.length ? "Change apps" : "Choose apps"}</button>`;
  }
  if (!state.phoneApps) return `<p class="muted small">Reading the apps on this phone…</p>`;
  return `<div class="app-chooser">
      <input type="search" id="app-search" placeholder="Search apps" autocomplete="off">
      <div class="app-list" data-keep>${state.phoneApps
        .map(
          (a) => `<label class="app-row" data-name="${esc(a.name.toLowerCase())}">
            <img src="${a.icon}" alt="" width="32" height="32">
            <span>${esc(a.name)}</span>
            <input type="checkbox" class="switch" value="${esc(a.id)}" ${chosen.includes(a.id) ? "checked" : ""}>
          </label>`,
        )
        .join("")}</div>
      <button class="primary" id="apps-done">Done</button>
    </div>`;
}

function toggleSkippedApp(id: string, skip: boolean) {
  const list = state.options.bypassApps;
  if (skip && !list.includes(id)) {
    if (list.length >= MAX_SKIPPED.app) {
      state.skipError = "That's the most apps that can skip the VPN.";
      render();
      return;
    }
    list.push(id);
  }
  if (!skip) state.options.bypassApps = list.filter((x) => x !== id);
  // Saved without drawing the list again, so the place in it stays.
  saved.set("bypassApps", JSON.stringify(state.options.bypassApps));
}

function accountTab(): string {
  const account = state.account;
  if (!account) return "";
  return `
    <div class="account-grid">
      <div class="card list">
        <div class="row"><span><b>Plan</b></span><span class="value">${esc(planLabel(account))}</span></div>
        <div class="row"><span><b>Used this month</b></span><span class="value">${formatBytes(account.usage.bytes)}</span></div>
        <div class="row"><span><b>Traffic</b></span><span class="value">Unlimited</span></div>
        ${account.ips?.ipv4 ? `<div class="row"><span><b>Your IPv4</b></span><span class="value ip" data-keep>${esc(account.ips.ipv4)}</span></div>` : ""}
        <div class="row"><span><b>Your IPv6</b></span><span class="value ip" ${account.ips?.ipv6 ? "data-keep" : ""}>${
          account.ips?.ipv6 ? esc(account.ips.ipv6) : "Shared"
        }</span></div>
      </div>
      <div class="card usage-card" id="usage-card">
        <div class="card-label">Last 30 days</div>
        <div id="usage-chart">${usageChartHtml()}</div>
      </div>
    </div>
    <button class="danger-outline" id="sign-out">Sign out of this device</button>`;
}

/** Every message from CakeVPN, newest first: an inbox (announcements too). */
function messagesTab(): string {
  const account = state.account;
  const personal = (account?.inbox?.length ? account.inbox : (account?.messages ?? [])).map((m) => ({
    key: `m${m.id}`,
    id: m.id,
    everyone: false,
    text: m.text,
    kind: m.kind,
    createdAt: m.createdAt,
    open: !m.closedAt && !state.closedMessages.has(m.id),
  }));
  const everyone = allAnnouncements().map((a) => ({
    key: `a${a.id}`,
    id: a.id,
    everyone: true,
    text: a.text,
    kind: a.kind,
    createdAt: a.createdAt ?? 0,
    open: !state.closedAnnouncements.has(a.id) && a.id !== state.closedAnnouncement,
  }));
  const list = [...personal, ...everyone].sort((a, b) => b.createdAt - a.createdAt);
  if (!list.length) return `<p class="muted">No messages yet. When CakeVPN writes to you, it shows up here and as a notification.</p>`;
  const when = (seconds: number) =>
    seconds ? new Date(seconds * 1000).toLocaleString(locale(), { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
  return `<div class="inbox">${list
    .map(
      (m) => `<div class="card inbox-item ${m.open ? "unread" : ""} ${m.kind === "warning" ? "is-warning" : ""}">
        <div class="inbox-head">
          <span>${m.kind === "warning" ? "⚠️" : m.everyone ? "📣" : "✉️"}</span>
          ${m.everyone ? `<span class="muted small">To everyone</span>` : ""}
          <span class="muted small" data-keep>${esc(when(m.createdAt))}</span>
          ${m.open ? `<span class="inbox-new">New</span>` : ""}
        </div>
        <div class="inbox-text" data-keep>${esc(m.text)}</div>
        ${m.open ? `<button class="link inbox-read" data-id="${m.id}" data-everyone="${m.everyone ? 1 : 0}">Mark as read</button>` : ""}
      </div>`,
    )
    .join("")}</div>`;
}

/** "Report a problem": what the person writes, plus what the app knows, to the panel. */
function helpTab(): string {
  const r = state.report;
  if (r.sent) {
    return `<div class="card">
        <p><b>Thanks, your report was sent.</b></p>
        <p class="muted small">CakeVPN looks at it and may write back: replies show up in Messages and as a notification.</p>
        <button class="outline small-btn" id="report-another">Report something else</button>
      </div>`;
  }
  return `<div class="card report">
      <p class="muted small">Something not working? Say what happened and when. Your report goes to CakeVPN together with the details below, so the problem can be found faster.</p>
      <textarea id="report-text" rows="5" maxlength="1000" placeholder="What went wrong? For example: after opening my laptop, websites don't load.">${esc(r.text)}</textarea>
      <button class="link" id="report-show-details">${r.showDetails ? "Hide what is sent with it" : "See what is sent with it"}</button>
      ${r.showDetails ? `<pre class="report-details" data-keep>${esc(r.details || "…")}</pre>` : ""}
      <p class="muted small">No passwords, websites you visit or addresses are sent.</p>
      ${r.error ? `<div class="error">${esc(r.error)}</div>` : ""}
      <button class="primary" id="report-send" ${r.sending ? "disabled" : ""}>${r.sending ? "Sending…" : "Send report"}</button>
    </div>`;
}

/** What a report says about the app's state, besides what the computer adds. */
async function reportDetails(): Promise<string> {
  const ov = state.overview;
  const loc = state.account?.locations.find((l) => l.id === ov?.locationId) ?? chosenLocation();
  const lines = [
    `Screen: ${state.screen}${state.settingsTab ? ` (${state.settingsTab})` : ""}`,
    `Connection: ${tunnelState()}${loc ? ` to ${loc.name}${loc.city ? ` (${loc.city})` : ""}` : ""}${ov?.status?.connectedSince ? `, for ${Math.round(Date.now() / 1000 - ov.status.connectedSince)} s` : ""}`,
    `Plan: ${state.account?.plan.name ?? "-"}`,
    `Warning shown: ${ov?.banner?.message ?? "none"}`,
    `Last error shown: ${state.actionError || state.settingsError || ov?.status?.error || "none"}`,
    `Protection: ads ${state.options.blockAds ? "blocked" : "allowed"}, kill switch ${state.options.killSwitch ? "on" : "off"}, ${state.options.bypassDomains.length} sites and ${state.options.bypassApps.length} apps skip the VPN`,
    `Reconnect by itself: ${state.autoReconnect ? "on" : "off"} · Language: ${state.lang}`,
  ];
  if (state.helperProblem) lines.push(`Fix screen: ${state.helperProblem.kind} · ${state.helperProblem.detail}`);
  let system = "";
  try {
    system = await backend.problemDetails();
  } catch {
    system = "(the system details could not be read)";
  }
  return `${system}\n${lines.join("\n")}`;
}

async function sendReport() {
  const text = (($("#report-text") as HTMLTextAreaElement | null)?.value ?? state.report.text).trim();
  state.report.text = text;
  if (!text) {
    state.report.error = "Write what went wrong first.";
    render();
    return;
  }
  state.report.sending = true;
  state.report.error = "";
  render();
  try {
    state.report.details = await reportDetails();
    await backend.reportProblem(text, state.report.details);
    state.report = { text: "", details: "", showDetails: false, sending: false, sent: true, error: "" };
  } catch (e) {
    state.report.sending = false;
    state.report.error = asApiError(e).message;
  }
  render();
}

/** Opens Help, for the link on the fix screen. */
function openHelp() {
  state.settingsTab = "help";
  void openSettings();
}

function aboutTab(): string {
  const helperVersion = state.overview?.status?.version;
  return `
    <div class="card updates">
      <div class="row"><span><b>Version</b></span><span class="value" data-keep>${esc(state.appVersion)}</span></div>
      ${
        state.update
          ? `<button class="primary" id="settings-update" ${state.updating ? "disabled" : ""}>${
              state.updating ? esc(updatingText()) : esc(t("Update to {version}", { version: state.update.version }))
            }</button>
            ${state.updating ? `<div class="progress-track"><i id="settings-update-fill" style="width:${Math.round((state.updateProgress ?? 0) * 100)}%"></i></div>` : ""}`
          : `<button class="outline" id="check-update" ${state.updateMessage === "Checking…" ? "disabled" : ""}>Check for updates</button>`
      }
      ${state.updateMessage ? `<div class="muted small update-message">${esc(state.updateMessage)}</div>` : ""}
      <div class="muted small">CakeVPN also checks by itself a few times a day, and shows a banner when an update is ready.</div>
    </div>
    <div class="about muted small" data-keep>
      CakeVPN ${esc(state.appVersion)}${helperVersion ? ` · helper ${esc(helperVersion)}` : ""} · cakevpn.net
    </div>`;
}

function settingsPaneHtml(tab: SettingsTab): string {
  switch (tab) {
    case "general":
      return generalTab();
    case "connection":
      return connectionTab();
    case "notifications":
      return notificationsTab();
    case "protection":
      return protectionTab();
    case "skip":
      return skipTab();
    case "account":
      return accountTab();
    case "invites":
      return state.account && invitesOn(state.account) ? invitesHtml(state.account) : "";
    case "about":
      return aboutTab();
    case "messages":
      return messagesTab();
    case "help":
      return helpTab();
  }
}

function renderSettings() {
  const tabs = settingsTabs();
  if (!tabs.some((tab) => tab.id === state.settingsTab)) state.settingsTab = "general";
  const current = tabs.find((tab) => tab.id === state.settingsTab)!;
  app.innerHTML = `
    <header>
      <button class="icon-btn back" id="back" title="Back">‹</button>
      <div class="brand">Settings</div>
      <div class="head-right"></div>
    </header>
    <main class="settings-wide screen">
      <nav class="settings-nav" aria-label="Settings">
        ${tabs
          .map(
            (tab) => `<button class="nav-item ${tab.id === current.id ? "active" : ""}" data-tab="${tab.id}">
              <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">${TAB_ICONS[tab.id]}</svg><span>${tab.label}</span>
            </button>`,
          )
          .join("")}
      </nav>
      <section class="settings-pane" id="settings-pane">
        <h2>${current.label}</h2>
        ${settingsPaneHtml(current.id)}
      </section>
    </main>`;

  $("#back")!.addEventListener("click", closeSettings);
  app.querySelectorAll<HTMLButtonElement>(".nav-item").forEach((button) =>
    button.addEventListener("click", () => {
      state.settingsTab = button.dataset.tab as SettingsTab;
      saved.set("settingsTab", state.settingsTab);
      state.recordingShortcut = false;
      render();
      if (state.settingsTab === "connection") readNetwork();
      if (state.settingsTab === "account" && state.account) loadHistory();
    }),
  );

  // General
  $("#set-lang")?.addEventListener("change", (e) => {
    state.lang = (e.target as HTMLSelectElement).value;
    saved.set("lang", state.lang);
    applyLanguage();
    render();
    syncTray(true);
  });
  $("#theme")?.addEventListener("click", (e) => {
    const button = (e.target as HTMLElement).closest<HTMLButtonElement>(".seg");
    if (!button) return;
    state.theme = button.dataset.theme as Theme;
    saved.set("theme", state.theme);
    applyTheme();
    $("#theme")!.querySelectorAll(".seg").forEach((el) => el.classList.toggle("active", el === button));
  });
  $("#close")?.addEventListener("click", (e) => {
    const button = (e.target as HTMLElement).closest<HTMLButtonElement>(".seg");
    if (!button) return;
    state.closeToTray = button.dataset.close === "tray";
    saved.set("closeToTray", state.closeToTray ? "1" : "0");
    backend.setCloseToTray(state.closeToTray).catch(() => {});
    $("#close")!.querySelectorAll(".seg").forEach((el) => el.classList.toggle("active", el === button));
  });
  $("#set-autostart")?.addEventListener("change", async (e) => {
    const box = e.target as HTMLInputElement;
    state.settingsError = "";
    try {
      state.autostart = await backend.setAutostart(box.checked);
    } catch (err) {
      state.settingsError = asApiError(err).message;
    }
    box.checked = state.autostart;
    if (state.settingsError) render();
  });
  $("#shortcut-change")?.addEventListener("click", () => {
    state.recordingShortcut = true;
    state.shortcutError = "";
    render();
  });
  $("#shortcut-off")?.addEventListener("click", () => useShortcut(""));

  // Connection
  const toggle = (id: string, apply: (on: boolean) => void) =>
    $(id)?.addEventListener("change", (e) => apply((e.target as HTMLInputElement).checked));
  toggle("#set-autoconnect", (on) => {
    state.autoConnect = on;
    saved.set("autoConnect", on ? "1" : "0");
  });
  toggle("#set-reconnect", (on) => {
    state.autoReconnect = on;
    saved.set("autoReconnect", on ? "1" : "0");
  });
  toggle("#set-autowifi", (on) => {
    state.autoWifi = on;
    saved.set("autoWifi", on ? "1" : "0");
    state.declinedNetwork = "";
    if (on) checkPublicWifi();
  });
  $("#trust-here")?.addEventListener("click", () => {
    const name = state.network?.name;
    if (name && !state.trustedWifi.includes(name)) state.trustedWifi.push(name);
    saved.set("trustedWifi", JSON.stringify(state.trustedWifi));
    render();
  });
  app.querySelectorAll<HTMLButtonElement>(".trust-remove").forEach((button) =>
    button.addEventListener("click", () => {
      state.trustedWifi = state.trustedWifi.filter((n) => n !== button.dataset.name);
      saved.set("trustedWifi", JSON.stringify(state.trustedWifi));
      render();
    }),
  );

  // Notifications
  toggle("#set-notify-connection", (on) => {
    state.notifyConnection = on;
    saved.set("notifyConnection", on ? "1" : "0");
  });
  toggle("#set-notify-updates", (on) => {
    state.notifyUpdates = on;
    saved.set("notifyUpdates", on ? "1" : "0");
  });
  toggle("#set-notify-messages", (on) => {
    state.notifyMessages = on;
    saved.set("notifyMessages", on ? "1" : "0");
  });
  $("#test-notification")?.addEventListener("click", () =>
    backend.notify("CakeVPN", t("Notifications work. This is how CakeVPN tells you about your connection.")).catch(() => {}),
  );

  // Protection and Skip the VPN
  toggle("#set-ads", (on) => {
    state.options.blockAds = on;
    saveOptions();
  });
  toggle("#set-kill", (on) => {
    state.options.killSwitch = on;
    saveOptions();
  });
  $("#add-domain")?.addEventListener("submit", (e) => {
    e.preventDefault();
    addSkipped("domain", ($("#new-domain") as HTMLInputElement).value);
  });
  $("#add-app")?.addEventListener("submit", (e) => {
    e.preventDefault();
    addSkipped("app", ($("#new-app") as HTMLInputElement).value);
  });
  app.querySelectorAll<HTMLButtonElement>(".skip-remove").forEach((button) =>
    button.addEventListener("click", () => removeSkipped(button.dataset.kind as "domain" | "app", button.dataset.value!)),
  );
  $("#reconnect")?.addEventListener("click", reconnect);
  $("#report-text")?.addEventListener("input", (e) => (state.report.text = (e.target as HTMLTextAreaElement).value));
  $("#report-send")?.addEventListener("click", () => void sendReport());
  $("#report-another")?.addEventListener("click", () => {
    state.report.sent = false;
    render();
  });
  $("#report-show-details")?.addEventListener("click", async () => {
    state.report.showDetails = !state.report.showDetails;
    if (state.report.showDetails) {
      state.report.details = "";
      render();
      state.report.details = await reportDetails();
    }
    render();
  });
  // Android: choosing the apps that skip the VPN.
  $("#choose-apps")?.addEventListener("click", async () => {
    state.choosingApps = true;
    render();
    if (!state.phoneApps) {
      try {
        state.phoneApps = await backend.listApps();
      } catch (e) {
        state.skipError = asApiError(e).message;
        state.choosingApps = false;
      }
      render();
    }
  });
  $("#apps-done")?.addEventListener("click", () => {
    state.choosingApps = false;
    render();
  });
  $("#app-search")?.addEventListener("input", (e) => {
    const q = (e.target as HTMLInputElement).value.trim().toLowerCase();
    app.querySelectorAll<HTMLElement>(".app-row").forEach((row) => {
      row.hidden = !!q && !(row.dataset.name ?? "").includes(q);
    });
  });
  app.querySelectorAll<HTMLInputElement>(".app-row input").forEach((box) =>
    box.addEventListener("change", () => toggleSkippedApp(box.value, box.checked)),
  );
  document.querySelectorAll<HTMLButtonElement>(".inbox-read").forEach((button) =>
    button.addEventListener("click", () => {
      const id = Number(button.dataset.id);
      if (button.dataset.everyone === "1") {
        closeAnnouncement(id);
        render();
      } else closeMessage(id);
    }),
  );

  // Account and invites
  wireUsageChart();
  $("#sign-out")?.addEventListener("click", signOut);
  $("#make-invite")?.addEventListener("click", makeInvite);
  app.querySelectorAll<HTMLButtonElement>(".copy-code").forEach((button) =>
    button.addEventListener("click", () => copyCode(button)),
  );
  app.querySelectorAll<HTMLButtonElement>(".delete-code").forEach((button) =>
    button.addEventListener("click", () => deleteInvite(button.dataset.code!)),
  );

  // Updates
  $("#settings-update")?.addEventListener("click", installUpdate);
  $("#setup-again")?.addEventListener("click", installHelper);
  $("#check-update")?.addEventListener("click", async () => {
    state.updateMessage = "Checking…";
    render();
    await checkForUpdate(true);
    render();
  });
}

/** Keeps a shortcut the person pressed while "Change" was on. */
document.addEventListener("keydown", (e) => {
  if (!state.recordingShortcut || state.screen !== "settings") return;
  e.preventDefault();
  if (e.key === "Escape") {
    state.recordingShortcut = false;
    render();
    return;
  }
  const accelerator = acceleratorOf(e);
  if (accelerator) useShortcut(accelerator);
});

async function useShortcut(accelerator: string) {
  state.recordingShortcut = false;
  state.shortcutError = "";
  try {
    await backend.setShortcut(accelerator || null);
    state.shortcut = accelerator;
    saved.set("shortcut", accelerator);
  } catch (e) {
    state.shortcutError = asApiError(e).message;
    // The one that worked before stays.
    backend.setShortcut(state.shortcut || null).catch(() => {});
  }
  if (state.screen === "settings") render();
}

// ---------- protection settings ----------

const MAX_SKIPPED = { domain: 100, app: 50 };

function saveOptions() {
  saved.set("blockAds", state.options.blockAds ? "1" : "0");
  saved.set("killSwitch", state.options.killSwitch ? "1" : "0");
  saved.set("bypassDomains", JSON.stringify(state.options.bypassDomains));
  saved.set("bypassApps", JSON.stringify(state.options.bypassApps));
  state.skipError = "";
  if (state.screen === "settings") render();
}

/** The settings changed since this connection was made. */
function optionsChanged(): boolean {
  return tunnelState() === "connected" && !!state.appliedOptions && state.appliedOptions !== JSON.stringify(state.options);
}

/** "https://www.MyBank.com/login" → "mybank.com"; "" when it isn't a website name. */
function cleanDomain(text: string): string {
  const name = text
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, "")
    .replace(/[/?#:].*$/, "")
    .replace(/^www\./, "")
    .replace(/\.$/, "");
  const labels = name.split(".");
  const ok =
    name.length <= 253 &&
    labels.length >= 2 &&
    labels.every((l) => /^[a-z0-9-]{1,63}$/.test(l) && !l.startsWith("-") && !l.endsWith("-"));
  return ok ? name : "";
}

/** A program's file name, never a path. */
function cleanApp(text: string): string {
  const name = text.trim();
  return name.length > 0 && name.length <= 100 && /^[\p{L}\p{N} ._+()-]+$/u.test(name) ? name : "";
}

function addSkipped(kind: "domain" | "app", text: string) {
  const list = kind === "domain" ? state.options.bypassDomains : state.options.bypassApps;
  const value = kind === "domain" ? cleanDomain(text) : cleanApp(text);
  if (!value) {
    state.skipError =
      kind === "domain"
        ? "Type a website name like mybank.com."
        : `Type the app's name like ${isWindows ? "steam.exe" : "Steam"}, without the folder it is in.`;
    render();
    return;
  }
  if (list.length >= MAX_SKIPPED[kind]) {
    state.skipError = `That's the most ${kind === "domain" ? "websites" : "apps"} that can skip the VPN.`;
    render();
    return;
  }
  if (!list.some((x) => x.toLowerCase() === value.toLowerCase())) list.push(value);
  saveOptions();
}

function removeSkipped(kind: "domain" | "app", value: string) {
  if (kind === "domain") state.options.bypassDomains = state.options.bypassDomains.filter((x) => x !== value);
  else state.options.bypassApps = state.options.bypassApps.filter((x) => x !== value);
  saveOptions();
}

function skipListHtml(kind: "domain" | "app", list: string[]): string {
  if (!list.length) return "";
  const chips = list
    .map((value) => {
      const extra = kind === "domain" ? companionsOf(value) : [];
      const more = extra.length ? `<small class="chip-more" title="${esc(extra.join(", "))}">+${extra.length}</small>` : "";
      return `<span class="chip">${kind === "app" ? "▣ " : ""}${esc(value)}${more}<button class="skip-remove" data-kind="${kind}" data-value="${esc(value)}" title="Remove" aria-label="Remove ${esc(value)}">×</button></span>`;
    })
    .join("");
  const related = kind === "domain" && list.some((d) => companionsOf(d).length);
  return `<div class="skip-list">${chips}</div>${
    related
      ? `<p class="muted small">Sites marked +N also load from other addresses (like YouTube's videos); those skip the VPN with them.</p>`
      : ""
  }`;
}

/** Connects again to the same location, so new settings take effect. */
async function reconnect() {
  const id = state.overview?.locationId ?? chosenLocation()?.id;
  if (!id) return;
  if (state.busy) return;
  expectChange();
  state.dropped = false;
  state.busy = true;
  state.reconnectError = "";
  render();
  try {
    await connectTo(id);
  } catch (e) {
    const err = asApiError(e);
    if (err.message.startsWith("update_required")) connectFailed(e);
    else state.reconnectError = err.message;
  }
  state.busy = false;
  await refreshOverview();
  render();
}

// ---------- usage graph ----------

async function loadHistory() {
  try {
    state.history = await backend.usageHistory();
    state.historyError = "";
  } catch (e) {
    state.historyError = asApiError(e).message;
  }
  const chart = $("#usage-chart");
  if (chart && state.screen === "settings") {
    chart.innerHTML = usageChartHtml();
    wireUsageChart();
  }
}

function dayLabel(day: string, long = false): string {
  const date = new Date(`${day}T00:00:00`);
  return date.toLocaleDateString(locale(), long ? { weekday: "short", day: "numeric", month: "short" } : { day: "numeric", month: "short" });
}

/**
 * One column per day. A single series needs no legend; the peak is labeled,
 * pointing at a day shows it in the line above, and the list has every value.
 */
function usageChartHtml(): string {
  const days = state.history;
  if (!days) {
    return `<p class="muted small">${state.historyError ? esc(state.historyError) : "Loading…"}</p>`;
  }
  const total = days.reduce((sum, d) => sum + d.bytes, 0);
  if (total === 0) {
    return `<p class="muted small">Nothing used in the last 30 days yet.</p>`;
  }
  const W = 300;
  const H = 96;
  const top = 16; // room for the peak's label
  const slot = W / days.length;
  const width = Math.min(8, slot - 2); // thin columns, 2px of card between them
  const peak = Math.max(...days.map((d) => d.bytes));
  const peakIndex = days.findIndex((d) => d.bytes === peak);
  const columns = days
    .map((d, i) => {
      const x = i * slot + (slot - width) / 2;
      const h = d.bytes > 0 ? Math.max(2, ((H - top) * d.bytes) / peak) : 0;
      const r = Math.min(3, h, width / 2);
      const y = H - h;
      // Rounded at the top, square on the baseline.
      const bar =
        h > 0
          ? `<path class="bar" d="M${x},${H} V${y + r} Q${x},${y} ${x + r},${y} H${x + width - r} Q${x + width},${y} ${x + width},${y + r} V${H} Z"/>`
          : "";
      return `<g class="day" data-i="${i}">${bar}<rect class="hit" x="${i * slot}" y="0" width="${slot}" height="${H}"/></g>`;
    })
    .join("");
  // The peak's value sits on its cap, kept inside the plot at the edges.
  const peakX = Math.min(W - 28, Math.max(28, peakIndex * slot + slot / 2));
  const rows = [...days]
    .reverse()
    .filter((d) => d.bytes > 0)
    .map((d) => `<div class="row"><span>${esc(dayLabel(d.day, true))}</span><span class="value">${formatBytes(d.bytes)}</span></div>`)
    .join("");
  return `
    <div class="usage-head"><b id="usage-value">${formatBytes(total)}</b><span class="muted small" id="usage-when">in the last 30 days</span></div>
    <div class="usage-plot">
      <svg viewBox="0 0 ${W} ${H + 1}" role="img" aria-label="Data used per day over the last 30 days; ${formatBytes(total)} in total">
        <text class="peak" x="${peakX}" y="${top - 5}" text-anchor="middle">${formatBytes(peak)}</text>
        ${columns}
        <line class="base" x1="0" y1="${H + 0.5}" x2="${W}" y2="${H + 0.5}"/>
      </svg>
    </div>
    <div class="usage-axis muted small"><span>${esc(dayLabel(days[0].day))}</span><span>Today</span></div>
    <button class="link" id="usage-toggle">${state.historyList ? "Hide the numbers" : "Show the numbers"}</button>
    ${state.historyList ? `<div class="usage-list list">${rows}</div>` : ""}`;
}

function wireUsageChart() {
  const plot = document.querySelector<HTMLElement>(".usage-plot");
  const days = state.history;
  $("#usage-toggle")?.addEventListener("click", () => {
    state.historyList = !state.historyList;
    const chart = $("#usage-chart");
    if (chart) {
      chart.innerHTML = usageChartHtml();
      wireUsageChart();
    }
  });
  if (!plot || !days) return;
  const total = days.reduce((sum, d) => sum + d.bytes, 0);
  // Pointing at a day puts it in the line above the plot, where the total was.
  const show = (group: Element) => {
    const d = days[Number((group as HTMLElement).dataset.i)];
    plot.querySelectorAll(".day.on").forEach((g) => g.classList.remove("on"));
    group.classList.add("on");
    setText("#usage-value", formatBytes(d.bytes));
    setText("#usage-when", `on ${dayLabel(d.day, true)}`);
  };
  const hide = () => {
    plot.querySelectorAll(".day.on").forEach((g) => g.classList.remove("on"));
    setText("#usage-value", formatBytes(total));
    setText("#usage-when", "in the last 30 days");
  };
  plot.querySelectorAll(".day").forEach((group) => {
    group.addEventListener("pointerenter", () => show(group));
    group.addEventListener("click", () => show(group));
  });
  plot.addEventListener("pointerleave", hide);
}

function invitesHtml(account: Account): string {
  const r = account.referral;
  const capped = account.plan.mbps > 0;
  const full = r.invites.length >= r.maxFriends;
  const friends = Math.min(r.friends, r.maxFriends);
  const rows = [...r.invites]
    .reverse()
    .map(
      (i) => `
        <div class="invite-row ${i.code === state.newInvite ? "new" : ""}">
          <span class="invite-code">${esc(i.code)}</span>
          <span class="tag ${i.joined ? "joined" : "waiting"}">${i.joined ? "Joined" : "Not used yet"}</span>
          <button class="copy-code" data-code="${esc(i.code)}">Copy</button>
          ${
            i.joined
              ? ""
              : `<button class="delete-code ${state.confirmDelete === i.code ? "confirm" : ""}" data-code="${esc(i.code)}" ${
                  state.inviteBusy ? "disabled" : ""
                }>${state.confirmDelete === i.code ? "Delete?" : "Delete"}</button>`
          }
        </div>`,
    )
    .join("");
  return `
      <div class="card invites" id="invites">
        ${
          capped
            ? `<div class="invite-head">
                 <div><b>+${r.bonusMbps} Mbps ${infoTip(moreSpeedTip(account))}</b><small>${friends} of ${r.maxFriends} friends joined</small></div>
                 <div class="progress"><i style="width:${(friends / Math.max(1, r.maxFriends)) * 100}%"></i></div>
               </div>
               <p class="muted small">Each friend who signs in with your invite code gives you +${r.mbpsPerFriend} Mbps, up to ${r.maxFriends} friends. They get their own free CakeVPN.</p>`
            : `<p class="muted small">You already have the fastest plan, so invites don't add speed, but your friends still get their own free CakeVPN.</p>`
        }
        ${state.inviteError ? `<div class="error">${esc(state.inviteError)}</div>` : ""}
        <button class="primary" id="make-invite" ${full || state.inviteBusy ? "disabled" : ""}>${
          full ? `You've made all ${r.maxFriends} invites` : state.inviteBusy ? "Making a code…" : "Create invite code"
        }</button>
        ${rows ? `<div class="invite-list">${rows}</div>` : ""}
      </div>`;
}

// ---------- language ----------

function applyLanguage() {
  setLanguage(pickLanguage(state.lang));
  watch(app);
}

// ---------- tray menu ----------

let trayShown = "";

/** Keeps the tray menu in step: the status, Connect/Disconnect, and the locations to pick from. */
function syncTray(force = false) {
  const account = state.account;
  // What the big button shows, so a connect still being set up reads "Connecting…" and offers Disconnect.
  const tstate = shownState();
  const connectedTo = account?.locations.find((l) => l.id === state.overview?.locationId);
  const on = tstate === "connected" || tstate === "connecting";
  const status =
    tstate === "connected" && connectedTo
      ? t("Connected · {place}", { place: connectedTo.name })
      : tstate === "connecting"
        ? t("Connecting…")
        : tstate === "disconnecting"
          ? t("Disconnecting…")
          : t("Not connected");
  const locations = account
    ? [
        { id: "best", name: t("Best location"), chosen: state.choice === "best", enabled: true },
        ...account.locations.map((l) => ({ id: l.id, name: l.name, chosen: state.choice === l.id, enabled: l.online })),
      ]
    : [];
  const model = {
    status,
    toggle: on ? t("Disconnect") : t("Connect"),
    locationsLabel: t("Location"),
    locations,
    open: t("Open CakeVPN"),
    quit: t("Quit CakeVPN"),
    tooltip: `CakeVPN · ${status}`,
  };
  const json = JSON.stringify(model);
  if (!force && json === trayShown) return;
  trayShown = json;
  backend.setTray(model).catch(() => {});
}

/** The tray menu and the keyboard shortcut do what the window's own buttons do. */
async function trayAction(action: string) {
  if (!state.account || state.screen === "setup") return;
  if (action === "toggle") return togglePower();
  if (state.busy) return;
  const id = action.startsWith("loc:") ? action.slice(4) : "";
  if (!id) return;
  await chooseLocation(id);
  if (tunnelState() === "disconnected" || tunnelState() === "failed") await togglePower();
}

// ---------- notifications ----------

/** A desktop notification, only while the window isn't in front (then the window shows it). */
function notifyUser(kind: "connection" | "update", title: string, body: string) {
  if (kind === "connection" && !state.notifyConnection) return;
  if (kind === "update" && !state.notifyUpdates) return;
  if (windowInFront()) return;
  backend.notify(title, body).catch(() => {});
}

// ---------- the connection by itself ----------

/** The next change of the tunnel was asked for, by the person or by CakeVPN: it isn't a drop. */
function expectChange() {
  state.expectedUntil = Date.now() + 20_000;
}

/**
 * Notices the tunnel dropping by itself, says so, and brings it back when
 * "Reconnect by itself" is on (at most 3 times in 5 minutes).
 * `helperRestarted`: the background service started over since the last
 * check (it crashed, or Windows restarted it), taking the tunnel with it.
 */
function watchConnection(before: string, after: string, helperRestarted: boolean) {
  if (after === "connected") {
    if (state.overview?.locationId) state.lastConnectedId = state.overview.locationId;
    // Connected after all: an error from an earlier try is over.
    if (before !== "connected") state.actionError = "";
    if (state.dropped && before !== "connected") {
      state.dropped = false;
      const place = state.account?.locations.find((l) => l.id === state.overview?.locationId)?.name ?? "";
      notifyUser("connection", t("CakeVPN is connected again"), place ? t("Connected to {place}.", { place }) : "");
    }
    return;
  }
  if (before !== "connected" || Date.now() < state.expectedUntil) return;
  // Turned off from Android's Quick Settings (or by Android): meant.
  if (state.overview?.stoppedOutside) return;
  // The service only says "disconnected" when it was asked to turn the VPN
  // off. That is never a drop to bring back, whoever asked; only a tunnel
  // that failed, or a service that went away or started over, is. (When
  // sing-box itself stops, the service says "failed".)
  if (after === "disconnected" && state.overview?.helper !== "missing" && !helperRestarted) return;
  state.dropped = true;
  const coming = state.autoReconnect || state.options.killSwitch;
  notifyUser(
    "connection",
    t("The VPN connection dropped"),
    coming ? t("CakeVPN is connecting again.") : t("Open CakeVPN to connect again."),
  );
  if ((after === "failed" || after === "disconnected") && state.autoReconnect) reconnectSoon();
}

let reconnectTimer: number | undefined;

/**
 * Brings a dropped connection back, and keeps trying until it is up (or the
 * person turns the VPN off): at most 3 tries in 5 minutes, so a location
 * that is down isn't asked again and again.
 */
function reconnectSoon(delay = 3000) {
  clearTimeout(reconnectTimer);
  reconnectTimer = window.setTimeout(async () => {
    const tstate = tunnelState();
    const id = state.lastConnectedId || chosenLocation()?.id;
    if (!state.dropped || !state.autoReconnect || !state.account || !id || tstate === "connected") return;
    // Something else is connecting right now: look again once it's done.
    if (state.busy || tstate === "connecting") return reconnectSoon(5000);
    const now = Date.now();
    state.reconnects = state.reconnects.filter((at) => now - at < 5 * 60_000);
    if (state.reconnects.length >= 3) return reconnectSoon(state.reconnects[0] + 5 * 60_000 - now);
    state.reconnects.push(now);
    expectChange();
    state.busy = true;
    state.pending = "connect";
    if (state.screen === "home") updateHome();
    try {
      await connectTo(id);
    } catch {
      /* tried again below */
    }
    state.busy = false;
    await refreshOverview();
    state.pending = "";
    if (state.screen === "home") updateHome();
    if (state.dropped && tunnelState() !== "connected") reconnectSoon(10_000);
  }, Math.max(delay, 1000));
}

/** A connect that didn't work: an app too old for the panel goes to the update screen, anything else shows under the button. */
function connectFailed(e: unknown) {
  const err = asApiError(e);
  if (err.message.startsWith("update_required")) {
    void enterForcedUpdate(err.message.split(":")[1] ?? "");
    return;
  }
  state.actionError = err.message;
}

/** Reads the network this computer is on (for Settings and for public Wi-Fi). */
async function readNetwork() {
  try {
    state.network = await backend.currentNetwork();
  } catch {
    state.network = null;
  }
  if (state.screen === "settings" && state.settingsTab === "connection") render();
}

/** On a Wi-Fi that isn't trusted, turns the VPN on by itself (once per network, if the person turns it off again). */
async function checkPublicWifi() {
  if (!state.autoWifi || !state.account || state.busy || state.overview?.helper !== "ok") return;
  let net;
  try {
    net = await backend.currentNetwork();
  } catch {
    return;
  }
  state.network = net;
  // Reading the Wi-Fi can miss it for a moment, so leaving it doesn't
  // forget that the VPN was turned off there; another Wi-Fi does.
  if (!net.onWifi) return;
  const key = net.name ?? "?";
  // Turned off by the person on this Wi-Fi: it stays off here. Windows
  // doesn't always tell the Wi-Fi's name, so a name that comes and goes
  // isn't another network: only a different name is (and a name first
  // seen after an unknown one is taken as this same network).
  if (state.declinedNetwork === "?" && net.name) state.declinedNetwork = net.name;
  else if (state.declinedNetwork && net.name && state.declinedNetwork !== net.name) state.declinedNetwork = "";
  if ((net.name && state.trustedWifi.includes(net.name)) || state.declinedNetwork) return;
  if (tunnelState() !== "disconnected" || state.busy) return;
  const loc = chosenLocation();
  if (!loc) return;
  state.declinedNetwork = key;
  expectChange();
  state.busy = true;
  state.pending = "connect";
  if (state.screen === "home") updateHome();
  try {
    if (await connectTo(loc.id)) {
      notifyUser(
        "connection",
        t("CakeVPN turned on"),
        net.name ? t("{wifi} is a public Wi-Fi, so the VPN is on.", { wifi: net.name }) : t("This Wi-Fi isn't trusted, so the VPN is on."),
      );
    }
  } catch {
    /* tried once on this network */
  }
  state.busy = false;
  await refreshOverview();
  state.pending = "";
  if (state.screen === "home") updateHome();
}

// ---------- actions ----------

function setScreen(screen: Screen) {
  if (state.screen === screen) return;
  state.recordingShortcut = false;
  state.screen = screen;
  render();
}

async function openSettings(toInvites = false) {
  try {
    const info = await backend.settingsInfo();
    state.autostart = info.autostart;
    state.appVersion = info.version;
  } catch {
    /* show the page anyway */
  }
  state.settingsError = "";
  state.inviteError = "";
  state.skipError = "";
  if (toInvites) state.settingsTab = "invites";
  state.recordingShortcut = false;
  // Android's back button goes back through the page's history, so
  // Settings adds a step to it: back then closes Settings, not the app.
  if (isAndroid && state.screen !== "settings") history.pushState({ settings: true }, "");
  setScreen("settings");
  // The usage graph is only asked for while its tab is open.
  if (state.settingsTab === "account" && state.account) loadHistory();
  if (state.settingsTab === "connection") readNetwork();
}

async function checkForUpdate(fromButton = false) {
  state.last.update = Date.now();
  try {
    const found = await backend.checkUpdate();
    state.update = found ? { version: found.version } : null;
    if (found && state.notifiedUpdate !== found.version) {
      state.notifiedUpdate = found.version;
      notifyUser("update", t("CakeVPN {version} is ready", { version: found.version }), t("Open CakeVPN to install it."));
    }
    state.updateMessage = fromButton && !found ? "You have the newest version." : "";
  } catch (e) {
    state.updateMessage = fromButton ? asApiError(e).message : "";
  }
  if (state.screen === "home") updateHome();
}

/** "Downloading the update… 45%", then "Installing…" once it is all there. */
function updatingText(): string {
  const p = state.updateProgress;
  if (p === null) return "Downloading the update…";
  return p >= 1 ? "Installing the update…" : `Downloading the update… ${Math.round(p * 100)}%`;
}

/** Shows the download's progress where the update was started, without redrawing the screen. */
function drawUpdateProgress() {
  if (state.screen === "home") return updateHome();
  if (state.screen === "forced") {
    const fill = $("#forced-fill") as HTMLElement | null;
    if (fill) fill.style.width = `${Math.round((state.updateProgress ?? 0) * 100)}%`;
    const button = $("#forced-update");
    if (button) button.textContent = updatingText();
    return;
  }
  const fill = $("#settings-update-fill") as HTMLElement | null;
  if (fill) fill.style.width = `${Math.round((state.updateProgress ?? 0) * 100)}%`;
  const button = $("#settings-update");
  if (button) button.textContent = updatingText();
}

/** The VPN was on when an update started: CakeVPN connects again once the new version opens. */
const RESUME_KEY = "resumeAfterUpdate";
const RESUME_WITHIN = 10 * 60_000;

/** Where to connect again after an update, if one was just installed while connected (read once). */
function takeResume(): string {
  let resume: { id?: string; at?: number } = {};
  try {
    resume = JSON.parse(saved.get(RESUME_KEY) || "{}");
  } catch {
    resume = {};
  }
  saved.set(RESUME_KEY, "");
  return resume.id && Date.now() - (resume.at ?? 0) < RESUME_WITHIN ? resume.id : "";
}

/**
 * The panel asked this app to update itself (unlike a forced update, it
 * keeps working meanwhile): a computer installs it in the background and
 * connects again afterwards; a phone, where nothing installs by itself,
 * shows its update button.
 */
function updateIfAsked() {
  const want = state.account?.updateTo;
  if (!want || state.updating || state.screen === "forced" || state.screen === "setup") return;
  if (isAndroid) {
    if (!state.update) {
      state.update = { version: want };
      if (state.screen === "home") updateHome();
    }
    return;
  }
  // The same version tried lately and this one still runs: not again and again.
  let tried: { version?: string; at?: number } = {};
  try {
    tried = JSON.parse(saved.get("askedUpdateTried") || "{}");
  } catch {
    tried = {};
  }
  if (tried.version === want && Date.now() - (tried.at ?? 0) < 30 * 60_000) return;
  saved.set("askedUpdateTried", JSON.stringify({ version: want, at: Date.now() }));
  state.update = { version: want };
  void installUpdate();
}

async function installUpdate() {
  // The update turns the VPN off first; that isn't a dropped connection.
  expectChange();
  // On a computer CakeVPN restarts with the new version: the VPN comes back on then.
  const tstate = tunnelState();
  if (!isAndroid && (tstate === "connected" || tstate === "connecting")) {
    saved.set(RESUME_KEY, JSON.stringify({ id: state.overview?.locationId ?? chosenLocation()?.id, at: Date.now() }));
  }
  state.updating = true;
  state.updateMessage = "";
  state.updateProgress = null;
  if (state.screen === "home") updateHome();
  else render();
  const watch = setInterval(async () => {
    try {
      const p = await backend.updateProgress();
      if (p && p.total > 0) state.updateProgress = Math.min(1, p.downloaded / p.total);
      drawUpdateProgress();
    } catch {
      /* the bar just stays where it is */
    }
  }, 400);
  try {
    // CakeVPN restarts by itself once the update is installed.
    await backend.installUpdate();
    if (isAndroid) {
      clearInterval(watch);
      state.updating = false;
      state.updateMessage = `The download opened in your browser. Open it when it's done to install CakeVPN ${state.update?.version ?? ""}.`;
      if (state.screen === "home") updateHome();
      else render();
    }
  } catch (e) {
    clearInterval(watch);
    saved.set(RESUME_KEY, "");
    state.updating = false;
    state.updateMessage = asApiError(e).message;
    state.actionError = state.screen === "home" ? state.updateMessage : state.actionError;
    if (state.screen === "home") updateHome();
    else render();
  }
}

async function makeInvite() {
  if (state.inviteBusy) return;
  state.inviteBusy = true;
  state.inviteError = "";
  render();
  try {
    const before = new Set(state.account?.referral.invites.map((i) => i.code));
    state.account = await backend.createInvite();
    state.newInvite = state.account.referral.invites.find((i) => !before.has(i.code))?.code ?? "";
  } catch (e) {
    state.inviteError = asApiError(e).message;
  }
  state.inviteBusy = false;
  render();
}

let confirmTimer: number | undefined;

/** The first press asks "Delete?"; a second press within 4 seconds deletes. */
async function deleteInvite(code: string) {
  clearTimeout(confirmTimer);
  if (state.confirmDelete !== code) {
    state.confirmDelete = code;
    render();
    confirmTimer = window.setTimeout(() => {
      state.confirmDelete = "";
      if (state.screen === "settings") render();
    }, 4000);
    return;
  }
  state.confirmDelete = "";
  if (state.inviteBusy) return;
  state.inviteBusy = true;
  state.inviteError = "";
  render();
  try {
    state.account = await backend.deleteInvite(code);
  } catch (e) {
    state.inviteError = asApiError(e).message;
  }
  state.inviteBusy = false;
  render();
}

async function copyCode(button: HTMLButtonElement) {
  const code = button.dataset.code!;
  try {
    await navigator.clipboard.writeText(code);
  } catch {
    // Older webviews: copy through a hidden text box.
    const box = document.createElement("textarea");
    box.value = code;
    document.body.appendChild(box);
    box.select();
    document.execCommand("copy");
    box.remove();
  }
  button.textContent = "Copied!";
  button.classList.add("done");
  setTimeout(() => {
    button.textContent = "Copy";
    button.classList.remove("done");
  }, 1500);
}

function closeSettings() {
  // Closed with its own button: take back the history step it added.
  if (isAndroid && history.state?.settings) {
    history.back();
    return; // the back step lands in the listener below, which closes it
  }
  setScreen(state.account ? "home" : "code");
}

window.addEventListener("popstate", () => {
  if (state.screen === "settings") setScreen(state.account ? "home" : "code");
});

async function submitCode(code: string) {
  if (state.busy || state.lockedUntil > Date.now()) return;
  state.busy = true;
  state.codeError = "";
  render();
  try {
    state.account = await backend.redeem(code);
    state.codeNotice = "";
    state.offline = false;
    state.offlineMisses = 0;
    state.screen = "home";
    refreshPings();
    void newsLoop();
  } catch (e) {
    const err = asApiError(e);
    if (err.error === "update_required") {
      state.busy = false;
      void enterForcedUpdate(err.version ?? "");
      return;
    }
    if (err.error === "locked" && err.retryAfter) {
      state.lockedUntil = Date.now() + err.retryAfter * 1000;
    } else if (err.error === "wrong_code" && err.triesLeft != null) {
      state.codeError =
        err.triesLeft === 1 ? "That code is not valid. 1 try left." : `That code is not valid. ${err.triesLeft} tries left.`;
    } else {
      state.codeError = err.message;
    }
  }
  state.busy = false;
  await refreshOverview();
  render();
}

/**
 * Connects with the protection settings as they are now. When the button
 * was pressed again meanwhile (see togglePower), the VPN is turned off as
 * soon as the connect is through.
 */
async function connectTo(locationId: string): Promise<boolean> {
  // The settings as they are now: switches flipped while this connects
  // are new settings, for which "Reconnect now" is offered.
  const sent = JSON.stringify(state.options);
  state.cancelConnect = false;
  let failure: unknown = null;
  try {
    const options = JSON.parse(sent) as ConnectOptions;
    // A skipped site's videos and files come from other addresses too (see skip.ts).
    options.bypassDomains = withCompanions(options.bypassDomains, MAX_SKIPPED.domain);
    await backend.connect(locationId, options);
  } catch (e) {
    failure = e;
  }
  if (state.cancelConnect) {
    state.cancelConnect = false;
    expectChange();
    await backend.disconnect().catch(() => {});
    return false;
  }
  if (failure) throw failure;
  state.appliedOptions = sent;
  state.speedTest = { phase: "", down: null, up: null, error: "" };
  return true;
}

/** "Ads blocked · Kill switch on · 2 skip the VPN", for the connection as it was made. */
function protectionText(): string {
  let applied: ConnectOptions;
  try {
    applied = JSON.parse(state.appliedOptions || "null") ?? state.options;
  } catch {
    applied = state.options;
  }
  const skipped = applied.bypassDomains.length + applied.bypassApps.length;
  return [
    applied.blockAds && t("Ads blocked"),
    applied.killSwitch && t("Kill switch on"),
    skipped === 1 && t("1 skips the VPN"),
    skipped > 1 && t("{n} skip the VPN", { n: skipped }),
  ]
    .filter(Boolean)
    .join(" · ");
}

function formatMbps(mbps: number): string {
  return `${mbps >= 100 ? Math.round(mbps) : mbps.toFixed(1)} Mbps`;
}

/** Messages this person hasn't closed yet. */
function openMessages() {
  return (state.account?.messages ?? []).filter((m) => !state.closedMessages.has(m.id));
}

/** The panel's messages for this person, until they close each one. */
function drawMessages() {
  const box = $("#personal-messages");
  if (!box) return;
  const list = openMessages();
  const key = list.map((m) => `${m.id}:${m.kind}:${m.text}`).join("|");
  if (key === state.shownMessages) return;
  state.shownMessages = key;
  box.innerHTML = list
    .map(
      (m) => `<div class="announce personal ${m.kind === "warning" ? "is-warning" : ""}">
        <span class="announce-icon">${m.kind === "warning" ? "⚠️" : "✉️"}</span>
        <span class="announce-text"><b>Message from CakeVPN</b><span class="message-body" data-keep>${esc(m.text)}</span></span>
        <button class="message-close" data-id="${m.id}" title="Close" aria-label="Close this message">×</button>
      </div>`,
    )
    .join("");
}

async function closeMessage(id: number) {
  state.closedMessages.add(id);
  saved.set("closedMessages", JSON.stringify([...state.closedMessages].slice(-100).map(String)));
  updateHome();
  if (state.screen === "settings" && state.settingsTab === "messages") render();
  try {
    await backend.closeMessage(id);
  } catch {
    /* it stays closed here; the server hears of it at the next account check */
  }
}

/** Messages closed here that the server still has as open (the close got lost on the way): tells it again. */
function resendClosedMessages() {
  for (const m of state.account?.messages ?? []) {
    if (state.closedMessages.has(m.id)) backend.closeMessage(m.id).catch(() => {});
  }
}

/**
 * A notification for each message not seen before (on a computer: the
 * page keeps running in the tray; on a phone the app does it by itself).
 */
function notifyNewMessages() {
  const messages = state.account?.messages ?? [];
  const fresh = messages.filter((m) => !state.notifiedMessages.has(m.id));
  fresh.forEach((m) => state.notifiedMessages.add(m.id));
  if (fresh.length) saved.set("notifiedMessages", JSON.stringify([...state.notifiedMessages].slice(-50).map(String)));
  const news = allAnnouncements().filter((a) => !state.notifiedAnnouncements.has(a.id));
  news.forEach((a) => state.notifiedAnnouncements.add(a.id));
  if (news.length) saved.set("notifiedAnnouncements", JSON.stringify([...state.notifiedAnnouncements].slice(-100).map(String)));
  // Android shows these from the app itself (see phone.rs), also when the page sleeps.
  if (isAndroid || !state.notifyMessages) return;
  for (const m of fresh.reverse()) {
    if (m.notify !== false) backend.notify(t("Message from CakeVPN"), m.text).catch(() => {});
  }
  for (const a of news.reverse()) {
    if (a.notify) backend.notify("CakeVPN", a.text).catch(() => {});
  }
}

/** The panel's announcements for this app (older panels send just one). */
function allAnnouncements(): Announcement[] {
  const account = state.account;
  if (account?.announcements) return account.announcements;
  return account?.announcement ? [account.announcement] : [];
}

function openAnnouncements(): Announcement[] {
  return allAnnouncements().filter((a) => !state.closedAnnouncements.has(a.id) && a.id !== state.closedAnnouncement);
}

/** Each announcement at the top, until this person closes it. */
function drawAnnouncements() {
  const box = $("#announcements");
  if (!box) return;
  const list = openAnnouncements();
  const key = list.map((a) => `${a.id}:${a.kind}:${a.text}`).join("|");
  if (key === state.shownAnnouncements) return;
  state.shownAnnouncements = key;
  box.innerHTML = list
    .map(
      (a) => `<div class="announce ${a.kind === "warning" ? "is-warning" : ""}">
        <span class="announce-icon">${a.kind === "warning" ? "⚠️" : "📣"}</span>
        <span class="announce-text" data-keep>${esc(a.text)}</span>
        <button class="announce-close" data-id="${a.id}" title="Close" aria-label="Close this message">×</button>
      </div>`,
    )
    .join("");
}

function closeAnnouncement(id: number) {
  state.closedAnnouncements.add(id);
  saved.set("closedAnnouncements", JSON.stringify([...state.closedAnnouncements].slice(-100).map(String)));
  updateHome();
}

/** Moves the speed test's bar to `percent` over `seconds`. */
/** Download, then upload. The server allows one test a minute and a few a day. */
async function runSpeedTest() {
  if (state.speedTest.phase) return;
  // The bar under it only shows that the test is running (see styles.css):
  // how long each part takes isn't known beforehand.
  state.speedTest = { phase: "down", down: null, up: null, error: "" };
  updateHome();
  try {
    state.speedTest.down = await backend.speedTestDownload();
    state.speedTest.phase = "up";
    updateHome();
    state.speedTest.up = await backend.speedTestUpload();
  } catch (e) {
    state.speedTest.error = asApiError(e).message;
  }
  state.speedTest.phase = "";
  updateHome();
}

async function togglePower() {
  // Pressed while a connect is still being set up: cancel it. The button
  // says so at once, and connectTo turns the VPN off when its part is done.
  if (state.busy) {
    if (state.pending === "connect") {
      state.cancelConnect = true;
      state.pending = "disconnect";
      state.dropped = false;
      if (!state.network || state.network.onWifi) state.declinedNetwork = state.network?.name ?? "?";
      expectChange();
      updateHome();
    }
    return;
  }
  const tstate = tunnelState();
  expectChange();
  state.dropped = false;
  // Turned off on a public Wi-Fi: it stays off there.
  // (Not read yet counts as this Wi-Fi too, so it can't come back on by itself.)
  if ((tstate === "connected" || tstate === "connecting") && (!state.network || state.network.onWifi))
    state.declinedNetwork = state.network?.name ?? "?";
  state.busy = true;
  state.pending = tstate === "connected" || tstate === "connecting" ? "disconnect" : "connect";
  state.actionError = "";
  state.moveNotice = "";
  updateHome();
  try {
    if (tstate === "connected" || tstate === "connecting") {
      await backend.disconnect();
    } else {
      const loc = chosenLocation();
      if (!loc) throw { message: "No location is online right now." };
      await connectTo(loc.id);
    }
  } catch (e) {
    const err = asApiError(e);
    if (err.message === "helper_missing") state.screen = "setup";
    else if (err.message.startsWith("update_required")) {
      state.busy = false;
      state.pending = "";
      enterForcedUpdate(err.message.split(":")[1] ?? "");
      return;
    } else {
      state.actionError = err.message;
      // The service hung up while connecting: the fix screen has the way out.
      if (err.message.startsWith("CakeVPN's background service stopped while working")) state.screen = "setup";
    }
  }
  state.busy = false;
  await refreshOverview();
  state.pending = "";
  if (state.screen === "setup") render();
  else updateHome();
}

async function chooseLocation(id: string) {
  state.choice = id;
  saved.set("location", id);
  state.moveNotice = "";
  updateLocations();
  // Switching while connected (or while stuck connecting) moves the tunnel
  // right away. While the VPN is being turned on or off, the choice is
  // kept for the next connect: two changes at once would undo each other.
  const tstate = tunnelState();
  if (!state.busy && (tstate === "connected" || tstate === "connecting")) {
    const loc = chosenLocation();
    if (loc && loc.id !== state.overview?.locationId) {
      expectChange();
      state.dropped = false;
      state.busy = true;
      state.pending = "connect";
      state.actionError = "";
      updateHome();
      try {
        await connectTo(loc.id);
      } catch (e) {
        connectFailed(e);
      }
      state.busy = false;
      await refreshOverview();
      state.pending = "";
      updateHome();
    }
  }
}

async function signOut() {
  expectChange();
  signIns++;
  state.dropped = false;
  state.account = null;
  state.codeNotice = "";
  state.offline = false;
  setScreen("code");
  syncTray();
  await backend.signOut().catch(() => {});
}

async function installHelper() {
  // "Set up again" in the skip settings stays there.
  const fromSettings = state.screen === "settings";
  state.busy = true;
  state.actionError = "";
  state.skipError = "";
  render();
  try {
    await backend.installHelper();
    await refreshOverview();
    if (!fromSettings) state.screen = state.account ? "home" : "code";
  } catch (e) {
    state.actionError = asApiError(e).message;
    if (fromSettings) state.skipError = state.actionError;
    await readHelperProblem();
  }
  state.busy = false;
  render();
}

// ---------- polling ----------

function handleSignedOut(message: string) {
  state.account = null;
  state.codeNotice = message;
  state.screen = "code";
  render();
}

/** Counts the questions to the service, so only the newest answer is used. */
let overviewAsked = 0;

async function refreshOverview() {
  const asked = ++overviewAsked;
  try {
    const ov = await backend.overview();
    // An answer that was overtaken (the regular check, sent just before a
    // click) would show a state that's already over.
    if (asked !== overviewAsked) return;
    const before = tunnelState();
    state.overview = ov;
    const started = ov.status?.helperStarted;
    const helperRestarted = !!started && !!state.helperStarted && started !== state.helperStarted;
    if (started) state.helperStarted = started;
    watchConnection(before, tunnelState(), helperRestarted);
    if (before !== tunnelState() && state.screen === "home") updateHome();
    noteBaseline();
    void leaveTroubledLocation();
    syncTray();
    const s = ov.status;
    if (s && s.state === "connected") {
      const now = Date.now();
      if (state.lastBytes) {
        const dt = (now - state.lastBytes.at) / 1000;
        if (dt > 0) {
          state.speed = {
            up: Math.max(0, (s.upBytes - state.lastBytes.up) / dt),
            down: Math.max(0, (s.downBytes - state.lastBytes.down) / dt),
          };
        }
      }
      state.lastBytes = { at: now, up: s.upBytes, down: s.downBytes };
    } else {
      state.lastBytes = null;
      state.speed = { up: 0, down: 0 };
    }
    showSpeed(state.speed);
    if ((ov.helper === "missing" || ov.helper === "outdated") && state.screen === "home") setScreen("setup");
    if (ov.helper === "ok" && state.screen === "setup") {
      problemAsked = false;
      state.helperProblem = null;
      setScreen(state.account ? "home" : "code");
    }
  } catch {
    /* keep the last view; the next poll tries again */
  }
}

/** Counts sign-ins and sign-outs, so an account answer asked for before one of them is dropped. */
let signIns = 0;

async function refreshAccount() {
  state.lastRefresh = Date.now();
  if (!state.account) {
    if (state.screen === "forced") await recheckForced();
    return;
  }
  const asked = signIns;
  try {
    const account = await backend.refreshAccount();
    if (asked !== signIns || !state.account) return;
    state.account = account;
    notifyNewMessages();
    resendClosedMessages();
    state.offline = false;
    state.offlineMisses = 0;
    leaveForced();
    updateIfAsked();
    syncTray();
    updateLocations();
    updateHome();
  } catch (e) {
    if (asked !== signIns) return;
    const err = asApiError(e);
    if (err.error === "offline" && ++state.offlineMisses >= 2 && !state.offline) {
      state.offline = true;
      updateHome();
    }
    if (err.error === "signed_out") handleSignedOut("You were signed out because this code was used on another device.");
    if (err.error === "code_disabled") handleSignedOut("This code has been turned off. Ask for a new one.");
    if (err.error === "update_required") enterForcedUpdate(err.version ?? "");
  }
}

/** The panel doesn't require a newer CakeVPN anymore (lowered, or this one is new enough): back to the app. */
function leaveForced() {
  if (state.screen !== "forced" || state.updating) return;
  state.forcedTried = false;
  state.updateMessage = "";
  setScreen(state.account ? "home" : "code");
}

/** On the update screen without an account (it was required at start): asks again now and then. */
async function recheckForced() {
  if (state.updating) return;
  try {
    const session = await backend.loadSession();
    if (!session.signedIn || !session.account || session.offline) return;
    state.account = session.account;
    leaveForced();
    void newsLoop();
  } catch {
    /* still required, or the server can't be reached */
  }
}

/** How long trouble must last before CakeVPN moves (ms). */
const DOWN_FOR = 5_000;
const SLOW_FOR = 30_000;
/** CakeVPN moves by itself at most once in this long (ms), so people don't bounce around. */
const MOVE_AT_MOST_EVERY = 10 * 60_000;

/** Remembers the fastest checks of this connection, which a sudden slowdown is measured against. */
function noteBaseline() {
  const status = state.overview?.status;
  if (status?.state !== "connected") return;
  const key = `${state.overview?.locationId}@${status.connectedSince}`;
  if (state.baseline.key !== key) state.baseline = { key, tunnel: 0, direct: 0 };
  const q = status.quality;
  const lowest = (was: number, now: number | null | undefined) => (now ? (was ? Math.min(was, now) : now) : was);
  state.baseline.tunnel = lowest(state.baseline.tunnel, q?.tunnelDelayMs);
  state.baseline.direct = lowest(state.baseline.direct, q?.directDelayMs);
}

/** At least twice as slow and 300 ms slower than the fastest check. */
function jumped(now: number | null | undefined, base: number): boolean {
  return !!now && !!base && now >= Math.max(2 * base, base + 300);
}

/**
 * What is wrong with the connected location, if it's the location's fault:
 * - "down": the checks through the VPN time out while the internet itself answers;
 * - "slow": the ping through the VPN jumped while the location's load is high,
 *   and the internet outside the VPN didn't slow down with it.
 * Anything else (the Wi-Fi, the internet, another location's load) is no reason to move.
 */
function troubleNow(current: Location): Trouble {
  const q = state.overview?.status?.quality;
  if (!q || q.directFailures > 0) return "";
  if (q.tunnelFailures >= 3) return "down";
  const base = state.baseline;
  if (overloaded(current) && jumped(q.tunnelDelayMs, base.tunnel) && !jumped(q.directDelayMs, base.direct)) return "slow";
  return "";
}

/**
 * Moves the tunnel to the closest other location when the connected one
 * stops responding (5 s after the third check in a row timed out), or gets
 * slow from its own high load for 30 seconds.
 */
async function leaveTroubledLocation() {
  const current = (state.account?.locations ?? []).find((l) => l.id === state.overview?.locationId);
  const kind = tunnelState() === "connected" && current ? troubleNow(current) : "";
  const now = Date.now();
  if (kind !== state.trouble.kind) state.trouble = { kind, since: now };
  if (!kind || !current || state.busy) return;
  if (now - state.trouble.since < (kind === "down" ? DOWN_FOR : SLOW_FOR) || now - state.movedAt < MOVE_AT_MOST_EVERY) return;
  const target = otherLocation(current);
  if (!target) return;
  state.trouble = { kind: "", since: now };
  state.movedAt = now;
  expectChange();
  followMove(target);
  state.busy = true;
  state.pending = "connect";
  updateLocations();
  updateHome();
  try {
    if (await connectTo(target.id)) {
      showMoveNotice(moveMessage(current, target, kind));
      notifyUser("connection", t("CakeVPN moved you"), state.moveNotice);
    }
  } catch (e) {
    connectFailed(e);
  }
  state.busy = false;
  await refreshOverview();
  state.pending = "";
  updateLocations();
  updateHome();
}

/**
 * Measures every location. While connected the helper measures outside the
 * tunnel. While the VPN is being turned on or off the routes are changing,
 * so nothing is measured then. A location that doesn't answer shows "—"
 * at once, never its last number; when nothing could be measured at all,
 * the last pings stay and turn faded once they are old.
 */
async function refreshPings() {
  if (!state.account || state.pending || tunnelState() === "connecting") return;
  const network = (await backend.networkId().catch(() => null)) ?? "";
  // Pings from another network say nothing about this one.
  for (const [id, r] of Object.entries(state.pings)) {
    if (network && r.network && r.network !== network) delete state.pings[id];
  }
  try {
    const measured = await backend.pingLocations();
    const at = Date.now();
    if (!state.pending && tunnelState() !== "connecting") {
      for (const [id, ms] of Object.entries(measured)) state.pings[id] = { ms, at, network };
    }
  } catch {
    /* nothing could be measured right now */
  }
  // Locations that are gone aren't kept.
  const ids = new Set((state.account?.locations ?? []).map((l) => l.id));
  for (const id of Object.keys(state.pings)) if (!ids.has(id)) delete state.pings[id];
  saved.set("pings", JSON.stringify(state.pings));
  updateLocations();
}

async function start() {
  applyTheme();
  applyLanguage();
  render();
  listen<string>("tray-action", (e) => trayAction(e.payload)).catch(() => {});
  // CakeVPN connects again by itself after the computer woke up with a broken tunnel: not a drop.
  listen<number>("wake-reconnect", () => expectChange()).catch(() => {});
  // That reconnect didn't work: a dropped connection, brought back like any other.
  listen("wake-failed", () => {
    if (!state.autoReconnect || !state.account) return;
    state.dropped = true;
    notifyUser("connection", t("The VPN connection dropped"), t("CakeVPN is connecting again."));
    reconnectSoon();
  }).catch(() => {});
  backend.setCloseToTray(state.closeToTray).catch(() => {});
  if (state.shortcut) {
    backend.setShortcut(state.shortcut).catch((e) => (state.shortcutError = asApiError(e).message));
  }
  try {
    const session = await backend.loadSession();
    state.account = session.account;
    state.offline = !!session.offline;
    state.lastRefresh = Date.now();
    state.screen = session.signedIn && session.account ? "home" : "code";
    // Messages sent while CakeVPN was closed get their notification now.
    if (!session.offline) notifyNewMessages();
  } catch (e) {
    const err = asApiError(e);
    state.screen = "code";
    if (err.error === "update_required") {
      state.forcedVersion = err.version ?? "";
      state.screen = "forced";
    } else if (err.error === "signed_out") state.codeNotice = "You were signed out because this code was used on another device.";
    else if (err.error === "code_disabled") state.codeNotice = "This code has been turned off. Ask for a new one.";
    else state.codeNotice = err.message;
  }
  await refreshOverview();
  if (state.overview && state.overview.helper !== "ok" && state.screen !== "forced") state.screen = "setup";
  render();
  // Too old for the panel: on a computer the update starts right away.
  if (state.screen === "forced") enterForcedUpdate(state.forcedVersion);
  void newsLoop();
  syncTray(true);
  // The ticker runs from the start, so the window never waits on a slow ping or server.
  state.last.overview = state.last.pings = Date.now();
  setInterval(tick, 1000);
  inBackground("pings", refreshPings);
  checkForUpdate();
  // Android's Quick Settings tile asked to connect: that goes first, and
  // "Connect when CakeVPN opens" must not take it for a second press (a cancel).
  await takeLaunchAction();
  const resume = takeResume();
  if (resume && state.screen === "home" && !state.busy && tunnelState() === "disconnected") void resumeConnection(resume);
  else if (state.autoConnect && state.screen === "home" && !state.busy && tunnelState() === "disconnected") void togglePower();
  else void checkPublicWifi();
  if (!state.offline) updateIfAsked();
  // Coming back to the window catches up right away.
  window.addEventListener("focus", () => tick(true));
  window.addEventListener("blur", markIdle);
  document.addEventListener("visibilitychange", () => {
    markIdle();
    if (!document.hidden) {
      tick(true);
      void takeLaunchAction();
    }
  });
}

let newsRunning = false;

/**
 * Keeps one request open to the server, which answers the moment the panel
 * sends a message or an announcement or forces an update: the account is
 * then read again, and its notification shows right away.
 */
async function newsLoop() {
  if (newsRunning) return;
  newsRunning = true;
  let version = 0;
  let pause = 5_000;
  while (state.account) {
    try {
      const v = await backend.waitForNews(version);
      // Through the same queue as the regular check, so an older answer can't land last.
      if (version !== 0 && v !== version) inBackground("account", refreshAccount, true);
      version = v;
      pause = 5_000;
    } catch (e) {
      const err = asApiError(e);
      // Signed out, turned off or too old: the account check says so and handles it.
      if (err.error === "signed_out" || err.error === "code_disabled" || err.error === "update_required") {
        inBackground("account", refreshAccount, true);
        break;
      }
      await new Promise((done) => setTimeout(done, pause));
      pause = Math.min(pause * 2, 60_000);
    }
  }
  newsRunning = false;
}

/** Connects to where the VPN was before an update restarted CakeVPN. */
async function resumeConnection(id: string) {
  const loc = (state.account?.locations ?? []).find((l) => l.id === id && l.online) ?? chosenLocation();
  if (!loc) return;
  expectChange();
  state.busy = true;
  state.pending = "connect";
  updateHome();
  try {
    await connectTo(loc.id);
  } catch (e) {
    connectFailed(e);
  }
  state.busy = false;
  await refreshOverview();
  state.pending = "";
  updateHome();
}

/** Android: the Quick Settings tile opened CakeVPN to connect. */
async function takeLaunchAction() {
  if (!isAndroid) return;
  const action = await backend.takeLaunchAction().catch(() => null);
  if (action !== "connect" || state.screen !== "home" || state.busy) return;
  const tstate = tunnelState();
  if (tstate !== "connected" && tstate !== "connecting") await togglePower();
}

/**
 * The window can be seen: not minimized, not in the tray, and not covered
 * whole by other windows (the web view tells, through document.hidden).
 */
function windowVisible(): boolean {
  return !document.hidden && state.overview?.windowVisible !== false;
}

/** The window is in front: it can be seen and the person is using it. */
function windowInFront(): boolean {
  return windowVisible() && document.hasFocus();
}

/**
 * How often each thing is checked (ms): every 2 seconds while the window
 * can be seen, every second while the VPN is connecting or disconnecting
 * (so the button changes as soon as it's done); minimized, covered or in
 * the tray, only every 10 seconds, enough to notice the VPN going up or down.
 *
 * Seen is enough, it needn't have the focus: CakeVPN open on a second
 * screen or next to a game keeps its timer and speed moving.
 */
const PACE = {
  // A little under the full seconds, so a timer that fires a moment early doesn't skip a turn.
  overview: { changing: 900, visible: 1_900, hidden: 10_000 },
  account: { visible: 10_000, hiddenConnected: 60_000, hidden: 5 * 60_000, unreachable: 30_000 },
  pings: 30_000,
  /** Public Wi-Fi: often enough to turn the VPN on soon after joining one. */
  network: 15_000,
  update: 3 * 60 * 60_000,
  updateOnReturn: 30 * 60_000,
};

let ticking = false;

/** The slower jobs running now (each asks the server or the network). */
const running = new Set<string>();
/** Jobs to run once more when the running one is done: news came in after it asked. */
const again = new Set<string>();

/**
 * Runs a slower job without waiting for it, at most one of each at a time,
 * so a server that is slow to answer never holds up the VPN's status.
 * With `rerun`, a job that is already running goes once more afterwards.
 */
function inBackground(name: string, job: () => Promise<unknown>, rerun = false) {
  if (running.has(name)) {
    if (rerun) again.add(name);
    return;
  }
  running.add(name);
  job()
    .catch(() => {})
    .finally(() => {
      running.delete(name);
      if (again.delete(name)) inBackground(name, job);
    });
}

/** Pauses what still moves on the page (the connecting spinner) while it can't be seen. */
function markIdle() {
  document.documentElement.classList.toggle("idle", !windowVisible());
}

/**
 * Runs every second and does whatever is due. One ticker instead of several
 * timers keeps the app quiet while nobody is looking: nothing but a status
 * check every 10 seconds then, and the account once a minute while connected.
 */
async function tick(returned = false) {
  if (ticking) return;
  ticking = true;
  try {
    const now = Date.now();
    // "Looking" means the window can be seen, with or without the focus.
    // Minimized, covered whole or in the tray all count as not looking.
    let looking = windowVisible() || returned;
    const changing = !!state.pending || tunnelState() === "connecting";
    const overviewEvery = changing ? PACE.overview.changing : looking ? PACE.overview.visible : PACE.overview.hidden;
    if (now - state.last.overview >= overviewEvery || returned) {
      state.last.overview = now;
      await refreshOverview();
      looking = windowVisible();
      if (state.screen === "code" && state.lockedUntil > 0) {
        if (state.lockedUntil <= Date.now()) {
          state.lockedUntil = 0;
          render();
        } else {
          updateCodeMessage();
        }
      }
    }
    markIdle();
    // The connected timer counts every second, but only while someone is looking.
    if (looking && state.screen === "home") updateHome();

    const connected = tunnelState() === "connected";
    // The account (load bars, messages) asks the server: as before, often
    // only while the window is in front, not whenever it can be seen.
    const inFront = windowInFront() || returned;
    let accountEvery = inFront ? PACE.account.visible : connected ? PACE.account.hiddenConnected : PACE.account.hidden;
    // A server that can't be reached (and no VPN to reach it through) is asked less often.
    if (state.offline && !connected) accountEvery = Math.max(accountEvery, PACE.account.unreachable);
    if (now - state.lastRefresh >= accountEvery) inBackground("account", refreshAccount);

    if (looking && now - state.last.pings >= PACE.pings) {
      state.last.pings = now;
      inBackground("pings", refreshPings);
    }
    // The fix screen follows the service ("starting…" then running, or stopped again).
    if (state.screen === "setup" && isWindows && !state.busy && now - state.last.problem >= 5_000) {
      state.last.problem = now;
      inBackground("problem", readHelperProblem);
    }
    if (state.autoWifi && now - state.last.network >= PACE.network) {
      state.last.network = now;
      inBackground("network", checkPublicWifi);
    }
    if (now - state.last.update >= PACE.update || (returned && now - state.last.update >= PACE.updateOnReturn)) {
      inBackground("update", () => checkForUpdate());
    }
  } finally {
    ticking = false;
  }
}

start();
