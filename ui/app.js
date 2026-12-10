// ARK Mission Control — a thin client over the vessel's governed gateway.
// Every view is a dispatch() call through POST /api/action; nothing here
// reads the database or decides what an actor may see.
//
// Projects are Arks whose pinned template_provenance points at a project
// template. Dashboards are whatever the resolved contract's `dashboard`
// declares — shell entries for chrome, panels for content.

const TOKEN_KEY   = 'ark.mc.token';
const PROJECT_KEY = 'ark.mc.project';

const state = {
  token: null, projects: [], current: null,
  readActions: new Set(),  // exposed actions that change nothing — hidden from Activity
  writes: new Set(),       // exposed actions that change something — drive the controls
  members: [],             // current project's artifacts — candidate evidence
  drawerId: null,          // artifact the drawer is showing, so a finished run only redraws its own task
  harness: null,           // cached harness.describe promise — drivers + allowed_roots for the task form
};
const $ = id => document.getElementById(id);

// ── storage (session-scoped; never required) ─────────────────────────────────
const store = {
  get(k)    { try { return sessionStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { sessionStorage.setItem(k, v); } catch { /* private mode */ } },
  del(k)    { try { sessionStorage.removeItem(k); } catch { /* private mode */ } },
};

// ── DOM ──────────────────────────────────────────────────────────────────────
// Data is only ever set as text — never parsed as HTML.
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

function rel(iso) {
  if (!iso) return '';
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (!Number.isFinite(s)) return '';
  if (s < 60) return 'just now';
  const units = [[60, 'm'], [60, 'h'], [24, 'd'], [30, 'mo'], [12, 'y']];
  let v = s / 60, unit = 'm';
  for (let i = 1; i < units.length && v >= units[i][0]; i++) { v /= units[i][0]; unit = units[i][1]; }
  return `${Math.floor(v)}${unit} ago`;
}

const VIEWER_TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
const tzShort = (iso, tz) => new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'short' })
  .formatToParts(new Date(iso)).find(p => p.type === 'timeZoneName')?.value || tz;
function dayLabel(iso) {
  const d = new Date(iso);
  const key = x => x.toDateString();
  const today = new Date();
  const tomorrow = new Date(Date.now() + 86400000);
  if (key(d) === key(today)) return 'Today';
  if (key(d) === key(tomorrow)) return 'Tomorrow';
  return d.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' });
}
// Wall-clock 'YYYY-MM-DDTHH:MM' of an instant in a timezone (display/prefill only;
// turning local time back into an instant is the server's job).
function localIn(iso, tz) {
  const p = {};
  for (const { type, value } of new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(iso))) p[type] = value;
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

// replaceChildren() stringifies null/false into text; this drops them.
const fill = (el, ...kids) => el.replaceChildren(...kids.flat().filter(k => k != null && k !== false));

const json = v => (typeof v === 'string' ? (() => { try { return JSON.parse(v); } catch { return {}; } })() : (v || {}));
const short = s => (s ? String(s).slice(0, 8) : '');

// ── gateway ──────────────────────────────────────────────────────────────────
class GatewayError extends Error {
  constructor(message, status, code) { super(message); this.status = status; this.code = code; }
}

async function request(path, init = {}) {
  const res = await fetch(path, {
    ...init,
    headers: { ...(init.headers || {}), authorization: `Bearer ${state.token}` },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.ok === false) {
    throw new GatewayError(body.error?.message || `HTTP ${res.status}`, res.status, body.error?.code);
  }
  return body;
}

// meta: only { quiet_override: true } is ever sent — "Run anyway" in Lamb Mode.
const call = async (action, payload = {}, meta = undefined) => (await request('/api/action', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ action, payload, ...(meta ? { meta } : {}) }),
})).data;

// ── token ────────────────────────────────────────────────────────────────────
// #token=…&project=… — token is moved into session storage and stripped
// from the address bar; project is a shareable deep link.
function readHash() {
  const params = new URLSearchParams(location.hash.slice(1));
  const token = params.get('token');
  if (token && /^[0-9a-f]{16,}$/i.test(token)) store.set(TOKEN_KEY, token);
  if (params.get('project')) store.set(PROJECT_KEY, params.get('project'));
  state.openOnLoad = params.get('artifact');
  state.viewOnLoad = params.get('view');
  if (token) history.replaceState(null, '', location.pathname);
  return store.get(TOKEN_KEY);
}

function renderTokenPrompt(message) {
  $('switcher').hidden = true;
  const input = h('input', { type: 'password', placeholder: 'gateway token', autocomplete: 'off', 'aria-label': 'Gateway token' });
  fill($('main'), h('section', { class: 'state' },
    h('h1', { text: 'Connect to this vessel' }),
    h('p', { class: 'muted', text: message || 'Open the link `ark serve` printed, or paste the token from the gateway.token file next to the vessel database.' }),
    h('form', { onsubmit: e => { e.preventDefault(); if (input.value.trim()) { store.set(TOKEN_KEY, input.value.trim()); boot(); } } },
      input, h('button', { class: 'btn', type: 'submit', text: 'Connect' })),
  ));
}

// ── projects ─────────────────────────────────────────────────────────────────
async function loadProjects() {
  const [{ arks = [] }, { templates = [] }] = await Promise.all([call('ark.list'), call('template.list')]);
  const projectTemplates = new Map();
  for (const t of templates) {
    const m = json(t.metadata);
    if (m.kind === 'project' || m.ark_type === 'project') {
      projectTemplates.set(t.id, t);
      if (t.slug) projectTemplates.set(t.slug, t);
    }
  }
  return arks
    .filter(a => {
      const p = json(a.metadata).template_provenance;
      return p && (projectTemplates.has(p.template_id) || projectTemplates.has(p.template_slug));
    })
    .map(a => { const p = json(a.metadata).template_provenance; return { ...a, template: projectTemplates.get(p.template_slug) || projectTemplates.get(p.template_id) }; })
    .sort((a, b) => String(a.title).localeCompare(String(b.title)));
}

function renderEmpty() {
  $('switcher').hidden = true;
  fill($('main'), h('section', { class: 'state' },
    h('h1', { text: 'No projects on this vessel yet' }),
    h('p', { class: 'muted', text: 'A project is an Ark made from a project template. Seed the templates once, then create one:' }),
    h('pre', { text: 'node cli/ark.js seed-projects\nnode cli/ark.js dispatch ark.create \\\n  --payload \'{"title":"My project","template_id":"project-developer"}\'' }),
    h('p', { class: 'faint', text: 'Projects are created from the CLI; Mission Control authors, approves and runs their tasks.' }),
  ));
}

function renderSwitcher() {
  const select = $('project-select');
  fill(select, ...state.projects.map(p =>
    h('option', { value: p.id, text: p.template ? `${p.title} · ${p.template.title}` : p.title })));
  select.value = state.current;
}

// ── project view ─────────────────────────────────────────────────────────────
async function renderProject(id) {
  state.view = 'project';
  $('approvals').classList.remove('active');
  state.current = id;
  store.set(PROJECT_KEY, id);
  renderSwitcher();
  fill($('main'), h('p', { class: 'muted', text: 'Loading project…' }));

  let d;
  try { d = await call('ark.get', { ark_id: id }); }
  catch (err) { return renderError(err); }
  state.members = d.artifacts || [];

  const dash  = d.contract?.dashboard || { shell: [], panels: [] };
  const shell  = new Set((dash.shell || []).map(s => s.type));
  $('switcher').hidden = !shell.has('project_switcher');

  const view = [];
  if (shell.has('project_header')) {
    const head = projectHeader(d);
    if (state.readActions.has('task.usage')) head.append(projectSpend(id));
    view.push(head);
  }
  const grid = h('div', { class: 'grid' });
  for (const panel of dash.panels || []) grid.append(panelShell(panel, d));
  view.push(grid);
  fill($('main'), ...view);
}

function projectHeader({ ark, template, artifacts = [] }) {
  const prov = json(ark.metadata).template_provenance || {};
  return h('section', { class: 'project-head' },
    h('span', { class: 'label', text: template?.title || 'Project' }),
    h('h1', { text: ark.title || ark.slug || ark.id }),
    ark.summary ? h('p', { class: 'summary', text: ark.summary }) : null,
    h('div', { class: 'meta-row' },
      h('span', { class: 'chip', text: prov.template_slug || template?.slug || 'project' }),
      h('span', { class: 'chip neutral', text: `${artifacts.length} artifact${artifacts.length === 1 ? '' : 's'}` }),
      prov.resolved_hash ? h('span', { class: 'chip neutral', title: `Pinned contract: ${prov.resolved_hash}\nresolver v${prov.resolver_version}`, text: `contract ${short(prov.resolved_hash)}` }) : null,
      h('span', { class: 'faint', text: `created ${rel(ark.created_at)}` }),
    ),
  );
}

// ── panels ───────────────────────────────────────────────────────────────────
function panelShell(panel, d) {
  const count = h('span', { class: 'count' });
  const scope = h('span', { class: 'pill scope' });
  const body  = h('div', { class: 'panel-body' }, h('div', { class: 'panel-empty', text: 'Loading…' }));
  const actionSlot = h('span', { class: 'panel-action' });
  const el = h('section', { class: 'panel', 'data-panel': panel.id || '' },
    h('header', { class: 'panel-head' }, h('h2', { text: panel.title || panel.id || panel.type }), count, scope, actionSlot),
    body);

  const renderer = PANELS[panel.type];
  if (!renderer) {
    fill(body, h('div', { class: 'panel-empty', text: `No renderer for panel type "${panel.type}".` }));
    return el;
  }
  renderer(panel, d)
    .then(({ rows, scope: s, empty, actions = [] }) => {
      scope.textContent = s;
      scope.classList.toggle('pill-accent', s === 'project');
      count.textContent = rows.length ? String(rows.length) : '';
      fill(actionSlot, ...actions.filter(Boolean).map(a => a.el || h('button', { class: 'mini-btn', type: 'button', onclick: a.onclick, text: a.label })));
      fill(body, ...(rows.length ? rows : [h('div', { class: 'panel-empty', text: empty })]));
    })
    .catch(err => fill(body, h('div', { class: 'panel-error', text: `${err.code ? err.code + ': ' : ''}${err.message}` })));
  return el;
}

function artifactRow(a) {
  const c = json(a.context);
  const stateLabel = c.state || a.status;
  return h('div', { class: 'row', tabindex: '0', role: 'button',
    onclick: () => openArtifact(a.id),
    onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openArtifact(a.id); } } },
    h('span', { class: 'row-title', text: a.title || a.slug || a.id }),
    h('span', { class: 'row-when', text: rel(a.updated_at || a.created_at) }),
    h('span', { class: 'row-sub' },
      h('span', { class: 'chip', text: a.artifact_type }),
      c.kind ? h('span', { class: 'chip neutral', text: c.kind }) : null,
      stateLabel ? h('span', { class: `chip neutral state-${stateLabel}`, text: stateLabel }) : null,
      a.summary ? h('span', { text: a.summary.length > 80 ? a.summary.slice(0, 80) + '…' : a.summary }) : null),
  );
}

const LEDGER_DOT = { closed: 'ok', error: 'bad', open: 'warn' };

// Runs system.cycle — the same call the timer makes. Vessel-wide: it fires
// whatever is due across every project, not just this one. Claiming is quick;
// any work it requested keeps running server-side (outcome 'claimed'), so the
// button follows those claims until they settle, then reloads the dashboard.
const CYCLE_POLL_MS = 3000;
const CYCLE_FOLLOW_MS = 20 * 60 * 1000; // a harness run times out at 15 min

function cycleButton() {
  const label = 'Run cycle';
  const btn = h('button', { class: 'mini-btn ghost', type: 'button', text: label, title: 'Fire due event occurrences (vessel-wide)' });
  const show = (text, title = '') => { btn.textContent = text; btn.title = title; };
  const outcomes = rs => Object.entries(rs.reduce((m, r) => ({ ...m, [r.outcome]: (m[r.outcome] || 0) + 1 }), {}))
    .map(([k, n]) => `${n} ${k}`).join(' · ');

  btn.onclick = async () => {
    btn.disabled = true; show('Running…');
    let fired = 0;
    try {
      const { results = [], quiet } = await call('system.cycle', {});
      if (quiet) {
        show('Quiet — nothing fired', 'Lamb Mode is on: the cycle claims nothing until you resume.');
        setTimeout(() => { btn.disabled = false; show(label, 'Fire due event occurrences (vessel-wide)'); }, 2500);
        return;
      }
      fired = results.length;
      const pending = results.filter(r => r.outcome === 'claimed');
      const settled = results.filter(r => r.outcome !== 'claimed');
      if (pending.length) {
        const ids = new Set(pending.map(r => r.occurrence_id));
        const until = Date.now() + CYCLE_FOLLOW_MS;
        while (Date.now() < until) {
          show(`${ids.size} running…`, pending.map(r => r.title).join('\n'));
          await new Promise(r => setTimeout(r, CYCLE_POLL_MS));
          const { chains = [] } = await call('chain.list', { status: 'claimed', limit: 100 });
          const still = new Set(chains.map(c => c.id));
          for (const id of [...ids]) if (!still.has(id)) ids.delete(id);
          if (!ids.size) break;
        }
        for (const r of pending) {
          const { chain } = await call('chain.get', { chain_id: r.occurrence_id });
          settled.push({ ...r, outcome: chain.status, error: chain.error ? json(chain.error) : null });
        }
      }
      show(fired ? outcomes(settled) : 'Nothing due',
        settled.map(r => `${r.title} — ${r.outcome}${r.error ? ` (${r.error.code || r.error.message})` : ''}`).join('\n') || 'Nothing came due');
    } catch (err) {
      show(err.code || 'Failed', err.message);
    }
    setTimeout(() => {
      if (fired && state.current) return renderProject(state.current);
      btn.disabled = false; show(label, 'Fire due event occurrences (vessel-wide)');
    }, 2500);
  };
  return btn;
}

