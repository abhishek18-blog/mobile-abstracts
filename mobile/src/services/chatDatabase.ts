import * as SQLite from 'expo-sqlite';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Community, CommunityMemberInfo, CommunityPost, Paper } from '../types';

const DB_NAME = 'abstracts_chats.db';
const LEGACY_COMMUNITIES_KEY = 'offline_communities';
const LEGACY_DETAIL_PREFIX = 'offline_community_detail_';
const LEGACY_HIDDEN_PREFIX = 'hidden_community_posts_';

let dbPromise: Promise<SQLite.SQLiteDatabase> | null = null;
let writeQueue: Promise<unknown> = Promise.resolve();

function enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
  const run = writeQueue.then(task, task);
  writeQueue = run.catch(() => {});
  return run;
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function extractUserIdString(userId: unknown, author?: any): string | undefined {
  if (typeof userId === 'string' && userId.length > 0) return userId;
  if (userId && typeof userId === 'object') {
    const id = (userId as any).id || (userId as any)._id;
    if (id) return String(id);
  }
  if (author?.id) return String(author.id);
  return undefined;
}

async function initDatabase(): Promise<SQLite.SQLiteDatabase> {
  const db = await SQLite.openDatabaseAsync(DB_NAME);
  await db.execAsync(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS communities (
      id TEXT PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      description TEXT DEFAULT '',
      subject TEXT DEFAULT '',
      icon TEXT DEFAULT '🔬',
      created_by TEXT,
      is_member INTEGER DEFAULT 0,
      is_admin INTEGER DEFAULT 0,
      member_count INTEGER DEFAULT 1,
      post_count INTEGER DEFAULT 0,
      members_json TEXT,
      extra_json TEXT,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY NOT NULL,
      community_id TEXT NOT NULL,
      user_id TEXT,
      content TEXT NOT NULL DEFAULT '',
      author_json TEXT,
      papers_json TEXT,
      likes INTEGER DEFAULT 0,
      created_at TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL,
      is_e2ee INTEGER DEFAULT 0,
      status TEXT DEFAULT 'sent'
    );
    CREATE INDEX IF NOT EXISTS idx_messages_community_time
      ON messages (community_id, created_at_ms ASC);
    CREATE TABLE IF NOT EXISTS hidden_messages (
      user_id TEXT NOT NULL,
      post_id TEXT NOT NULL,
      hidden_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, post_id)
    );
  `);
  return db;
}

export async function getChatDb(): Promise<SQLite.SQLiteDatabase> {
  if (!dbPromise) {
    dbPromise = initDatabase().catch((err) => {
      dbPromise = null;
      throw err;
    });
  }
  return dbPromise;
}

interface CommunityRow {
  id: string;
  name: string;
  description: string;
  subject: string;
  icon: string;
  created_by: string | null;
  is_member: number;
  is_admin: number;
  member_count: number;
  post_count: number;
  members_json: string | null;
  extra_json: string | null;
  updated_at: number;
}

interface MessageRow {
  id: string;
  community_id: string;
  user_id: string | null;
  content: string;
  author_json: string | null;
  papers_json: string | null;
  likes: number;
  created_at: string;
  created_at_ms: number;
  is_e2ee: number;
  status: string | null;
}

function rowToCommunity(row: CommunityRow, posts?: CommunityPost[]): Community {
  const extra = safeJsonParse<Record<string, any>>(row.extra_json, {});
  const members = safeJsonParse<CommunityMemberInfo[] | undefined>(row.members_json, undefined);
  return {
    ...extra,
    id: row.id,
    name: row.name,
    description: row.description || '',
    subject: row.subject || '',
    icon: row.icon || '🔬',
    created_by: row.created_by ?? undefined,
    isMember: Boolean(row.is_member),
    isAdmin: Boolean(row.is_admin),
    memberCount: row.member_count || 1,
    postCount: row.post_count || 0,
    ...(members ? { members } : {}),
    ...(posts !== undefined ? { posts } : {}),
  };
}

function rowToPost(row: MessageRow): CommunityPost {
  const author = safeJsonParse<CommunityPost['author'] | undefined>(row.author_json, undefined);
  const papers = safeJsonParse<Paper[] | undefined>(row.papers_json, undefined);
  const status = (row.status as CommunityPost['status']) || 'sent';
  return {
    id: row.id,
    community_id: row.community_id,
    user_id: row.user_id ?? undefined,
    content: row.content || '',
    author,
    papers,
    likes: row.likes || 0,
    created_at: row.created_at,
    isE2EE: Boolean(row.is_e2ee),
    status,
  };
}

function extractExtraFields(c: Community): string {
  const {
    id: _id,
    name: _name,
    description: _desc,
    subject: _subj,
    icon: _icon,
    created_by: _cb,
    isMember: _im,
    isAdmin: _ia,
    memberCount: _mc,
    postCount: _pc,
    members: _m,
    posts: _p,
    ...rest
  } = c as any;
  return JSON.stringify(rest);
}

export async function getCommunitiesFromDb(): Promise<Community[]> {
  try {
    const db = await getChatDb();
    const rows = await db.getAllAsync<CommunityRow>(
      'SELECT * FROM communities ORDER BY member_count DESC, updated_at DESC'
    );
    if (rows.length > 0) {
      return rows.map((r) => rowToCommunity(r));
    }

    // Migrate legacy AsyncStorage communities list once if SQLite is empty
    const legacyRaw = await AsyncStorage.getItem(LEGACY_COMMUNITIES_KEY);
    if (legacyRaw) {
      const parsed = safeJsonParse<Community[]>(legacyRaw, []).filter(
        (c) => c && c.id && !String(c.id).startsWith('comm-')
      );
      if (parsed.length > 0) {
        await saveCommunitiesListToDb(parsed);
        return parsed;
      }
    }
    return [];
  } catch (err) {
    console.warn('[SQLite] Failed to read communities:', err);
    return [];
  }
}

export async function saveCommunitiesListToDb(communities: Community[]): Promise<void> {
  const valid = (communities || []).filter((c) => c && (c.id || (c as any)._id));
  if (valid.length === 0) return;

  await enqueueWrite(async () => {
    try {
      const db = await getChatDb();
      const now = Date.now();
      await db.withTransactionAsync(async () => {
        for (const c of valid) {
          const id = String(c.id || (c as any)._id);
          if (id.startsWith('comm-')) continue;
          const membersJson = c.members && c.members.length > 0 ? JSON.stringify(c.members) : null;
          await db.runAsync(
            `INSERT INTO communities (
              id, name, description, subject, icon, created_by,
              is_member, is_admin, member_count, post_count, members_json, extra_json, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              name = excluded.name,
              description = excluded.description,
              subject = excluded.subject,
              icon = excluded.icon,
              created_by = COALESCE(excluded.created_by, communities.created_by),
              is_member = excluded.is_member,
              is_admin = excluded.is_admin,
              member_count = excluded.member_count,
              post_count = COALESCE(excluded.post_count, communities.post_count),
              members_json = COALESCE(excluded.members_json, communities.members_json),
              extra_json = COALESCE(excluded.extra_json, communities.extra_json),
              updated_at = excluded.updated_at`,
            [
              id,
              c.name || 'Community',
              c.description || '',
              c.subject || '',
              c.icon || '🔬',
              c.created_by ? String(c.created_by) : null,
              c.isMember ? 1 : 0,
              c.isAdmin ? 1 : 0,
              c.memberCount || 1,
              c.postCount ?? 0,
              membersJson,
              extractExtraFields(c),
              now,
            ]
          );
        }
      });
    } catch (err) {
      console.warn('[SQLite] Failed to save communities list:', err);
    }
  });
}

export async function getCommunityDetailFromDb(communityId: string): Promise<Community | null> {
  try {
    const db = await getChatDb();
    const commRow = await db.getFirstAsync<CommunityRow>(
      'SELECT * FROM communities WHERE id = ?',
      [communityId]
    );
    const msgRows = await db.getAllAsync<MessageRow>(
      'SELECT * FROM messages WHERE community_id = ? ORDER BY created_at_ms ASC, rowid ASC',
      [communityId]
    );

    if (commRow && msgRows.length > 0) {
      return rowToCommunity(commRow, msgRows.map(rowToPost));
    }

    // One-time migration from legacy AsyncStorage detail cache if SQLite has no messages yet
    const legacyRaw = await AsyncStorage.getItem(`${LEGACY_DETAIL_PREFIX}${communityId}`);
    if (legacyRaw) {
      const parsed = safeJsonParse<Community | null>(legacyRaw, null);
      if (parsed && parsed.id === communityId && (parsed.posts?.length || 0) > 0) {
        await saveCommunityDetailToDb(parsed);
        return parsed;
      }
    }

    return commRow ? rowToCommunity(commRow, msgRows.map(rowToPost)) : null;
  } catch (err) {
    console.warn('[SQLite] Failed to read community detail:', err);
    return null;
  }
}

export async function saveCommunityDetailToDb(community: Community): Promise<void> {
  if (!community?.id) return;
  const commId = String(community.id || (community as any)._id);
  const cacheablePosts = (community.posts || []).filter((p) => p && p.id && p.status !== 'sending');

  await enqueueWrite(async () => {
    try {
      const db = await getChatDb();
      const now = Date.now();
      await db.withTransactionAsync(async () => {
        const membersJson =
          community.members && community.members.length > 0
            ? JSON.stringify(community.members)
            : null;

        await db.runAsync(
          `INSERT INTO communities (
            id, name, description, subject, icon, created_by,
            is_member, is_admin, member_count, post_count, members_json, extra_json, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            description = excluded.description,
            subject = excluded.subject,
            icon = excluded.icon,
            created_by = COALESCE(excluded.created_by, communities.created_by),
            is_member = excluded.is_member,
            is_admin = excluded.is_admin,
            member_count = excluded.member_count,
            post_count = excluded.post_count,
            members_json = COALESCE(excluded.members_json, communities.members_json),
            extra_json = COALESCE(excluded.extra_json, communities.extra_json),
            updated_at = excluded.updated_at`,
          [
            commId,
            community.name || 'Community',
            community.description || '',
            community.subject || '',
            community.icon || '🔬',
            community.created_by ? String(community.created_by) : null,
            community.isMember ? 1 : 0,
            community.isAdmin ? 1 : 0,
            community.memberCount || 1,
            community.postCount ?? cacheablePosts.length,
            membersJson,
            extractExtraFields(community),
            now,
          ]
        );

        // Replace non-failed messages for this community so server deletes stay synced, while preserving failed drafts
        await db.runAsync(
          `DELETE FROM messages WHERE community_id = ? AND status != 'failed'`,
          [commId]
        );

        for (const p of cacheablePosts) {
          const postId = String(p.id || (p as any)._id);
          const createdAt = p.created_at || new Date().toISOString();
          const createdAtMs = Number.isFinite(new Date(createdAt).getTime())
            ? new Date(createdAt).getTime()
            : now;
          const userIdStr = extractUserIdString(p.user_id, p.author) ?? null;

          await db.runAsync(
            `INSERT INTO messages (
              id, community_id, user_id, content, author_json, papers_json,
              likes, created_at, created_at_ms, is_e2ee, status
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              community_id = excluded.community_id,
              user_id = COALESCE(excluded.user_id, messages.user_id),
              content = excluded.content,
              author_json = COALESCE(excluded.author_json, messages.author_json),
              papers_json = COALESCE(excluded.papers_json, messages.papers_json),
              likes = excluded.likes,
              created_at = excluded.created_at,
              created_at_ms = excluded.created_at_ms,
              is_e2ee = excluded.is_e2ee,
              status = excluded.status`,
            [
              postId,
              commId,
              userIdStr,
              p.content || '',
              p.author ? JSON.stringify(p.author) : null,
              p.papers && p.papers.length > 0 ? JSON.stringify(p.papers) : null,
              p.likes || 0,
              createdAt,
              createdAtMs,
              p.isE2EE ? 1 : 0,
              p.status || 'sent',
            ]
          );
        }
      });
    } catch (err) {
      console.warn('[SQLite] Failed to save community detail:', err);
    }
  });
}

export async function upsertMessageToDb(communityId: string, post: CommunityPost): Promise<void> {
  if (!communityId || !post?.id || post.status === 'sending') return;

  await enqueueWrite(async () => {
    try {
      const db = await getChatDb();
      const postId = String(post.id || (post as any)._id);
      const createdAt = post.created_at || new Date().toISOString();
      const createdAtMs = Number.isFinite(new Date(createdAt).getTime())
        ? new Date(createdAt).getTime()
        : Date.now();
      const userIdStr = extractUserIdString(post.user_id, post.author) ?? null;

      await db.runAsync(
        `INSERT INTO messages (
          id, community_id, user_id, content, author_json, papers_json,
          likes, created_at, created_at_ms, is_e2ee, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          content = excluded.content,
          author_json = COALESCE(excluded.author_json, messages.author_json),
          papers_json = COALESCE(excluded.papers_json, messages.papers_json),
          likes = excluded.likes,
          created_at = excluded.created_at,
          created_at_ms = excluded.created_at_ms,
          is_e2ee = excluded.is_e2ee,
          status = excluded.status`,
        [
          postId,
          String(communityId),
          userIdStr,
          post.content || '',
          post.author ? JSON.stringify(post.author) : null,
          post.papers && post.papers.length > 0 ? JSON.stringify(post.papers) : null,
          post.likes || 0,
          createdAt,
          createdAtMs,
          post.isE2EE ? 1 : 0,
          post.status || 'sent',
        ]
      );
    } catch (err) {
      console.warn('[SQLite] Failed to upsert message:', err);
    }
  });
}

export async function deleteMessageFromDb(postId: string): Promise<void> {
  if (!postId) return;
  await enqueueWrite(async () => {
    try {
      const db = await getChatDb();
      await db.runAsync('DELETE FROM messages WHERE id = ?', [String(postId)]);
    } catch (err) {
      console.warn('[SQLite] Failed to delete message:', err);
    }
  });
}

export async function deleteCommunityFromDb(communityId: string): Promise<void> {
  if (!communityId) return;
  await enqueueWrite(async () => {
    try {
      const db = await getChatDb();
      await db.withTransactionAsync(async () => {
        await db.runAsync('DELETE FROM messages WHERE community_id = ?', [String(communityId)]);
        await db.runAsync('DELETE FROM communities WHERE id = ?', [String(communityId)]);
      });
    } catch (err) {
      console.warn('[SQLite] Failed to delete community:', err);
    }
  });
}

export async function getHiddenMessageIdsFromDb(userId: string): Promise<string[]> {
  const uid = String(userId || 'guest');
  try {
    const db = await getChatDb();
    const rows = await db.getAllAsync<{ post_id: string }>(
      'SELECT post_id FROM hidden_messages WHERE user_id = ?',
      [uid]
    );
    if (rows.length > 0) {
      return rows.map((r) => r.post_id);
    }

    // Migrate legacy AsyncStorage hidden post IDs once
    const legacyRaw = await AsyncStorage.getItem(`${LEGACY_HIDDEN_PREFIX}${uid}`);
    if (legacyRaw) {
      const parsed = safeJsonParse<string[]>(legacyRaw, []);
      if (parsed.length > 0) {
        await enqueueWrite(async () => {
          const now = Date.now();
          await db.withTransactionAsync(async () => {
            for (const postId of parsed) {
              await db.runAsync(
                'INSERT OR IGNORE INTO hidden_messages (user_id, post_id, hidden_at) VALUES (?, ?, ?)',
                [uid, String(postId), now]
              );
            }
          });
        });
        return parsed.map(String);
      }
    }
    return [];
  } catch (err) {
    console.warn('[SQLite] Failed to read hidden messages:', err);
    return [];
  }
}

export async function hideMessageForUserInDb(userId: string, postId: string): Promise<void> {
  const uid = String(userId || 'guest');
  if (!postId) return;
  await enqueueWrite(async () => {
    try {
      const db = await getChatDb();
      await db.runAsync(
        'INSERT OR IGNORE INTO hidden_messages (user_id, post_id, hidden_at) VALUES (?, ?, ?)',
        [uid, String(postId), Date.now()]
      );
    } catch (err) {
      console.warn('[SQLite] Failed to hide message:', err);
    }
  });
}
