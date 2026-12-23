import { createHash } from "node:crypto";
import { compareCodeUnits } from "../repair/util.ts";
import type { DigestIncident, DigestMetric, DigestTimelineEvent, NightDigest } from "./types.ts";

/** Per-element percentages are emitted as classes in the stylesheet, so no inline style attribute (and no 'unsafe-inline') is needed. */
type PercentRules = Map<string, string>;

function percentClass(rules: PercentRules, property: "width" | "left", value: number | string): string {
  const name = `${property === "width" ? "w" : "l"}-${String(value).replace(".", "p")}`;
  rules.set(name, `.${name} { ${property}: ${value}%; }`);
  return name;
}

const escapeHtml = (value: string): string =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const text = (value: string | number | null): string =>
  value === null || value === "" ? "Not reported" : escapeHtml(String(value));

/** Only link to an explicitly supplied, ordinary GitHub HTTPS URL. */
function githubUrl(value: string | null): string | null {
  if (value === null || !/^https:\/\/github\.com(?:\/[^\u0000-\u0020\u007f?#\\]*)?$/.test(value)) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === "github.com" && url.port === "" &&
      url.username === "" && url.password === "" && url.search === "" && url.hash === "" ? value : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Time. Only explicit-offset timestamps are converted; timezone-less input is
// never assumed to be UTC. IST (UTC+05:30) is shown as a convenience view.
// ---------------------------------------------------------------------------

const TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|([+-])(\d{2}):(\d{2}))$/i;
const IST_OFFSET_MS = 330 * 60_000;
const pad = (value: number): string => String(value).padStart(2, "0");

function parseTimestamp(value: string | null): Date | null {
  if (value === null || value === "") return null;
  const parts = TIMESTAMP.exec(value);
  if (parts === null) return null;
  const date = new Date(value);
  const offset = (parts[8] === "-" ? -1 : 1) * (Number(parts[9] ?? 0) * 60 + Number(parts[10] ?? 0));
  const local = new Date(date.getTime() + offset * 60_000);
  // Date parsing can normalize impossible calendar dates; do not silently change them.
  const exact = !Number.isNaN(date.getTime()) && local.getUTCFullYear() === Number(parts[1]) &&
    local.getUTCMonth() + 1 === Number(parts[2]) && local.getUTCDate() === Number(parts[3]) &&
    local.getUTCHours() === Number(parts[4]) && local.getUTCMinutes() === Number(parts[5]) &&
    local.getUTCSeconds() === Number(parts[6] ?? 0);
  return exact ? date : null;
}

function fields(date: Date): { day: string; clock: string } {
  return {
    day: `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`,
    clock: `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`
  };
}

const utc = (date: Date) => fields(date);
const ist = (date: Date) => fields(new Date(date.getTime() + IST_OFFSET_MS));

/** Full date and time: UTC first, with an IST convenience line. */
function stamp(value: string | null): string {
  if (value === null || value === "") return '<span class="muted">Not reported</span>';
  const date = parseTimestamp(value);
  if (date === null) return `<span class="muted">Unrecognized timestamp: ${escapeHtml(value)}</span>`;
  const u = utc(date), i = ist(date);
  return `<time datetime="${escapeHtml(date.toISOString())}"><span class="ts-utc">${u.day} ${u.clock} UTC</span><span class="ts-ist">${i.day} ${i.clock.slice(0, 5)} IST</span></time>`;
}

/** Time of day only, for rows that sit under a day divider. */
function clock(value: string | null): string {
  if (value === null || value === "") return '<span class="muted">Time unavailable</span>';
  const date = parseTimestamp(value);
  if (date === null) return `<span class="muted">Unrecognized timestamp: ${escapeHtml(value)}</span>`;
  return `<time datetime="${escapeHtml(date.toISOString())}"><span class="ts-utc">${utc(date).clock} UTC</span><span class="ts-ist">${ist(date).clock.slice(0, 5)} IST</span></time>`;
}

function toneClass(tone: DigestIncident["tone"]): string {
  switch (tone) {
    case "good": return "good";
    case "warn": return "warn";
    case "bad": return "bad";
    default: return "neutral";
  }
}

function sourceBadge(source: DigestIncident["source"]): string {
  switch (source) {
    case "real": return '<span class="badge source-real">GitHub API recorded</span>';
    case "fixture": return '<span class="badge source-fixture">Fixture</span>';
    default: return '<span class="badge source-unknown">Unknown source</span>';
  }
}

type Accent = "red" | "amber" | "green" | "blue" | "dim";

/** Colour accent for a metric. Unknown labels fall back to blue. */
function accent(label: string): Accent {
  if (/validated/i.test(label)) return "green";
  if (/escalat/i.test(label)) return "red";
  if (/reject|unresolved|awaiting/i.test(label)) return "amber";
  if (/failures? detected/i.test(label)) return "red";
  if (/poll|attempt/i.test(label)) return "dim";
  return "blue";
}

const count = (value: string): number | null => (/^\d+$/.test(value) ? Number(value) : null);
const emptyState = (message: string): string => `<p class="empty">${escapeHtml(message)}</p>`;

/** Visual treatment for recorded lines; the text itself is never altered. */
function lineClass(line: string): string {
  if (/^(?:Escalation|Reason|Worker evidence):/.test(line)) return "flag";
  if (/^Line \d+:|^##\[/.test(line)) return "code";
  if (/^(?:Main-branch baseline only|A verified plan is a dry run|No repaired-code|A decision alone)/i.test(line)) return "note";
  return "";
}

function list(items: string[], empty: string): string {
  if (items.length === 0) return emptyState(empty);
  return `<ul class="lines">${items.map((item) => {
    const kind = lineClass(item);
    return `<li${kind === "" ? "" : ` class="${kind}"`}>${text(item)}</li>`;
  }).join("")}</ul>`;
}

// -- Night at a glance ------------------------------------------------------

function tiles(items: DigestMetric[]): string {
  if (items.length === 0) return emptyState("No session metrics were reported.");
  const grid = items.map((item) => `<article class="tile a-${accent(item.label)}${item.value === "0" ? " is-zero" : ""}">
    <h3>${text(item.label)}</h3><p class="tile-value">${text(item.value)}</p></article>`).join("");
  const rows = items.filter((item) => item.detail !== "").map((item) => `<dt>${text(item.label)}</dt><dd>${text(item.detail)}</dd>`).join("");
  const rules = rows === "" ? "" : `<details class="rules"><summary>How these numbers are counted</summary><dl>${rows}</dl></details>`;
  return `<div class="tiles">${grid}</div>${rules}`;
}

// -- Outcome breakdown ------------------------------------------------------

function outcomes(items: DigestMetric[], rules: PercentRules): string {
  if (items.length === 0) return emptyState("No outcome breakdown was reported.");
  const values = items.map((item) => count(item.value));
  const max = Math.max(1, ...values.map((value) => value ?? 0));
  const rows = items.map((item, index) => {
    const value = values[index] ?? null;
    const width = value === null ? 0 : Math.round((value / max) * 1000) / 10;
    return `<li class="bar-row a-${accent(item.label)}${value === 0 ? " is-zero" : ""}">
      <div class="bar-text"><span class="bar-label">${text(item.label)}</span><span class="bar-note">${text(item.detail)}</span></div>
      <div class="bar-track"><span class="bar-fill ${percentClass(rules, "width", width)}"></span></div>
      <span class="bar-value">${text(item.value)}</span></li>`;
  }).join("");
  return `<ul class="bars">${rows}</ul>`;
}

// -- Human attention --------------------------------------------------------

function attention(items: string[], incidents: DigestIncident[]): string {
  if (items.length === 0) return `<div class="panel">${emptyState("No items requiring human attention were reported.")}</div>`;
  const index = new Map(incidents.map((item, position) => [item.id, position] as const));
  const groups = new Map<string, string[]>();
  for (const item of items) {
    const match = /^(\S+): ([\s\S]+)$/.exec(item);
    const owner = match?.[1] ?? "";
    const known = match !== null && index.has(owner);
    const key = known ? owner : "";
    groups.set(key, [...(groups.get(key) ?? []), known ? (match[2] ?? item) : item]);
  }
  const cards = [...groups].map(([key, lines]) => {
    const position = index.get(key);
    const owner = position === undefined ? undefined : incidents[position];
    const tone = owner !== undefined && owner.tone === "bad" ? "bad" : "warn";
    const head = owner === undefined || position === undefined
      ? '<span class="chip">General</span>'
      : `<a class="chip" href="#inc-${position}">${text(owner.id)}</a><span class="badge ${toneClass(owner.tone)}">${text(owner.status)}</span>`;
    return `<article class="attn tone-${tone}"><header>${head}</header>${list(lines, "No details were reported.")}</article>`;
  }).join("");
  return `<div class="attn-grid">${cards}</div>`;
}

// -- Night strip: every recorded event on one baseline ----------------------

const isRoutine = (event: DigestTimelineEvent): boolean => event.title === "Checkpoint saved" && event.tone === "neutral";

function nightStrip(digest: NightDigest, rules: PercentRules): string {
  const start = parseTimestamp(digest.session.start), end = parseTimestamp(digest.session.end);
  if (start === null || end === null || end.getTime() <= start.getTime()) {
    return `<div class="strip">${emptyState("The recorded session window is incomplete, so the night strip is not drawn.")}</div>`;
  }
  const span = end.getTime() - start.getTime();
  let unplaced = 0;
  const ticks: string[] = [];
  for (const event of digest.timeline) {
    if (isRoutine(event)) continue;
    const at = parseTimestamp(event.timestamp);
    if (at === null || at.getTime() < start.getTime() || at.getTime() > end.getTime()) { unplaced++; continue; }
    const left = (((at.getTime() - start.getTime()) / span) * 100).toFixed(2);
    ticks.push(`<span class="tick tone-${toneClass(event.tone)} ${percentClass(rules, "left", left)}" title="${escapeHtml(`${event.title} \u00b7 ${utc(at).clock} UTC`)}"></span>`);
  }
  const note = unplaced === 0 ? "" : `<p class="strip-note">${unplaced} event${unplaced === 1 ? "" : "s"} fall outside the recorded window or have no usable time and are not drawn.</p>`;
  return `<figure class="strip" aria-label="Recorded events across the session">
    <div class="strip-plot">${ticks.join("")}<span class="strip-line"></span></div>
    <figcaption><span>${stamp(digest.session.start)}</span>
      <span class="strip-legend"><span class="lg tone-bad">problem</span><span class="lg tone-warn">attention</span><span class="lg tone-good">ok</span><span class="lg tone-neutral">other</span><span>Routine checkpoints are not drawn.</span></span>
      <span class="end">${stamp(digest.session.end)}</span></figcaption>${note}</figure>`;
}

// -- Incident timeline ------------------------------------------------------

type TimelineRow = { events: DigestTimelineEvent[]; routine: boolean; key: string };
const runKey = (event: DigestTimelineEvent): string => `${event.source}|${event.detail.split(";")[0] ?? ""}`;

/** Consecutive routine checkpoint saves of one run collapse into a single row. */
function timelineRows(events: DigestTimelineEvent[]): TimelineRow[] {
  const rows: TimelineRow[] = [];
  for (const event of events) {
    const routine = isRoutine(event);
    const key = runKey(event);
    const previous = rows[rows.length - 1];
    if (routine && previous !== undefined && previous.routine && previous.key === key) previous.events.push(event);
    else rows.push({ events: [event], routine, key });
  }
  return rows;
}

const toneWord = (tone: DigestIncident["tone"]): string => (tone === "bad" ? "Problem" : tone === "warn" ? "Attention" : "OK");

function timelineItem(event: DigestTimelineEvent, routine: boolean): string {
  const tone = toneClass(event.tone);
  const badges = `${event.source === "real" ? "" : sourceBadge(event.source)}${tone === "neutral" ? "" : `<span class="badge ${tone}">${toneWord(event.tone)}</span>`}`;
  return `<li class="tl-item tone-${tone}${routine ? " is-routine" : ""}"><span class="tl-node" aria-hidden="true"></span>
    <div class="tl-time">${clock(event.timestamp)}</div>
    <div class="tl-body"><h3>${text(event.title)}${badges}</h3><p>${text(event.detail)}</p></div></li>`;
}

function timelineGroup(row: TimelineRow): string {
  const first = row.events[0];
  if (first === undefined) return "";
  if (row.events.length === 1) return timelineItem(first, row.routine);
  const last = row.events[row.events.length - 1] ?? first;
  const members = row.events.map((event) => `<li>${clock(event.timestamp)}<span>${text(event.detail)}</span></li>`).join("");
  return `<li class="tl-item tone-neutral is-routine is-group"><span class="tl-node" aria-hidden="true"></span>
    <div class="tl-time">${clock(first.timestamp)}</div>
    <div class="tl-body"><details><summary>${text(first.title)}<span class="count">\u00d7${row.events.length}</span><span class="until">through ${clock(last.timestamp)}</span></summary><ul class="group-list">${members}</ul></details></div></li>`;
}

function timeline(events: DigestTimelineEvent[]): string {
  if (events.length === 0) return emptyState("No timeline events were reported for this session.");
  let day = "";
  const items = timelineRows(events).map((row) => {
    const first = row.events[0];
    const date = first === undefined ? null : parseTimestamp(first.timestamp);
    let divider = "";
    if (date !== null && utc(date).day !== day) {
      day = utc(date).day;
      divider = `<li class="tl-day">${day} UTC</li>`;
    }
    return divider + timelineGroup(row);
  }).join("");
  return `<ol class="timeline">${items}</ol>`;
}

function reference(label: string, number: number | null, url: string | null): string {
  const safe = githubUrl(url);
  const value = number === null ? (safe === null ? "Not reported" : `View ${label}`) : `#${String(number)}`;
  const rendered = safe === null ? escapeHtml(value) : `<a href="${escapeHtml(safe)}">${escapeHtml(value)}</a>`;
  const note = url !== null && safe === null ? ' <span class="muted">(link unavailable: not an allowed GitHub URL)</span>' : "";
  return rendered + note;
}

// -- Incident cards ---------------------------------------------------------

const STAGES: ReadonlyArray<readonly [string, RegExp]> = [
  ["Investigated", /^Investigation/i],
  ["Localized", /^Localization/i],
  ["Sonar", /^SonarQube/i],
  ["Plan", /^Repair plan/i],
  ["Repair attempt", /^Repair attempt/i]
];

/** Which pipeline stages have recorded evidence, and where the record ends. */
function stages(item: DigestIncident): string {
  const decided = item.sections.some((section) => /^Repair attempt/i.test(section.heading) &&
    section.lines.some((line) => /^Human decision: (?!not recorded)/i.test(line)));
  const states = [...STAGES.map(([, pattern]) => item.sections.some((section) => pattern.test(section.heading))), decided];
  const names = [...STAGES.map(([name]) => name), "Human decision"];
  const last = states.lastIndexOf(true);
  const stop = last + 1 < states.length ? last + 1 : -1;
  const steps = names.map((name, position) => {
    const state = states[position] === true ? "done" : position === stop ? "stop" : "none";
    return `<li class="st-${state}"><span class="st-dot" aria-hidden="true"></span><span class="st-name">${text(name)}</span><span class="sr-only"> ${state === "done" ? "recorded" : "not recorded"}</span></li>`;
  }).join("");
  const note = last === -1 ? "No stage evidence is recorded." : stop === -1 ? "Every stage has recorded evidence." : `Nothing is recorded after: ${names[last] ?? "unknown"}.`;
  return `<ol class="stages" aria-label="Pipeline stages with recorded evidence">${steps}</ol><p class="stage-note">${escapeHtml(note)}</p>`;
}

/** The recorded outcome sentence and investigator assessment, shown above the fold. */
function gist(item: DigestIncident): string {
  const lines = item.sections.flatMap((section) => section.lines);
  const prefix = "Report headline: ";
  const headline = lines.find((line) => line.startsWith(prefix));
  const cause = lines.find((line) => /^Root cause/i.test(line));
  return `${headline === undefined ? "" : `<p class="gist-outcome">${text(headline.slice(prefix.length))}</p>`}${cause === undefined ? "" : `<p class="gist-cause">${text(cause)}</p>`}`;
}

function incident(item: DigestIncident, position: number, open: boolean): string {
  const tone = toneClass(item.tone);
  const sections = item.sections.length === 0
    ? emptyState("No incident details were reported.")
    : `<div class="sec-grid">${item.sections.map((section) => `<section class="sec"><h4>${text(section.heading)}</h4>${list(section.lines, "No details were reported.")}</section>`).join("")}</div>`;
  const pr = item.prNumber === null ? "PR not reported" : `PR #${String(item.prNumber)}`;
  return `<details class="incident tone-${tone}" id="inc-${position}"${open ? " open" : ""}>
    <summary>
      <div class="inc-top"><div class="inc-id"><span class="inc-pr">${escapeHtml(pr)}</span><span class="inc-repo">${text(item.repository)}</span></div>
        <div class="badges">${sourceBadge(item.source)} <span class="badge ${tone}"><span class="sr-only">Tone: ${tone}. </span>${text(item.status)}</span></div></div>
      <p class="inc-run">${text(item.id)}</p>
      <div class="gist">${gist(item)}</div>
      ${stages(item)}
      <span class="inc-toggle"><span class="when-closed">Show evidence</span><span class="when-open">Hide evidence</span></span>
    </summary>
    <div class="inc-body">
      <dl class="facts">
        <div><dt>Repository</dt><dd>${text(item.repository)}</dd></div>
        <div><dt>Pull request</dt><dd>${reference("pull request", item.prNumber, item.prUrl)}</dd></div>
        <div><dt>Workflow run</dt><dd>${reference("workflow run", item.workflowRunId, item.workflowUrl)}</dd></div>
        <div><dt>Job</dt><dd>${text(item.job)}</dd></div>
        <div><dt>Job ID</dt><dd>${text(item.jobId)}</dd></div>
        <div><dt>Failed step</dt><dd>${text(item.failedStep)}</dd></div>
      </dl>${sections}
    </div>
  </details>`;
}

// Palette and type follow Redline's own identity: near-black surfaces, signal red,
// and green / amber / blue for status. Fonts fall back to system faces so the file
// stays self-contained (no remote fonts, no scripts, no external requests).
const styles = `
:root { color-scheme: dark; --bg: #0A0A0B; --panel: #131316; --panel2: #1B1B20; --line: #2A2A31; --line2: #3A3A44; --text: #EDEDED; --dim: #A3A3AD; --faint: #55555E; --red: #FF2D2D; --red-soft: #FF8A8A; --green: #3DDC84; --amber: #FFB020; --blue: #7DB8FF; --sans: Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; --mono: "JetBrains Mono", ui-monospace, "Cascadia Code", "SF Mono", Menlo, Consolas, monospace; }
* { box-sizing: border-box; }
html { scroll-behavior: smooth; scroll-padding-top: 76px; }
body { margin: 0; color: var(--text); font: 15px/1.6 var(--sans); -webkit-font-smoothing: antialiased; background-color: var(--bg); background-image: radial-gradient(56rem 30rem at 8% -6%, rgba(255,45,45,.17), transparent 70%), radial-gradient(44rem 26rem at 100% 2%, rgba(125,184,255,.07), transparent 70%), linear-gradient(rgba(255,255,255,.02) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,.02) 1px, transparent 1px); background-size: auto, auto, 48px 48px, 48px 48px; background-repeat: no-repeat, no-repeat, repeat, repeat; }
h1, h2, h3, h4, p, dl, dd, ol, ul, figure { margin: 0; }
ol, ul { padding: 0; list-style: none; }
main { width: min(1180px, 100%); margin: 0 auto; padding: 44px 28px 80px; }
a { color: var(--blue); text-underline-offset: .2em; text-decoration-thickness: 1px; overflow-wrap: anywhere; }
a:hover { color: #bcd9ff; }
:focus-visible { outline: 2px solid var(--blue); outline-offset: 3px; border-radius: 4px; }
time, .mono, .chip, .tile-value, .bar-value, .inc-run, .inc-repo, .count { font-family: var(--mono); }
.muted, .empty { color: var(--dim); }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
.skip { position: absolute; left: -999px; top: 8px; z-index: 30; padding: 8px 12px; border-radius: 8px; background: var(--panel2); color: var(--text); }
.skip:focus { left: 12px; }
@keyframes pulse { 0% { box-shadow: 0 0 0 0 rgba(255,45,45,.6); } 70% { box-shadow: 0 0 0 9px rgba(255,45,45,0); } 100% { box-shadow: 0 0 0 0 rgba(255,45,45,0); } }

.topbar { position: sticky; top: 0; z-index: 20; background: rgba(10,10,11,.82); backdrop-filter: blur(12px); border-bottom: 1px solid var(--line); }
.topbar-in { width: min(1180px, 100%); margin: 0 auto; padding: 10px 28px; display: flex; align-items: center; gap: 22px; }
.brand { display: inline-flex; align-items: center; gap: 10px; font-weight: 800; font-size: .8rem; letter-spacing: .18em; white-space: nowrap; }
.live { width: 9px; height: 9px; border-radius: 50%; background: var(--red); animation: pulse 2.4s infinite; }
.links { display: flex; gap: 2px; margin-left: auto; overflow-x: auto; scrollbar-width: none; }
.links a { color: var(--dim); text-decoration: none; font-size: .82rem; padding: 6px 10px; border-radius: 8px; white-space: nowrap; }
.links a:hover { color: var(--text); background: var(--panel2); }
.links .n { margin-left: 6px; padding: 0 7px; border-radius: 99px; background: var(--red); color: #fff; font: 700 .7rem var(--mono); }

.eyebrow { color: var(--red-soft); font: 700 .74rem var(--mono); letter-spacing: .2em; text-transform: uppercase; }
.eyebrow span { color: var(--faint); }
h1 { margin-top: 14px; font-size: clamp(3rem, 9vw, 6.4rem); font-weight: 800; letter-spacing: -.06em; line-height: .95; }
.period { color: var(--red); }
.verdict { margin-top: 22px; max-width: 30ch; color: #fff; font-size: clamp(1.25rem, 2.8vw, 1.9rem); font-weight: 600; letter-spacing: -.02em; line-height: 1.3; }
.lede { margin-top: 10px; max-width: 60ch; color: var(--dim); }
.session { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 1px; margin-top: 30px; background: var(--line); border: 1px solid var(--line); border-radius: 14px; overflow: hidden; }
.session > div { min-width: 0; padding: 14px 18px; background: var(--panel); }
dt { color: var(--dim); font: 600 .68rem var(--mono); letter-spacing: .14em; text-transform: uppercase; }
dd { margin-top: 6px; overflow-wrap: anywhere; }
.sess-status { display: block; font-size: .98rem; }
.sess-note { display: block; margin-top: 4px; color: var(--dim); font-size: .76rem; line-height: 1.4; }
.ts-utc { display: block; font-size: .88rem; }
.ts-ist { display: block; margin-top: 2px; color: var(--dim); font-size: .74rem; }

.strip { margin-top: 18px; padding: 18px 20px 14px; background: linear-gradient(180deg, var(--panel), #101013); border: 1px solid var(--line); border-radius: 14px; }
.strip-plot { position: relative; height: 84px; }
.strip-line { position: absolute; left: 0; right: 0; bottom: 0; height: 2px; background: linear-gradient(90deg, var(--red), rgba(255,45,45,.25) 70%, var(--red)); }
.tick { position: absolute; bottom: 0; width: 2px; height: 16px; margin-left: -1px; border-radius: 2px 2px 0 0; background: #6a6a74; }
.tick::before { content: ''; position: absolute; inset: -4px -7px 0; }
.tick.tone-good { height: 28px; background: var(--green); }
.tick.tone-warn { height: 44px; background: var(--amber); }
.tick.tone-bad { height: 78px; background: var(--red); box-shadow: 0 0 12px rgba(255,45,45,.8); }
.strip figcaption { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; margin-top: 10px; font-size: .8rem; }
.strip .end { text-align: right; }
.strip-legend { display: flex; flex-wrap: wrap; justify-content: center; gap: 4px 14px; align-self: center; color: var(--dim); font-size: .72rem; }
.lg::before { content: ''; display: inline-block; width: 8px; height: 8px; margin-right: 6px; border-radius: 2px; background: #6a6a74; }
.lg.tone-bad::before { background: var(--red); }
.lg.tone-warn::before { background: var(--amber); }
.lg.tone-good::before { background: var(--green); }
.strip-note { margin-top: 8px; color: var(--dim); font-size: .76rem; }

.section { margin-top: 56px; }
.section-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: baseline; gap: 6px 14px; margin-bottom: 18px; }
.section-head.spaced { margin-top: 34px; }
h2 { display: flex; align-items: center; gap: 12px; font-size: 1.4rem; letter-spacing: -.03em; }
h2::before { content: ''; width: 4px; height: 1.1em; border-radius: 2px; background: var(--red); box-shadow: 0 0 10px rgba(255,45,45,.6); }
.section-head p { color: var(--dim); font-size: .85rem; }
.panel { padding: 20px 22px; background: var(--panel); border: 1px solid var(--line); border-radius: 14px; }

.tiles { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; }
.tile { position: relative; padding: 18px 18px 16px; overflow: hidden; background: var(--panel); border: 1px solid var(--line); border-radius: 14px; }
.tile::before { content: ''; position: absolute; inset: 0 0 auto 0; height: 2px; background: var(--c); }
.tile h3 { color: var(--dim); font-size: .78rem; font-weight: 600; }
.tile-value { margin-top: 10px; color: var(--c); font-size: 2.4rem; font-weight: 700; letter-spacing: -.04em; line-height: 1; }
.tile.is-zero::before { opacity: .35; }
.tile.is-zero .tile-value { color: var(--dim); }
.a-red { --c: var(--red); } .a-amber { --c: var(--amber); } .a-green { --c: var(--green); } .a-blue { --c: var(--blue); } .a-dim { --c: #9A9AA6; }
.rules { margin-top: 14px; color: var(--dim); font-size: .85rem; }
summary { cursor: pointer; }
.rules dl { display: grid; grid-template-columns: minmax(150px, 220px) 1fr; gap: 8px 18px; margin-top: 10px; padding: 16px 18px; background: var(--panel); border: 1px solid var(--line); border-radius: 12px; }
.rules dt { color: var(--text); font: 600 .82rem var(--sans); letter-spacing: 0; text-transform: none; }
.rules dd { margin: 0; }

.attn-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 340px), 1fr)); gap: 12px; }
.attn { padding: 16px 18px; background: linear-gradient(180deg, rgba(255,176,32,.09), rgba(255,176,32,.03)); border: 1px solid rgba(255,176,32,.35); border-radius: 14px; }
.attn.tone-bad { background: linear-gradient(180deg, rgba(255,45,45,.14), rgba(255,45,45,.04)); border-color: rgba(255,45,45,.5); }
.attn header { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 10px; }
.chip { display: inline-block; padding: 3px 9px; font-size: .74rem; color: var(--text); text-decoration: none; background: rgba(255,255,255,.07); border: 1px solid var(--line2); border-radius: 8px; overflow-wrap: anywhere; }
a.chip:hover { color: #fff; border-color: var(--blue); }
.lines { display: grid; gap: 8px; }
.lines li { position: relative; padding-left: 16px; color: #D7D7DD; font-size: .92rem; overflow-wrap: anywhere; }
.lines li::before { content: ''; position: absolute; left: 0; top: .62em; width: 6px; height: 6px; border-radius: 50%; background: var(--faint); }
.lines li.flag { color: #FFE2AD; }
.lines li.flag::before, .attn .lines li::before { background: var(--amber); }
.attn.tone-bad .lines li::before { background: var(--red); }
.lines li.note { color: var(--dim); font-style: italic; }
.lines li.code { padding: 8px 10px 8px 14px; color: #CFD8E6; font: .8rem/1.5 var(--mono); background: #0C0C0E; border: 1px solid var(--line); border-radius: 8px; }
.lines li.code::before { display: none; }

.bars { display: grid; gap: 10px; padding: 18px 20px; background: var(--panel); border: 1px solid var(--line); border-radius: 14px; }
.bar-row { display: grid; grid-template-columns: minmax(0, 1.1fr) minmax(0, 1.5fr) 3.2rem; align-items: center; gap: 18px; }
.bar-row + .bar-row { padding-top: 10px; border-top: 1px solid #1F1F25; }
.bar-label { display: block; font-size: .92rem; font-weight: 600; }
.bar-note { display: block; color: var(--dim); font-size: .78rem; line-height: 1.4; }
.bar-track { height: 12px; overflow: hidden; background: #1F1F25; border: 1px solid var(--line); border-radius: 99px; }
.bar-fill { display: block; height: 100%; border-radius: 99px; background: var(--c); box-shadow: 0 0 14px -2px var(--c); }
.bar-value { color: var(--c); font-size: 1.2rem; font-weight: 700; text-align: right; }
.bar-row.is-zero .bar-label, .bar-row.is-zero .bar-value { color: var(--dim); }

.boundary { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; }
.guard { padding: 16px 18px; background: var(--panel); border: 1px solid var(--line); border-top: 2px solid var(--red); border-radius: 14px; }
.guard-n { color: var(--red); font: 700 .72rem var(--mono); letter-spacing: .14em; }
.guard h3 { margin-top: 6px; font-size: .95rem; }
.guard p { margin-top: 6px; color: var(--dim); font-size: .84rem; line-height: 1.5; }
.callout { margin-top: 12px; padding: 12px 16px; color: var(--dim); font-size: .85rem; background: rgba(125,184,255,.05); border-left: 2px solid var(--blue); border-radius: 0 10px 10px 0; }

.badge { display: inline-block; padding: 2px 9px; color: #D4D4DC; font: 600 .7rem/1.4 var(--sans); background: var(--panel2); border: 1px solid var(--line2); border-radius: 99px; overflow-wrap: anywhere; }
.badge.good { color: #8CF0B8; background: rgba(61,220,132,.1); border-color: rgba(61,220,132,.4); }
.badge.warn { color: #FFD28A; background: rgba(255,176,32,.1); border-color: rgba(255,176,32,.45); }
.badge.bad { color: #FF9B9B; background: rgba(255,45,45,.12); border-color: rgba(255,45,45,.5); }
.badge.source-real { color: #A9D0FF; background: rgba(125,184,255,.1); border-color: rgba(125,184,255,.4); }
.badge.source-fixture { color: #E0C8FF; background: rgba(170,120,255,.12); border-color: rgba(170,120,255,.45); }
.badges { display: flex; flex-wrap: wrap; gap: 6px; align-items: flex-start; }

.timeline { padding: 8px 22px 20px; background: var(--panel); border: 1px solid var(--line); border-radius: 14px; }
.tl-day { margin: 18px 0 8px; display: flex; align-items: center; gap: 12px; color: var(--dim); font: 700 .72rem var(--mono); letter-spacing: .16em; text-transform: uppercase; }
.tl-day::after { content: ''; flex: 1; height: 1px; background: var(--line); }
.tl-item { position: relative; display: grid; grid-template-columns: 118px 1fr; gap: 6px 18px; margin-left: 6px; padding: 10px 0 10px 24px; border-left: 1px solid var(--line2); }
.tl-node { position: absolute; left: -6px; top: 17px; width: 11px; height: 11px; border-radius: 50%; background: #70707A; box-shadow: 0 0 0 4px var(--panel); }
.tl-item.tone-good .tl-node { background: var(--green); }
.tl-item.tone-warn .tl-node { background: var(--amber); }
.tl-item.tone-bad .tl-node { background: var(--red); box-shadow: 0 0 0 4px var(--panel), 0 0 12px rgba(255,45,45,.8); }
.tl-item.is-routine { padding-top: 4px; padding-bottom: 4px; }
.tl-item.is-routine .tl-node { left: -4px; top: 12px; width: 7px; height: 7px; background: var(--faint); }
.tl-time { font-size: .78rem; }
.tl-body h3 { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; font-size: .95rem; }
.tl-body p { color: var(--dim); font-size: .86rem; overflow-wrap: anywhere; }
.is-group summary { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; color: var(--dim); font-size: .88rem; list-style: none; }
.is-group summary::-webkit-details-marker { display: none; }
.is-group summary::before { content: ''; width: 6px; height: 6px; border-right: 2px solid var(--dim); border-bottom: 2px solid var(--dim); transform: rotate(-45deg); transition: transform .15s; }
.is-group details[open] summary::before { transform: rotate(45deg); }
.count { padding: 0 8px; color: var(--text); font-size: .74rem; background: var(--panel2); border: 1px solid var(--line2); border-radius: 99px; }
.until { font-size: .78rem; }
.until .ts-ist, .until .ts-utc { display: inline; }
.group-list { display: grid; gap: 6px; margin-top: 8px; }
.group-list li { display: grid; grid-template-columns: 118px 1fr; gap: 16px; color: var(--dim); font-size: .8rem; }

.incident { margin-top: 14px; overflow: hidden; background: var(--panel); border: 1px solid var(--line); border-left: 3px solid var(--line2); border-radius: 14px; }
.incident.tone-bad { border-left-color: var(--red); }
.incident.tone-warn { border-left-color: var(--amber); }
.incident.tone-good { border-left-color: var(--green); }
.incident summary { display: block; padding: 20px 22px; list-style: none; }
.incident summary::-webkit-details-marker { display: none; }
.incident summary:hover { background: rgba(255,255,255,.015); }
.inc-top { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-start; gap: 12px; }
.inc-id { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 12px; }
.inc-pr { font-size: 1.35rem; font-weight: 800; letter-spacing: -.03em; }
.inc-repo { color: var(--dim); font-size: .82rem; }
.inc-run { margin-top: 4px; color: var(--dim); font-size: .74rem; overflow-wrap: anywhere; }
.gist { display: grid; gap: 6px; max-width: 92ch; margin-top: 12px; }
.gist-outcome { font-weight: 600; }
.gist-cause { display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; color: var(--dim); font-size: .88rem; overflow-wrap: anywhere; }
.incident[open] .gist-cause { display: block; }
.stages { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); margin-top: 18px; }
.stages li { position: relative; display: flex; flex-direction: column; align-items: flex-start; gap: 6px; padding-right: 8px; color: var(--dim); font-size: .74rem; }
.stages li::before { content: ''; position: absolute; left: 14px; right: 0; top: 6px; height: 2px; background: var(--line2); }
.stages li:last-child::before { display: none; }
.stages li.st-done:has(+ .st-done)::before { background: var(--green); }
.st-dot { position: relative; z-index: 1; width: 14px; height: 14px; background: var(--bg); border: 2px solid var(--faint); border-radius: 50%; }
.st-done .st-dot { background: var(--green); border-color: var(--green); box-shadow: 0 0 10px rgba(61,220,132,.5); }
.st-stop .st-dot { border-color: var(--red); animation: pulse 2.4s infinite; }
.st-done .st-name { color: var(--text); }
.st-stop .st-name { color: #FF9B9B; font-weight: 700; }
.stage-note { margin-top: 10px; color: var(--dim); font-size: .78rem; }
.inc-toggle { display: block; margin-top: 12px; color: var(--blue); font-size: .78rem; }
.when-open, .incident[open] .when-closed { display: none; }
.incident[open] .when-open { display: inline; }
.inc-body { padding: 0 22px 22px; border-top: 1px solid var(--line); }
.facts { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px 20px; padding: 18px 0; }
.sec-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 360px), 1fr)); gap: 14px; }
.sec { min-width: 0; padding: 16px 18px; background: var(--bg); border: 1px solid var(--line); border-radius: 12px; }
.sec h4 { margin-bottom: 10px; color: var(--red-soft); font: 700 .72rem var(--mono); letter-spacing: .14em; text-transform: uppercase; }
.legend { margin-bottom: 4px; color: var(--dim); font-size: .85rem; }
.notes .lines li::before { background: var(--blue); }
footer { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 10px; margin-top: 64px; padding-top: 22px; color: var(--dim); font-size: .8rem; border-top: 1px solid var(--line); }

@media (max-width: 900px) {
  .tiles, .boundary, .session { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .facts { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .stages { grid-template-columns: repeat(3, minmax(0, 1fr)); row-gap: 14px; }
  .stages li:nth-child(3)::before { display: none; }
}
@media (max-width: 600px) {
  main { padding: 28px 16px 56px; }
  .topbar-in { padding: 10px 16px; gap: 12px; }
  .tiles { gap: 8px; }
  .tile-value { font-size: 1.9rem; }
  .bar-row { grid-template-columns: minmax(0, 1fr) 3rem; gap: 6px 12px; }
  .bar-track { grid-column: 1 / -1; grid-row: 2; }
  .bar-value { grid-column: 2; grid-row: 1; }
  .boundary, .facts, .rules dl { grid-template-columns: 1fr; }
  .tl-item { grid-template-columns: 1fr; padding-left: 18px; }
  .group-list li { grid-template-columns: 1fr; gap: 2px; }
  .strip figcaption { flex-direction: column; }
  .strip .end { text-align: left; }
  .panel, .incident summary { padding: 16px; }
  .inc-body { padding: 0 16px 18px; }
}
@media print {
  .topbar, .skip { display: none; }
  body { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .section, .incident, .attn, .tile, .guard { break-inside: avoid; }
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation: none !important; transition: none !important; }
  html { scroll-behavior: auto; }
}
`;

/** The headline sentence, derived only from the incidents actually recorded. */
function verdict(digest: NightDigest): string {
  const total = digest.incidents.length;
  if (total === 0) return "No incidents were recorded in the evidence provided.";
  const flagged = digest.incidents.filter((item) => item.tone !== "good").length;
  const noun = total === 1 ? "incident" : "incidents";
  if (flagged === 0) return `${total} ${noun} recorded. None is flagged for human attention.`;
  return `${total} ${noun} recorded. ${flagged} ${flagged === 1 ? "needs" : "need"} a human.`;
}

function navigation(digest: NightDigest): string {
  const links: ReadonlyArray<readonly [string, string]> = [
    ["glance", "Overview"], ["attention", "Attention"], ["outcomes", "Outcomes"], ["timeline", "Timeline"],
    ["incidents", "Incidents"], ["recovery", "Recovery"], ["notes", "Notes"]
  ];
  return links.map(([id, label]) => `<a href="#${id}">${label}${id === "attention" && digest.attention.length > 0 ? `<span class="n">${digest.attention.length}</span>` : ""}</a>`).join("");
}

function section(id: string, title: string, aside: string, body: string): string {
  return `<section class="section" id="${id}" aria-labelledby="${id}-heading">
    <div class="section-head"><h2 id="${id}-heading">${escapeHtml(title)}</h2><p>${escapeHtml(aside)}</p></div>
    ${body}
  </section>`;
}

/** Standing Redline policy (README safety boundary). These are guarantees of the product, not measurements of this session. */
function boundary(): string {
  const guards: ReadonlyArray<readonly [string, string]> = [
    ["A plan is not a repair", "A verified plan is a dry run. Nothing is repaired until a human authorizes it and a worker runs."],
    ["Humans decide", "Approval records a decision only. Redline does not commit, push, open pull requests or merge."],
    ["Protected paths stay off-limits", "Authentication, secrets, environment, migrations, CI, lockfiles, dependencies and infrastructure are denied or escalated."],
    ["Uncertainty escalates", "High-risk or unclear cases stop at a person instead of guessing."]
  ];
  return `<div class="section-head spaced"><h2 id="boundary-heading">Where Redline stops</h2><p>Standing product policy, not a measurement of this session</p></div>
    <div class="boundary">${guards.map(([title, body], position) => `<article class="guard"><span class="guard-n">0${position + 1}</span><h3>${escapeHtml(title)}</h3><p>${escapeHtml(body)}</p></article>`).join("")}</div>`;
}

/** Render the sanitized digest as a standalone, inert HTML document. */
export function renderNightDigest(digest: NightDigest): string {
  const rules: PercentRules = new Map();
  const open = digest.incidents.length <= 2;
  const incidents = digest.incidents.length === 0
    ? emptyState("No incidents were reported for this session.")
    : digest.incidents.map((item, position) => incident(item, position, open || item.tone === "bad")).join("");
  const strip = nightStrip(digest, rules);
  const outcomeBreakdown = outcomes(digest.outcomes, rules);
  // The policy allows only this exact stylesheet, identified by its hash.
  const stylesheet = `${styles}${[...rules.values()].sort(compareCodeUnits).join("\n")}\n`;
  const stylesheetHash = createHash("sha256").update(stylesheet, "utf8").digest("base64");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="dark">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'sha256-${stylesheetHash}'; base-uri 'none'; form-action 'none'">
  <title>Night Digest | Redline</title>
  <style>${stylesheet}</style>
</head>
<body>
  <a class="skip" href="#attention">Skip to what needs attention</a>
  <nav class="topbar" aria-label="Report sections"><div class="topbar-in">
    <span class="brand"><span class="live" aria-hidden="true"></span>REDLINE</span>
    <div class="links">${navigation(digest)}</div>
  </div></nav>
  <main>
  <header class="hero">
    <p class="eyebrow">Night Shift <span>/</span> Session report</p>
    <h1>Night Digest<span class="period" aria-hidden="true">.</span></h1>
    <p class="verdict">${escapeHtml(verdict(digest))}</p>
    <p class="lede">A read-only briefing assembled from the night's recorded watcher, run and proposal evidence.</p>
    <dl class="session">
      <div><dt>Session</dt><dd><strong class="sess-status">${text(digest.session.status)}</strong><span class="sess-note">${text(digest.session.note)}</span></dd></div>
      <div><dt>Started</dt><dd>${stamp(digest.session.start)}</dd></div>
      <div><dt>Ended</dt><dd>${stamp(digest.session.end)}</dd></div>
      <div><dt>Duration</dt><dd>${text(digest.session.duration)}</dd></div>
    </dl>
    ${strip}
  </header>
  ${section("glance", "Night at a glance", "Recorded counts for the session", tiles(digest.metrics))}
  ${section("attention", "Human attention", "What a person needs to review next", attention(digest.attention, digest.incidents))}
  ${section("outcomes", "Outcome breakdown", "Each stage counted on its own; a plan is never a repair", outcomeBreakdown + boundary())}
  ${section("timeline", "Incident timeline", "Recognized times in UTC, with IST for convenience", timeline(digest.timeline))}
  ${section("incidents", "PR investigation details", "Evidence and context per incident", `<p class="legend">GitHub API recorded: source metadata identifies GitHub &middot; Fixture: simulated data &middot; Unknown: provenance not established. Source labels are based on recorded evidence. The stage tracker shows which stages have recorded evidence; it does not infer anything that was not recorded.</p>${incidents}`)}
  ${section("recovery", "Recovery and reliability", "Reported recovery activity", `<div class="panel">${list(digest.recovery, "No recovery activity was reported.")}</div><p class="callout">Recorded checkpoints and resumptions describe what happened in these runs. A recovery test or fixture does not prove unattended production reliability.</p>`)}
  ${section("notes", "Notes and caveats", "Gaps in the source data", `<div class="panel notes">${list(digest.warnings, "No warnings were reported.")}</div>`)}
  <footer><span>Redline &middot; Night Digest &middot; Recognized timestamps are shown in UTC, with IST as a convenience.</span><span>Review before sharing publicly.</span></footer>
</main></body>
</html>`;
}
