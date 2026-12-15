"""SQLite 持久化：chats / messages / tasks / events / memories。

线程安全：check_same_thread=False + busy_timeout；状态迁移用条件 UPDATE 防竞态。
"""

from __future__ import annotations

import hashlib
import json
import os
import sqlite3
import threading
import time
import uuid
from typing import List, Dict, Any, Optional

SCHEMA = """
CREATE TABLE IF NOT EXISTS chats (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    scope_id TEXT NOT NULL,
    type TEXT NOT NULL DEFAULT 'group',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    meta TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_chats_updated ON chats(updated_at DESC);

CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL,
    role TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'text',
    content TEXT NOT NULL,
    author_id TEXT,
    author_name TEXT,
    task_id TEXT,
    created_at INTEGER NOT NULL,
    meta TEXT NOT NULL DEFAULT '{}',
    checksum TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_messages_chat ON messages(chat_id, created_at);

CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL,
    status TEXT NOT NULL,
    type TEXT NOT NULL,
    mentions TEXT NOT NULL DEFAULT '[]',
    current_index INTEGER NOT NULL DEFAULT 0,
    result_count INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tasks_chat_status ON tasks(chat_id, status);

CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id TEXT,
    type TEXT NOT NULL,
    data TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_chat ON events(chat_id, id);

CREATE TABLE IF NOT EXISTS memories (
    id TEXT PRIMARY KEY,
    scope_id TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'note',
    content TEXT NOT NULL,
    vector TEXT NOT NULL DEFAULT '[]',
    importance REAL NOT NULL DEFAULT 0.5,
    retention REAL NOT NULL DEFAULT 1.0,
    created_at INTEGER NOT NULL,
    archived_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(scope_id, archived_at);

-- 记忆元数据投影：CCMS 引擎不持有 importance 等展示字段，这里按修订 id 补一份本地元数据
CREATE TABLE IF NOT EXISTS memory_meta (
    id TEXT PRIMARY KEY,
    scope_id TEXT NOT NULL,
    importance REAL NOT NULL DEFAULT 0.5,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_meta_scope ON memory_meta(scope_id);

CREATE TABLE IF NOT EXISTS video_history (
    id TEXT PRIMARY KEY,
    platform TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL,
    cover TEXT NOT NULL DEFAULT '',
    url TEXT NOT NULL,
    author TEXT NOT NULL DEFAULT '',
    played_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_video_history_time ON video_history(played_at DESC);

-- QQ 通道收发流水（scene: group | private；conversation_id 为群号或 QQ 号）
CREATE TABLE IF NOT EXISTS qq_messages (
    id TEXT PRIMARY KEY,
    scene TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    speaker_id TEXT NOT NULL DEFAULT '',
    speaker_name TEXT NOT NULL DEFAULT '',
    direction TEXT NOT NULL DEFAULT 'in',
    content TEXT NOT NULL,
    islander_id TEXT NOT NULL DEFAULT '',
    source_id TEXT NOT NULL DEFAULT '',
    ts INTEGER NOT NULL,
    meta TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_qq_messages_ts ON qq_messages(ts DESC);
CREATE INDEX IF NOT EXISTS idx_qq_messages_conv ON qq_messages(scene, conversation_id, ts DESC);

CREATE TABLE IF NOT EXISTS islander_states (
    model_id TEXT PRIMARY KEY,
    location TEXT NOT NULL DEFAULT '',
    activity TEXT NOT NULL DEFAULT '',
    mood INTEGER NOT NULL DEFAULT 70,
    stamina INTEGER NOT NULL DEFAULT 80,
    satiety INTEGER NOT NULL DEFAULT 70,
    cleanliness INTEGER NOT NULL DEFAULT 80,
    coins INTEGER NOT NULL DEFAULT 0,
    last_tick INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS activities (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    model_id TEXT NOT NULL,
    ts INTEGER NOT NULL,
    location TEXT NOT NULL DEFAULT '',
    text TEXT NOT NULL,
    delta TEXT NOT NULL DEFAULT '{}',
    source TEXT NOT NULL DEFAULT 'schedule'
);
CREATE INDEX IF NOT EXISTS idx_activities_model ON activities(model_id, ts DESC);
CREATE INDEX IF NOT EXISTS idx_activities_ts ON activities(ts DESC);

CREATE TABLE IF NOT EXISTS postcards (
    id TEXT PRIMARY KEY,
    model_id TEXT NOT NULL,
    ts INTEGER NOT NULL,
    location TEXT NOT NULL DEFAULT '',
    message TEXT NOT NULL DEFAULT '',
    image_path TEXT NOT NULL DEFAULT '',
    serial INTEGER NOT NULL DEFAULT 0,
    stamp TEXT NOT NULL DEFAULT '暖屿·星港',
    direction TEXT NOT NULL DEFAULT 'outbound',
    read INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_postcards_model ON postcards(model_id, ts DESC);
CREATE INDEX IF NOT EXISTS idx_postcards_ts ON postcards(ts DESC);
"""