// A claim still 'claimed' long after it started: its process most likely
// died mid-run. It is never re-run automatically — surfaced here instead.
// Matches SystemActions.STALE_AFTER_MS.
const STALE_CLAIM_MS = 60 * 60 * 1000;

async function staleClaims(eventIds) {
  if (!eventIds.size) return [];
  const { chains = [] } = await call('chain.list', { status: 'claimed', limit: 100 });
  return chains
    .map(c => ({ ...c, context: json(c.context) }))
    .filter(c => c.action === 'event.occurrence' && eventIds.has(c.context.event_id)
      && Date.now() - Date.parse(c.started_at || c.created_at) > STALE_CLAIM_MS);
}

const PANELS = {
  // source ark.get → the project's own members (already loaded).
  // source artifact.search → scoped to this project via ark_id.
  // Anything else runs as declared and is labelled vessel-wide.
  async artifact_list(panel, d) {
    const src = panel.source || {};
    if (!src.action || src.action === 'ark.get') {
      return { rows: (d.artifacts || []).map(artifactRow), scope: 'project', empty: 'Nothing in this project yet.' };
    }
    const projectScoped = src.action === 'artifact.search';
    const payload = { ...(src.payload || {}), ...(projectScoped ? { ark_id: d.ark.id } : {}) };
    const data = await call(src.action, payload);
    const tasks = projectScoped && src.payload?.artifact_type === 'task';
    // PR intents are tasks too, but they have their own panel.
    const items = (data.artifacts || data.arks || []).filter(a => !tasks || json(a.context).kind !== 'pr');
    return {
      rows: items.map(artifactRow), scope: projectScoped ? 'project' : 'vessel', empty: 'None yet.',
      actions: [tasks && state.writes.has('task.propose') ? { label: '+ Task', onclick: () => openTaskForm({ project: d.ark }) } : null],
    };
  },

  // Activity = what changed. Reads (including this dashboard's own) are in
  // the ledger too but would drown everything else, so the feed fetches
  // deeper and drops the gateway's read actions, then shows the declared
  // number of entries.
  async ledger_feed(panel) {
    const src  = panel.source || { action: 'ledger.list' };
    const want = Number(src.payload?.limit) || 20;
    const { ledger = [] } = await call(src.action, { ...(src.payload || {}), limit: Math.min(want * 5, 200) });
    const changes = ledger.filter(e => !state.readActions.has(e.action)).slice(0, want);
    const rows = changes.map(e => h('div', { class: 'row static' },
      h('span', { class: 'row-title mono', text: e.action }),
      h('span', { class: 'row-when', text: rel(e.opened_at) }),
      h('span', { class: 'row-sub' },
        h('span', { class: `dot ${LEDGER_DOT[e.status] || ''}`, title: e.status }),
        h('span', { text: e.status }),
        e.resolution ? h('span', { class: 'chip neutral', text: e.resolution }) : null,
        e.duration_ms != null ? h('span', { text: `${e.duration_ms} ms` }) : null,
        e.error ? (() => { const x = json(e.error); return h('span', { class: 'faint', title: x.message || null, text: x.code || x.message || String(e.error) }); })() : null),
    ));
    return { rows, scope: 'vessel', empty: 'No changes recorded yet.' };
  },

  // Upcoming occurrences, grouped by the viewer's local day. Times are shown
  // in the event's own timezone (that's what "09:00 daily" means), with the
  // zone named when it isn't the viewer's.
  async event_agenda(panel, d) {
    const src  = panel.source || { action: 'event.list' };
    const days = Number(src.payload?.days) || 14;
    const { occurrences = [], events = [], truncated } = await call(src.action, { ...(src.payload || {}), project_id: d.ark.id });
    const rows = [];
    const titles = new Map(events.map(e => [e.id, e.title]));
    const stale = state.readActions.has('chain.list') ? await staleClaims(new Set(titles.keys())).catch(() => []) : [];
    for (const c of stale) {
      rows.push(h('div', { class: 'row stale', tabindex: '0', role: 'button',
        title: `Occurrence ${c.id} was claimed but never settled. It won't re-run on its own.`,
        onclick: () => openArtifact(c.context.event_id),
        onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openArtifact(c.context.event_id); } } },
        h('span', { class: 'row-title', text: titles.get(c.context.event_id) || 'Event' }),
        h('span', { class: 'row-when', text: rel(c.started_at || c.created_at) }),
        h('span', { class: 'row-sub' },
          h('span', { class: 'dot warn' }),
          h('span', { text: `stale — the ${new Date(c.context.due_at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })} run never finished` }))));
    }
    let lastDay = null;
    for (const o of occurrences) {
      const day = dayLabel(o.at);
      if (day !== lastDay) { rows.push(h('div', { class: 'day', text: day })); lastDay = day; }
      rows.push(h('div', { class: 'row', tabindex: '0', role: 'button',
        onclick: () => openArtifact(o.event_id),
        onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openArtifact(o.event_id); } } },
        h('span', { class: 'row-title', text: o.title }),
        h('span', { class: 'row-when mono', text: o.local.slice(11) + (o.timezone !== VIEWER_TZ ? ` ${tzShort(o.at, o.timezone)}` : '') }),
        h('span', { class: 'row-sub' },
          h('span', { class: 'chip', text: o.event_type }),
          h('span', { text: o.recurrence }))));
    }
    if (truncated) rows.push(h('div', { class: 'panel-empty', text: 'More occurrences in this window than shown.' }));
    return {
      rows, scope: 'project', empty: `Nothing scheduled in the next ${days} days.`,
      actions: [
        state.writes.has('system.cycle') ? { el: cycleButton() } : null,
        state.writes.has('event.create') ? { label: '+ Event', onclick: () => openEventForm({ project: d.ark }) } : null,
      ],
    };
  },

  // PR intents: tasks of kind 'pr' in this project — proposals for a pull
  // request, made from a review. Nothing here opens one.
  async pr_intents(panel, d) {
    const src = panel.source || { action: 'artifact.search', payload: { artifact_type: 'task' } };
    const { artifacts = [] } = await call(src.action, { ...(src.payload || {}), ark_id: d.ark.id });
    const rows = artifacts.filter(a => json(a.context).kind === 'pr').map(a => {
      const c = json(a.context);
      const pr = c.inputs?.pr || {};
      return h('div', { class: 'row', tabindex: '0', role: 'button',
        onclick: () => openArtifact(a.id),
        onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openArtifact(a.id); } } },
        h('span', { class: 'row-title', text: a.title }),
        h('span', { class: 'row-when', text: rel(a.updated_at || a.created_at) }),
        h('span', { class: 'row-sub' },
          c.state ? h('span', { class: `chip neutral state-${c.state}`, text: c.state }) : null,
          h('span', { class: 'mono', text: `${pr.repository?.alias || '?'} · ${pr.branch ? `${pr.branch} → ` : ''}${pr.base || 'main'}` })));
    });
    return { rows, scope: 'project', empty: 'None yet — propose one from a review.' };
  },

  // The project's repositories — what its tasks can inherit.
  async repositories(panel, d) {
    const repos = await loadProjectRepos(d.ark.id);
    const editable = state.writes.has('repository.update');
    const rows = repos.map(r => {
      const open = () => (editable ? openRepoForm({ project: d.ark, repo: r }) : openArtifact(r.id));
      return h('div', { class: 'row', tabindex: '0', role: 'button', onclick: open,
        onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } } },
        h('span', { class: 'row-title mono', text: r.alias }),
        h('span', { class: 'row-when mono', title: 'default branch', text: r.default_branch || 'main' }),
        h('span', { class: 'row-sub' },
          h('span', { class: 'mono', text: r.path }),
          r.remote ? h('span', { class: 'chip neutral', text: r.remote }) : null));
    });
    return {
      rows, scope: 'project', empty: 'No repositories yet. Tasks can inherit the ones added here.',
      actions: [state.writes.has('repository.add') ? { label: '+ Repository', onclick: () => openRepoForm({ project: d.ark }) } : null],
    };
  },

  // The project's workflows (template defaults and its own) and recent runs.
  async workflows(panel, d) {
    const [{ workflows = [] }, { artifacts: runs = [] }] = await Promise.all([
      call('workflow.definitions', { project_id: d.ark.id }),
      call('artifact.search', { artifact_type: 'workflow_run', ark_id: d.ark.id }),
    ]);
    const rows = workflows.map(w => {
      const open = () => openDefinition(w, d.ark);
      return h('div', { class: 'row', tabindex: '0', role: 'button', onclick: open,
        onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } } },
        h('span', { class: 'row-title', text: w.title || w.alias }),
        h('span', { class: 'row-when mono', text: w.revision ? `r${w.revision}` : '' }),
        h('span', { class: 'row-sub' },
          h('span', { class: 'chip', text: w.alias }),
          h('span', { class: 'chip neutral', title: w.overrides ? `Replaces the ${w.overrides} default` : null, text: w.from === 'project' ? (w.overrides ? 'project override' : 'project') : 'template' }),
          w.error ? h('span', { class: 'panel-error inline-error', text: 'invalid' }) : h('span', { text: stepChain(w.steps) })));
    });
    const recent = [...runs].sort((x, y) => String(y.created_at).localeCompare(String(x.created_at))).slice(0, 8);
    if (recent.length) rows.push(h('div', { class: 'day', text: 'Runs' }), ...recent.map(artifactRow));
    return { rows, scope: 'project', empty: 'No workflows — this project\'s template offers none.' };
  },

  async harness_status(panel) {
    const src = panel.source || { action: 'harness.describe' };
    const { drivers = [] } = await call(src.action, src.payload || {});
    const rows = drivers.map(dr => h('div', { class: 'row static' },
      h('span', { class: 'row-title', text: dr.name }),
      h('span', { class: 'row-when', text: dr.version || '' }),
      h('span', { class: 'row-sub' },
        h('span', { class: `dot ${dr.available ? 'ok' : 'bad'}` }),
        h('span', { class: 'chip', text: dr.kind }),
        h('span', { text: dr.available ? 'available' : (dr.reason || 'unavailable') }),
        dr.cooldown_until ? h('span', { class: 'faint', text: `cooling down until ${new Date(dr.cooldown_until).toLocaleTimeString()}` }) : null),
    ));
    return { rows, scope: 'vessel', empty: 'No agent drivers configured on this vessel.' };
  },
};

// ── artifact drawer ──────────────────────────────────────────────────────────
async function openArtifact(id) {
  const body = $('drawer-body');
  state.drawerId = id;
  $('drawer-type').textContent = 'Artifact';
  fill(body, h('p', { class: 'muted', text: 'Loading…' }));
  $('drawer').hidden = false;
  $('drawer-close').focus();

  let d;
  try { d = await call('artifact.get', { artifact_id: id }); }
  catch (err) { return fill(body, h('p', { class: 'panel-error', text: err.message })); }

  const a = d.artifact;
  const c = json(a.context);
  $('drawer-type').textContent = a.artifact_type;
  const kv = [
    ['id', h('span', { class: 'mono', text: a.id })],
    ['status', a.status],
    c.state ? ['state', h('span', { class: `chip neutral state-${c.state}`, text: c.state })] : null,
    c.approved ? ['approved', `${rel(c.approved.at)}${c.approved.by ? ` · ${short(c.approved.by)}` : ''}${c.approved.note ? ` — ${c.approved.note}` : ''}`] : null,
    c.completed ? ['completed', `${rel(c.completed.at)}${c.completed.by ? ` · ${short(c.completed.by)}` : ''}${c.completed.evidence?.note ? ` — ${c.completed.evidence.note}` : ''}`] : null,
    c.completed?.evidence?.artifacts?.length ? ['evidence', `${c.completed.evidence.artifacts.length} artifact${c.completed.evidence.artifacts.length === 1 ? '' : 's'}`] : null,
    ['visibility', c.visibility || '—'],
    ['created', a.created_at ? `${new Date(a.created_at).toLocaleString()} (${rel(a.created_at)})` : '—'],
    ['updated', a.updated_at ? rel(a.updated_at) : '—'],
  ].filter(Boolean);

  fill(body, 
    h('h3', { text: a.title || a.slug || a.id }),
    a.summary ? h('p', { class: 'muted', text: a.summary }) : null,
    a.artifact_type === 'task' && c.kind === 'pr' ? prSection(a, c) : null,
    a.artifact_type === 'task' && c.workflow_run ? stepBanner(c.workflow_run) : null,
    a.artifact_type === 'workflow_run' ? runSection(a) : null,
    a.artifact_type === 'workflow' ? definitionSection(c) : null,
    a.artifact_type === 'task' && c.state && c.kind !== 'pr' ? taskScope(a, c) : null,
    a.artifact_type === 'review' && (state.writes.has('task.propose') || state.writes.has('review.dismiss')) ? reviewActions(a) : null,
    a.artifact_type === 'task' ? taskControls(a, c) : null,
    a.artifact_type === 'event' ? eventSection(a, c) : null,
    a.artifact_type === 'library_proposal' ? librarySection(a, c) : null,
    h('dl', { class: 'kv' }, kv.flatMap(([k, v]) => [h('dt', { text: k }), h('dd', {}, v)])),
    a.body ? h('div', { class: 'section' }, h('div', { class: 'label', text: 'Body' }), h('div', { class: 'body-text', text: a.body })) : null,
    a.artifact_type === 'task' && state.readActions.has('task.history') ? taskHistory(a) : h('div', { class: 'section' },
      // What already happened to this artifact (artifact_events) — "History",
      // so it never reads as a scheduled event.
      h('div', { class: 'label', text: `History (${(d.events || []).length})` }),
      ...((d.events || []).length
        ? d.events.map(ev => h('div', { class: 'event' },
            h('span', { class: 'chip neutral', text: ev.event_type }),
            h('span', { text: ev.event_name || '' }),
            h('span', { class: 'faint', text: rel(ev.created_at) })))
        : [h('p', { class: 'faint', text: 'Nothing recorded yet.' })])),
  );
}

