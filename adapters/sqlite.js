// SqliteAdapter — local, file-backed db adapter for running ARK without Supabase.
// Implements the same save()/delete()/raw contract as PostgresAdapter so Packet
// and every domain class work unmodified against either backend.
//
// `raw` exposes a small subset of the Supabase/PostgREST chain API — only the
// methods actually used across domain/actions/core (see grep inventory in the
// ARK charter addendum). `.or()` takes the PostgREST filter subset ARK writes
// (see _parseLogic). Postgres-only features (embedded relation selects,
// `.overlaps()`, other operators) fail loudly with a clear
// "not supported in local sqlite mode" error instead of silently misbehaving.

const fs     = require('fs');
const path   = require('path');
const { DATA_FORMAT } = require('../utils/dataFormat');
const crypto = require('crypto');
const Database = require('better-sqlite3');

// Columns stored as JSON-encoded TEXT (Postgres jsonb / array columns).
const JSON_COLUMNS = {
  artifacts:            ['metadata', 'context', 'tag_keys'],
  artifact_media:        ['metadata'],
  artifact_relations:    ['metadata'],
  artifact_chains:       ['context', 'error'],
  artifact_chain_steps:  ['input', 'result', 'error'],
  artifact_ledger:       ['canonical_payload', 'resolved_contract', 'execution_trace', 'provenance', 'error', 'usage'],
  artifact_events:       ['payload'],
};

// A project's repositories/workflows are unique by alias at the database
// (utils/aliasSlug.js). Rows from before the reserved slug get it first.
// If live duplicates already exist the index can't be built; the vessel
// still opens (the app's own check still applies) and says so.
const ALIAS_INDEX = `CREATE UNIQUE INDEX IF NOT EXISTS ux_artifacts_project_alias ON artifacts(slug)
  WHERE inactive = 0 AND artifact_type IN ('repository', 'workflow')`;
const ALIAS_BACKFILL = `UPDATE artifacts SET slug = artifact_type || ':' || (
    SELECT r.source_artifact_id FROM artifact_relations r
    WHERE r.target_artifact_id = artifacts.id AND r.relation_type = 'contains' LIMIT 1
  ) || ':' || json_extract(context, '$.alias')
  WHERE artifact_type IN ('repository', 'workflow') AND inactive = 0 AND slug IS NULL
    AND json_extract(context, '$.alias') IS NOT NULL
    AND EXISTS (SELECT 1 FROM artifact_relations r WHERE r.target_artifact_id = artifacts.id AND r.relation_type = 'contains')`;

// Columns added after a table first shipped: [table, column, type]. Also in
// sqlite.schema.sql for new vessels.
const ADDED_COLUMNS = [
  ['artifact_ledger', 'usage', 'TEXT'],
];

// Tables whose rows are read back as an ordered history. SQLite's
// created_at default only has millisecond precision, so two rows written in
// the same millisecond would tie and come back in arbitrary order (Postgres
// timestamps are microsecond). These get a strictly increasing created_at
// at insert, so time order is insertion order.
const ORDERED_TABLES = new Set(['artifact_events']);
let lastStamp = 0;
function stamp(table, row) {
  if (!ORDERED_TABLES.has(table) || row.created_at) return row;
  lastStamp = Math.max(Date.now(), lastStamp + 1);
  return { ...row, created_at: new Date(lastStamp).toISOString() };
}

// Columns stored as INTEGER 0/1 (Postgres boolean).
const BOOLEAN_COLUMNS = {
  artifacts:  ['inactive'],
  ark_actors: ['inactive'],
};

class SqliteAdapter {
  constructor(dbPath = './ark/ark.sqlite') {
    this.dbPath = dbPath;
    this.db     = null;
  }

