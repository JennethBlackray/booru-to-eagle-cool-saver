/**
 * @fileoverview Automatic Eagle tag groups by Sankaku tag type
 *
 * After a successful save, every tag that is not yet in any Eagle tag group is put into the group
 * named after its Sankaku tag type (Fashion, Anatomy, Pose, ...). The group is created when missing;
 * existing groups are matched by name case-insensitively. Tags already sitting in any group are never
 * moved, so manual organisation always wins. Tags with an unknown or general type stay ungrouped.
 *
 * Tag type sources, in order:
 *  1. Extension prefixes: artist:* -> Artist, parent:* -> parents, rating:* -> meta
 *  2. Bundled dictionary data/sankaku-tag-types.json (built by tools/sankaku-tags/build_tag_db.py),
 *     imported once into IndexedDB
 *  3. Live Sankaku API lookup (GET /tags/<name>), cached in IndexedDB
 *
 * Loaded into the service worker with importScripts; reads currentSettings and EAGLE_API_URL from it.
 */

/** Sankaku tag type id -> Eagle group name (names as on Sankaku). 0 = General is never grouped. */
const SANKAKU_TYPE_GROUPS = {
  1: 'Artist', 2: 'Studio', 3: 'Franchise', 4: 'Character', 5: 'Genre', 8: 'Medium', 9: 'Meta',
  10: 'Fashion', 11: 'Anatomy', 12: 'Pose', 13: 'Activity', 14: 'Role', 15: 'Flora', 16: 'Fauna',
  17: 'Entity', 18: 'Object', 19: 'Substance', 20: 'Setting', 21: 'Language', 22: 'Automatic'
};
/** Extension tag prefixes -> Eagle group name */
const TAG_PREFIX_GROUPS = [
  ['artist:', 'Artist'],
  ['parent:', 'parents'],
  ['rating:', 'meta']
];
const SANKAKU_DICT_URL = 'data/sankaku-tag-types.json';
const SANKAKU_API_TAG_URL = 'https://sankakuapi.com/tags/';
const SANKAKU_API_HEADERS = {
  'Accept': 'application/vnd.sankaku.api+json;v=2',
  'api-version': '2',
  'enable-new-tag-type': 'true'
};
/** Cached API answers are trusted for this long (found / not found) */
const TAG_LOOKUP_TTL_FOUND_MS = 90 * 24 * 3600 * 1000;
const TAG_LOOKUP_TTL_MISSING_MS = 14 * 24 * 3600 * 1000;
const TAG_LOOKUP_CONCURRENCY = 4;
/** Eagle tag groups are re-read when the cached copy is older than this */
const TAG_GROUPS_CACHE_MS = 60 * 1000;

const TAG_TYPES_DB_NAME = 'sankakuTagTypes';
const TAG_TYPES_DB_VERSION = 1;

// ==================== INDEXEDDB ====================

let tagTypesDbPromise = null;
/** @returns {Promise<IDBDatabase>} */
function openTagTypesDb() {
  if (!tagTypesDbPromise) {
    tagTypesDbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(TAG_TYPES_DB_NAME, TAG_TYPES_DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('dict')) db.createObjectStore('dict');       // name -> type
        if (!db.objectStoreNames.contains('lookups')) db.createObjectStore('lookups'); // name -> {type, at}
        if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => { tagTypesDbPromise = null; reject(req.error); };
    });
  }
  return tagTypesDbPromise;
}

/** @returns {Promise<void>} */
function idbDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
  });
}

/**
 * Read several keys from one store
 * @param {string} storeName
 * @param {string[]} keys
 * @returns {Promise<Map<string, *>>} only keys that exist
 */
async function idbGetMany(storeName, keys) {
  const db = await openTagTypesDb();
  const tx = db.transaction(storeName, 'readonly');
  const store = tx.objectStore(storeName);
  const result = new Map();
  keys.forEach(key => {
    const req = store.get(key);
    req.onsuccess = () => { if (req.result !== undefined) result.set(key, req.result); };
  });
  await idbDone(tx);
  return result;
}

// ==================== BUNDLED DICTIONARY ====================

let dictReadyPromise = null;
/**
 * Import the bundled dictionary into IndexedDB when its version changed (first run / extension update)
 * @returns {Promise<boolean>} false when no dictionary is available
 */
function ensureTagDictionary() {
  if (!dictReadyPromise) {
    dictReadyPromise = importTagDictionary().catch(e => {
      console.warn('[TagGroups] Dictionary import failed:', e);
      dictReadyPromise = null;
      return false;
    });
  }
  return dictReadyPromise;
}