// ── task history + spend ─────────────────────────────────────────────────────
// task.history / task.usage. Cost is shown as recorded: reported dollars,
// "free" for free/local models, and unpriced calls counted — never as $0.
const usd = n => (n > 0 && n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`);
function spendText(t) {
  if (!t || !t.calls) return null;
  const parts = [];
  if (t.usd_reported > 0) parts.push(usd(t.usd_reported));
  if (t.unpriced) parts.push(`${t.unpriced} unpriced`);
  if (t.requests) parts.push(`${t.requests} premium req${t.requests === 1 ? '' : 's'}`);
  return parts.join(' · ') || 'free';
}
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const MISSING_LABEL = { ledger_id: 'no ledger link', attempts: 'no attempt detail' };
const EVIDENCE_LABEL = { review: 'from its review', last_attempt: 'from the last attempt' };

function taskHistory(a) {
  const box = h('div', { class: 'section' }, h('div', { class: 'label', text: 'History' }), h('p', { class: 'faint', text: 'Loading…' }));
  const list = h('div', { class: 'timeline' });
  const more = h('button', { class: 'mini-btn ghost', type: 'button', text: 'Older', hidden: true });
  let before = null;
  const load = async () => {
    more.disabled = true;
    try {
      const d = await call('task.history', { task_id: a.id, limit: 20, ...(before ? { before } : {}) });
      if (!before) fill(box, h('div', { class: 'label', text: 'History' }), historySummary(d.summary), list, more);
      list.append(...d.entries.map(historyEntry));
      before = d.next_before;
      more.hidden = !before;
      more.disabled = false;
    } catch (err) {
      fill(box, h('div', { class: 'label', text: 'History' }), h('p', { class: 'panel-error', text: errText(err) }));
    }
  };
  more.onclick = load;
  load();
  return box;
}

function historySummary(s) {
  const r = s.runs;
  const total = r.succeeded + r.failed + r.cancelled + (r.blocked || 0) + r.cached;
  if (!total) return h('p', { class: 'faint hint', text: 'No runs yet.' });
  const counts = [['succeeded', r.succeeded], ['failed', r.failed], ['cancelled', r.cancelled], ['blocked by an outage', r.blocked || 0], ['cached', r.cached]]
    .filter(([, n]) => n).map(([k, n]) => `${n} ${k}`).join(' · ');
  const spend = spendText(s.usage);
  return h('div', { class: 'history-summary' },
    h('span', { text: `${plural(total, 'run')} — ${counts}` }),
    spend ? h('span', { class: 'chip neutral', title: s.usage ? `${s.usage.calls} model calls, ${s.usage.failed} failed\n${s.usage.prompt_tokens + s.usage.completion_tokens} tokens recorded` : null, text: spend }) : null,
    s.runs_without_attempts ? h('span', { class: 'faint', text: `${plural(s.runs_without_attempts, 'run')} without attempt detail` }) : null);
}

function historyEntry(e) {
  const when = h('span', { class: 'faint', title: e.at ? new Date(e.at).toLocaleString() : null, text: rel(e.at) });
  const provenance = e.evidence !== 'event' && EVIDENCE_LABEL[e.evidence]
    ? h('span', { class: 'faint', text: [EVIDENCE_LABEL[e.evidence], ...e.missing.map(m => MISSING_LABEL[m] || `no ${m}`)].join(' · ') })
    : null;

  if (e.kind !== 'run') {
    const d = e.detail || {};
    const label = e.type.startsWith('task.') ? e.type.slice(5) : e.type;
    const extra = [d.note, Array.isArray(d.changed) && d.changed.length ? `changed ${d.changed.join(', ')}` : null].filter(Boolean).join(' — ');
    return h('div', { class: 'tl' },
      h('span', { class: `chip neutral${label === 'approved' ? ' state-ready' : label === 'completed' ? ' state-resolved' : ''}`, text: label }),
      h('span', { class: 'tl-main', text: extra || e.name || '' }),
      when);
  }

  const run = e.run;
  const head = [run.cached ? 'cached review' : null, run.driver, run.model].filter(Boolean).join(' · ');
  const chain = run.attempts.length > 1
    ? run.attempts.map(x => `${x.provider} ${x.ok ? '✓' : '✕'}${x.code ? ` ${x.code}` : ''}`).join(' → ')
    : null;
  const spend = run.cached ? 'no model calls' : spendText(run.totals);
  return h('div', { class: 'tl' },
    h('span', { class: `chip neutral attempt-${run.outcome}`, text: run.outcome === 'running' ? 'running' : `run ${run.outcome}` }),
    h('span', { class: 'tl-main', text: head || (run.code ? '' : '—') }),
    when,
    h('div', { class: 'tl-sub' },
      run.code ? h('span', { class: 'mono', title: run.message || null, text: run.code }) : null,
      chain ? h('span', { class: 'mono', text: chain }) : null,
      spend ? h('span', { class: 'chip neutral', text: spend }) : null,
      run.findings != null ? h('span', { text: plural(run.findings, 'finding') }) : null,
      run.review_id ? h('button', { class: 'link inline', type: 'button', text: `review ${short(run.review_id)}`, onclick: () => openArtifact(run.review_id) }) : null,
      run.ledger_id ? h('span', { class: 'mono faint', title: `Ledger ${run.ledger_id}${run.via ? ` (${run.via})` : ''}`, text: `ledger ${short(run.ledger_id)}` }) : null,
      provenance));
}

// What the project's tasks have spent — agent runs, as recorded.
function projectSpend(id) {
  const row = h('div', { class: 'spend-row' });
  call('task.usage', { project_id: id }).then(u => {
    const r = u.runs;
    const total = r.succeeded + r.failed + r.cancelled + r.cached;
    const providers = Object.entries(u.by_provider).sort(([, x], [, y]) => (y.usd_reported - x.usd_reported) || (y.calls - x.calls));
    fill(row,
      h('span', { class: 'label', title: 'Agent runs on this project\'s tasks. Direct LLM calls are recorded on their own ledger rows.', text: 'Agent spend' }),
      h('span', { class: 'chip', text: spendText(u.usage) || (total ? 'free' : 'no runs yet') }),
      total ? h('span', { class: 'faint', text: `${plural(total, 'run')} across ${plural(u.tasks, 'task')}${r.failed ? ` · ${r.failed} failed` : ''}` }) : null,
      ...providers.map(([name, t]) => h('span', { class: 'chip neutral', title: `${t.calls} calls, ${t.failed} failed${t.requests ? `, ${t.requests} premium requests` : ''}`, text: `${name} ${spendText(t)}` })),
      u.runs_without_attempts ? h('span', { class: 'faint', text: `${plural(u.runs_without_attempts, 'run')} without attempt detail` }) : null);
  }).catch(() => row.remove());
  return row;
}

// ── events ───────────────────────────────────────────────────────────────────
// Schedule, next occurrences and lifecycle controls for a scheduled event.
// A plain (unscheduled) event gets a "Schedule" button instead.
function eventSection(a, c) {
  const can = action => state.writes.has(action);
  const wrap = h('section', { class: 'event-box' });

  if (!c.schedule) {
    fill(wrap,
      h('div', { class: 'label', text: 'Not scheduled' }),
      h('p', { class: 'faint hint', text: 'A plain event. Give it a time to put it on the calendar.' }),
      can('event.update') ? h('div', { class: 'actions' }, h('button', { class: 'btn', type: 'button', text: 'Schedule', onclick: () => openEventForm({ event: a }) })) : null);
    return wrap;
  }

  const s = c.schedule;
  const next = h('div', { class: 'next' }, h('p', { class: 'faint', text: 'Loading…' }));
  call('event.list', { event_id: a.id, days: 366, limit: 5 })
    .then(({ occurrences = [] }) => fill(next, ...(occurrences.length
      ? occurrences.map(o => h('div', { class: 'occ' },
          h('span', { text: dayLabel(o.at) }),
          h('span', { class: 'mono', text: `${o.local.slice(11)} ${tzShort(o.at, o.timezone)}` })))
      : [h('p', { class: 'faint', text: c.state === 'active' ? 'No more occurrences.' : `None while ${c.state}.` })])))
    .catch(err => fill(next, h('p', { class: 'panel-error', text: err.message })));

  const error = h('p', { class: 'panel-error', hidden: true });
  const act = async (action, payload = {}) => {
    error.hidden = true;
    try { await call(action, { event_id: a.id, ...payload }); await openArtifact(a.id); if (state.current) renderProject(state.current); }
    catch (err) { error.textContent = `${err.code ? err.code + ': ' : ''}${err.message}`; error.hidden = false; }
  };

  // Cancelling is final: first click arms, second confirms; it disarms itself.
  let armed = null;
  const cancelBtn = h('button', { class: 'btn ghost danger', type: 'button', text: 'Cancel event', onclick: () => {
    if (armed) { clearTimeout(armed); armed = null; return act('event.cancel'); }
    cancelBtn.textContent = 'Confirm — this is final';
    cancelBtn.classList.add('armed');
    armed = setTimeout(() => { armed = null; cancelBtn.textContent = 'Cancel event'; cancelBtn.classList.remove('armed'); }, 4000);
  } });

  const live = c.state !== 'cancelled';
  // What firing does: nothing, run a task, or launch a workflow on its
  // standing approval (event.approve_workflow).
  const ref = c.action_ref;
  const runs = h('div', { class: 'stack' });
  if (!ref) fill(runs, h('span', { class: 'faint', text: 'nothing — a reminder' }));
  else if (ref.kind === 'task') fill(runs, h('button', { class: 'link inline', type: 'button', text: `task ${short(ref.id)}`, onclick: () => openArtifact(ref.id) }));
  else {
    const wa = c.workflow_approval;
    const approveBtn = h('button', { class: 'mini-btn', type: 'button', text: wa ? 'Approve again' : 'Approve workflow' });
    approveBtn.onclick = () => { approveBtn.disabled = true; act('event.approve_workflow'); };
    const status = h('span', { class: wa ? 'faint' : 'warn-hint', text: wa ? `approved r${wa.revision} · ${rel(wa.at)}` : 'not approved — firings won\'t launch it' });
    fill(runs, h('span', {}, 'workflow ', h('span', { class: 'chip', text: ref.alias })), status,
      live && can('event.approve_workflow') && !wa ? h('div', {}, approveBtn) : null);
    if (wa && state.current && state.readActions.has('workflow.definitions')) {
      call('workflow.definitions', { project_id: state.current }).then(({ workflows = [] }) => {
        const now = workflows.find(w => w.alias === ref.alias);
        if (now && (now.revision !== wa.revision || now.from !== wa.from)) {
          status.className = 'warn-hint';
          status.textContent = `the workflow changed (approved r${wa.revision}, now r${now.revision}${now.from !== wa.from ? `, ${now.from}` : ''}) — firings are blocked until it's approved again`;
          if (live && can('event.approve_workflow')) runs.append(h('div', {}, approveBtn));
        }
      }).catch(() => {});
    }
  }
  fill(wrap,
    h('div', { class: 'event-head' },
      h('span', { class: 'chip', text: c.event_type }),
      h('span', { class: `chip neutral state-${c.state}`, text: c.state })),
    h('dl', { class: 'kv' },
      h('dt', { text: 'repeats' }), h('dd', { text: s.kind === 'once' ? 'once' : describeEvery(s.every) }),
      h('dt', { text: s.kind === 'once' ? 'at' : 'from' }), h('dd', { class: 'mono', text: `${localIn(s.start_at, c.timezone).replace('T', ' ')} ${tzShort(s.start_at, c.timezone)}` }),
      s.end_at ? h('dt', { text: 'until' }) : null, s.end_at ? h('dd', { class: 'mono', text: localIn(s.end_at, c.timezone).replace('T', ' ') }) : null,
      h('dt', { text: 'timezone' }), h('dd', { text: c.timezone }),
      h('dt', { text: 'version' }), h('dd', { text: `v${c.schedule_version || 1}` }),
      h('dt', { text: 'runs' }), h('dd', {}, runs)),
    h('div', { class: 'label', text: 'Next' }),
    next,
    live ? h('div', { class: 'actions' },
      can('event.update') ? h('button', { class: 'btn ghost', type: 'button', text: 'Edit', onclick: () => openEventForm({ event: a }) }) : null,
      c.state === 'active' && can('event.pause')  ? h('button', { class: 'btn ghost', type: 'button', text: 'Pause',  onclick: () => act('event.pause') }) : null,
      c.state === 'paused' && can('event.resume') ? h('button', { class: 'btn', type: 'button', text: 'Resume', onclick: () => act('event.resume') }) : null,
      can('event.cancel') ? cancelBtn : null) : null,
    error);
  return wrap;
}