  async connect() {
    // better-sqlite3 does not create the parent directory — a first-ever run
    // on a vessel whose directory doesn't exist yet (or one that was deleted
    // to reset) would otherwise fail here, and Manifest.load() swallows
    // connect() errors into a warning, leaving this.db null and every
    // subsequent query crashing on "Cannot read properties of null."
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new Database(this.dbPath);
    // A vessel written by a newer ARK is refused before anything touches it
    // (utils/dataFormat.js). fatal: Manifest stops the boot rather than
    // carrying on without a database.
    const format = this.db.pragma('user_version', { simple: true });
    if (format > DATA_FORMAT) {
      this.db.close();
      this.db = null;
      throw Object.assign(new Error(`${this.dbPath} was written by a newer ARK (data format ${format}); this ARK reads up to ${DATA_FORMAT}. Run the newer version — this vessel is unchanged.`), { code: 'DATA_FORMAT_NEWER', fatal: true });
    }
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this._ensureSchema();
    if (format < DATA_FORMAT) this.db.pragma(`user_version = ${DATA_FORMAT}`);
  }

  _ensureAliasIndex() {
    try {
      this.db.exec(ALIAS_BACKFILL);
      this.db.exec(ALIAS_INDEX);
    } catch (err) {
      console.warn(`  ⚠  sqlite: alias uniqueness index not built (${err.message}) — resolve duplicate repository/workflow aliases`);
    }
  }

  _ensureSchema() {
    const ddl = fs.readFileSync(path.resolve(__dirname, './sqlite.schema.sql'), 'utf8');
    this.db.exec(ddl);
    // CREATE TABLE IF NOT EXISTS never adds a column to an existing vessel.
    for (const [table, col, type] of ADDED_COLUMNS) {
      const has = this.db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === col);
      if (!has) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
    }
    this._ensureAliasIndex();
    this._schemaCache = new Map();
  }

  // Column filtering must never depend on the real Postgres project's
  // schema — SchemaReflector (used by Packet.schema()) always queries the
  // remote project regardless of which db adapter is active, so a column
  // added locally but not yet migrated to Postgres (or vice versa) would
  // otherwise get silently dropped on every local write. SQLite introspects
  // itself instead, via PRAGMA table_info — the passed-in `schema` argument
  // (Postgres-derived) is intentionally ignored in save().
  _localSchema(table) {
    if (this._schemaCache.has(table)) return this._schemaCache.get(table);
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all();
    const schema = Object.fromEntries(cols.map(c => [c.name, true]));
    this._schemaCache.set(table, schema);
    return schema;
  }

  // ── Encoding helpers ──────────────────────────────────────────────────────

  _encodeRow(table, data) {
    const jsonCols = JSON_COLUMNS[table]    || [];
    const boolCols = BOOLEAN_COLUMNS[table] || [];
    const out = {};
    for (const [k, v] of Object.entries(data)) {
      if (v === undefined) continue;
      if (jsonCols.includes(k))      out[k] = JSON.stringify(v ?? null);
      else if (boolCols.includes(k)) out[k] = v ? 1 : 0;
      else                            out[k] = v;
    }
    return out;
  }

  _decodeRow(table, row) {
    if (!row) return row;
    const jsonCols = JSON_COLUMNS[table]    || [];
    const boolCols = BOOLEAN_COLUMNS[table] || [];
    const out = { ...row };
    for (const k of jsonCols) {
      if (out[k] !== undefined && out[k] !== null) {
        try { out[k] = JSON.parse(out[k]); } catch { /* leave as string */ }
      }
    }
    for (const k of boolCols) {
      if (out[k] !== undefined && out[k] !== null) out[k] = !!out[k];
    }
    return out;
  }

  // ── Governed write path — mirrors PostgresAdapter exactly ───────────────────

  async save({ table, idField = 'id', id, data, dirty = [], schema: _ignoredRemoteSchema, context = {}, storeScoped = false }) {
    let clean = removeUndefined(data);

    const schema = this._localSchema(table);
    if (schema) {
      const unknown = Object.keys(clean).filter(k => !(k in schema));
      if (unknown.length > 0) {
        console.warn(`[sqlite] ${table}: dropping unknown fields: ${unknown.join(', ')}`);
      }
      clean = Object.fromEntries(Object.entries(clean).filter(([k]) => k in schema));
    }

    if (id) {
      const updateFields = dirty.length > 0
        ? Object.fromEntries(dirty.filter(k => k in clean).map(k => [k, clean[k]]))
        : { ...clean };
      delete updateFields[idField];

      if (Object.keys(updateFields).length === 0) {
        return this._selectOne(table, idField, id);
      }

      const encoded = this._encodeRow(table, updateFields);
      const setClause = Object.keys(encoded).map(k => `"${k}" = @${k}`).join(', ');
      let sql = `UPDATE ${table} SET ${setClause} WHERE "${idField}" = @__id`;
      const params = { ...encoded, __id: id };

      if (context.store_id && storeScoped) {
        sql += ` AND "store_id" = @__store_id`;
        params.__store_id = context.store_id;
      }

      const info = this.db.prepare(sql).run(params);
      if (info.changes === 0) throw new Error(`[sqlite] update ${table}: no row matched id=${id}`);
      return this._selectOne(table, idField, id);

    } else {
      const withId  = stamp(table, { [idField]: clean[idField] || crypto.randomUUID(), ...clean });
      const encoded = this._encodeRow(table, withId);
      const cols    = Object.keys(encoded);
      const sql = `INSERT INTO ${table} (${cols.map(c => `"${c}"`).join(', ')}) VALUES (${cols.map(c => `@${c}`).join(', ')})`;

      try {
        this.db.prepare(sql).run(encoded);
      } catch (err) {
        throw new Error(`[sqlite] insert ${table}: ${err.message}`);
      }
      return this._selectOne(table, idField, encoded[idField]);
    }
  }

  _selectOne(table, idField, id) {
    const row = this.db.prepare(`SELECT * FROM ${table} WHERE "${idField}" = ?`).get(id);
    return this._decodeRow(table, row);
  }

  async delete({ table, idField = 'id', id, context = {}, storeScoped = false }) {
    let sql = `DELETE FROM ${table} WHERE "${idField}" = @__id`;
    const params = { __id: id };
    if (context.store_id && storeScoped) {
      sql += ` AND "store_id" = @__store_id`;
      params.__store_id = context.store_id;
    }
    this.db.prepare(sql).run(params);
    return true;
  }

  // Raw query escape hatch — a bounded subset of the Supabase/PostgREST chain API.
  get raw() {
    return { from: (table) => new SqliteQueryBuilder(this.db, this, table) };
  }
}

