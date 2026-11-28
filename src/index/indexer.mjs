import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  buildFtsSearchableText,
  escapeFtsToken,
  extractQueryTokens,
  normalizeEntityKey,
  sha256,
} from '../utils/text.mjs';

/**
 * M4: Pure local SQLite Hybrid Indexer (Exact Entity/Alias Dictionary + FTS5 BM25).
 * Zero external embedding model required; millisecond query latency and fully rebuildable from Markdown SSOT.
 */
export class MemoryIndexer {
  constructor(store) {
    this.store = store;
    this.dbPath = store.paths.memoryDb;
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000;');
    this._initSchema();
  }

  _initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS documents (
        doc_id TEXT PRIMARY KEY,
        doc_type TEXT NOT NULL,
        category TEXT,
        title TEXT,
        entity TEXT,
        status TEXT,
        file_path TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        updated_at TEXT,
        body TEXT,
        metadata_json TEXT
      );

      CREATE TABLE IF NOT EXISTS entity_index (
        norm_key TEXT NOT NULL,
        doc_id TEXT NOT NULL,
        key_type TEXT NOT NULL,
        PRIMARY KEY (norm_key, doc_id, key_type)
      );

      CREATE INDEX IF NOT EXISTS idx_entity_norm_key ON entity_index(norm_key);
      CREATE INDEX IF NOT EXISTS idx_entity_doc_id ON entity_index(doc_id);

      CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(
        doc_id UNINDEXED,
        doc_type UNINDEXED,
        title,
        searchable_text,
        tokenize = 'unicode61'
      );
    `);
  }

  close() {
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }

  /**
   * Incrementally sync SQLite index against Markdown SSOT files (facts + lessons).
   */
  sync({ force = false } = {}) {
    const existingRows = this.db.prepare('SELECT doc_id, content_hash FROM documents').all();
    const existingMap = new Map(existingRows.map((r) => [r.doc_id, r.content_hash]));
    const seenIds = new Set();

    let upserted = 0;
    let removed = 0;

    // 1. Index all long-term facts (including superseded so history lookup works when requested)
    const facts = this.store.listFacts({ includeInactive: true });
    for (const fact of facts) {
      const docId = `fact:${fact.id}`;
      seenIds.add(docId);
      const hash = sha256(fact.raw);
      if (!force && existingMap.get(docId) === hash) continue;

      this._upsertDocument({
        docId,
        docType: 'fact',
        category: fact.category,
        title: fact.entity,
        entity: fact.entity,
        status: fact.status,
        filePath: fact.filePath,
        contentHash: hash,
        updatedAt: fact.updated_at || '',
        body: fact.body,
        metadata: {
          id: fact.id,
          category: fact.category,
          entity: fact.entity,
          aliases: fact.aliases,
          related_tables: fact.related_tables,
          status: fact.status,
          version: fact.version,
          valid_from: fact.valid_from,
          superseded_by: fact.superseded_by,
          confidence: fact.confidence,
          evidence: fact.evidence,
          stale_after_days: fact.stale_after_days,
        },
        searchableRaw: [
          fact.entity,
          ...(fact.aliases || []),
          ...(fact.related_tables || []),
          fact.body,
        ].join('\n'),
        entityKeys:
          fact.status === 'active'
            ? [
                { key: fact.entity, type: 'entity' },
                ...(fact.aliases || []).map((a) => ({ key: a, type: 'alias' })),
                ...(fact.related_tables || []).map((t) => ({ key: t, type: 'table' })),
              ]
            : [],
      });
      upserted += 1;
    }

    // 2. Index all long-term lessons
    const lessons = this.store.listLessons();
    for (const lesson of lessons) {
      const docId = `lesson:${lesson.id}`;
      seenIds.add(docId);
      const hash = sha256(lesson.raw);
      if (!force && existingMap.get(docId) === hash) continue;

      this._upsertDocument({
        docId,
        docType: 'lesson',
        category: 'lesson',
        title: lesson.title,
        entity: lesson.title,
        status: 'active',
        filePath: lesson.filePath,
        contentHash: hash,
        updatedAt: lesson.created_at || '',
        body: lesson.body,
        metadata: {
          id: lesson.id,
          title: lesson.title,
          tags: lesson.tags,
          source_repo: lesson.source_repo,
          source_thread: lesson.source_thread,
          created_at: lesson.created_at,
        },
        searchableRaw: [lesson.title, ...(lesson.tags || []), lesson.body].join('\n'),
        entityKeys: [],
      });
      upserted += 1;
    }

    // 3. Remove deleted files from index
    for (const oldId of existingMap.keys()) {
      if (!seenIds.has(oldId)) {
        this._deleteDocument(oldId);
        removed += 1;
      }
    }

    return { upserted, removed, totalIndexed: seenIds.size };
  }

  _deleteDocument(docId) {
    this.db.prepare('DELETE FROM documents WHERE doc_id = ?').run(docId);
    this.db.prepare('DELETE FROM entity_index WHERE doc_id = ?').run(docId);
    this.db.prepare('DELETE FROM docs_fts WHERE doc_id = ?').run(docId);
  }

  _upsertDocument({
    docId,
    docType,
    category,
    title,
    entity,
    status,
    filePath,
    contentHash,
    updatedAt,
    body,
    metadata,
    searchableRaw,
    entityKeys,
  }) {
    this._deleteDocument(docId);

    this.db
      .prepare(
        `INSERT INTO documents
         (doc_id, doc_type, category, title, entity, status, file_path, content_hash, updated_at, body, metadata_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        docId,
        docType,
        category || '',
        title || '',
        entity || '',
        status || 'active',
        filePath,
        contentHash,
        updatedAt || '',
        body || '',
        JSON.stringify(metadata || {}),
      );