function describeEvery(every) {
  const m = /^(\d+)([hdw])$/.exec(every || '');
  if (!m) return every;
  const word = { h: 'hour', d: 'day', w: 'week' }[m[2]];
  return m[1] === '1' ? `every ${word}` : `every ${m[1]} ${word}s`;
}

// V8's list omits "UTC", which is also a common VIEWER_TZ.
const TIMEZONES = (() => {
  let zones; try { zones = Intl.supportedValuesOf('timeZone'); } catch { zones = [VIEWER_TZ]; }
  return zones.includes('UTC') ? zones : ['UTC', ...zones];
})();

// Create (with a project) or edit/schedule (with an event) in the drawer.
// Times are entered as wall-clock time in the chosen timezone and sent as
// start_local — the server turns them into instants, DST included.
const field = (label, input) => h('label', { class: 'field' }, h('span', { class: 'label', text: label }), input);
// Several controls under one heading — a <label> can't hold them (nor nest).
const group = (label, content) => h('div', { class: 'field', role: 'group', 'aria-label': label }, h('span', { class: 'label', text: label }), content);

function openEventForm({ project, event }) {
  const c = event ? json(event.context) : {};
  const s = c.schedule || null;
  const tz0 = c.timezone || VIEWER_TZ;
  const start0 = s ? localIn(s.start_at, tz0) : localIn(new Date(Date.now() + 3600000).toISOString(), tz0).slice(0, 14) + '00';
  const every0 = s?.kind === 'every' ? /^(\d+)([hdw])$/.exec(s.every) : null;

  const title = h('input', { type: 'text', required: true, maxlength: '200', value: event?.title || '' });
  const type  = h('input', { type: 'text', required: true, placeholder: 'dev.review', pattern: '[a-z][a-z0-9_]*(\\.[a-z0-9_]+){0,3}', value: c.event_type || '' });
  const date  = h('input', { type: 'date', required: true, value: start0.slice(0, 10) });
  const time  = h('input', { type: 'time', required: true, value: start0.slice(11, 16) });
  // A stored or viewer zone missing from the list would leave nothing selected (tz.value '').
  const zones = TIMEZONES.includes(tz0) ? TIMEZONES : [tz0, ...TIMEZONES];
  const tz    = h('select', {}, ...zones.map(z => h('option', { value: z, text: z })));
  tz.value = tz0;
  const repeat = h('select', {},
    h('option', { value: '', text: 'Does not repeat' }),
    h('option', { value: 'h', text: 'Every … hours' }),
    h('option', { value: 'd', text: 'Every … days' }),
    h('option', { value: 'w', text: 'Every … weeks' }));
  repeat.value = every0 ? every0[2] : '';
  const n = h('input', { type: 'number', min: '1', max: '1000', value: every0 ? every0[1] : '1', 'aria-label': 'Interval' });
  const until = h('input', { type: 'date', value: s?.end_at ? localIn(s.end_at, tz0).slice(0, 10) : '' });
  const repeatRow = h('div', { class: 'inline' }, repeat, n);
  const untilField = field('Until (optional)', until);
  // What firing does. Workflows come from the project; a task ref set
  // elsewhere (the API) is kept as an option so editing doesn't drop it.
  const ref0 = c.action_ref || null;
  const refKey = r => (!r ? '' : r.kind === 'workflow' ? `workflow:${r.alias}` : `task:${r.id}`);
  const runsSel = h('select', { 'aria-label': 'Runs' }, h('option', { value: '', text: 'Nothing — a reminder' }),
    ref0?.kind === 'task' ? h('option', { value: refKey(ref0), text: `Task ${short(ref0.id)}` }) : null,
    ref0?.kind === 'workflow' ? h('option', { value: refKey(ref0), text: `Workflow ${ref0.alias}` }) : null);
  runsSel.value = refKey(ref0);
  const projectId = project?.id || state.current;
  if (projectId && state.readActions.has('workflow.definitions')) {
    call('workflow.definitions', { project_id: projectId }).then(({ workflows = [] }) => {
      for (const w of workflows.filter(x => !x.error && refKey({ kind: 'workflow', alias: x.alias }) !== refKey(ref0))) {
        runsSel.append(h('option', { value: refKey({ kind: 'workflow', alias: w.alias }), text: `Workflow ${w.title || w.alias}` }));
      }
    }).catch(() => {});
  }
  const refOf = v => (!v ? null : v.startsWith('workflow:') ? { kind: 'workflow', alias: v.slice(9) } : { kind: 'task', id: v.slice(5) });
  const sync = () => { const on = !!repeat.value; n.hidden = !on; untilField.hidden = !on; };
  repeat.addEventListener('change', sync);
  sync();

  const error = h('p', { class: 'panel-error', hidden: true });
  const submit = h('button', { class: 'btn', type: 'submit', text: event ? (s ? 'Save' : 'Schedule') : 'Create event' });

  const buildSchedule = () => (repeat.value
    ? { kind: 'every', every: `${Math.max(1, Number(n.value) || 1)}${repeat.value}`, start_local: `${date.value}T${time.value}`,
        ...(until.value ? { end_local: `${until.value}T23:59` } : {}) }
    : { kind: 'once', start_local: `${date.value}T${time.value}` });
  // Only a changed schedule is a reschedule (new version, history entry);
  // renaming an event leaves its schedule alone.
  const initial = s ? JSON.stringify([buildSchedule(), tz.value]) : null;

  const form = h('form', { class: 'event-form', onsubmit: async e => {
    e.preventDefault();
    submit.disabled = true;
    error.hidden = true;
    const schedule = buildSchedule();
    const rescheduled = JSON.stringify([schedule, tz.value]) !== initial;
    try {
      let id = event?.id;
      const refChanged = runsSel.value !== refKey(ref0);
      const action_ref = refOf(runsSel.value);
      if (event) await call('event.update', { event_id: id, title: title.value, event_type: type.value, ...(rescheduled ? { timezone: tz.value, schedule } : {}), ...(refChanged ? { action_ref } : {}) });
      else id = (await call('event.create', { project_id: project.id, title: title.value, event_type: type.value, timezone: tz.value, schedule, ...(action_ref ? { action_ref } : {}) })).event.id;
      await openArtifact(id);
      if (state.current) renderProject(state.current);
    } catch (err) {
      error.textContent = `${err.code ? err.code + ': ' : ''}${err.message}`;
      error.hidden = false;
      submit.disabled = false;
    }
  } },
    field('Title', title),
    field('Type', type),
    h('div', { class: 'inline' }, field('Date', date), field('Time', time)),
    field('Timezone', tz),
    field('Repeat', repeatRow),
    untilField,
    field('Runs', runsSel),
    h('p', { class: 'faint hint', text: 'A workflow launches only after you approve it on the event — once, until the workflow changes.' }),
    h('div', { class: 'actions' },
      h('button', { class: 'btn ghost', type: 'button', text: 'Back', onclick: () => (event ? openArtifact(event.id) : closeDrawer()) }),
      submit),
    error);

  $('drawer-type').textContent = event ? (s ? 'Edit event' : 'Schedule event') : 'New event';
  fill($('drawer-body'), h('h3', { text: event ? event.title : `New event in ${project.title}` }), form);
  $('drawer').hidden = false;
  title.focus();
}

// Lifecycle controls: proposed → Approve, ready → Complete. Shown only when
// the gateway exposes the action; the server still decides (rank, state).
function taskControls(a, c) {
  const step = c.state === 'proposed' ? { action: 'task.approve', label: 'Approve', hint: 'Moves the task to ready. Recorded with your identity and the note.' }
             : c.state === 'ready'    ? { action: 'task.complete', label: 'Mark complete', hint: 'Moves the task to resolved, with the note and any evidence as its record.' }
             : null;
  if (!step || !state.writes.has(step.action)) return null;

  const note = h('textarea', { rows: '2', placeholder: step.action === 'task.approve' ? 'Approval note (optional)' : 'What was done (optional)', 'aria-label': 'Note' });
  const evidence = step.action === 'task.complete'
    ? state.members.filter(m => m.id !== a.id && m.artifact_type !== 'task')
    : [];
  const boxes = evidence.map(m => h('label', { class: 'check' },
    h('input', { type: 'checkbox', value: m.id }),
    h('span', { class: 'chip', text: m.artifact_type }),
    h('span', { text: m.title || m.slug || m.id })));
  const error  = h('p', { class: 'panel-error', hidden: true });
  const button = h('button', { class: 'btn', type: 'submit', text: step.label });

  const form = h('form', { class: 'task-controls', onsubmit: async e => {
    e.preventDefault();
    button.disabled = true;
    error.hidden = true;
    const payload = { task_id: a.id, note: note.value.trim() || undefined };
    if (step.action === 'task.complete') payload.artifacts = boxes.map(b => b.querySelector('input')).filter(i => i.checked).map(i => i.value);
    try {
      await call(step.action, payload);
      await openArtifact(a.id);
      if (state.current) renderProject(state.current);
    } catch (err) {
      error.textContent = `${err.code ? err.code + ': ' : ''}${err.message}`;
      error.hidden = false;
      button.disabled = false;
    }
  } },
    h('div', { class: 'label', text: step.label }),
    h('p', { class: 'faint hint', text: step.hint }),
    note,
    boxes.length ? h('details', { class: 'evidence' }, h('summary', { text: `Attach evidence from this project (${boxes.length})` }), ...boxes) : null,
    h('div', { class: 'actions' }, button),
    error);
  return form;
}

// ── tasks: scope, runs, authoring ────────────────────────────────────────────
// A task's scope (repositories, capabilities, driver order) is what approval
// covers. Editing it is task.revise, which sends the task back to proposed —
// the server enforces that; the form only says so up front.
const SCOPE_CAPS = ['repo.read', 'code.review', 'report.write', 'artifact.read', 'ledger.read', 'task.propose'];
const REVISABLE = new Set(['proposed', 'ready', 'resolved']);

const loadHarness = () => {
  if (!state.readActions.has('harness.describe')) return Promise.resolve({ drivers: [], allowed_roots: [] });
  state.harness ||= call('harness.describe', {}).catch(() => ({ drivers: [], allowed_roots: [] }));
  return state.harness;
};

// A project's repositories: [{ id, alias, path, default_branch, remote? }].
const loadProjectRepos = async projectId => {
  const { artifacts = [] } = await call('artifact.search', { artifact_type: 'repository', ark_id: projectId });
  return artifacts.map(a => ({ id: a.id, ...json(a.context) })).sort((x, y) => String(x.alias).localeCompare(String(y.alias)));
};

const driverEntries = p => (p?.drivers
  ? p.drivers.map(e => (typeof e === 'string' ? { name: e } : { name: e.name, ...(e.model ? { model: e.model } : {}) }))
  : p?.driver ? [{ name: p.driver }] : []);
const policyLabel = p => {
  const list = driverEntries(p);
  const order = list.length ? list.map(e => (e.model ? `${e.name} (${e.model})` : e.name)).join(' → ') : 'any configured driver';
  return `${order}${p?.model ? ` · model ${p.model}` : ''} · failover ${p?.failover === false ? 'off' : 'on'}`;
};
// Same policy whatever its spelling (driver vs drivers, failover omitted vs true).
const samePolicy = (a, b) => {
  const norm = p => JSON.stringify([driverEntries(p), p?.model || null, p?.failover !== false]);
  return norm(a) === norm(b);
};
const errText = err => `${err.code ? err.code + ': ' : ''}${err.message}`;