// ── Query builder ────────────────────────────────────────────────────────────
// Thenable, chainable, mirrors the shape of a Supabase PostgrestFilterBuilder
// closely enough for the call sites that actually exist in domain/actions/core.

class SqliteQueryBuilder {
  constructor(db, adapter, table) {
    this.db          = db;
    this.adapter     = adapter;
    this.table       = table;
    this.action      = 'select'; // 'select' | 'insert' | 'update' | 'delete'
    this.selectCols  = '*';
    this.conditions  = [];       // [{ type, col, val }]
    this.orderBy     = null;
    this.limitN      = null;
    this.updateFields = null;
    this.wantSingle      = false;
    this.wantMaybeSingle = false;
    this.returning       = false;
    this._unsupported    = null;
  }

  select(cols = '*') {
    if (this.action === 'update') this.returning = true;
    // Support exactly one foreign-key embed: "table!fkcol(*)" or
    // "table!fkcol(a, b)", e.g. artifacts!target_artifact_id(*). Used by
    // ark.get / workflow.get to pull the related artifact row alongside a
    // relation row. Anything more exotic (nested embeds) is rejected loudly.
    const embedMatch = cols.match(/(\w+)!(\w+)\(([^)]*)\)/);
    if (embedMatch) {
      const [, embedTable, fkCol, embedCols] = embedMatch;
      const list = embedCols.split(',').map(c => c.trim()).filter(Boolean);
      if (list.length === 1 && list[0] === '*') this.embed = { table: embedTable, fkCol, cols: null };
      else if (list.length && list.every(c => /^\w+$/.test(c))) this.embed = { table: embedTable, fkCol, cols: list };
      else this._unsupported = `embedded relation select "${cols}" is not supported in local sqlite mode — only "table!fkcol(*)" or a plain column list is`;
    }
    this.selectCols = cols.replace(/\s*,?\s*\w+!\w+\([^)]*\)\s*,?/, '').trim();
    if (!this.selectCols) this.selectCols = '*';
    return this;
  }

  eq(col, val)     { this.conditions.push({ type: 'eq',   col, val }); return this; }
  in(col, vals)    { this.conditions.push({ type: 'in',   col, val: vals }); return this; }
  like(col, val)   { this.conditions.push({ type: 'like', col, val }); return this; }
  lt(col, val)     { this.conditions.push({ type: 'lt',   col, val }); return this; }
  gt(col, val)     { this.conditions.push({ type: 'gt',   col, val }); return this; }
  lte(col, val)    { this.conditions.push({ type: 'lte',  col, val }); return this; }
  gte(col, val)    { this.conditions.push({ type: 'gte',  col, val }); return this; }
  order(col, { ascending = true } = {}) { this.orderBy = { col, ascending }; return this; }
  limit(n)         { this.limitN = n; return this; }
  single()         { this.wantSingle = true; return this; }
  maybeSingle()    { this.wantMaybeSingle = true; return this; }

  insert(rows)   { this.action = 'insert'; this.insertRows = Array.isArray(rows) ? rows : [rows]; return this; }
  update(fields) { this.action = 'update'; this.updateFields = fields; return this; }
  delete()       { this.action = 'delete'; return this; }

  filter(col, op, val) {
    const OPS = { eq: 'eq', neq: 'neq', gt: 'gt', lt: 'lt', gte: 'gte', lte: 'lte' };
    if (!OPS[op]) {
      this._unsupported = `filter operator "${op}" is not supported in local sqlite mode`;
      return this;
    }
    this.conditions.push({ type: OPS[op], col, val });
    return this;
  }

  is(col, val) {
    if (val !== null) { this._unsupported = `.is("${col}", ${val}) is not supported in local sqlite mode — only null`; return this; }
    this.conditions.push({ type: 'isnull', col });
    return this;
  }

  not(col, op, val) {
    if (op !== 'is' || val !== null) { this._unsupported = `.not("${col}", "${op}", ...) is not supported in local sqlite mode — only is null`; return this; }
    this.conditions.push({ type: 'notnull', col });
    return this;
  }

  // .or("a.eq.1,and(b.eq.2,c.is.null)"): any of the comma-separated
  // conditions; and(...) / or(...) nest. ANDed with the other conditions,
  // as PostgREST does.
  or(expr) {
    try {
      this.conditions.push({ type: 'group', op: 'or', items: _parseLogic(String(expr)) });
    } catch (err) {
      this._unsupported = `.or("${expr}"): ${err.message}`;
    }
    return this;
  }
  overlaps() { this._unsupported = '.overlaps() is not supported in local sqlite mode';  return this; }

  // ── Execution ───────────────────────────────────────────────────────────

  _buildWhere() {
    if (!this.conditions.length) return { sql: '', params: {} };
    const CMP = { eq: '=', neq: '!=', gt: '>', lt: '<', gte: '>=', lte: '<=' };
    const params = {};
    let n = 0;

    const render = c => {
      if (c.type === 'group') {
        return `(${c.items.map(render).join(c.op === 'or' ? ' OR ' : ' AND ')})`;
      }
      const col = _colExpr(c.col);
      if (c.type === 'isnull' || c.type === 'notnull') {
        return `${col} IS ${c.type === 'notnull' ? 'NOT ' : ''}NULL`;
      }
      if (c.type === 'in') {
        const keys = c.val.map(() => `@w${n++}`);
        c.val.forEach((v, i) => { params[keys[i].slice(1)] = _isJsonPath(c.col) ? String(v) : _scalar(v); });
        return `${col} IN (${keys.join(', ')})`;
      }
      const key = `w${n++}`;
      if (c.type === 'like') {
        params[key] = c.val;
        return `${col} LIKE @${key}`;
      }
      if (c.type === 'ilike') {
        params[key] = String(c.val).toLowerCase();
        return `LOWER(${col}) LIKE @${key}`;
      }
      params[key] = _isJsonPath(c.col) ? String(c.val) : _scalar(c.val);
      return `${col} ${CMP[c.type]} @${key}`;
    };

    return { sql: 'WHERE ' + this.conditions.map(render).join(' AND '), params };
  }

  async _run() {
    if (this._unsupported) return { data: null, error: { message: this._unsupported } };
    try {
      if (this.action === 'insert') return this._runInsert();
      if (this.action === 'update') return this._runUpdate();
      if (this.action === 'delete') return this._runDelete();
      return this._runSelect();
    } catch (err) {
      return { data: null, error: { message: err.message } };
    }
  }

  _runSelect() {
    const { sql: whereSql, params } = this._buildWhere();
    let colList = this.selectCols === '*' ? null : this.selectCols.split(',').map(c => c.trim());

    // The embed's fk column must be present in the result even if the caller
    // didn't explicitly list it, so we can look up the embedded row per-row.
    if (this.embed && colList && !colList.includes(this.embed.fkCol)) {
      colList = [...colList, this.embed.fkCol];
    }
    const cols = colList ? colList.map(c => `"${c}"`).join(', ') : '*';

    let sql = `SELECT ${cols} FROM ${this.table} ${whereSql}`;
    if (this.orderBy) sql += ` ORDER BY "${this.orderBy.col}" ${this.orderBy.ascending ? 'ASC' : 'DESC'}`;
    if (this.limitN != null) sql += ` LIMIT ${Number(this.limitN)}`;

    let rows = this.db.prepare(sql).all(params).map(r => this.adapter._decodeRow(this.table, r));

    if (this.embed) {
      const { table: embedTable, fkCol, cols: embedCols } = this.embed;
      const stmt = this.db.prepare(`SELECT ${embedCols ? embedCols.map(c => `"${c}"`).join(', ') : '*'} FROM ${embedTable} WHERE "id" = ?`);
      rows = rows.map(row => ({
        ...row,
        [embedTable]: row[fkCol] != null
          ? this.adapter._decodeRow(embedTable, stmt.get(row[fkCol])) || null
          : null,
      }));
    }

    if (this.wantSingle) {
      if (rows.length !== 1) {
        return { data: null, error: { message: `Expected exactly one row, got ${rows.length}`, code: 'PGRST116' } };
      }
      return { data: rows[0], error: null };
    }
    if (this.wantMaybeSingle) return { data: rows[0] || null, error: null };
    return { data: rows, error: null };
  }

  // Same column filtering + app-side id as SqliteAdapter.save()'s INSERT
  // branch. Returns the inserted rows, so `.insert(row).select().single()`
  // behaves like PostgREST.
  _runInsert() {
    const schema = this.adapter._localSchema(this.table);
    const ids = this.insertRows.map(row => {
      const clean   = Object.fromEntries(Object.entries(removeUndefined(row)).filter(([k]) => k in schema));
      const encoded = this.adapter._encodeRow(this.table, stamp(this.table, { id: clean.id || crypto.randomUUID(), ...clean }));
      const cols    = Object.keys(encoded);
      this.db.prepare(
        `INSERT INTO ${this.table} (${cols.map(c => `"${c}"`).join(', ')}) VALUES (${cols.map(c => `@${c}`).join(', ')})`
      ).run(encoded);
      return encoded.id;
    });
    const stmt = this.db.prepare(`SELECT * FROM ${this.table} WHERE "id" = ?`);
    const rows = ids.map(id => this.adapter._decodeRow(this.table, stmt.get(id)));
    if (this.wantSingle || this.wantMaybeSingle) return { data: rows[0] || null, error: null };
    return { data: rows, error: null };
  }

  _runUpdate() {
    const { sql: whereSql, params: whereParams } = this._buildWhere();
    const encoded = this.adapter._encodeRow(this.table, removeUndefined(this.updateFields));
    const setParams = {};
    const setParts = Object.keys(encoded).map(k => {
      setParams[`s_${k}`] = encoded[k];
      return `"${k}" = @s_${k}`;
    });
    const sql = `UPDATE ${this.table} SET ${setParts.join(', ')} ${whereSql}`;
    if (this.returning) {
      const cols = this.selectCols === '*' ? '*' : this.selectCols.split(',').map(c => `"${c.trim()}"`).join(', ');
      const rows = this.db.prepare(`${sql} RETURNING ${cols}`).all({ ...setParams, ...whereParams })
        .map(row => this.adapter._decodeRow(this.table, row));
      if (this.wantSingle && rows.length !== 1) return { data: null, error: { message: `Expected exactly one row, got ${rows.length}`, code: 'PGRST116' } };
      return { data: this.wantSingle || this.wantMaybeSingle ? rows[0] || null : rows, error: null };
    }
    this.db.prepare(sql).run({ ...setParams, ...whereParams });
    return { data: null, error: null };
  }

  _runDelete() {
    const { sql: whereSql, params } = this._buildWhere();
    this.db.prepare(`DELETE FROM ${this.table} ${whereSql}`).run(params);
    return { data: null, error: null };
  }

  then(resolve, reject) { return this._run().then(resolve, reject); }
}