ACTIVE_STATUSES = ("queued", "running")
TERMINAL_STATUSES = ("completed", "failed", "cancelled")


def _now() -> int:
    return int(time.time() * 1000)


def new_id(prefix: str = "") -> str:
    return f"{prefix}{uuid.uuid4().hex[:12]}"


def _qq_row(row: sqlite3.Row) -> Dict[str, Any]:
    d = dict(row)
    try:
        d["meta"] = json.loads(d.get("meta") or "{}")
    except (ValueError, TypeError):
        d["meta"] = {}
    return d


def _row_to_dict(row: sqlite3.Row) -> Dict[str, Any]:
    d = dict(row)
    for k in ("meta",):
        if k in d and isinstance(d[k], str):
            try:
                d[k] = json.loads(d[k])
            except (ValueError, TypeError):
                pass
    return d


def _activity_row(row: sqlite3.Row) -> Dict[str, Any]:
    d = dict(row)
    try:
        d["delta"] = json.loads(d.get("delta") or "{}")
    except (ValueError, TypeError):
        d["delta"] = {}
    return d


class _NullCursor:
    """连接关闭后返回的哑游标：读为空、写为 no-op。"""
    rowcount = 0
    lastrowid = 0

    def fetchone(self):
        return None

    def fetchall(self):
        return []

    def fetchmany(self, size: int = 1):
        return []

    def __iter__(self):
        return iter(())


class _GuardConn:
    """关停安全连接：close 之后所有调用退化为 no-op。

    作用：编排器后台线程可能在 Store.close() 之后才走到下一次数据库访问，
    原生 sqlite3 会抛「Cannot operate on a closed database」。这里统一吞掉，
    让关停过程安静且可预期。
    """

    def __init__(self, conn: sqlite3.Connection):
        self._conn = conn
        self.closed = False

    def execute(self, *args, **kwargs):
        if self.closed:
            return _NullCursor()
        return self._conn.execute(*args, **kwargs)

    def executescript(self, *args, **kwargs):
        if self.closed:
            return _NullCursor()
        return self._conn.executescript(*args, **kwargs)

    def commit(self) -> None:
        if not self.closed:
            self._conn.commit()

    def rollback(self) -> None:
        if not self.closed:
            self._conn.rollback()

    def close(self) -> None:
        if not self.closed:
            self.closed = True
            self._conn.close()