function taskScope(a, c) {
  const can = action => state.writes.has(action);
  const repos = c.inputs?.repositories || [];
  const la = c.last_attempt;
  const error = h('p', { class: 'panel-error', hidden: true });
  const showErr = err => { error.textContent = errText(err); error.hidden = false; };

  // A run takes minutes; the call returns when it ends. Cancel signals the
  // harness, and the pending call then comes back as CANCELLED.
  const cancelBtn = h('button', { class: 'btn ghost', type: 'button', text: 'Cancel run', hidden: la?.status !== 'running' || !can('harness.cancel') });
  cancelBtn.onclick = async () => {
    cancelBtn.disabled = true;
    try { const r = await call('harness.cancel', { task_id: a.id }); cancelBtn.textContent = r.cancelled ? 'Cancelling…' : 'Nothing running'; }
    catch (err) { showErr(err); cancelBtn.disabled = false; }
  };
  const runBtn = h('button', { class: 'btn', type: 'button', text: c.state === 'resolved' ? 'Run again' : 'Run' });
  // Lamb Mode holds the run; the owner can run it anyway (recorded as an override).
  const anywayBtn = h('button', { class: 'btn ghost', type: 'button', text: 'Run anyway', hidden: true });
  const startRun = async (meta) => {
    runBtn.disabled = true; anywayBtn.hidden = true; runBtn.textContent = 'Running…'; error.hidden = true;
    if (can('harness.cancel')) cancelBtn.hidden = false;
    try {
      await call('harness.run', { task_id: a.id }, meta);
      if (state.current) renderProject(state.current);
      if (state.drawerId === a.id) openArtifact(a.id);
    } catch (err) {
      if (state.drawerId !== a.id) return;
      showErr(err);
      if (err.code === 'LAMB_MODE') { error.textContent = 'Lamb Mode is on: agent runs wait until you resume. You can run this one anyway — it\'s recorded as an override.'; anywayBtn.hidden = false; }
      runBtn.disabled = false; runBtn.textContent = c.state === 'resolved' ? 'Run again' : 'Run';
      cancelBtn.hidden = true;
    }
  };
  runBtn.onclick = () => startRun();
  anywayBtn.onclick = () => startRun({ quiet_override: true });

  // Repositories as the server resolves them — inherited ones included —
  // and whether the project moved under this task's approval.
  const repoList = list => (list.length
    ? h('div', { class: 'stack' }, ...list.map(r => h('div', { class: 'repo' },
        h('span', { class: 'repo-head' },
          h('span', { class: 'chip', text: r.alias }),
          r.from === 'project' ? h('span', { class: 'chip neutral', title: 'Inherited from the project', text: 'project' }) : null),
        h('span', { class: 'mono faint', text: `${r.path}${r.subpath ? `/${r.subpath}` : ''}${r.revision ? ` @ ${String(r.revision).slice(0, 12)}` : ''}` }))))
    : h('span', { class: 'faint', text: 'none' }));
  const repoBox = h('div', {}, repoList(repos));
  const staleBox = h('div', { hidden: true });
  const inherits = c.inputs?.project_repositories;
  if (inherits != null && state.readActions.has('task.scope')) {
    call('task.scope', { task_id: a.id }).then(s => {
      fill(repoBox, repoList(s.repositories),
        inherits !== 'all' ? null : h('span', { class: 'faint hint', text: 'Follows the project — repositories added there are included.' }));
      if (s.error) fill(repoBox, h('p', { class: 'panel-error inline-error', text: errText(s.error) }));
      if (!s.stale) return;
      runBtn.disabled = true;
      runBtn.title = 'Approve the task again first';
      fill(staleBox, h('p', { class: 'warn-hint', text: 'The project\'s repositories changed since this task was approved. It won\'t run until it is sent back and approved again.' }),
        can('task.revise') ? h('div', { class: 'actions' }, h('button', { class: 'btn ghost', type: 'button', text: 'Send back for approval', onclick: async e => {
          e.target.disabled = true;
          try { await call('task.revise', { task_id: a.id, changes: {}, note: 'project repositories changed' }); openArtifact(a.id); if (state.current) renderProject(state.current); }
          catch (err) { showErr(err); e.target.disabled = false; }
        } })) : null);
      staleBox.hidden = false;
    }).catch(() => { /* the stored view stays */ });
  }

  const outputs = (c.outputs || []).slice(-5).reverse();
  const kv = [
    ['repositories', repoBox],
    ['capabilities', h('span', { class: 'mono', text: (c.required_capabilities || []).join(', ') || 'repo.read (default)' })],
    ['drivers', policyLabel(c.execution_policy)],
    c.constraints?.filesystem ? ['filesystem', c.constraints.filesystem] : null,
    la ? ['last run', h('span', {},
      h('span', { class: `chip neutral attempt-${la.status}`, text: la.status }), ' ',
      [la.driver, rel(la.ended_at || la.started_at), la.code].filter(Boolean).join(' · '))] : null,
    outputs.length ? ['reviews', h('div', {}, ...outputs.map(id =>
      h('button', { class: 'link', type: 'button', text: `review ${short(id)}`, onclick: () => openArtifact(id) })))] : null,
  ].filter(Boolean);

  const runnable = ['ready', 'resolved'].includes(c.state) && can('harness.run');
  return h('section', { class: 'event-box task-scope' },
    h('div', { class: 'label', text: 'Scope' }),
    h('dl', { class: 'kv' }, kv.flatMap(([k, v]) => [h('dt', { text: k }), h('dd', {}, v)])),
    staleBox,
    runnable ? h('p', { class: 'faint hint', text: `Read-only run on ${policyLabel(c.execution_policy)}. Uses provider credits.` }) : null,
    h('div', { class: 'actions' },
      REVISABLE.has(c.state) && can('task.revise') ? h('button', { class: 'btn ghost', type: 'button', text: 'Edit scope', onclick: () => openTaskForm({ task: a }) }) : null,
      runnable ? cancelBtn : null,
      runnable ? anywayBtn : null,
      runnable ? runBtn : null),
    error);
}

// New task (with a project) or scope edit (with a task), in the drawer.
async function openTaskForm({ project, task }) {
  const c = task ? json(task.context) : {};
  state.drawerId = task?.id || null;
  $('drawer-type').textContent = task ? 'Edit scope' : 'New task';
  fill($('drawer-body'), h('p', { class: 'muted', text: 'Loading…' }));
  $('drawer').hidden = false;
  const projectId = project?.id || state.current;
  const [{ drivers = [], allowed_roots = [] }, projectRepos] = await Promise.all([
    loadHarness(), projectId ? loadProjectRepos(projectId).catch(() => []) : [],
  ]);

  const title = h('input', { type: 'text', required: true, maxlength: '200', placeholder: 'Review the gateway for auth gaps' });

  // Inherited from the project: all (follows it), some, or none.
  const inherit0 = task ? (c.inputs?.project_repositories ?? null) : (projectRepos.length ? 'all' : null);
  const mode = h('select', { 'aria-label': 'Inherit from the project' },
    h('option', { value: 'all', text: 'All — follows the project' }),
    h('option', { value: 'pick', text: 'Only the ones checked' }),
    h('option', { value: 'none', text: 'None' }));
  mode.value = inherit0 === 'all' ? 'all' : Array.isArray(inherit0) ? 'pick' : 'none';
  const pickBoxes = [...new Set([...projectRepos.map(r => r.alias), ...(Array.isArray(inherit0) ? inherit0 : [])])].map(alias => {
    const r = projectRepos.find(x => x.alias === alias);
    return h('label', { class: 'check' },
      h('input', { type: 'checkbox', value: alias, checked: Array.isArray(inherit0) && inherit0.includes(alias) }),
      h('span', { class: 'chip', text: alias }),
      h('span', { class: 'mono faint', text: r ? r.path : 'no longer in the project' }));
  });
  const pickList = h('div', { class: 'stack' }, ...pickBoxes);
  const syncPick = () => { pickList.hidden = mode.value !== 'pick'; };
  mode.addEventListener('change', syncPick);
  syncPick();
  const buildInherit = () => (mode.value === 'all' ? 'all'
    : mode.value === 'pick' ? pickBoxes.map(l => l.querySelector('input')).filter(i => i.checked).map(i => i.value)
    : null);
  const desc = h('textarea', { rows: '3', placeholder: 'What to look at and why — this is the agent\'s brief.' });
  const criteria = h('textarea', { rows: '2', placeholder: 'One per line, e.g. every finding cites a file and line' });

  // Repositories keep any fields the form doesn't edit (revision, subpath).
  const repoList = h('div', { class: 'stack' });
  const addRepo = (r = {}) => {
    const alias = h('input', { type: 'text', placeholder: 'alias', value: r.alias || '', 'aria-label': 'Repository alias' });
    const where = h('input', { type: 'text', placeholder: allowed_roots[0] ? `${allowed_roots[0]}/…` : '/path/to/repo', value: r.path || '', 'aria-label': 'Repository path' });
    const row = h('div', { class: 'repo-row' }, alias, where,
      h('button', { class: 'icon-btn', type: 'button', text: '×', title: 'Remove', 'aria-label': 'Remove repository', onclick: () => row.remove() }));
    row.read = () => ({ ...r, alias: alias.value.trim(), path: where.value.trim() });
    repoList.append(row);
  };
  (c.inputs?.repositories || []).forEach(addRepo);
  if (!repoList.children.length && !projectRepos.length && inherit0 == null) addRepo();

  const capsNow = task ? (c.required_capabilities || []) : ['repo.read', 'code.review'];
  const capNames = [...new Set([...SCOPE_CAPS, ...drivers.flatMap(d => d.capabilities || []), ...capsNow])];
  const capBoxes = capNames.map(n => h('label', { class: 'check' },
    h('input', { type: 'checkbox', value: n, checked: capsNow.includes(n) }), h('span', { class: 'mono', text: n })));

  // Driver order: checked rows, top to bottom, are the failover order.
  const current = driverEntries(c.execution_policy);
  const names = [...current.map(e => e.name), ...drivers.map(d => d.name).filter(n => !current.some(e => e.name === n))];
  const driverList = h('div', { class: 'stack' });
  for (const name of names) {
    const entry = current.find(e => e.name === name);
    const info = drivers.find(d => d.name === name);
    const on = h('input', { type: 'checkbox', checked: !!entry, 'aria-label': `Use ${name}` });
    const model = h('input', { type: 'text', placeholder: 'default model', value: entry?.model || '', 'aria-label': `${name} model` });
    const row = h('div', { class: 'driver-row' },
      on,
      h('span', { class: 'driver-name' },
        h('span', { class: `dot ${!info ? 'warn' : info.available ? 'ok' : 'bad'}`, title: !info ? 'not configured on this vessel' : info.available ? 'available' : info.reason || 'unavailable' }),
        name),
      model,
      h('button', { class: 'icon-btn', type: 'button', text: '↑', 'aria-label': `Move ${name} up`, onclick: () => row.previousElementSibling && driverList.insertBefore(row, row.previousElementSibling) }),
      h('button', { class: 'icon-btn', type: 'button', text: '↓', 'aria-label': `Move ${name} down`, onclick: () => row.nextElementSibling && driverList.insertBefore(row.nextElementSibling, row) }));
    row.read = () => (on.checked ? (model.value.trim() ? { name, model: model.value.trim() } : name) : null);
    driverList.append(row);
  }
  const defaultModel = h('input', { type: 'text', placeholder: 'each driver\'s own default', value: c.execution_policy?.model || '' });
  const failover = h('input', { type: 'checkbox', checked: c.execution_policy?.failover !== false });
  const buildPolicy = () => {
    const picked = [...driverList.children].map(r => r.read()).filter(Boolean);
    const p = {};
    if (picked.length) p.drivers = picked;
    if (defaultModel.value.trim()) p.model = defaultModel.value.trim();
    if (!failover.checked) p.failover = false;
    return Object.keys(p).length ? p : null;
  };

  const note = h('textarea', { rows: '2', placeholder: 'Why the change (optional — kept in the task history)' });
  const error = h('p', { class: 'panel-error', hidden: true });
  const fail = msg => { error.textContent = msg; error.hidden = false; submit.disabled = false; };
  const submit = h('button', { class: 'btn', type: 'submit', text: task ? 'Save scope' : 'Propose task' });

  const form = h('form', { class: 'event-form', onsubmit: async e => {
    e.preventDefault();
    submit.disabled = true; error.hidden = true;
    const list = [...repoList.children].map(r => r.read()).filter(r => r.alias || r.path);
    if (list.some(r => !r.alias || !r.path)) return fail('Each repository needs an alias and a path.');
    if (new Set(list.map(r => r.alias)).size !== list.length) return fail('Repository aliases must be unique.');
    const inherit = buildInherit();
    if (Array.isArray(inherit) && !inherit.length) return fail('Check at least one project repository, or choose None.');
    if (Array.isArray(inherit) || inherit === 'all') {
      const inherited = inherit === 'all' ? projectRepos.map(r => r.alias) : inherit;
      const clash = list.filter(r => inherited.includes(r.alias)).map(r => r.alias);
      if (clash.length) return fail(`Already inherited from the project: ${clash.join(', ')} — use another alias.`);
    }
    const caps = capBoxes.map(l => l.querySelector('input')).filter(i => i.checked).map(i => i.value);
    const policy = buildPolicy();
    try {
      let id = task?.id;
      if (task) {
        const changes = {};
        const inputs = { ...(c.inputs || {}) };
        if (list.length) inputs.repositories = list; else delete inputs.repositories;
        if (inherit != null) inputs.project_repositories = inherit; else delete inputs.project_repositories;
        if (JSON.stringify([inputs.repositories || [], inputs.project_repositories ?? null])
          !== JSON.stringify([c.inputs?.repositories || [], c.inputs?.project_repositories ?? null])) changes.inputs = inputs;
        if (JSON.stringify([...caps].sort()) !== JSON.stringify([...(c.required_capabilities || [])].sort())) changes.required_capabilities = caps;
        if (!samePolicy(policy, c.execution_policy)) changes.execution_policy = policy;
        if (!Object.keys(changes).length) return fail('Nothing changed.');
        await call('task.revise', { task_id: id, changes, note: note.value.trim() || undefined });
      } else {
        id = (await call('task.propose', {
          project_id: project.id, title: title.value, description: desc.value,
          inputs: { ...(inherit != null ? { project_repositories: inherit } : {}), ...(list.length ? { repositories: list } : {}) },
          required_capabilities: caps,
          acceptance_criteria: criteria.value.split('\n').map(s => s.trim()).filter(Boolean),
          ...(policy ? { execution_policy: policy } : {}),
        })).task.id;
      }
      await openArtifact(id);
      if (state.current) renderProject(state.current);
    } catch (err) { fail(errText(err)); }
  } },
    task ? null : field('Title', title),
    task ? null : field('Brief', desc),
    projectRepos.length || inherit0 != null
      ? group('Project repositories', h('div', { class: 'stack' }, mode, pickList))
      : null,
    group(projectRepos.length || inherit0 != null ? 'Other repositories' : 'Repositories', h('div', { class: 'stack' }, repoList,
      h('button', { class: 'mini-btn ghost add', type: 'button', text: '+ Repository', onclick: () => addRepo() }))),
    allowed_roots.length ? h('p', { class: 'faint hint', text: `Read from a snapshot; must live under ${allowed_roots.join(', ')}.` }) : null,
    group('Capabilities', h('div', { class: 'caps' }, ...capBoxes)),
    group('Drivers — checked, in failover order', names.length
      ? driverList
      : h('p', { class: 'faint', text: 'No agent drivers configured on this vessel; runs are refused until one is.' })),
    h('div', { class: 'inline' }, field('Default model', defaultModel),
      h('label', { class: 'check failover' }, failover, h('span', { text: 'Fail over' }))),
    h('p', { class: 'faint hint', text: 'No drivers checked: any configured driver, in the vessel\'s order.' }),
    task ? null : field('Acceptance criteria', criteria),
    task ? field('Note', note) : null,
    task && c.state !== 'proposed' ? h('p', { class: 'warn-hint', text: `Saving sends this ${c.state} task back to proposed — it has to be approved again before it can run.` }) : null,
    h('div', { class: 'actions' },
      h('button', { class: 'btn ghost', type: 'button', text: 'Back', onclick: () => (task ? openArtifact(task.id) : closeDrawer()) }),
      submit),
    error);

  fill($('drawer-body'), h('h3', { text: task ? task.title : `New task in ${project.title}` }), form);
  (task ? repoList.querySelector('input') : title)?.focus();
}