    const insertKey = this.db.prepare(
      'INSERT OR IGNORE INTO entity_index (norm_key, doc_id, key_type) VALUES (?, ?, ?)',
    );
    for (const item of entityKeys || []) {
      const nk = normalizeEntityKey(item.key);
      if (nk.length >= 2) {
        insertKey.run(nk, docId, item.type);
      }
    }

    const searchableText = buildFtsSearchableText(searchableRaw);
    this.db
      .prepare('INSERT INTO docs_fts (doc_id, doc_type, title, searchable_text) VALUES (?, ?, ?, ?)')
      .run(docId, docType, title || '', searchableText);
  }

  /**
   * High-precision lookup for long-term verified facts.
   * Priority: Exact Entity/Table/Alias hit > FTS5 BM25 match.
   */
  lookupFacts(query, { entityHint = '', limit = 5, includeInactive = false } = {}) {
    this.sync();
    const combinedQuery = [entityHint, query].filter(Boolean).join(' ').trim();
    if (!combinedQuery) return [];

    const lowerQuery = combinedQuery.toLowerCase();
    const { identifiers, allTokens } = extractQueryTokens(combinedQuery);
    const scoreMap = new Map(); // doc_id -> { score, matchTypes: Set }

    const bump = (docId, delta, matchType) => {
      const entry = scoreMap.get(docId) || { score: 0, matchTypes: new Set() };
      entry.score += delta;
      entry.matchTypes.add(matchType);
      scoreMap.set(docId, entry);
    };

    // Pass 1: Direct substring match of any indexed entity/table/alias inside the user's prompt.
    // Handles unsegmented Chinese ("帮我查成交总额口径") and exact table names ("demo_catalog").
    const allEntityRows = this.db.prepare('SELECT norm_key, doc_id, key_type FROM entity_index').all();
    for (const row of allEntityRows) {
      if (!row.norm_key || row.norm_key.length < 2) continue;
      // Avoid accidental ASCII substring hits inside longer words (e.g. "id" inside "valid").
      const isAscii = /^[a-z0-9_.-]+$/.test(row.norm_key);
      let matched = false;
      if (isAscii) {
        const escaped = row.norm_key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp(`(^|[^a-z0-9_])${escaped}([^a-z0-9_]|$)`, 'i');
        matched = re.test(lowerQuery) || identifiers.includes(row.norm_key);
      } else {
        matched = lowerQuery.includes(row.norm_key);
      }

      if (matched) {
        const weight = row.key_type === 'entity' ? 12 : row.key_type === 'table' ? 10 : 8;
        bump(row.doc_id, weight, `exact_${row.key_type}`);
      }
    }

    // Pass 2: FTS5 BM25 match
    if (allTokens.length > 0) {
      const ftsQuery = allTokens.slice(0, 12).map(escapeFtsToken).join(' OR ');
      try {
        const rows = this.db
          .prepare(
            `SELECT doc_id, bm25(docs_fts) AS rank
             FROM docs_fts
             WHERE doc_type = 'fact' AND docs_fts MATCH ?
             ORDER BY rank
             LIMIT ?`,
          )
          .all(ftsQuery, Math.max(limit * 3, 10));

        for (const r of rows) {
          // SQLite bm25() returns negative scores (more negative = better match).
          const bm25Boost = Math.max(0.1, Math.min(6, Math.abs(Number(r.rank || 0))));
          bump(r.doc_id, bm25Boost, 'fts_bm25');
        }
      } catch {
        // Ignore FTS syntax edge cases
      }
    }

    if (scoreMap.size === 0) return [];

    const results = [];
    for (const [docId, info] of scoreMap.entries()) {
      const doc = this.db.prepare('SELECT * FROM documents WHERE doc_id = ?').get(docId);
      if (!doc) continue;
      if (!includeInactive && doc.status !== 'active') continue;
      const meta = JSON.parse(doc.metadata_json || '{}');
      const isExact = [...info.matchTypes].some((t) => t.startsWith('exact_'));
      results.push({
        id: meta.id || doc.doc_id,
        entity: doc.entity,
        category: doc.category,
        status: doc.status,
        score: Number(info.score.toFixed(2)),
        exactMatch: isExact,
        matchTypes: [...info.matchTypes],
        metadata: meta,
        body: doc.body,
        filePath: doc.file_path,
      });
    }

    results.sort((a, b) => b.score - a.score);
    return results.slice(0, limit);
  }

  /**
   * Search long-term distilled lessons/playbooks by error symptom or topic.
   */
  searchLessons(query, { limit = 3 } = {}) {
    this.sync();
    const { allTokens } = extractQueryTokens(query);
    if (allTokens.length === 0) return [];

    const ftsQuery = allTokens.slice(0, 12).map(escapeFtsToken).join(' OR ');
    try {
      const rows = this.db
        .prepare(
          `SELECT d.*, bm25(docs_fts) AS rank
           FROM docs_fts
           JOIN documents d ON d.doc_id = docs_fts.doc_id
           WHERE docs_fts.doc_type = 'lesson' AND docs_fts MATCH ?
           ORDER BY rank
           LIMIT ?`,
        )
        .all(ftsQuery, limit);

      return rows.map((row) => ({
        id: JSON.parse(row.metadata_json || '{}').id || row.doc_id,
        title: row.title,
        score: Number(Math.abs(Number(row.rank || 0)).toFixed(2)),
        metadata: JSON.parse(row.metadata_json || '{}'),
        body: row.body,
        filePath: row.file_path,
      }));
    } catch {
      return [];
    }
  }

  getStats() {
    this.sync();
    const factCount = this.db
      .prepare("SELECT COUNT(*) AS c FROM documents WHERE doc_type = 'fact' AND status = 'active'")
      .get().c;
    const supersededCount = this.db
      .prepare("SELECT COUNT(*) AS c FROM documents WHERE doc_type = 'fact' AND status != 'active'")
      .get().c;
    const lessonCount = this.db
      .prepare("SELECT COUNT(*) AS c FROM documents WHERE doc_type = 'lesson'")
      .get().c;
    const entityKeys = this.db.prepare('SELECT COUNT(*) AS c FROM entity_index').get().c;
    return { factCount, supersededCount, lessonCount, entityKeys };
  }
}
