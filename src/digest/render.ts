import type { DigestIncident, DigestMetric, DigestTimelineEvent, NightDigest } from "./types.ts";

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

/** Only convert explicit-offset timestamps; timezone-less input is not assumed to be UTC. */
function timestamp(value: string | null): string {
  if (value === null || value === "") return '<span class="muted">Not reported</span>';
  const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|([+-])(\d{2}):(\d{2}))$/i.exec(value);
  if (parts !== null) {
    const date = new Date(value);
    const offset = (parts[8] === "-" ? -1 : 1) * (Number(parts[9] ?? 0) * 60 + Number(parts[10] ?? 0));
    const local = new Date(date.getTime() + offset * 60_000);
    // Date parsing can normalize impossible calendar dates; do not silently change them.
    if (!Number.isNaN(date.getTime()) && local.getUTCFullYear() === Number(parts[1]) &&
      local.getUTCMonth() + 1 === Number(parts[2]) && local.getUTCDate() === Number(parts[3]) &&
      local.getUTCHours() === Number(parts[4]) && local.getUTCMinutes() === Number(parts[5]) &&
      local.getUTCSeconds() === Number(parts[6] ?? 0)) {
      const iso = date.toISOString();
      return `<time datetime="${escapeHtml(iso)}">${escapeHtml(iso.replace("T", " ").replace("Z", " UTC"))}</time>`;
    }
  }
  return `<span>Unrecognized timestamp: ${escapeHtml(value)}</span>`;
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

function metrics(items: DigestMetric[], empty: string): string {
  if (items.length === 0) return `<p class="empty">${escapeHtml(empty)}</p>`;
  return `<div class="metric-grid">${items.map((item) => `<article class="metric">
    <h3>${text(item.label)}</h3><p class="metric-value">${text(item.value)}</p><p class="metric-detail">${text(item.detail)}</p>
  </article>`).join("")}</div>`;
}

function list(items: string[], empty: string): string {
  if (items.length === 0) return `<p class="empty">${escapeHtml(empty)}</p>`;
  return `<ul class="detail-list">${items.map((item) => `<li>${text(item)}</li>`).join("")}</ul>`;
}

function timeline(events: DigestTimelineEvent[]): string {
  if (events.length === 0) return '<p class="empty">No timeline events were reported for this session.</p>';
  return `<ol class="timeline">${events.map((event) => `<li class="timeline-item ${toneClass(event.tone)}">
    <div class="timeline-meta">${timestamp(event.timestamp)} ${sourceBadge(event.source)} <span class="badge ${toneClass(event.tone)}">${text(toneClass(event.tone))}</span></div>
    <h3>${text(event.title)}</h3><p>${text(event.detail)}</p>
  </li>`).join("")}</ol>`;
}

function reference(label: string, number: number | null, url: string | null): string {
  const safe = githubUrl(url);
  const value = number === null ? (safe === null ? "Not reported" : `View ${label}`) : `#${String(number)}`;
  const rendered = safe === null ? escapeHtml(value) : `<a href="${escapeHtml(safe)}">${escapeHtml(value)}</a>`;
  const note = url !== null && safe === null ? ' <span class="muted">(link unavailable: not an allowed GitHub URL)</span>' : "";
  return rendered + note;
}

function incident(item: DigestIncident): string {
  const sections = item.sections.length === 0
    ? '<p class="empty">No incident details were reported.</p>'
    : item.sections.map((section) => `<div class="incident-section"><h4>${text(section.heading)}</h4>${list(section.lines, "No details were reported.")}</div>`).join("");
  return `<article class="incident">
    <div class="incident-header"><div><p class="eyebrow">Incident</p><h3>${text(item.id)}</h3></div>
      <div class="badges">${sourceBadge(item.source)} <span class="badge ${toneClass(item.tone)}"><span class="sr-only">Tone: ${text(toneClass(item.tone))}. </span>${text(item.status)}</span></div></div>
    <dl class="incident-facts">
      <div><dt>Repository</dt><dd>${text(item.repository)}</dd></div>
      <div><dt>Pull request</dt><dd>${reference("pull request", item.prNumber, item.prUrl)}</dd></div>
      <div><dt>Workflow run</dt><dd>${reference("workflow run", item.workflowRunId, item.workflowUrl)}</dd></div>
      <div><dt>Job</dt><dd>${text(item.job)}</dd></div>
      <div><dt>Job ID</dt><dd>${text(item.jobId)}</dd></div>
      <div><dt>Failed step</dt><dd>${text(item.failedStep)}</dd></div>
    </dl>${sections}
  </article>`;
}