// ── repositories ─────────────────────────────────────────────────────────────
// Add (with a project) or edit (with a repo). The alias is fixed once added —
// tasks refer to it. A changed path, or a removal, changes what inheriting
// tasks read; approved ones then wait for a new approval.
async function openRepoForm({ project, repo }) {
  state.drawerId = repo?.id || null;
  $('drawer-type').textContent = repo ? 'Repository' : 'New repository';
  $('drawer').hidden = false;
  const { allowed_roots = [] } = await loadHarness();

  const alias = h('input', { type: 'text', required: true, maxlength: '40', pattern: '[A-Za-z0-9][A-Za-z0-9._\\-]*', placeholder: 'site' });
  const where = h('input', { type: 'text', required: true, placeholder: allowed_roots[0] ? `${allowed_roots[0]}/…` : '/path/to/repo', value: repo?.path || '' });
  const branch = h('input', { type: 'text', required: true, pattern: '[A-Za-z0-9._/\\-]+', value: repo?.default_branch || 'main' });
  const remote = h('input', { type: 'text', placeholder: 'github.com/owner/repo (optional)', value: repo?.remote || '' });
  const error = h('p', { class: 'panel-error', hidden: true });
  const submit = h('button', { class: 'btn', type: 'submit', text: repo ? 'Save' : 'Add repository' });
  const fail = err => { error.textContent = typeof err === 'string' ? err : errText(err); error.hidden = false; submit.disabled = false; };
  const done = () => { closeDrawer(); if (state.current) renderProject(state.current); };

  let armed = null;
  const removeBtn = h('button', { class: 'btn ghost danger', type: 'button', text: 'Remove', onclick: async () => {
    if (!armed) {
      removeBtn.textContent = 'Confirm remove';
      removeBtn.classList.add('armed');
      armed = setTimeout(() => { armed = null; removeBtn.textContent = 'Remove'; removeBtn.classList.remove('armed'); }, 4000);
      return;
    }
    clearTimeout(armed);
    removeBtn.disabled = true;
    try { await call('repository.remove', { repository_id: repo.id }); done(); } catch (err) { fail(err); removeBtn.disabled = false; }
  } });

  const form = h('form', { class: 'event-form', onsubmit: async e => {
    e.preventDefault();
    submit.disabled = true; error.hidden = true;
    try {
      if (repo) {
        await call('repository.update', { repository_id: repo.id, path: where.value.trim(), default_branch: branch.value.trim(),
          remote: remote.value.trim() || (repo.remote ? null : undefined) });
      } else {
        await call('repository.add', { project_id: project.id, alias: alias.value.trim(), path: where.value.trim(), default_branch: branch.value.trim(),
          ...(remote.value.trim() ? { remote: remote.value.trim() } : {}) });
      }
      done();
    } catch (err) { fail(err.code === 'NO_CHANGE' ? 'Nothing changed.' : err); }
  } },
    repo ? null : field('Alias', alias),
    field('Path', where),
    allowed_roots.length ? h('p', { class: 'faint hint', text: `Runs can only read under ${allowed_roots.join(', ')}.` }) : null,
    h('div', { class: 'inline' }, field('Default branch', branch), field('Remote', remote)),
    repo ? h('p', { class: 'warn-hint', text: 'Changing the path or removing it changes what inheriting tasks read — approved ones wait for a new approval.' }) : null,
    h('div', { class: 'actions' },
      repo && state.writes.has('repository.remove') ? removeBtn : null,
      h('button', { class: 'btn ghost', type: 'button', text: 'Cancel', onclick: closeDrawer }),
      submit),
    error);

  fill($('drawer-body'), h('h3', { text: repo ? repo.alias : `New repository in ${project.title}` }), form);
  (repo ? where : alias).focus();
}

// ── PR intents ───────────────────────────────────────────────────────────────
// A PR intent is a task of kind 'pr' made from a review: what the pull
// request would be. Approving records the go-ahead; nothing opens a real PR
// yet, and the server refuses to run one.

// Grounded findings first, each with the file:line it cites.
function prBody(review) {
  const m = json(review.metadata);
  const findings = [...(m.findings || [])].sort((x, y) => Number(!!y.grounded) - Number(!!x.grounded));
  const lines = [`Proposed from ${review.title || 'a review'} (${short(review.id)}).`, ''];
  if (!findings.length) return [...lines, review.summary || ''].join('\n').trim();
  lines.push('## Findings', '');
  for (const f of findings) {
    const refs = (f.evidence_refs || []).filter(r => r.ok && r.path).map(r => `${r.path}${r.line ? `:${r.line}` : ''}`);
    lines.push(`- ${f.severity ? `**${f.severity}** ` : ''}${f.title || f.summary || 'finding'}${f.title && f.summary ? ` — ${f.summary}` : ''}${refs.length ? ` (${refs.join(', ')})` : ''}`);
  }
  return lines.join('\n').slice(0, 20000);
}

// A review's next step: a PR intent made from it, or — for a drift review the
// owner won't act on — dismissing it, which takes it out of Needs approval.
// Dismissing asks inline (with an optional note), never through a dialog.
function reviewActions(review) {
  const dismissed = json(review.context).dismissed;
  const can = action => state.writes.has(action);
  const box = h('section', { class: 'event-box' }, h('div', { class: 'label', text: 'Next step' }));
  if (dismissed) {
    box.append(h('p', { class: 'faint', text: `Dismissed ${rel(dismissed.at)}${dismissed.note ? ` — ${dismissed.note}` : ''}` }));
    return box;
  }
  const actions = h('div', { class: 'actions' },
    can('task.propose') ? h('button', { class: 'btn', type: 'button', text: 'Propose PR', onclick: () => openPrForm({ review }) }) : null,
    can('review.dismiss') ? h('button', { class: 'btn ghost', type: 'button', text: 'Dismiss', onclick: () => fill(actions, confirmDismiss()) }) : null);
  const confirmDismiss = () => {
    const note = h('textarea', { rows: '2', placeholder: 'Why (optional)', 'aria-label': 'Dismiss note' });
    const err = h('p', { class: 'panel-error', hidden: true });
    const go = h('button', { class: 'btn', type: 'button', text: 'Dismiss review' });
    go.onclick = async () => {
      go.disabled = true;
      try {
        await call('review.dismiss', { review_id: review.id, ...(note.value.trim() ? { note: note.value.trim() } : {}) });
        refreshApprovals();
        openArtifact(review.id);
      } catch (e) { err.hidden = false; err.textContent = e.message; go.disabled = false; }
    };
    return h('div', { class: 'task-controls' }, note, err,
      h('div', { class: 'actions' }, go, h('button', { class: 'btn ghost', type: 'button', text: 'Cancel', onclick: () => openArtifact(review.id) })));
  };
  box.append(h('p', { class: 'faint hint', text: 'Turn this review into a PR intent: what the pull request would change, for approval. Nothing is pushed or opened. Or dismiss it if there\'s nothing to do.' }), actions);
  return box;
}

// ── library import ───────────────────────────────────────────────────────────
// A library_proposal: what library.apply would create from a folder. Apply is
// the one approval; it rechecks the proposal and the folder first.
function librarySection(a, c) {
  const m = json(a.metadata);
  const p = m.proposal;
  const box = h('section', { class: 'event-box' }, h('div', { class: 'label', text: 'Proposed library' }));
  if (!p) return box;
  const file = ref => p.files.find(f => f.ref === ref)?.path || ref;
  const itemLine = i => h('li', {},
    h('span', { text: i.title }),
    h('span', { class: 'faint', text: ` · ${i.category} · ${i.files.length} file${i.files.length === 1 ? '' : 's'}` }),
    i.review ? h('span', { class: 'chip neutral', text: `review (${Math.round(i.confidence * 100)}%)` }) : null);
  const group = (title, items) => h('div', {}, h('div', { class: 'label', text: title }), h('ul', {}, ...items));
  for (const s of p.sub_arks) box.append(group(s.title, p.items.filter(i => i.sub_ark === s.key).map(itemLine)));
  const loose = p.items.filter(i => !i.sub_ark);
  if (loose.length) box.append(group('Top level', loose.map(itemLine)));
  if (p.ephemera.length) box.append(group(`Ephemera (${p.ephemera.length})`, p.ephemera.map(e => h('li', {}, h('span', { class: 'mono', text: file(e.ref) }), h('span', { class: 'faint', text: ` — ${e.reason}` })))));
  const counts = [
    p.existing.length ? `${p.existing.length} already in the library` : null,
    p.archive.length ? `${p.archive.length} to Archive (not read)` : null,
    p.unsupported.length ? `${p.unsupported.length} unsupported` : null,
    p.bundles.length ? `${p.bundles.length} ARK bundle${p.bundles.length === 1 ? '' : 's'} (import separately)` : null,
    p.excluded.length ? `${p.excluded.length} excluded` : null,
  ].filter(Boolean);
  if (counts.length) box.append(h('p', { class: 'faint', text: counts.join(' · ') }));
  if (c.state === 'applied') {
    box.append(h('p', { class: 'faint', text: `Applied ${rel(c.applied.at)}: ${c.applied.created} created, ${c.applied.reused} reused.` }),
      h('button', { class: 'btn ghost', type: 'button', text: 'Open the library', onclick: () => openArtifact(c.applied.ark_id) }));
    return box;
  }
  if (c.state !== 'proposed' || !state.writes.has('library.apply')) return box;
  const err = h('p', { class: 'panel-error', hidden: true });
  const go = h('button', { class: 'btn', type: 'button', text: 'Apply' });
  go.onclick = async () => {
    go.disabled = true;
    try {
      await call('library.apply', { proposal_id: a.id, proposal_hash: m.proposal_hash });
      refreshApprovals();
      openArtifact(a.id);
    } catch (e) { err.hidden = false; err.textContent = e.message; go.disabled = false; }
  };
  box.append(h('p', { class: 'faint hint', text: `Creates these items, private, from ${p.root}. The files stay where they are. Nothing is published.` }), err, h('div', { class: 'actions' }, go));
  return box;
}

// ── needs approval ───────────────────────────────────────────────────────────
// approval.queue: everything waiting on the owner, across projects. A read —
// each row opens the artifact, whose own controls approve it.
const APPROVAL_KIND = {
  task: 'task', gated_step: 'gated step', pr_intent: 'PR intent', run: 'workflow run', event: 'schedule', review: 'drift review', library: 'library import',
};

function approvalWhy(i) {
  if (i.kind === 'event') return i.reason === 'stale' ? `workflow ${i.alias} changed since it was approved (r${i.approved_revision} → r${i.revision}) — firings are blocked` : `workflow ${i.alias} isn't approved — firings won't launch it`;
  if (i.kind === 'review') return `${i.drift.new} new, ${i.drift.changed} changed · from ${i.task_title}`;
  if (i.kind === 'gated_step') return `step ${i.step} of a workflow run`;
  if (i.kind === 'run') return i.alias ? `workflow ${i.alias}` : null;
  if (i.kind === 'library') return i.summary;
  return null;
}

// ── Lamb Mode ────────────────────────────────────────────────────────────────
// vessel.mode drives the 🐑 button: quiet shows it lit with "Quiet"; the
// panel (in the drawer) turns it on or off. Resuming previews what the next
// tick would fire (a system.cycle dry run) and asks latest-or-skip inline.
async function refreshMode() {
  const btn = $('quiet');
  if (!state.readActions.has('vessel.mode')) { btn.hidden = true; return; }
  try {
    state.mode = await call('vessel.mode');
    state.modeError = null;
  } catch (err) {
    state.mode = null;
    state.modeError = err.message;
    btn.hidden = false;
    btn.disabled = true;
    btn.textContent = '🐑 ?';
    btn.title = `Couldn't read Lamb Mode: ${err.message}`;
    return;
  }
  const quiet = state.mode.mode === 'lamb';
  btn.hidden = false;
  btn.disabled = false;
  btn.classList.toggle('on', quiet);
  btn.textContent = quiet ? '🐑 Quiet' : '🐑';
  btn.title = quiet ? `Lamb Mode since ${new Date(state.mode.since).toLocaleString()}${state.mode.note ? ` — ${state.mode.note}` : ''}` : 'Lamb Mode is off — background work runs on schedule';
}