async function importTagDictionary() {
  const response = await fetch(chrome.runtime.getURL(SANKAKU_DICT_URL));
  if (!response.ok) {
    console.warn('[TagGroups] Bundled dictionary not found, using the Sankaku API only');
    return false;
  }
  const db = await openTagTypesDb();
  const versionTx = db.transaction('meta', 'readonly');
  const versionReq = versionTx.objectStore('meta').get('dictVersion');
  await idbDone(versionTx);

  const dict = await response.json();
  const version = `${dict.version}|${dict.minPosts}`;
  if (versionReq.result === version) return true;

  const started = Date.now();
  console.log(`[TagGroups] Importing Sankaku tag dictionary ${version}...`);
  const clearTx = db.transaction('dict', 'readwrite');
  clearTx.objectStore('dict').clear();
  await idbDone(clearTx);

  const BATCH = 20000;
  let total = 0;
  for (const [type, names] of Object.entries(dict.types || {})) {
    const typeId = Number(type);
    for (let i = 0; i < names.length; i += BATCH) {
      const tx = db.transaction('dict', 'readwrite');
      const store = tx.objectStore('dict');
      for (const name of names.slice(i, i + BATCH)) store.put(typeId, name);
      await idbDone(tx);
    }
    total += names.length;
  }
  const doneTx = db.transaction('meta', 'readwrite');
  doneTx.objectStore('meta').put(version, 'dictVersion');
  await idbDone(doneTx);
  console.log(`[TagGroups] Imported ${total} tags in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  return true;
}

// ==================== TAG TYPE RESOLUTION ====================

/**
 * Sankaku-style key of an Eagle tag ("blue hair" -> "blue_hair")
 * @param {string} tag
 * @returns {string}
 */
function toSankakuKey(tag) {
  return String(tag).trim().toLowerCase().replace(/\s+/g, '_');
}

/**
 * Ask the Sankaku API for the exact tag
 * @param {string} key
 * @returns {Promise<number|null|undefined>} type, null when the tag does not exist, undefined on error
 */
async function fetchSankakuTagType(key) {
  try {
    const response = await fetch(SANKAKU_API_TAG_URL + encodeURIComponent(key), {
      headers: SANKAKU_API_HEADERS,
      credentials: 'omit',
      signal: AbortSignal.timeout(15000)
    });
    if (response.status === 404) return null;
    if (!response.ok) return undefined;
    const data = await response.json();
    if (!data || typeof data.tagName !== 'string') return undefined;
    return data.tagName.toLowerCase() === key && typeof data.type === 'number' ? data.type : null;
  } catch (e) {
    return undefined;
  }
}

/**
 * Resolve Sankaku types for tag keys: bundled dictionary, then cached / live API lookups
 * @param {string[]} keys
 * @returns {Promise<Map<string, number>>} key -> type (keys with unknown type are absent)
 */
async function resolveSankakuTypes(keys) {
  const result = new Map();
  if (keys.length === 0) return result;
  await ensureTagDictionary();

  const fromDict = await idbGetMany('dict', keys);
  fromDict.forEach((type, key) => result.set(key, type));

  const missing = keys.filter(k => !fromDict.has(k));
  if (missing.length === 0) return result;

  const now = Date.now();
  const cached = await idbGetMany('lookups', missing);
  const toFetch = [];
  for (const key of missing) {
    const entry = cached.get(key);
    const ttl = entry && entry.type != null ? TAG_LOOKUP_TTL_FOUND_MS : TAG_LOOKUP_TTL_MISSING_MS;
    if (entry && now - entry.at < ttl) {
      if (entry.type != null) result.set(key, entry.type);
    } else {
      toFetch.push(key);
    }
  }

  const fetched = new Map();
  for (let i = 0; i < toFetch.length; i += TAG_LOOKUP_CONCURRENCY) {
    const slice = toFetch.slice(i, i + TAG_LOOKUP_CONCURRENCY);
    const types = await Promise.all(slice.map(fetchSankakuTagType));
    slice.forEach((key, idx) => { if (types[idx] !== undefined) fetched.set(key, types[idx]); });
  }
  if (fetched.size > 0) {
    const db = await openTagTypesDb();
    const tx = db.transaction('lookups', 'readwrite');
    const store = tx.objectStore('lookups');
    fetched.forEach((type, key) => {
      store.put({ type, at: now }, key);
      if (type != null) result.set(key, type);
    });
    await idbDone(tx);
    console.log(`[TagGroups] Sankaku API: ${fetched.size} tag(s) looked up`);
  }
  return result;
}

/**
 * Eagle group name for each tag (tags whose type is unknown or general are absent)
 * @param {string[]} tags
 * @returns {Promise<Map<string, string>>} tag -> group name
 */
async function resolveTagGroupNames(tags) {
  const groupByTag = new Map();
  const keyByTag = new Map();
  for (const tag of tags) {
    const lower = String(tag).toLowerCase();
    const prefixGroup = TAG_PREFIX_GROUPS.find(([prefix]) => lower.startsWith(prefix));
    if (prefixGroup) {
      groupByTag.set(tag, prefixGroup[1]);
    } else {
      keyByTag.set(tag, toSankakuKey(tag));
    }
  }
  const types = await resolveSankakuTypes([...new Set(keyByTag.values())]);
  keyByTag.forEach((key, tag) => {
    const groupName = SANKAKU_TYPE_GROUPS[types.get(key)];
    if (groupName) groupByTag.set(tag, groupName);
  });
  return groupByTag;
}

// ==================== EAGLE TAG GROUPS ====================

/**
 * Call the Eagle v2 API
 * @returns {Promise<*>} data field of a successful response
 */
async function eagleV2Request(method, path, body) {
  const response = await fetch(`${EAGLE_API_URL}/api/v2${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000)
  });
  const json = await response.json().catch(() => null);
  if (!response.ok || json?.status !== 'success') {
    throw new Error(json?.message || `Eagle API HTTP ${response.status}`);
  }
  return json.data;
}