class Store:
    def __init__(self, db_path: str):
        os.makedirs(os.path.dirname(os.path.abspath(db_path)), exist_ok=True)
        self.db_path = db_path
        self._lock = threading.Lock()
        raw = sqlite3.connect(db_path, check_same_thread=False)
        raw.row_factory = sqlite3.Row
        self.conn = _GuardConn(raw)
        self.conn.execute("PRAGMA busy_timeout=5000")
        self.conn.executescript(SCHEMA)
        cols = {r[1] for r in self.conn.execute("PRAGMA table_info(messages)").fetchall()}
        if "checksum" not in cols:
            self.conn.execute("ALTER TABLE messages ADD COLUMN checksum TEXT NOT NULL DEFAULT ''")
        self.conn.commit()

    @property
    def closed(self) -> bool:
        return self.conn.closed

    def close(self) -> None:
        with self._lock:
            self.conn.close()

    # ---------- chats ----------
    def create_chat(self, chat_id: str, title: str, scope_id: str,
                    chat_type: str = "group", meta: Optional[dict] = None) -> Dict[str, Any]:
        now = _now()
        with self._lock:
            self.conn.execute(
                "INSERT INTO chats(id,title,scope_id,type,created_at,updated_at,meta) VALUES(?,?,?,?,?,?,?)",
                (chat_id, title, scope_id, chat_type, now, now, json.dumps(meta or {}, ensure_ascii=False)),
            )
            self.conn.commit()
        return self.get_chat(chat_id)

    def get_chat(self, chat_id: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            row = self.conn.execute("SELECT * FROM chats WHERE id=?", (chat_id,)).fetchone()
        return _row_to_dict(row) if row else None

    def list_chats(self) -> List[Dict[str, Any]]:
        with self._lock:
            rows = self.conn.execute("SELECT * FROM chats ORDER BY updated_at DESC").fetchall()
        return [_row_to_dict(r) for r in rows]

    def touch_chat(self, chat_id: str) -> None:
        with self._lock:
            self.conn.execute("UPDATE chats SET updated_at=? WHERE id=?", (_now(), chat_id))
            self.conn.commit()

    def chat_scope(self, chat_id: str) -> Optional[str]:
        c = self.get_chat(chat_id)
        return c["scope_id"] if c else None

    def rename_chat(self, chat_id: str, title: str) -> bool:
        with self._lock:
            cur = self.conn.execute(
                "UPDATE chats SET title=?, updated_at=? WHERE id=?",
                (title, _now(), chat_id),
            )
            self.conn.commit()
            return cur.rowcount > 0

    def delete_chat(self, chat_id: str) -> int:
        """删除会话及其消息 / 任务 / 事件，返回删除的会话数。"""
        with self._lock:
            self.conn.execute("DELETE FROM messages WHERE chat_id=?", (chat_id,))
            self.conn.execute("DELETE FROM tasks WHERE chat_id=?", (chat_id,))
            self.conn.execute("DELETE FROM events WHERE chat_id=?", (chat_id,))
            cur = self.conn.execute("DELETE FROM chats WHERE id=?", (chat_id,))
            self.conn.commit()
            return cur.rowcount

    # ---------- messages ----------
    def add_message(self, msg_id: str, chat_id: str, role: str, kind: str,
                    content: str, author_id: str = "", author_name: str = "",
                    task_id: str = "", meta: Optional[dict] = None) -> Dict[str, Any]:
        now = _now()
        checksum = self._checksum(msg_id, chat_id, role, kind, content, author_id, now)
        with self._lock:
            self.conn.execute(
                "INSERT INTO messages(id,chat_id,role,kind,content,author_id,author_name,task_id,created_at,meta,checksum)"
                " VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                (msg_id, chat_id, role, kind, content, author_id, author_name, task_id, now,
                 json.dumps(meta or {}, ensure_ascii=False), checksum),
            )
            self.conn.execute("UPDATE chats SET updated_at=? WHERE id=?", (now, chat_id))
            self.conn.commit()
        return self.get_message(msg_id)

    @staticmethod
    def _checksum(msg_id: str, chat_id: str, role: str, kind: str,
                  content: str, author_id: str, created_at: int) -> str:
        blob = "\x1f".join([msg_id, chat_id, role, kind, str(author_id or ""),
                            str(created_at), content or ""])
        return hashlib.sha256(blob.encode("utf-8")).hexdigest()

    def verify_messages(self, chat_id: str) -> Dict[str, Any]:
        """逐条重算校验和，返回总条数与不一致的消息。"""
        rows = self.list_messages(chat_id, limit=100000)
        bad = []
        for m in rows:
            expect = self._checksum(m["id"], m["chat_id"], m["role"], m["kind"],
                                    m["content"], m.get("author_id", ""), m["created_at"])
            got = m.get("checksum") or ""
            if got and got != expect:
                bad.append({"id": m["id"], "authorName": m.get("author_name", ""),
                            "createdAt": m["created_at"]})
        return {"total": len(rows), "mismatched": bad, "ok": not bad}

    def get_message(self, msg_id: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            row = self.conn.execute("SELECT * FROM messages WHERE id=?", (msg_id,)).fetchone()
        return _row_to_dict(row) if row else None

    def delete_message(self, msg_id: str) -> bool:
        with self._lock:
            cur = self.conn.execute("DELETE FROM messages WHERE id=?", (msg_id,))
            self.conn.commit()
            return cur.rowcount > 0

    def list_messages(self, chat_id: str, limit: int = 200) -> List[Dict[str, Any]]:
        with self._lock:
            rows = self.conn.execute(
                "SELECT * FROM messages WHERE chat_id=? ORDER BY created_at ASC LIMIT ?",
                (chat_id, limit),
            ).fetchall()
        return [_row_to_dict(r) for r in rows]

    def last_message(self, chat_id: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            row = self.conn.execute(
                "SELECT * FROM messages WHERE chat_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1",
                (chat_id,),
            ).fetchone()
        return _row_to_dict(row) if row else None

    # ---------- tasks ----------
    def create_task(self, task_id: str, chat_id: str, task_type: str,
                    mentions: List[str]) -> Dict[str, Any]:
        now = _now()
        with self._lock:
            self.conn.execute(
                "INSERT INTO tasks(id,chat_id,status,type,mentions,current_index,result_count,created_at,updated_at)"
                " VALUES(?,?, 'queued', ?, ?, 0, 0, ?, ?)",
                (task_id, chat_id, task_type, json.dumps(mentions), now, now),
            )
            self.conn.commit()
        return self.get_task(task_id)

    def get_task(self, task_id: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            row = self.conn.execute("SELECT * FROM tasks WHERE id=?", (task_id,)).fetchone()
        if not row:
            return None
        d = _row_to_dict(row)
        try:
            d["mentions"] = json.loads(d["mentions"]) if isinstance(d.get("mentions"), str) else d.get("mentions", [])
        except (ValueError, TypeError):
            d["mentions"] = []
        return d

    def claim_task(self, task_id: str) -> bool:
        """queued -> running，条件更新防竞态。返回是否成功。"""
        with self._lock:
            cur = self.conn.execute(
                "UPDATE tasks SET status='running', updated_at=? WHERE id=? AND status='queued'",
                (_now(), task_id),
            )
            self.conn.commit()
            return cur.rowcount > 0

    def set_task_status(self, task_id: str, status: str,
                        expected_from: Optional[tuple] = None) -> bool:
        """条件更新状态。expected_from 为允许的源状态集合，None 表示不校验源。"""
        now = _now()
        with self._lock:
            if expected_from:
                placeholders = ",".join("?" * len(expected_from))
                cur = self.conn.execute(
                    f"UPDATE tasks SET status=?, updated_at=? WHERE id=? AND status IN ({placeholders})",
                    (status, now, task_id, *expected_from),
                )
            else:
                cur = self.conn.execute(
                    "UPDATE tasks SET status=?, updated_at=? WHERE id=?",
                    (status, now, task_id),
                )
            self.conn.commit()
            return cur.rowcount > 0

    def bump_task_progress(self, task_id: str) -> None:
        with self._lock:
            self.conn.execute(
                "UPDATE tasks SET current_index=current_index+1, result_count=result_count+1, updated_at=? WHERE id=?",
                (_now(), task_id),
            )
            self.conn.commit()

    def set_task_error(self, task_id: str, error: str) -> None:
        with self._lock:
            self.conn.execute(
                "UPDATE tasks SET error=?, updated_at=? WHERE id=?",
                (error[:500], _now(), task_id),
            )
            self.conn.commit()

    def list_active_tasks(self) -> List[Dict[str, Any]]:
        with self._lock:
            rows = self.conn.execute(
                "SELECT * FROM tasks WHERE status IN ('queued','running') ORDER BY created_at ASC"
            ).fetchall()
        return [self.get_task(r["id"]) for r in rows]

    def active_task_for_chat(self, chat_id: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            row = self.conn.execute(
                "SELECT * FROM tasks WHERE chat_id=? AND status IN ('queued','running') ORDER BY created_at DESC LIMIT 1",
                (chat_id,),
            ).fetchone()
        return self.get_task(row["id"]) if row else None

    def list_tasks(self, limit: int = 100, statuses: Optional[tuple] = None) -> List[Dict[str, Any]]:
        """按创建时间倒序列出任务；statuses 为空表示全部。"""
        sql = "SELECT id FROM tasks"
        params: List[Any] = []
        if statuses:
            sql += " WHERE status IN (" + ",".join("?" * len(statuses)) + ")"
            params.extend(statuses)
        sql += " ORDER BY created_at DESC LIMIT ?"
        params.append(limit)
        with self._lock:
            rows = self.conn.execute(sql, params).fetchall()
        return [t for t in (self.get_task(r["id"]) for r in rows) if t]

    def stats(self) -> Dict[str, int]:
        """管理台总览用计数（一次取齐，避免多次查询）。"""
        queries = {
            "chats": "SELECT COUNT(*) FROM chats",
            "messages": "SELECT COUNT(*) FROM messages",
            "tasks": "SELECT COUNT(*) FROM tasks",
            "activeTasks": "SELECT COUNT(*) FROM tasks WHERE status IN ('queued','running')",
            "memories": "SELECT COUNT(*) FROM memories",
            "videoHistory": "SELECT COUNT(*) FROM video_history",
            "events": "SELECT COUNT(*) FROM events",
        }
        out: Dict[str, int] = {}
        with self._lock:
            for key, sql in queries.items():
                row = self.conn.execute(sql).fetchone()
                out[key] = int(row[0]) if row else 0
        return out

    # ---------- events ----------
    def add_event(self, chat_id: Optional[str], type: str, data: dict) -> int:
        now = _now()
        with self._lock:
            cur = self.conn.execute(
                "INSERT INTO events(chat_id,type,data,created_at) VALUES(?,?,?,?)",
                (chat_id, type, json.dumps(data, ensure_ascii=False), now),
            )
            self.conn.commit()
            return cur.lastrowid

    def list_events_after(self, chat_id: Optional[str], after: int, limit: int = 200) -> List[Dict[str, Any]]:
        with self._lock:
            if chat_id:
                rows = self.conn.execute(
                    "SELECT * FROM events WHERE chat_id=? AND id>? ORDER BY id ASC LIMIT ?",
                    (chat_id, after, limit),
                ).fetchall()
            else:
                rows = self.conn.execute(
                    "SELECT * FROM events WHERE id>? ORDER BY id ASC LIMIT ?",
                    (after, limit),
                ).fetchall()
        out = []
        for r in rows:
            d = dict(r)
            try:
                d["data"] = json.loads(d["data"])
            except (ValueError, TypeError):
                pass
            out.append(d)
        return out

    # ---------- video history ----------
    # ---------- QQ 通道 ----------
    def add_qq_message(self, msg_id: str, scene: str, conversation_id: str,
                       speaker_id: str, speaker_name: str, direction: str,
                       content: str, islander_id: str = "", source_id: str = "",
                       ts: Optional[int] = None, meta: Optional[dict] = None) -> Dict[str, Any]:
        with self._lock:
            self.conn.execute(
                "INSERT INTO qq_messages(id,scene,conversation_id,speaker_id,speaker_name,"
                "direction,content,islander_id,source_id,ts,meta) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                (msg_id, scene, conversation_id, speaker_id, speaker_name, direction,
                 content, islander_id, source_id, ts or _now(),
                 json.dumps(meta or {}, ensure_ascii=False)),
            )
            self.conn.commit()
        return self.get_qq_message(msg_id)

    def get_qq_message(self, msg_id: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            row = self.conn.execute("SELECT * FROM qq_messages WHERE id=?", (msg_id,)).fetchone()
        return _qq_row(row) if row else None

    def list_qq_messages(self, limit: int = 50, scene: Optional[str] = None,
                         conversation_id: Optional[str] = None) -> List[Dict[str, Any]]:
        sql = "SELECT * FROM qq_messages"
        where, params = [], []
        if scene:
            where.append("scene=?")
            params.append(scene)
        if conversation_id:
            where.append("conversation_id=?")
            params.append(conversation_id)
        if where:
            sql += " WHERE " + " AND ".join(where)
        sql += " ORDER BY ts DESC LIMIT ?"
        params.append(limit)
        with self._lock:
            rows = self.conn.execute(sql, params).fetchall()
        return [_qq_row(r) for r in rows]

    def qq_stats(self) -> Dict[str, Any]:
        with self._lock:
            total = self.conn.execute("SELECT COUNT(*) AS c FROM qq_messages").fetchone()["c"]
            inbound = self.conn.execute(
                "SELECT COUNT(*) AS c FROM qq_messages WHERE direction='in'").fetchone()["c"]
            groups = self.conn.execute(
                "SELECT COUNT(DISTINCT conversation_id) AS c FROM qq_messages WHERE scene='group'"
            ).fetchone()["c"]
            privates = self.conn.execute(
                "SELECT COUNT(DISTINCT conversation_id) AS c FROM qq_messages WHERE scene='private'"
            ).fetchone()["c"]
            last = self.conn.execute(
                "SELECT ts FROM qq_messages ORDER BY ts DESC LIMIT 1").fetchone()
        return {"total": total, "inbound": inbound, "outbound": total - inbound,
                "groupConversations": groups, "privateConversations": privates,
                "lastTs": last["ts"] if last else 0}

    def add_video_history(self, vh_id: str, platform: str, title: str,
                          cover: str, url: str, author: str = "") -> Dict[str, Any]:
        """记录一次浏览；同一 url 去重并置顶（先删后插）。"""
        now = _now()
        with self._lock:
            self.conn.execute("DELETE FROM video_history WHERE url=?", (url,))
            self.conn.execute(
                "INSERT INTO video_history(id,platform,title,cover,url,author,played_at)"
                " VALUES(?,?,?,?,?,?,?)",
                (vh_id, platform, title, cover, url, author, now),
            )
            self.conn.commit()
        return self.get_video_history(vh_id)

    def add_video_history_if_new(self, vh_id: str, platform: str, title: str,
                                 cover: str, url: str, author: str = "",
                                 played_at: Optional[int] = None) -> Optional[Dict[str, Any]]:
        """仅在 url 未出现过时插入（B 站同步用，保留原有时间线）。返回新条目或 None。"""
        with self._lock:
            row = self.conn.execute("SELECT id FROM video_history WHERE url=?", (url,)).fetchone()
            if row:
                return None
            self.conn.execute(
                "INSERT INTO video_history(id,platform,title,cover,url,author,played_at)"
                " VALUES(?,?,?,?,?,?,?)",
                (vh_id, platform, title, cover, url, author, played_at or _now()),
            )
            self.conn.commit()
        return self.get_video_history(vh_id)

    def get_video_history(self, vh_id: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            row = self.conn.execute("SELECT * FROM video_history WHERE id=?", (vh_id,)).fetchone()
        return dict(row) if row else None

    def list_video_history(self, limit: int = 60) -> List[Dict[str, Any]]:
        with self._lock:
            rows = self.conn.execute(
                "SELECT * FROM video_history ORDER BY played_at DESC LIMIT ?", (limit,)
            ).fetchall()
        return [dict(r) for r in rows]

    def clear_video_history(self) -> int:
        with self._lock:
            cur = self.conn.execute("DELETE FROM video_history")
            self.conn.commit()
            return cur.rowcount

    # ---------- memories ----------
    def add_memory(self, mem_id: str, scope_id: str, kind: str, content: str,
                   vector: List[float], importance: float = 0.5,
                   retention: float = 1.0) -> Dict[str, Any]:
        now = _now()
        with self._lock:
            self.conn.execute(
                "INSERT INTO memories(id,scope_id,kind,content,vector,importance,retention,created_at)"
                " VALUES(?,?,?,?,?,?,?,?)",
                (mem_id, scope_id, kind, content, json.dumps(vector), importance, retention, now),
            )
            self.conn.commit()
        return self.get_memory(mem_id)

    def get_memory(self, mem_id: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            row = self.conn.execute("SELECT * FROM memories WHERE id=?", (mem_id,)).fetchone()
        if not row:
            return None
        d = dict(row)
        try:
            d["vector"] = json.loads(d["vector"])
        except (ValueError, TypeError):
            d["vector"] = []
        return d

    def list_memories(self, scope_id: str, include_archived: bool = False) -> List[Dict[str, Any]]:
        with self._lock:
            if include_archived:
                rows = self.conn.execute(
                    "SELECT * FROM memories WHERE scope_id=? ORDER BY created_at DESC", (scope_id,)
                ).fetchall()
            else:
                rows = self.conn.execute(
                    "SELECT * FROM memories WHERE scope_id=? AND archived_at IS NULL ORDER BY created_at DESC",
                    (scope_id,),
                ).fetchall()
        out = []
        for r in rows:
            d = dict(r)
            try:
                d["vector"] = json.loads(d["vector"])
            except (ValueError, TypeError):
                d["vector"] = []
            out.append(d)
        return out

    def list_memory_scopes(self) -> List[str]:
        """所有出现过的记忆作用域（供 CCMS 首次迁移使用）。"""
        with self._lock:
            rows = self.conn.execute(
                "SELECT DISTINCT scope_id FROM memories WHERE archived_at IS NULL"
            ).fetchall()
        return [r["scope_id"] for r in rows]

    def update_memory(self, mem_id: str, scope_id: str, content: Optional[str] = None,
                      kind: Optional[str] = None, importance: Optional[float] = None,
                      retention: Optional[float] = None,
                      vector: Optional[List[float]] = None) -> Optional[Dict[str, Any]]:
        """更新记忆（限定 scope，避免跨作用域误改）。"""
        sets = []
        params: List[Any] = []
        if content is not None:
            sets.append("content=?")
            params.append(content)
        if kind is not None:
            sets.append("kind=?")
            params.append(kind)
        if importance is not None:
            sets.append("importance=?")
            params.append(importance)
        if retention is not None:
            sets.append("retention=?")
            params.append(retention)
        if vector is not None:
            sets.append("vector=?")
            params.append(json.dumps(vector))
        if not sets:
            return self.get_memory(mem_id)
        sql = f"UPDATE memories SET {', '.join(sets)} WHERE id=? AND scope_id=?"
        params.extend([mem_id, scope_id])
        with self._lock:
            cur = self.conn.execute(sql, params)
            self.conn.commit()
            if cur.rowcount <= 0:
                return None
        return self.get_memory(mem_id)

    def delete_memory(self, mem_id: str, scope_id: Optional[str] = None) -> bool:
        sql = "DELETE FROM memories WHERE id=?"
        params: List[Any] = [mem_id]
        if scope_id is not None:
            sql += " AND scope_id=?"
            params.append(scope_id)
        with self._lock:
            cur = self.conn.execute(sql, params)
            self.conn.commit()
            return cur.rowcount > 0

    # ---------- 记忆元数据投影（CCMS 引擎用） ----------
    def set_memory_meta(self, mem_id: str, scope_id: str, importance: float) -> None:
        with self._lock:
            self.conn.execute(
                "INSERT INTO memory_meta(id,scope_id,importance,updated_at) VALUES(?,?,?,?) "
                "ON CONFLICT(id) DO UPDATE SET importance=excluded.importance, updated_at=excluded.updated_at",
                (mem_id, scope_id, float(importance), _now()),
            )
            self.conn.commit()

    def memory_meta_map(self, scope_id: str) -> Dict[str, float]:
        with self._lock:
            rows = self.conn.execute(
                "SELECT id,importance FROM memory_meta WHERE scope_id=?", (scope_id,)
            ).fetchall()
        return {r["id"]: float(r["importance"]) for r in rows}

    # ---------- islander states ----------
    _STATE_FIELDS = {"location", "activity", "mood", "stamina", "satiety",
                     "cleanliness", "coins", "last_tick"}

    def upsert_state(self, model_id: str, **fields) -> Dict[str, Any]:
        now = _now()
        with self._lock:
            row = self.conn.execute(
                "SELECT * FROM islander_states WHERE model_id=?", (model_id,)
            ).fetchone()
            cur = dict(row) if row else {}
            for k, v in fields.items():
                if k in self._STATE_FIELDS and v is not None:
                    cur[k] = v
            cur.setdefault("location", "")
            cur.setdefault("activity", "")
            cur.setdefault("mood", 70)
            cur.setdefault("stamina", 80)
            cur.setdefault("satiety", 70)
            cur.setdefault("cleanliness", 80)
            cur.setdefault("coins", 0)
            cur.setdefault("last_tick", now)
            self.conn.execute(
                "INSERT OR REPLACE INTO islander_states"
                "(model_id,location,activity,mood,stamina,satiety,cleanliness,coins,last_tick,updated_at)"
                " VALUES(?,?,?,?,?,?,?,?,?,?)",
                (model_id, str(cur["location"]), str(cur["activity"]),
                 int(cur["mood"]), int(cur["stamina"]), int(cur["satiety"]),
                 int(cur["cleanliness"]), int(cur["coins"]),
                 int(cur["last_tick"]), now),
            )
            self.conn.commit()
        return self.get_state(model_id)  # type: ignore[return-value]

    def get_state(self, model_id: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            row = self.conn.execute(
                "SELECT * FROM islander_states WHERE model_id=?", (model_id,)
            ).fetchone()
        return dict(row) if row else None

    def list_states(self) -> List[Dict[str, Any]]:
        with self._lock:
            rows = self.conn.execute("SELECT * FROM islander_states").fetchall()
        return [dict(r) for r in rows]

    # ---------- activities (行迹) ----------
    def add_activity(self, model_id: str, ts: int, location: str, text: str,
                     delta: Optional[dict] = None, source: str = "schedule") -> Dict[str, Any]:
        with self._lock:
            cur = self.conn.execute(
                "INSERT INTO activities(model_id,ts,location,text,delta,source)"
                " VALUES(?,?,?,?,?,?)",
                (model_id, int(ts), location, text,
                 json.dumps(delta or {}, ensure_ascii=False), source),
            )
            self.conn.commit()
            aid = cur.lastrowid
        return self.get_activity(aid)  # type: ignore[return-value]

    def get_activity(self, activity_id: int) -> Optional[Dict[str, Any]]:
        with self._lock:
            row = self.conn.execute(
                "SELECT * FROM activities WHERE id=?", (activity_id,)
            ).fetchone()
        return _activity_row(row) if row else None

    def list_activities(self, model_id: Optional[str] = None, limit: int = 50,
                        since: int = 0) -> List[Dict[str, Any]]:
        sql = "SELECT * FROM activities"
        params: List[Any] = []
        conds = []
        if model_id:
            conds.append("model_id=?")
            params.append(model_id)
        if since:
            conds.append("ts>?")
            params.append(int(since))
        if conds:
            sql += " WHERE " + " AND ".join(conds)
        sql += " ORDER BY ts DESC, id DESC LIMIT ?"
        params.append(int(limit))
        with self._lock:
            rows = self.conn.execute(sql, params).fetchall()
        return [_activity_row(r) for r in rows]

    # ---------- postcards ----------
    def add_postcard(self, pc_id: str, model_id: str, ts: int, location: str,
                     message: str, image_path: str, serial: int,
                     stamp: str = "暖屿·星港", direction: str = "outbound") -> Dict[str, Any]:
        with self._lock:
            self.conn.execute(
                "INSERT INTO postcards(id,model_id,ts,location,message,image_path,serial,stamp,direction,read)"
                " VALUES(?,?,?,?,?,?,?,?,?,0)",
                (pc_id, model_id, int(ts), location, message, image_path,
                 int(serial), stamp, direction),
            )
            self.conn.commit()
        return self.get_postcard(pc_id)  # type: ignore[return-value]

    def get_postcard(self, pc_id: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            row = self.conn.execute(
                "SELECT * FROM postcards WHERE id=?", (pc_id,)
            ).fetchone()
        return dict(row) if row else None

    def list_postcards(self, model_id: Optional[str] = None, limit: int = 50,
                       since: int = 0) -> List[Dict[str, Any]]:
        sql = "SELECT * FROM postcards"
        params: List[Any] = []
        conds = []
        if model_id:
            conds.append("model_id=?")
            params.append(model_id)
        if since:
            conds.append("ts>?")
            params.append(int(since))
        if conds:
            sql += " WHERE " + " AND ".join(conds)
        sql += " ORDER BY ts DESC, serial DESC LIMIT ?"
        params.append(int(limit))
        with self._lock:
            rows = self.conn.execute(sql, params).fetchall()
        return [dict(r) for r in rows]

    def next_postcard_serial(self, model_id: str) -> int:
        with self._lock:
            row = self.conn.execute(
                "SELECT COALESCE(MAX(serial),0) AS m FROM postcards WHERE model_id=?",
                (model_id,),
            ).fetchone()
        return int(row["m"]) + 1 if row else 1

    def mark_postcard_read(self, pc_id: str) -> bool:
        with self._lock:
            cur = self.conn.execute("UPDATE postcards SET read=1 WHERE id=?", (pc_id,))
            self.conn.commit()
            return cur.rowcount > 0