async function openModePanel() {
  const body = $('drawer-body');
  state.drawerId = null;
  $('drawer-type').textContent = 'Lamb Mode';
  $('drawer').hidden = false;
  await refreshMode();
  const m = state.mode;
  if (!m) return fill(body, h('p', { class: 'panel-error', text: state.modeError ? `Couldn't read Lamb Mode: ${state.modeError}` : 'Lamb Mode is not available.' }));
  const can = a => state.writes.has(a);
  const err = h('p', { class: 'panel-error', hidden: true });
  const fail = (e, btn) => { err.hidden = false; err.textContent = e.message; btn.disabled = false; };
  const running = (m.running?.harness || 0) + (m.running?.cycle || 0);
  const runningLine = running ? h('p', { class: 'faint', text: `Still finishing: ${m.running.harness || 0} agent run(s), ${m.running.cycle || 0} cycle job(s).` }) : null;

  if (m.mode !== 'lamb') {
    const note = h('textarea', { rows: '2', placeholder: 'Why (optional)', 'aria-label': 'Note' });
    const cancel = h('input', { type: 'checkbox', id: 'quiet-cancel' });
    const go = h('button', { class: 'btn', type: 'button', text: 'Turn on Lamb Mode' });
    go.onclick = async () => {
      go.disabled = true;
      try {
        await call('vessel.quiet', { ...(note.value.trim() ? { note: note.value.trim() } : {}), ...(cancel.checked ? { cancel_running: true } : {}) });
        await refreshMode(); openModePanel();
      } catch (e) { fail(e, go); }
    };
    return fill(body,
      h('h3', { text: 'Quiet the vessel' }),
      h('p', { class: 'muted', text: 'Scheduled ticks, automated workflow steps and agent work wait until you resume. You can still read, propose, approve and schedule — nothing runs. Wi-Fi coming back never turns it off.' }),
      runningLine,
      can('vessel.quiet') ? h('div', { class: 'task-controls' }, note,
        h('label', { class: 'check', for: 'quiet-cancel' }, cancel, ' Cancel agent runs in this process (runs elsewhere finish)'),
        err, h('div', { class: 'actions' }, go)) : h('p', { class: 'faint', text: 'This gateway is read-only.' }));
  }

  let due = null;
  try { due = (await call('system.cycle', { dry_run: true })).results || []; } catch { /* preview is best-effort */ }
  const missed = name => h('label', { class: 'check' },
    h('input', { type: 'radio', name: 'missed', value: name, checked: name === 'latest' }),
    name === 'latest' ? ' Fire each event\'s latest missed occurrence once' : ' Skip everything that came due while quiet');
  const latest = missed('latest');
  const skip = missed('skip');
  const note = h('textarea', { rows: '2', placeholder: 'Note (optional)', 'aria-label': 'Note' });
  const go = h('button', { class: 'btn', type: 'button', text: 'Resume' });
  go.onclick = async () => {
    go.disabled = true;
    const choice = skip.querySelector('input').checked ? 'skip' : 'latest';
    try {
      await call('vessel.resume', { missed: choice, ...(note.value.trim() ? { note: note.value.trim() } : {}) });
      await refreshMode(); openModePanel();
    } catch (e) { fail(e, go); }
  };
  fill(body,
    h('h3', { text: '🐑 Quiet' }),
    h('p', { class: 'muted', text: `Since ${new Date(m.since).toLocaleString()} (${rel(m.since)})${m.note ? ` — ${m.note}` : ''}.` }),
    runningLine,
    h('div', { class: 'label', text: 'Came due while quiet' }),
    due == null ? h('p', { class: 'faint', text: 'Couldn\'t preview.' })
      : due.length ? h('div', { class: 'stack' }, ...due.map(d => h('div', { class: 'faint', text: `${d.title} — due ${new Date(d.due_at).toLocaleString()}` })))
        : h('p', { class: 'faint', text: 'Nothing.' }),
    can('vessel.resume') ? h('div', { class: 'task-controls' }, h('div', { class: 'stack' }, latest, skip), note, err, h('div', { class: 'actions' }, go)) : null);
}

async function refreshApprovals() {
  const btn = $('approvals');
  if (!state.readActions.has('approval.queue')) { btn.hidden = true; return; }
  try { state.approvals = await call('approval.queue'); }
  catch { btn.hidden = true; return; }
  const n = state.approvals.counts.total;
  btn.hidden = false;
  btn.classList.toggle('has-items', n > 0);
  $('approvals-count').textContent = n ? String(n) : '';
  btn.title = n ? `${n} waiting on your approval` : 'Nothing waiting on you';
  if (state.view === 'approvals') renderApprovals();
}

function renderApprovals() {
  state.view = 'approvals';
  $('approvals').classList.add('active');
  const q = state.approvals || { items: [], counts: { total: 0 } };
  const row = i => h('div', { class: 'row', tabindex: '0', role: 'button',
    onclick: () => openArtifact(i.id),
    onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openArtifact(i.id); } } },
    h('span', { class: 'row-title', text: i.title || i.id }),
    h('span', { class: 'row-when', text: rel(i.at) }),
    h('span', { class: 'row-sub' },
      h('span', { class: `chip neutral ${i.kind === 'event' && i.reason === 'stale' ? 'state-paused' : 'state-proposed'}`, text: APPROVAL_KIND[i.kind] || i.kind }),
      approvalWhy(i) ? h('span', { text: approvalWhy(i) }) : null));
  fill($('main'),
    h('section', { class: 'project-head' },
      h('span', { class: 'label', text: 'Vessel-wide' }),
      h('h1', { text: 'Needs approval' }),
      h('p', { class: 'summary', text: q.counts.total ? 'Everything waiting on you, newest first. Open one to approve it, propose a PR from a drift review, or dismiss it.' : 'Nothing is waiting on you.' }),
      q.truncated?.length ? h('p', { class: 'warn-hint', text: `More than 1000 ${q.truncated.join(', ').replace(/_/g, ' ')} to look through — showing the most recent. Some waiting items may not be listed.` }) : null,
      state.projects.length ? h('div', { class: 'meta-row' }, h('button', { class: 'mini-btn ghost', type: 'button', text: '← Back to project', onclick: () => renderProject(state.current || state.projects[0].id) })) : null),
    q.items.length ? h('section', { class: 'panel approvals' }, h('div', { class: 'panel-body' }, ...q.items.map(row))) : null);
}

function prSection(a, c) {
  const pr = c.inputs?.pr || {};
  const can = action => state.writes.has(action);
  return h('section', { class: 'event-box task-scope' },
    h('div', { class: 'label', text: 'Pull request' }),
    h('dl', { class: 'kv' },
      h('dt', { text: 'repository' }), h('dd', {}, h('div', { class: 'repo' },
        h('span', { class: 'chip', text: pr.repository?.alias || '?' }),
        h('span', { class: 'mono faint', text: pr.repository?.path || '' }))),
      h('dt', { text: 'branch' }), h('dd', { class: 'mono', text: `${pr.branch || '(not named)'} → ${pr.base || 'main'}` }),
      c.derived_from ? h('dt', { text: 'from' }) : null,
      c.derived_from ? h('dd', {}, h('button', { class: 'link', type: 'button', text: `review ${short(c.derived_from)}`, onclick: () => openArtifact(c.derived_from) })) : null),
    pr.body ? h('div', { class: 'body-text pr-body', text: pr.body }) : null,
    h('p', { class: 'faint hint', text: 'A proposal. Approving records the go-ahead; opening the pull request on GitHub isn\'t wired yet.' }),
    REVISABLE.has(c.state) && can('task.revise')
      ? h('div', { class: 'actions' }, h('button', { class: 'btn ghost', type: 'button', text: 'Edit PR', onclick: () => openPrForm({ task: a }) }))
      : null);
}

// ── workflows ────────────────────────────────────────────────────────────────
// Definitions (workflow.definitions), runs (workflow.inspect) and their
// controls. Every change goes through the run actions; this only shows them.
const MODE_LABEL = { ai: 'agent', human: 'person', automated: 'automated' };
const stepChain = (steps = []) => steps.map(s => (s.kind === 'pr' ? 'PR' : MODE_LABEL[s.mode] || s.mode)).join(' → ');

function evidenceHint(s) {
  if (s.mode === 'ai') return 'resolves with its review';
  if (s.mode === 'automated') return `runs ${s.action}`;
  const e = s.evidence;
  if (!e) return 'no evidence needed';
  const parts = [e.note ? 'a note' : null, e.min_artifacts ? `${e.min_artifacts} ${(e.artifact_types || ['artifact']).join('/')}${e.min_artifacts === 1 ? '' : 's'}` : null].filter(Boolean);
  return parts.length ? `completed with ${parts.join(' + ')}` : 'no evidence needed';
}

function definitionSteps(steps = []) {
  return h('ol', { class: 'steps' }, ...steps.map(s => h('li', { class: 'step' },
    h('div', { class: 'step-head' },
      h('span', { class: 'step-title', text: s.title }),
      h('span', { class: 'chip neutral', text: MODE_LABEL[s.mode] || s.mode }),
      s.kind === 'pr' ? h('span', { class: 'chip neutral', text: 'PR intent' }) : null,
      s.gate ? h('span', { class: 'chip neutral', title: 'Needs its own approval after launch', text: 'gated' }) : null),
    h('div', { class: 'step-sub' }, h('span', { class: 'mono', text: s.key }), h('span', { text: evidenceHint(s) })))));
}

async function launchWorkflow(project_id, alias, btn, error) {
  btn.disabled = true; error.hidden = true;
  try {
    const { run } = await call('workflow.launch', { project_id, alias });
    await openArtifact(run.id);
    if (state.current) renderProject(state.current);
  } catch (err) { error.textContent = errText(err); error.hidden = false; btn.disabled = false; }
}

// A definition from workflow.definitions — template defaults have no artifact.
function openDefinition(w, project) {
  state.drawerId = w.id || null;
  $('drawer-type').textContent = 'Workflow';
  $('drawer').hidden = false;
  const error = h('p', { class: 'panel-error', hidden: true });
  const launch = h('button', { class: 'btn', type: 'button', text: 'Launch' });
  launch.onclick = () => launchWorkflow(project.id, w.alias, launch, error);
  fill($('drawer-body'),
    h('h3', { text: w.title || w.alias }),
    w.description ? h('p', { class: 'muted', text: w.description }) : null,
    h('dl', { class: 'kv' },
      h('dt', { text: 'alias' }), h('dd', { class: 'mono', text: w.alias }),
      h('dt', { text: 'revision' }), h('dd', { text: w.revision ? `r${w.revision}` : '—' }),
      h('dt', { text: 'from' }), h('dd', { text: w.from === 'project' ? (w.overrides ? `this project (replaces the ${w.overrides} default)` : 'this project') : `template ${w.template || ''}` }),
      h('dt', { text: 'repositories' }), h('dd', { text: w.inputs?.project_repositories === 'all' ? 'all of the project\'s' : (w.inputs?.project_repositories || []).join(', ') || '—' })),
    w.error ? h('p', { class: 'panel-error', text: w.error }) : definitionSteps(w.steps),
    !w.error && state.writes.has('workflow.launch')
      ? h('p', { class: 'faint hint', text: 'Launching proposes a run. Nothing starts until the run is approved.' }) : null,
    h('div', { class: 'actions' },
      w.id ? h('button', { class: 'btn ghost', type: 'button', text: 'Open artifact', onclick: () => openArtifact(w.id) }) : null,
      !w.error && state.writes.has('workflow.launch') ? launch : null),
    error);
}

// A project's own definition, opened as an artifact.
function definitionSection(c) {
  const error = h('p', { class: 'panel-error', hidden: true });
  const launch = h('button', { class: 'btn', type: 'button', text: 'Launch' });
  launch.onclick = () => launchWorkflow(state.current, c.alias, launch, error);
  return h('section', { class: 'event-box' },
    h('div', { class: 'label', text: `Workflow ${c.alias} · r${c.revision}` }),
    definitionSteps(c.steps),
    state.current && state.writes.has('workflow.launch') ? h('div', { class: 'actions' }, launch) : null,
    error);
}

// On a step's task: which run it belongs to.
function stepBanner(link) {
  return h('div', { class: 'step-banner' },
    h('span', { class: 'label', text: 'Workflow step' }),
    h('span', { class: 'mono', text: link.step }),
    h('span', { class: 'chip neutral', text: MODE_LABEL[link.mode] || link.mode }),
    link.gate ? h('span', { class: 'chip neutral', text: 'gated' }) : null,
    h('button', { class: 'link inline', type: 'button', text: `run ${short(link.run_id)}`, onclick: () => openArtifact(link.run_id) }));
}

// The review an ai step resolved with — what a PR intent is proposed from.
async function stepReview(steps) {
  const ai = [...steps].reverse().find(s => s.mode === 'ai' && s.task && s.state === 'resolved');
  if (!ai) return null;
  try {
    const t = await call('artifact.get', { artifact_id: ai.task.id });
    const id = json(t.artifact.context).completed?.evidence?.artifacts?.[0];
    return id ? (await call('artifact.get', { artifact_id: id })).artifact : null;
  } catch { return null; }
}

