// ──────────────────────────────────────────────────────────
// rrweb 세션 저장 서버 (Node.js + SQLite)
// 
// 설치:  npm install
// 실행:  node server.js
// ──────────────────────────────────────────────────────────

const express    = require('express');
const Database   = require('better-sqlite3');
const path       = require('path');
const { gzipSync, gunzipSync } = require('zlib');

// ─────────────────────────────────────────────
// 설정
// ─────────────────────────────────────────────
const PORT    = process.env.PORT || 3000;
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'sessions.db');

// ─────────────────────────────────────────────
// DB 초기화 (better-sqlite3: 동기식 → 단순/빠름)
// ─────────────────────────────────────────────
const db = new Database(DB_PATH);

db.exec(`
  -- 세션 메타데이터
  CREATE TABLE IF NOT EXISTS sessions (
    id          TEXT PRIMARY KEY,
    url         TEXT,
    viewport_w  INTEGER,
    viewport_h  INTEGER,
    user_agent  TEXT,
    started_at  INTEGER,   -- 유닉스 타임스탬프(ms)
    updated_at  INTEGER,
    event_count INTEGER DEFAULT 0
  );

  -- 이벤트 배치 (압축 저장)
  CREATE TABLE IF NOT EXISTS event_batches (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id  TEXT NOT NULL,
    batch_index INTEGER NOT NULL,
    events_gz   BLOB NOT NULL,         -- gzip 압축된 JSON
    recorded_at INTEGER NOT NULL,
    FOREIGN KEY (session_id) REFERENCES sessions(id)
  );

  -- 조회 성능을 위한 인덱스
  CREATE INDEX IF NOT EXISTS idx_batches_session ON event_batches(session_id);
  CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at DESC);
`);

// Prepared statements (매번 파싱 없이 재사용 → 성능↑)
const stmts = {
  upsertSession: db.prepare(`
    INSERT INTO sessions (id, url, viewport_w, viewport_h, user_agent, started_at, updated_at, event_count)
    VALUES (@id, @url, @viewport_w, @viewport_h, @user_agent, @started_at, @updated_at, @event_count)
    ON CONFLICT(id) DO UPDATE SET
      updated_at  = excluded.updated_at,
      event_count = event_count + excluded.event_count
  `),

  insertBatch: db.prepare(`
    INSERT INTO event_batches (session_id, batch_index, events_gz, recorded_at)
    VALUES (@session_id, @batch_index, @events_gz, @recorded_at)
  `),

  getNextBatchIndex: db.prepare(`
    SELECT COALESCE(MAX(batch_index) + 1, 0) AS next_idx
    FROM event_batches WHERE session_id = ?
  `),

  listSessions: db.prepare(`
    SELECT id, url, started_at, updated_at, event_count
    FROM sessions ORDER BY updated_at DESC LIMIT 100
  `),

  getSessionBatches: db.prepare(`
    SELECT batch_index, events_gz, recorded_at
    FROM event_batches WHERE session_id = ?
    ORDER BY batch_index ASC
  `),
};

// ─────────────────────────────────────────────
// Express 앱
// ─────────────────────────────────────────────
const app = express();

// JSON 파싱 (최대 5MB — 대형 배치 허용)
app.use(express.json({ limit: '5mb' }));

// CORS (프론트엔드 도메인만 허용)
app.use((req, res, next) => {
  const allowed = process.env.ALLOWED_ORIGIN || '*';
  res.setHeader('Access-Control-Allow-Origin', allowed);
  res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// ─────────────────────────────────────────────
// POST /api/sessions  ← 프론트엔드가 호출
// ─────────────────────────────────────────────
app.post('/api/sessions', (req, res) => {
  const { meta, events } = req.body;

  if (!meta?.sessionId || !Array.isArray(events) || events.length === 0) {
    return res.status(400).json({ error: 'meta.sessionId and events[] required' });
  }

  try {
    // 트랜잭션으로 묶어 원자적 저장 (성능 + 안전성)
    const save = db.transaction(() => {
      // 1) 세션 upsert
      stmts.upsertSession.run({
        id:          meta.sessionId,
        url:         meta.url         || '',
        viewport_w:  meta.viewport?.w || 0,
        viewport_h:  meta.viewport?.h || 0,
        user_agent:  meta.userAgent   || '',
        started_at:  meta.timestamp   || Date.now(),
        updated_at:  Date.now(),
        event_count: events.length,
      });

      // 2) 이벤트 배치 저장 (gzip 압축)
      const { next_idx } = stmts.getNextBatchIndex.get(meta.sessionId);
      const compressed   = gzipSync(JSON.stringify(events));

      stmts.insertBatch.run({
        session_id:  meta.sessionId,
        batch_index: next_idx,
        events_gz:   compressed,
        recorded_at: Date.now(),
      });
    });

    save();
    res.json({ ok: true });

  } catch (err) {
    console.error('[DB ERROR]', err.message);
    res.status(500).json({ error: 'Storage failed' });
  }
});

// ─────────────────────────────────────────────
// GET /api/sessions  ← 관리 대시보드용
// ─────────────────────────────────────────────
app.get('/api/sessions', (req, res) => {
  const sessions = stmts.listSessions.all();
  res.json(sessions);
});

// ─────────────────────────────────────────────
// GET /api/sessions/:id  ← 특정 세션 전체 재생 데이터
// ─────────────────────────────────────────────
app.get('/api/sessions/:id', (req, res) => {
  const batches = stmts.getSessionBatches.all(req.params.id);
  if (batches.length === 0) return res.status(404).json({ error: 'Not found' });

  // 압축 해제 후 이벤트 병합
  const events = batches.flatMap(b => {
    const decompressed = gunzipSync(b.events_gz);
    return JSON.parse(decompressed.toString());
  });

  res.json({ sessionId: req.params.id, events });
});

// ─────────────────────────────────────────────
// 서버 시작
// ─────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`✅ rrweb 서버 실행 중: http://localhost:${PORT}`);
  console.log(`📦 DB 경로: ${DB_PATH}`);
});