const styles = `
:root { color-scheme: dark; font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0a0e17; color: #e8edf7; }
* { box-sizing: border-box; }
body { margin: 0; background: radial-gradient(ellipse at 82% 0%, #1b2941 0, #0a0e17 38rem); line-height: 1.55; }
main { width: min(1120px, 100%); margin: 0 auto; padding: 48px 28px 72px; }
h1, h2, h3, h4, p { margin: 0; }
h1, h2, h3, h4 { line-height: 1.25; }
h1 { font-size: clamp(2.4rem, 6vw, 4.5rem); letter-spacing: -.055em; }
h2 { font-size: 1.35rem; letter-spacing: -.025em; }
h3 { font-size: 1rem; }
a { color: #a6c8ff; text-decoration-thickness: 1px; text-underline-offset: .2em; overflow-wrap: anywhere; }
a:hover { color: #d3e4ff; }
a:focus-visible { outline: 2px solid #a6c8ff; outline-offset: 3px; border-radius: 2px; }
.eyebrow { color: #b7c8e6; text-transform: uppercase; letter-spacing: .14em; font-size: .72rem; font-weight: 750; }
.hero { padding: 8px 0 34px; border-bottom: 1px solid #2c3749; }
.hero-top { display: flex; justify-content: space-between; gap: 20px; align-items: center; margin-bottom: 36px; }
.brand { color: #e4e9f4; font-weight: 800; font-size: .85rem; letter-spacing: .12em; text-transform: uppercase; }
.brand::before { content: ''; display: inline-block; width: 9px; height: 9px; border-radius: 50%; background: #ff6d7e; margin-right: 10px; }
.hero-copy { display: grid; grid-template-columns: minmax(0, 1fr) minmax(240px, 350px); align-items: end; gap: 28px; }
.hero-description { margin-top: 12px; color: #b8c5d9; max-width: 48ch; font-size: 1.04rem; }
.session-summary { border-left: 2px solid #e66c7d; padding-left: 20px; color: #d4ddea; }
.session-summary strong { display: block; margin: 5px 0; color: #f3f6fc; font-size: 1.1rem; overflow-wrap: anywhere; }
.session-summary p:last-child { color: #b8c5d9; overflow-wrap: anywhere; }
.session-facts { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 20px; margin: 30px 0 0; }
dt { color: #a9b8ce; font-size: .76rem; font-weight: 700; text-transform: uppercase; letter-spacing: .08em; }
dd { margin: 5px 0 0; color: #e8edf7; overflow-wrap: anywhere; }
.section { margin-top: 42px; }
.section-heading { display: flex; justify-content: space-between; gap: 12px; align-items: baseline; margin-bottom: 16px; }
.section-heading p { color: #a9b8ce; font-size: .86rem; }
.metric-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(195px, 1fr)); gap: 12px; }
.metric, .incident, .panel { background: #141c2a; border: 1px solid #2a384d; border-radius: 12px; }
.metric { padding: 20px; min-width: 0; }
.metric h3 { color: #b8c5d9; font-size: .83rem; font-weight: 650; overflow-wrap: anywhere; }
.metric-value { margin-top: 12px; color: #f3f6fc; font-size: 1.8rem; font-weight: 750; letter-spacing: -.035em; overflow-wrap: anywhere; }
.metric-detail { margin-top: 5px; color: #aebbd0; font-size: .86rem; overflow-wrap: anywhere; }
.panel { padding: 22px 24px; }
.panel.attention { background: #29231d; border-color: #775638; }
.panel.attention .detail-list li::marker { color: #f6bd73; }
.empty, .muted { color: #b2bfd2; }
.empty { font-size: .93rem; }
.detail-list { margin: 0; padding-left: 1.25rem; }
.detail-list li { padding-left: .2rem; overflow-wrap: anywhere; }
.detail-list li + li { margin-top: 8px; }
.detail-list li, .timeline-item p { white-space: pre-wrap; }
.badge { display: inline-block; border: 1px solid #53627a; border-radius: 999px; padding: 3px 9px; color: #d7e1ef; background: #273448; font-size: .73rem; font-weight: 700; line-height: 1.35; overflow-wrap: anywhere; }
.badge.good { color: #a7e8ca; background: #173a32; border-color: #326d59; }
.badge.warn { color: #ffda9d; background: #47321f; border-color: #80603b; }
.badge.bad { color: #ffc0c8; background: #492731; border-color: #86505c; }
.badge.neutral, .badge.source-unknown { color: #d4dfef; background: #273448; border-color: #53627a; }
.badge.source-real { color: #b7d4ff; background: #203854; border-color: #486989; }
.badge.source-fixture { color: #dec8ff; background: #362d4d; border-color: #695983; }
.timeline { list-style: none; padding: 0 0 0 11px; margin: 0; }
.timeline-item { position: relative; border-left: 1px solid #43536b; padding: 0 0 26px 26px; }
.timeline-item:last-child { padding-bottom: 0; }
.timeline-item::before { content: ''; position: absolute; top: 5px; left: -6px; width: 11px; height: 11px; border-radius: 50%; background: #a9b8ce; box-shadow: 0 0 0 4px #0a0e17; }
.timeline-item.good::before { background: #79d4a9; }
.timeline-item.warn::before { background: #f6bd73; }
.timeline-item.bad::before { background: #f28b99; }
.timeline-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 7px; color: #b8c5d9; font-size: .84rem; }
.timeline-item h3 { margin-top: 9px; overflow-wrap: anywhere; }
.timeline-item p { color: #b8c5d9; margin-top: 5px; overflow-wrap: anywhere; }
.incident + .incident { margin-top: 14px; }
.incident { padding: 24px; }
.incident-header { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 16px; }
.incident-header h3 { margin-top: 5px; font-size: 1.25rem; overflow-wrap: anywhere; }
.badges { display: flex; flex-wrap: wrap; gap: 7px; align-items: flex-start; }
.incident-facts { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 18px; margin: 22px 0 0; padding: 20px 0; border-top: 1px solid #303d50; border-bottom: 1px solid #303d50; }
.incident-section { margin-top: 20px; }
.incident-section h4 { margin-bottom: 9px; color: #dce5f4; font-size: .9rem; overflow-wrap: anywhere; }
.incident > .empty { margin-top: 20px; }
.legend { color: #aebbd0; font-size: .85rem; margin-bottom: 18px; }
footer { margin-top: 52px; padding-top: 20px; border-top: 1px solid #2c3749; color: #a9b8ce; font-size: .82rem; }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
@media (max-width: 650px) {
  main { padding: 28px 18px 48px; }
  .hero-top { margin-bottom: 28px; }
  .hero-copy { grid-template-columns: 1fr; gap: 24px; }
  .session-facts, .incident-facts { grid-template-columns: 1fr 1fr; }
  .section { margin-top: 34px; }
  .section-heading { display: block; }
  .section-heading p { margin-top: 5px; }
  .panel, .incident { padding: 18px; }
}
@media (max-width: 380px) {
  .session-facts, .incident-facts { grid-template-columns: 1fr; }
}
`;