// PostgREST JSON paths (`context->>visibility`, `metadata->a->>b`) map to
// json_extract on the JSON-encoded TEXT column. Postgres ->> yields text
// (JSON true → 'true'), so the extracted value is rendered the same way and
// compared against the stringified operand.
function _isJsonPath(col) { return col.includes('->'); }

function _colExpr(col) {
  if (!_isJsonPath(col)) return `"${col}"`;
  const [base, ...keys] = col.split(/->>?/);
  const p = `'$` + keys.map(k => `."${k.replace(/["']/g, '')}"`).join('') + `'`;
  return `(CASE json_type("${base}", ${p}) WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' ` +
         `ELSE CAST(json_extract("${base}", ${p}) AS TEXT) END)`;
}

// A PostgREST logic expression (what .or() takes) as conditions:
// "a.eq.1,and(b.eq.2,c.is.null)" → [cond a, { type: 'group', op: 'and', ... }].
// Supports column.op.value with eq, neq, gt, lt, gte, lte, like, ilike, and
// is.null / not.is.null, on plain and JSON-path columns, and nested
// and(...) / or(...). Anything else throws, so the query reports it instead
// of filtering the wrong rows. Values are taken literally: ARK's callers
// strip PostgREST syntax (commas, parentheses) from user input first.
function _parseLogic(expr) {
  const items = [];
  for (const part of _splitTopLevel(expr)) {
    const group = /^(and|or)\((.*)\)$/s.exec(part);
    if (group) {
      items.push({ type: 'group', op: group[1], items: _parseLogic(group[2]) });
      continue;
    }
    const m = /^([^.]+?)\.(not\.)?(eq|neq|gt|lt|gte|lte|like|ilike|is)\.(.*)$/s.exec(part);
    if (!m) throw new Error(`can't read the condition "${part}"`);
    const [, col, not, op, raw] = m;
    if (op === 'is') {
      if (raw !== 'null') throw new Error(`only "is.null" is supported, not "is.${raw}"`);
      items.push({ type: not ? 'notnull' : 'isnull', col });
      continue;
    }
    if (not) throw new Error(`"not.${op}" is not supported`);
    // PostgREST also accepts * as the like wildcard.
    const val = op === 'like' || op === 'ilike' ? raw.replace(/\*/g, '%') : raw;
    items.push({ type: op, col, val });
  }
  if (!items.length) throw new Error('no conditions');
  return items;
}

// Split on commas outside parentheses.
function _splitTopLevel(expr) {
  const parts = [];
  let depth = 0, start = 0;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (ch === '(') depth++;
    else if (ch === ')') { if (--depth < 0) throw new Error('unbalanced parentheses'); }
    else if (ch === ',' && depth === 0) { parts.push(expr.slice(start, i).trim()); start = i + 1; }
  }
  if (depth !== 0) throw new Error('unbalanced parentheses');
  parts.push(expr.slice(start).trim());
  return parts.filter(Boolean);
}

function _scalar(v) {
  if (typeof v === 'boolean') return v ? 1 : 0;
  return v;
}

function removeUndefined(obj) {
  return Object.fromEntries(Object.entries(obj || {}).filter(([, v]) => v !== undefined));
}

module.exports = SqliteAdapter;