/** @type {{at: number, groups: Array<{id: string, name: string, tags: string[]}>, grouped: Set<string>}|null} */
let eagleTagGroupsCache = null;

async function getEagleTagGroups() {
  if (eagleTagGroupsCache && Date.now() - eagleTagGroupsCache.at < TAG_GROUPS_CACHE_MS) {
    return eagleTagGroupsCache;
  }
  const groups = [];
  const limit = 1000;
  for (let offset = 0; ; offset += limit) {
    const res = await eagleV2Request('GET', `/tagGroup/get?offset=${offset}&limit=${limit}`);
    const page = Array.isArray(res) ? res : (res?.data || []);
    groups.push(...page);
    const total = typeof res?.total === 'number' ? res.total : groups.length;
    if (page.length < limit || groups.length >= total) break;
  }
  const grouped = new Set();
  groups.forEach(g => (g.tags || []).forEach(t => grouped.add(String(t).toLowerCase())));
  eagleTagGroupsCache = { at: Date.now(), groups, grouped };
  return eagleTagGroupsCache;
}

/**
 * Put not-yet-grouped tags into their Sankaku type groups
 * @param {string[]} tags - Tags of the saved item, as sent to Eagle
 */
async function syncTagGroups(tags) {
  const cache = await getEagleTagGroups();
  const fresh = [...new Set((tags || []).filter(Boolean).map(String))]
    .filter(t => !cache.grouped.has(t.toLowerCase()));
  if (fresh.length === 0) return;

  const groupByTag = await resolveTagGroupNames(fresh);
  /** @type {Map<string, {name: string, tags: string[]}>} lowercase group name -> tags */
  const byGroup = new Map();
  groupByTag.forEach((groupName, tag) => {
    const key = groupName.toLowerCase();
    if (!byGroup.has(key)) byGroup.set(key, { name: groupName, tags: [] });
    byGroup.get(key).tags.push(tag);
  });

  for (const [key, { name, tags: groupTags }] of byGroup) {
    const existing = cache.groups.find(g => String(g.name || '').toLowerCase() === key);
    if (existing) {
      await eagleV2Request('POST', '/tagGroup/addTags', { groupId: existing.id, tags: groupTags });
      existing.tags = [...(existing.tags || []), ...groupTags];
    } else {
      const created = await eagleV2Request('POST', '/tagGroup/create', { name, tags: groupTags });
      cache.groups.push({ id: created?.id, name, tags: groupTags, ...(created || {}) });
    }
    groupTags.forEach(t => cache.grouped.add(t.toLowerCase()));
    console.log(`[TagGroups] ${existing ? 'Added' : 'Created group'} "${existing?.name || name}": ${groupTags.join(', ')}`);
  }
  const ungrouped = fresh.length - groupByTag.size;
  if (ungrouped > 0) console.log(`[TagGroups] ${ungrouped} tag(s) left ungrouped (general or unknown type)`);
}

let tagGroupSyncChain = Promise.resolve();
/**
 * Queue a tag group sync for a saved item. Runs one at a time (so a group is never created twice)
 * and never affects the save result.
 * @param {string[]} tags
 */
function scheduleTagGroupSync(tags) {
  if (currentSettings?.autoTagGroups === false || !Array.isArray(tags) || tags.length === 0) return;
  tagGroupSyncChain = tagGroupSyncChain
    .then(() => syncTagGroups(tags))
    .catch(e => {
      eagleTagGroupsCache = null; // re-read groups next time
      console.warn('[TagGroups] Sync failed:', e?.message || e);
    });
}
