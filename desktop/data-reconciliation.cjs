// Offline, explicit-root recovery. Never opens a source database for writing.
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { DatabaseSync, backup } = require('node:sqlite');
const DATABASES = ['conversations.db', 'mem0-vectors.db', 'mem0-history.db', 'mem0-vectors_entities.db'];
const DURABLE = ['.env.local', 'data/persona.md', 'data/lan-host/identity.json', 'data/lan-host/pairing.json'];
const q = value => '"' + value.replaceAll('"', '""') + '"';
function encoded(value) {
  if (value instanceof Uint8Array) return { $blob: Buffer.from(value).toString('base64') };
  if (typeof value === 'bigint') return { $integer: String(value) };
  if (Array.isArray(value)) return value.map(encoded);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, encoded(value[key])]));
  return value;
}
const exact = value => JSON.stringify(encoded(value));
const hash = value => createHash('sha256').update(value).digest('hex');
const fileHash = file => hash(fs.readFileSync(file));
function fail(code) { const error = new Error(code); error.code = code; throw error; }
function inside(child, parent) {
  const relative = path.relative(parent.toLowerCase(), child.toLowerCase());
  return relative === '' || relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}
function resolvedFuture(file) {
  if (fs.existsSync(file)) return fs.realpathSync(file);
  return path.join(resolvedFuture(path.dirname(file)), path.basename(file));
}
function roots(options) {
  for (const key of ['sourceRoot', 'priorRoot', 'targetRoot']) if (typeof options[key] !== 'string' || !path.isAbsolute(options[key])) fail('ABSOLUTE_ROOTS_REQUIRED');
  const source = fs.realpathSync(options.sourceRoot), prior = fs.realpathSync(options.priorRoot), target = resolvedFuture(options.targetRoot);
  if (inside(source, prior) || inside(prior, source) || inside(target, source) || inside(target, prior) || inside(source, target) || inside(prior, target)) fail('ROOTS_MUST_BE_DISJOINT');
  if (fs.existsSync(options.targetRoot)) fail('TARGET_EXISTS');
  if (!/^[a-f0-9]{16}$/i.test(options.dataIdentity || '')) fail('INVALID_DATA_IDENTITY');
  if (!['reject', 'prefer-source'].includes(options.conflictPolicy || 'reject')) fail('INVALID_CONFLICT_POLICY');
  return { source, prior, target };
}
function safeFile(root, relative, required = true) {
  const file = path.join(root, relative);
  if (!fs.existsSync(file)) { if (required) fail('REQUIRED_SOURCE_FILE_MISSING'); return; }
  if (!inside(fs.realpathSync(file), root) || !fs.statSync(file).isFile() || fs.lstatSync(file).isSymbolicLink()) fail('UNSAFE_SOURCE_FILE');
  return file;
}
function quick(db) {
  const rows = db.prepare('PRAGMA quick_check').all();
  if (rows.length !== 1 || Object.values(rows[0])[0] !== 'ok') fail('SQLITE_QUICK_CHECK_FAILED');
}
function rows(db, table) { const statement = db.prepare('SELECT * FROM ' + q(table)); statement.setReadBigInts(true); return statement.all(); }
function snapshot(root, requireConfig = false) {
  const files = {}, databases = {}, handles = {};
  try {
    for (const name of DATABASES) {
      const file = safeFile(root, 'data/' + name);
      files['data/' + name] = fileHash(file);
      const wal = safeFile(root, 'data/' + name + '-wal', false);
      if (wal) files['data/' + name + '-wal'] = fileHash(wal);
      const db = handles[name] = new DatabaseSync(file, { readOnly: true });
      quick(db);
      const tables = {};
      for (const table of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()) {
        const columns = db.prepare('PRAGMA table_info(' + q(table.name) + ')').all();
        tables[table.name] = { columns, rows: rows(db, table.name) };
      }
      databases[name] = tables;
    }
    for (const relative of DURABLE) {
      const required = requireConfig && ['.env.local', 'data/persona.md'].includes(relative);
      const file = safeFile(root, relative, required);
      if (required && !fs.readFileSync(file, 'utf8').trim()) fail('REQUIRED_SOURCE_FILE_EMPTY');
      if (file) files[relative] = fileHash(file);
    }
    return { root, files, databases, handles };
  } catch (error) { for (const db of Object.values(handles)) db.close(); throw error; }
}
function summary(snapshot) {
  return { files: snapshot.files, databases: Object.fromEntries(Object.entries(snapshot.databases).map(([name, tables]) => [name, Object.fromEntries(Object.entries(tables).map(([table, value]) => [table, { count: value.rows.length, sha256: hash(exact(value.rows.map(exact).sort())) }]))])) };
}
function assertUnchanged(snapshot) {
  for (const [relative, digest] of Object.entries(snapshot.files)) if (fileHash(path.join(snapshot.root, relative)) !== digest) fail('SOURCE_CHANGED');
  for (const [name, tables] of Object.entries(snapshot.databases)) for (const [table, value] of Object.entries(tables)) if (exact(rows(snapshot.handles[name], table).map(exact).sort()) !== exact(value.rows.map(exact).sort())) fail('SOURCE_CHANGED');
}
function payload(row) { try { const result = JSON.parse(row.payload); if (!result || typeof result !== 'object' || Array.isArray(result)) fail('INVALID_VECTOR_PAYLOAD'); return result; } catch { fail('INVALID_VECTOR_PAYLOAD'); } }
function planMerge(source, prior, policy) {
  const operations = [], archive = [], aliases = Object.create(null), conflicts = {};
  const addConflict = type => { conflicts[type] = (conflicts[type] || 0) + 1; };
  function record(name, table, row, kind = 'insert') { operations.push({ name, table, row, kind }); }
  function preserve(name, table, row, reason) { archive.push({ name, table, reason, row: encoded(row) }); }
  function schema(name, table) {
    const a = source.databases[name][table], b = prior.databases[name][table];
    if (!a || !b || exact(a.columns) !== exact(b.columns)) fail('SCHEMA_MISMATCH');
    return [a, b];
  }
  function generic(name, table, mode) {
    const [a, b] = schema(name, table), columns = a.columns.map(c => c.name), keys = a.columns.filter(c => c.pk).sort((x, y) => x.pk - y.pk).map(c => c.name);
    const keyOf = row => exact(keys.map(key => row[key]));
    const byKey = new Map(a.rows.map(row => [keyOf(row), row]));
    const seen = new Set(a.rows.map(exact));
    let next = a.rows.reduce((max, row) => typeof row.id === 'bigint' && row.id >= max ? row.id + 1n : max, 1n);
    const eventKey = row => exact(Object.fromEntries(columns.filter(c => c !== 'id').map(c => [c, row[c]])));
    const events = new Set(a.rows.map(eventKey));
    for (const original of b.rows) {
      const row = { ...original };
      if (mode === 'history') {
        row.memory_id = aliases[row.memory_id] || row.memory_id;
        if (events.has(eventKey(row))) continue;
        if (byKey.has(keyOf(row))) row.id = next++;
        else if (typeof row.id === 'bigint' && row.id >= next) next = row.id + 1n;
        events.add(eventKey(row));
      } else {
        if (seen.has(exact(row))) continue;
        if (mode === 'messages' && events.has(eventKey(row))) continue;
        if (keys.length && byKey.has(keyOf(row))) {
          if (table === 'app_state') preserve(name, table, row, 'preferred-app-state');
          else addConflict('same-key-different-row');
          continue;
        }
      }
      record(name, table, row); seen.add(exact(row)); byKey.set(keyOf(row), row); events.add(eventKey(row));
    }
  }
  const vectorName = 'mem0-vectors.db';
  const [memA, memB] = schema(vectorName, 'vectors');
  const active = new Map(memA.rows.map(row => [row.id, row]));
  const signature = row => { const p = payload(row); if (typeof p.data !== 'string') fail('INVALID_MEMORY_DATA'); return exact([p.data, p.user_id, p.agent_id]); };
  const signatures = new Map();
  for (const row of memA.rows) { const key = signature(row); if (!signatures.has(key)) signatures.set(key, row.id); }
  for (const row of memB.rows) {
    if (active.has(row.id)) {
      if (exact(row) !== exact(active.get(row.id))) { preserve(vectorName, 'vectors', row, 'same-id-memory-conflict'); if (policy !== 'prefer-source') addConflict('memory-policy-required'); }
      continue;
    }
    const duplicate = signatures.get(signature(row));
    if (duplicate !== undefined) { aliases[row.id] = duplicate; preserve(vectorName, 'vectors', row, 'exact-data-alias'); }
    else { record(vectorName, 'vectors', row); active.set(row.id, row); signatures.set(signature(row), row.id); }
  }
  for (const name of DATABASES) {
    const aTables = Object.keys(source.databases[name]).sort(), bTables = Object.keys(prior.databases[name]).sort();
    if (exact(aTables) !== exact(bTables)) fail('SCHEMA_MISMATCH');
    for (const table of aTables) {
      if (table === 'memory_migrations') { schema(name, table); continue; }
      if (name === vectorName && table === 'vectors') continue;
      if (name === 'mem0-vectors_entities.db' && table === 'vectors') {
        const [a, b] = schema(name, table), entities = new Map(a.rows.map(row => [row.id, row]));
        const links = p => [...new Set((Array.isArray(p.linkedMemoryIds) ? p.linkedMemoryIds : []).map(id => aliases[id] || id).filter(id => active.has(id)))].sort();
        for (const old of b.rows) {
          const existing = entities.get(old.id), p = payload(old);
          if (existing) {
            const preferred = payload(existing);
            if (exact([p.data, p.entityType, p.user_id, p.agent_id]) !== exact([preferred.data, preferred.entityType, preferred.user_id, preferred.agent_id])) { addConflict('entity-payload-conflict'); continue; }
            const merged = { ...preferred, linkedMemoryIds: [...new Set([...links(preferred), ...links(p)])].sort() };
            if (exact(merged) !== exact(preferred)) {
              const updated = { ...existing, payload: JSON.stringify(merged) };
              record(name, table, updated, 'update'); entities.set(old.id, updated);
            }
            if (exact(old) !== exact(existing)) preserve(name, table, old, 'entity-links-merged');
          } else { const mapped = { ...old, payload: JSON.stringify({ ...p, linkedMemoryIds: links(p) }) }; record(name, table, mapped); entities.set(old.id, mapped); preserve(name, table, old, 'entity-links-mapped'); }
        }
        // Source-only entities also need stale references removed. Preserve their
        // original payload privately, and retain the original embedding bytes.
        for (const entity of entities.values()) {
          const p = payload(entity), mapped = { ...p, linkedMemoryIds: links(p) };
          if (exact(mapped) !== exact(p)) {
            preserve(name, table, entity, 'entity-invalid-links-filtered');
            record(name, table, { ...entity, payload: JSON.stringify(mapped) }, 'update');
          }
        }
      } else generic(name, table, name === 'mem0-history.db' && table === 'memory_history' ? 'history' : name === 'mem0-history.db' && table === 'messages' ? 'messages' : undefined);
    }
  }
  return { operations, archive, aliases, conflicts };
}
async function reconcileDesktopData(options) {
  const locations = roots(options), source = snapshot(locations.source, true);
  let prior;
  try {
    prior = snapshot(locations.prior);
    const plan = planMerge(source, prior, options.conflictPolicy || 'reject');
    const manifest = { schemaVersion: 1, dryRun: Boolean(options.dryRun), sources: { preferred: summary(source), prior: summary(prior) }, conflicts: plan.conflicts, counts: { inserts: plan.operations.filter(o => o.kind === 'insert').length, updates: plan.operations.filter(o => o.kind === 'update').length, aliases: Object.keys(plan.aliases).length, archived: plan.archive.length } };
    assertUnchanged(source); assertUnchanged(prior);
    if (options.dryRun) return manifest;
    if (Object.keys(plan.conflicts).length) fail('UNRESOLVED_DATA_CONFLICTS');
    // Exclusive creation is the final guard against concurrent/repeated apply.
    fs.mkdirSync(locations.target, { mode: 0o700 });
    fs.mkdirSync(path.join(locations.target, 'data'));
    fs.mkdirSync(path.join(locations.target, 'recovery'), { mode: 0o700 });
    manifest.outputs = {};
    for (const name of DATABASES) {
      const destination = path.join(locations.target, 'data', name);
      await backup(source.handles[name], destination);
      const db = new DatabaseSync(destination);
      try {
        const expected = Object.fromEntries(Object.entries(source.databases[name]).map(([table, value]) => [table, value.rows.map(row => ({ ...row }))]));
        db.exec('PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE');
        for (const op of plan.operations.filter(op => op.name === name)) {
          const columns = Object.keys(op.row);
          if (op.kind === 'update') {
            db.prepare('UPDATE ' + q(op.table) + ' SET payload=? WHERE id=?').run(op.row.payload, op.row.id);
            const row = expected[op.table].find(row => row.id === op.row.id);
            if (!row) fail('STAGED_CONTENT_MISMATCH');
            row.payload = op.row.payload;
          } else {
            db.prepare('INSERT INTO ' + q(op.table) + ' (' + columns.map(q).join(',') + ') VALUES (' + columns.map(() => '?').join(',') + ')').run(...columns.map(column => op.row[column]));
            expected[op.table].push(op.row);
          }
        }
        db.exec('COMMIT'); quick(db);
        if (db.prepare('PRAGMA foreign_key_check').all().length) fail('FOREIGN_KEY_CHECK_FAILED');
        const tableSummary = {};
        for (const [table, expectedRows] of Object.entries(expected)) {
          const actual = rows(db, table).map(exact).sort();
          if (exact(actual) !== exact(expectedRows.map(exact).sort())) fail('STAGED_CONTENT_MISMATCH');
          tableSummary[table] = { count: actual.length, sha256: hash(exact(actual)) };
        }
        manifest.outputs[name] = { tables: tableSummary };
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      } finally { db.close(); }
    }
    for (const relative of DURABLE) {
      const required = ['.env.local', 'data/persona.md'].includes(relative);
      const file = safeFile(locations.source, relative, required);
      if (required && !fs.readFileSync(file, 'utf8').trim()) fail('REQUIRED_SOURCE_FILE_EMPTY');
      if (!file) continue;
      const destination = path.join(locations.target, relative);
      fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
      fs.writeFileSync(destination, fs.readFileSync(file), { flag: 'wx', mode: 0o600 });
    }
    fs.writeFileSync(path.join(locations.target, 'recovery', 'private-provenance.json'), JSON.stringify({ roots: locations, conflictPolicy: options.conflictPolicy || 'reject', aliases: plan.aliases, archivedRows: plan.archive }, null, 2), { flag: 'wx', mode: 0o600 });
    assertUnchanged(source); assertUnchanged(prior);
    manifest.sourceUnchanged = true;
    for (const name of DATABASES) manifest.outputs[name].sha256 = fileHash(path.join(locations.target, 'data', name));
    // Marker and manifest are written last; interrupted targets remain unpublished.
    fs.writeFileSync(path.join(locations.target, 'data', '.store-identity.json'), JSON.stringify({ schemaVersion: 1, storeId: randomUUID(), dataIdentity: options.dataIdentity }), { flag: 'wx', mode: 0o600 });
    fs.writeFileSync(path.join(locations.target, 'recovery', 'manifest.json'), JSON.stringify(manifest, null, 2), { flag: 'wx', mode: 0o600 });
    return manifest;
  } finally { for (const db of Object.values(source.handles)) db.close(); if (prior) for (const db of Object.values(prior.handles)) db.close(); }
}
module.exports = { reconcileDesktopData, DATABASES };