function runSection(a) {
  const box = h('section', { class: 'event-box task-scope' }, h('div', { class: 'label', text: 'Run' }), h('p', { class: 'faint', text: 'Loading…' }));
  const can = x => state.writes.has(x);
  const error = h('p', { class: 'panel-error', hidden: true });
  const act = async (btn, action, payload = {}) => {
    btn.disabled = true; error.hidden = true;
    try {
      await call(action, { run_id: a.id, ...payload });
      if (state.current) renderProject(state.current);
      await openArtifact(a.id);
    } catch (err) { error.textContent = errText(err); error.hidden = false; btn.disabled = false; }
  };

  call('workflow.inspect', { run_id: a.id }).then(({ run, steps }) => {
    const c = json(run.context);
    const def = c.definition || {};
    const live = ['proposed', 'running'].includes(c.state);
    const current = c.state === 'running' ? steps.findIndex(s => s.state !== 'resolved') : -1;

    const approve = h('button', { class: 'btn', type: 'button', text: 'Approve run' });
    approve.onclick = () => act(approve, 'workflow.approve');
    const retry = h('button', { class: 'btn ghost', type: 'button', text: 'Retry step' });
    retry.onclick = () => act(retry, 'workflow.advance');
    let armed = null;
    const cancel = h('button', { class: 'btn ghost danger', type: 'button', text: 'Cancel run' });
    cancel.onclick = () => {
      if (armed) { clearTimeout(armed); armed = null; return act(cancel, 'workflow.cancel'); }
      cancel.textContent = 'Confirm — this is final';
      cancel.classList.add('armed');
      armed = setTimeout(() => { armed = null; cancel.textContent = 'Cancel run'; cancel.classList.remove('armed'); }, 4000);
    };

    const stepRows = steps.map((s, i) => {
      const propose = h('button', { class: 'mini-btn', type: 'button', text: 'Propose PR' });
      propose.onclick = async () => {
        propose.disabled = true;
        openPrForm({ review: await stepReview(steps), step: { run_id: a.id, key: s.key, title: s.title } });
      };
      return h('li', { class: `step${i === current ? ' current' : ''}` },
        h('div', { class: 'step-head' },
          h('span', { class: 'step-title', text: s.title }),
          h('span', { class: 'chip neutral', text: MODE_LABEL[s.mode] || s.mode }),
          s.kind === 'pr' ? h('span', { class: 'chip neutral', text: 'PR intent' }) : null,
          s.gate ? h('span', { class: 'chip neutral', text: 'gated' }) : null),
        h('div', { class: 'step-sub' },
          h('span', { class: `chip neutral state-${s.state === 'resolved' ? 'resolved' : s.state === 'ready' ? 'ready' : 'proposed'}`, text: s.state.replace('_', ' ') }),
          s.task ? h('button', { class: 'link inline', type: 'button', text: `task ${short(s.task.id)}`, onclick: () => openArtifact(s.task.id) }) : null,
          h('span', { text: evidenceHint({ ...(def.steps || [])[i], ...s }) })),
        s.blocked === 'scope_changed' ? h('p', { class: 'warn-hint', text: 'The project\'s repositories changed since the run was approved. Approve this step\'s task to go on.' }) : null,
        s.error ? h('p', { class: 'warn-hint', text: `Failed: ${s.error}` }) : null,
        s.state === 'awaiting_input' && c.state === 'running' && can('task.propose') ? h('div', { class: 'actions' }, propose) : null);
    });

    fill(box,
      h('div', { class: 'label', text: 'Run' }),
      h('dl', { class: 'kv' },
        h('dt', { text: 'workflow' }), h('dd', {}, `${def.title || def.alias} `, h('span', { class: 'mono faint', text: `${def.alias} r${def.revision}` })),
        h('dt', { text: 'state' }), h('dd', {}, h('span', { class: `chip neutral state-${c.state === 'running' ? 'ready' : c.state === 'completed' ? 'resolved' : c.state}`, text: c.state })),
        h('dt', { text: 'launched' }), h('dd', { text: `${rel(c.launched?.at)}${c.launched?.note ? ` — ${c.launched.note}` : ''}` }),
        c.approved ? h('dt', { text: 'approved' }) : null,
        c.approved ? h('dd', { text: `${rel(c.approved.at)}${c.approved.note ? ` — ${c.approved.note}` : ''}` }) : null),
      h('ol', { class: 'steps' }, ...stepRows),
      c.state === 'proposed' && can('workflow.approve')
        ? h('p', { class: 'faint hint', text: 'Approving starts the steps that aren\'t gated without asking again. Gated steps and the PR intent still need their own approval.' }) : null,
      h('div', { class: 'actions' },
        live && can('workflow.cancel') ? cancel : null,
        c.state === 'running' && steps.some(s => s.error) && can('workflow.advance') ? retry : null,
        c.state === 'proposed' && can('workflow.approve') ? approve : null),
      error);
  }).catch(err => fill(box, h('div', { class: 'label', text: 'Run' }), h('p', { class: 'panel-error', text: errText(err) })));
  return box;
}

// New PR intent (from a review, or into a waiting workflow step) or edit
// (of a PR intent task), in the drawer.
async function openPrForm({ review, task, step }) {
  const c = task ? json(task.context) : {};
  const pr0 = c.inputs?.pr || {};
  state.drawerId = task?.id || null;
  $('drawer-type').textContent = task ? 'Edit PR intent' : 'Propose PR';
  fill($('drawer-body'), h('p', { class: 'muted', text: 'Loading…' }));
  $('drawer').hidden = false;

  // The repositories the review read (its task's effective scope, inherited
  // ones included), then the rest of the project's — each with its default
  // branch when the project knows it.
  let repos = [];
  const sourceTask = review ? json(review.metadata).task_id : null;
  if (sourceTask) {
    try {
      repos = state.readActions.has('task.scope')
        ? (await call('task.scope', { task_id: sourceTask })).repositories
        : json((await call('artifact.get', { artifact_id: sourceTask })).artifact.context).inputs?.repositories || [];
    } catch { /* task gone or not visible — fall back to the project's */ }
  }
  const projectRepos = state.current ? await loadProjectRepos(state.current).catch(() => []) : [];
  repos = repos.map(r => ({ ...r, default_branch: projectRepos.find(p => p.alias === r.alias && p.path === r.path)?.default_branch }));
  for (const p of projectRepos) if (!repos.some(r => r.alias === p.alias)) repos.push(p);
  if (pr0.repository && !repos.some(r => r.alias === pr0.repository.alias)) repos.unshift(pr0.repository);

  const title = h('input', { type: 'text', required: true, maxlength: '200', value: review ? `Fix: ${String(review.title || '').replace(/^Review:\s*/, '')}` : (step?.title || '') });
  const repoSel = h('select', { 'aria-label': 'Repository' }, ...repos.map((r, i) => h('option', { value: String(i), text: `${r.alias} — ${r.path}` })));
  const alias = h('input', { type: 'text', placeholder: 'alias', 'aria-label': 'Repository alias' });
  const where = h('input', { type: 'text', placeholder: '/path/to/repo', 'aria-label': 'Repository path' });
  if (pr0.repository) repoSel.value = String(repos.findIndex(r => r.alias === pr0.repository.alias));
  // pattern= compiles with the v flag, where / and - must be escaped in a class.
  const BRANCH = '[A-Za-z0-9._\\/\\-]+';
  const base = h('input', { type: 'text', required: true, pattern: BRANCH, value: pr0.base || repos[0]?.default_branch || 'main' });
  // A new PR targets the chosen repository's default branch until the base is typed over.
  let baseTouched = !!task;
  base.addEventListener('input', () => { baseTouched = true; });
  repoSel.addEventListener('change', () => { if (!baseTouched) base.value = repos[Number(repoSel.value)]?.default_branch || 'main'; });
  const branch = h('input', { type: 'text', pattern: BRANCH, placeholder: 'ark/fix-…', value: pr0.branch || '' });
  const body = h('textarea', { rows: '12', class: 'mono', text: task ? (pr0.body || '') : review ? prBody(review) : '' });
  const note = h('textarea', { rows: '2', placeholder: 'Why the change (optional — kept in the task history)' });

  const error = h('p', { class: 'panel-error', hidden: true });
  const submit = h('button', { class: 'btn', type: 'submit', text: task ? 'Save PR' : 'Propose PR' });
  const fail = msg => { error.textContent = msg; error.hidden = false; submit.disabled = false; };

  const form = h('form', { class: 'event-form', onsubmit: async e => {
    e.preventDefault();
    submit.disabled = true; error.hidden = true;
    const repository = repos.length ? repos[Number(repoSel.value)] : { alias: alias.value.trim(), path: where.value.trim() };
    if (!repository?.alias || !repository?.path) return fail('Pick or enter the repository.');
    const pr = { repository: { alias: repository.alias, path: repository.path }, base: base.value.trim(), ...(branch.value.trim() ? { branch: branch.value.trim() } : {}), body: body.value };
    try {
      let id = task?.id;
      if (task) {
        // Same key order as the server's normalized PR, so equal JSON = unchanged.
        if (JSON.stringify(pr) === JSON.stringify(pr0)) return fail('Nothing changed.');
        await call('task.revise', { task_id: id, changes: { inputs: { ...(c.inputs || {}), pr } }, note: note.value.trim() || undefined });
      } else {
        id = (await call('task.propose', {
          kind: 'pr', title: title.value, pr,
          description: step ? `PR intent for workflow step ${step.key}${review ? `, from ${review.title || 'its review'}` : ''}.` : `PR intent from ${review.title || 'a review'}.`,
          ...(review ? { derived_from: review.id } : {}),
          ...(step ? { workflow_step: { run_id: step.run_id, step: step.key } } : {}),
          ...(state.current ? { project_id: state.current } : {}),
        })).task.id;
      }
      await openArtifact(id);
      if (state.current) renderProject(state.current);
    } catch (err) { fail(errText(err)); }
  } },
    task ? null : field('Title', title),
    repos.length ? field('Repository', repoSel) : group('Repository', h('div', { class: 'repo-row two' }, alias, where)),
    h('div', { class: 'inline' }, field('Branch', branch), field('Into', base)),
    field('Description', body),
    task ? field('Note', note) : null,
    task && c.state !== 'proposed' ? h('p', { class: 'warn-hint', text: `Saving sends this ${c.state} PR intent back to proposed — it has to be approved again.` }) : null,
    h('div', { class: 'actions' },
      h('button', { class: 'btn ghost', type: 'button', text: 'Back', onclick: () => openArtifact(task ? task.id : step ? step.run_id : review.id) }),
      submit),
    error);

  fill($('drawer-body'), h('h3', { text: task ? task.title : 'Propose a pull request' }), form);
  (task ? branch : title).focus();
}

// Closing the drawer is when an approval made in it should show in the count.
function closeDrawer() {
  if ($('drawer').hidden) return;
  $('drawer').hidden = true; state.drawerId = null;
  refreshApprovals();
  refreshMode();
}

// ── errors / boot ────────────────────────────────────────────────────────────
function renderError(err) {
  if (err.status === 401) { store.del(TOKEN_KEY); return renderTokenPrompt('That token was not accepted. The gateway issues a new one each time it starts.'); }
  fill($('main'), h('section', { class: 'state' },
    h('h1', { text: 'Something went wrong' }),
    h('p', { class: 'muted', text: `${err.code ? err.code + ': ' : ''}${err.message}` })));
}

async function boot() {
  state.token = readHash();
  if (!state.token) return renderTokenPrompt();
  try {
    const health = await request('/api/health');
    state.writes      = new Set(health.writes || []);
    state.readActions = new Set((health.actions || []).filter(x => !state.writes.has(x)));
    $('mode').hidden  = state.writes.size > 0;
    $('vessel').textContent = `vessel · ${health.vessel}`;
    $('actor').textContent  = health.actor?.display_name ? `${health.actor.display_name} · ${health.actor.role}` : '';
    state.projects = await loadProjects();
  } catch (err) { return renderError(err); }

  await Promise.all([refreshApprovals(), refreshMode()]);
  if (state.viewOnLoad === 'lamb') { state.viewOnLoad = null; openModePanel(); }
  if (state.viewOnLoad === 'approvals' && state.approvals) {
    state.viewOnLoad = null;
    renderApprovals();
    if (state.openOnLoad) { openArtifact(state.openOnLoad); state.openOnLoad = null; }
    return;
  }
  if (!state.projects.length) return state.approvals?.counts.total ? renderApprovals() : renderEmpty();
  const saved = store.get(PROJECT_KEY);
  await renderProject(state.projects.some(p => p.id === saved) ? saved : state.projects[0].id);
  if (state.openOnLoad) { openArtifact(state.openOnLoad); state.openOnLoad = null; }
}

$('project-select').addEventListener('change', e => renderProject(e.target.value));
$('approvals').addEventListener('click', () => renderApprovals());
$('quiet').addEventListener('click', () => openModePanel());
$('refresh').addEventListener('click', async () => {
  state.harness = null;
  try { state.projects = await loadProjects(); } catch (err) { return renderError(err); }
  await Promise.all([refreshApprovals(), refreshMode()]);
  if (state.view === 'approvals') return;
  if (state.current && state.projects.some(p => p.id === state.current)) renderProject(state.current);
  else boot();
});
$('drawer-close').addEventListener('click', closeDrawer);
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeDrawer(); });

boot();