/** Render the sanitized digest as a standalone, inert HTML document. */
export function renderNightDigest(digest: NightDigest): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="dark">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
  <title>Night Digest | Redline</title>
  <style>${styles}</style>
</head>
<body><main>
  <header class="hero">
    <div class="hero-top"><span class="brand">Redline</span><span class="eyebrow">Session report</span></div>
    <div class="hero-copy">
      <div><p class="eyebrow">The overnight briefing</p><h1>Night Digest<span aria-hidden="true">.</span></h1>
        <p class="hero-description">A clear view of the session, its incidents, and what needs your attention.</p></div>
      <div class="session-summary"><p class="eyebrow">Session status</p><strong>${text(digest.session.status)}</strong><p>${text(digest.session.note)}</p></div>
    </div>
    <dl class="session-facts">
      <div><dt>Started</dt><dd>${timestamp(digest.session.start)}</dd></div>
      <div><dt>Ended</dt><dd>${timestamp(digest.session.end)}</dd></div>
      <div><dt>Duration</dt><dd>${text(digest.session.duration)}</dd></div>
    </dl>
  </header>
  <section class="section" aria-labelledby="attention-heading">
    <div class="section-heading"><h2 id="attention-heading">Human attention</h2><p>Items to review</p></div>
    <div class="panel attention">${list(digest.attention, "No items requiring human attention were reported.")}</div>
  </section>
  <section class="section" aria-labelledby="metrics-heading">
    <div class="section-heading"><h2 id="metrics-heading">Night at a glance</h2><p>The session at a glance</p></div>
    ${metrics(digest.metrics, "No session metrics were reported.")}
  </section>
  <section class="section" aria-labelledby="outcomes-heading">
    <div class="section-heading"><h2 id="outcomes-heading">Outcome breakdown</h2><p>Reported results</p></div>
    ${metrics(digest.outcomes, "No outcome breakdown was reported.")}
  </section>
  <section class="section" aria-labelledby="timeline-heading">
    <div class="section-heading"><h2 id="timeline-heading">Incident timeline</h2><p>Recognized times shown in UTC</p></div>
    ${timeline(digest.timeline)}
  </section>
  <section class="section" aria-labelledby="incidents-heading">
    <div class="section-heading"><h2 id="incidents-heading">Incident details</h2><p>Evidence and context</p></div>
    <p class="legend">GitHub API recorded: source metadata identifies GitHub &middot; Fixture: simulated data &middot; Unknown: provenance not established. Source labels are based on recorded evidence.</p>
    ${digest.incidents.length === 0 ? '<p class="empty">No incidents were reported for this session.</p>' : digest.incidents.map(incident).join("")}
  </section>
  <section class="section" aria-labelledby="recovery-heading">
    <div class="section-heading"><h2 id="recovery-heading">Recovery</h2><p>Reported recovery activity</p></div>
    <div class="panel">${list(digest.recovery, "No recovery activity was reported.")}</div>
  </section>
  <section class="section" aria-labelledby="warnings-heading">
    <div class="section-heading"><h2 id="warnings-heading">Warnings</h2><p>Gaps and caveats</p></div>
    <div class="panel">${list(digest.warnings, "No warnings were reported.")}</div>
  </section>
  <footer>Redline &middot; Night Digest &middot; Recognized timestamps are shown in UTC.</footer>
</main></body>
</html>`;
}
