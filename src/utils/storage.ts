import type { ApiModelInfo, ApiProfile, GalleryItem, TokenStorageScope } from '../types'

const PROFILES_KEY = 'hd_studio_api_profiles_v1'
const ACTIVE_PROFILE_KEY = 'hd_studio_active_profile_v1'
const TOKEN_SCOPE_KEY = 'hd_studio_token_scope_v1'
const SESSION_KEYS_KEY = 'hd_studio_session_keys_v1'
const MODEL_CACHE_KEY = 'hd_studio_model_cache_v1'
const MODEL_CACHE_TTL_MS = 15 * 60 * 1000

export const DEFAULT_PROFILES: ApiProfile[] = [
  {
    id: 'agnes-ai',
    name: 'Agnes AI (API Hub)',
    kind: 'agnes',
    baseUrl: 'https://apihub.agnes-ai.com/v1',
    apiKey: '',
    textModel: 'agnes-3.0-flash',
    imageModel: 'agnes-image-2.1-flash',
    videoModel: 'agnes-video-2.5',
    imageEndpointMode: 'images-api',
    textEndpointMode: 'chat-completions',
  },
  {
    id: '9router-local',
    name: '9Router (Gateway Lokal)',
    kind: '9router',
    baseUrl: 'http://localhost:20128/v1',
    apiKey: '',
    textModel: 'agnes-3.5',
    imageModel: 'dall-e-3',
    videoModel: '',
    imageEndpointMode: 'auto',
    textEndpointMode: 'chat-completions',
  },
  {
    id: 'openai-custom',
    name: 'OpenAI-Compatible (Custom)',
    kind: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: '',
    textModel: 'gpt-4o-mini',
    imageModel: 'gpt-image-1',
    videoModel: '',
    imageEndpointMode: 'auto',
    textEndpointMode: 'chat-completions',
  },
  {
    id: 'gemini-native',
    name: 'Google Gemini API (BYOK)',
    kind: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    apiKey: '',
    textModel: 'gemini-2.5-flash',
    imageModel: 'gemini-2.0-flash-preview-image-generation',
    videoModel: '',
    imageEndpointMode: 'gemini-native',
    textEndpointMode: 'chat-completions',
  },
]

function normalizeLoadedProfile(p: ApiProfile): ApiProfile {
  const isLegacyUntouchedAgnes =
    p.id === 'agnes-custom' &&
    !p.apiKey.trim() &&
    p.baseUrl.replace(/\/+$/, '') === 'https://api.openai.com/v1'

  if (isLegacyUntouchedAgnes) {
    return {
      ...DEFAULT_PROFILES[0],
    }
  }

  const isAgnesUrl = /agnes-ai\.com/i.test(p.baseUrl)
  const kind = p.kind === 'openai-compatible' && isAgnesUrl ? 'agnes' : p.kind

  return {
    ...p,
    kind,
    videoModel: p.videoModel ?? (kind === 'agnes' ? 'agnes-video-2.5' : ''),
    textEndpointMode: p.textEndpointMode ?? 'chat-completions',
    imageEndpointMode:
      kind === 'agnes' && p.imageEndpointMode === 'auto' ? 'images-api' : p.imageEndpointMode,
  }
}

function loadSessionKeys(): Record<string, string> {
  try {
    const raw = sessionStorage.getItem(SESSION_KEYS_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object') return {}
    return parsed as Record<string, string>
  } catch {
    return {}
  }
}

export function loadApiProfiles(): {
  profiles: ApiProfile[]
  activeId: string
  tokenScope: TokenStorageScope
} {
  try {
    const rawScope = localStorage.getItem(TOKEN_SCOPE_KEY)
    const tokenScope: TokenStorageScope = rawScope === 'session' ? 'session' : 'local'
    const raw = localStorage.getItem(PROFILES_KEY)
    const activeRaw = localStorage.getItem(ACTIVE_PROFILE_KEY)
    if (!raw) {
      return {
        profiles: DEFAULT_PROFILES,
        activeId: DEFAULT_PROFILES[0].id,
        tokenScope,
      }
    }
    const parsed = JSON.parse(raw) as ApiProfile[]
    if (!Array.isArray(parsed) || parsed.length === 0) {
      return {
        profiles: DEFAULT_PROFILES,
        activeId: DEFAULT_PROFILES[0].id,
        tokenScope,
      }
    }
    const sessionKeys = tokenScope === 'session' ? loadSessionKeys() : null
    const hydratedProfiles = (
      sessionKeys === null
        ? parsed
        : parsed.map((p) => ({
            ...p,
            apiKey: typeof sessionKeys[p.id] === 'string' ? sessionKeys[p.id] : '',
          }))
    ).map(normalizeLoadedProfile)

    const hasAgnes = hydratedProfiles.some(
      (p) => p.id === 'agnes-ai' || p.kind === 'agnes' || /agnes-ai\.com/i.test(p.baseUrl)
    )
    const finalProfiles = hasAgnes
      ? hydratedProfiles
      : [DEFAULT_PROFILES[0], ...hydratedProfiles]

    // Guarantee no leftover apiKey remains in localStorage when session-only mode is active.
    if (tokenScope === 'session' && parsed.some((p) => p.apiKey)) {
      const sanitized = finalProfiles.map((p) => ({ ...p, apiKey: '' }))
      localStorage.setItem(PROFILES_KEY, JSON.stringify(sanitized))
    }
    const activeId =
      activeRaw && finalProfiles.some((p) => p.id === activeRaw)
        ? activeRaw
        : finalProfiles[0].id
    return { profiles: finalProfiles, activeId, tokenScope }
  } catch {
    return { profiles: DEFAULT_PROFILES, activeId: DEFAULT_PROFILES[0].id, tokenScope: 'local' }
  }
}

export function saveApiProfiles(
  profiles: ApiProfile[],
  activeId: string,
  tokenScope: TokenStorageScope = 'local',
): void {
  localStorage.setItem(TOKEN_SCOPE_KEY, tokenScope)
  localStorage.setItem(ACTIVE_PROFILE_KEY, activeId)
  if (tokenScope === 'session') {
    const keysMap: Record<string, string> = {}
    for (const p of profiles) {
      if (p.apiKey) keysMap[p.id] = p.apiKey
    }
    sessionStorage.setItem(SESSION_KEYS_KEY, JSON.stringify(keysMap))
    const sanitized = profiles.map((p) => ({ ...p, apiKey: '' }))
    localStorage.setItem(PROFILES_KEY, JSON.stringify(sanitized))
    return
  }
  sessionStorage.removeItem(SESSION_KEYS_KEY)
  localStorage.setItem(PROFILES_KEY, JSON.stringify(profiles))
}

export function clearStoredApiTokens(): void {
  try {
    sessionStorage.removeItem(SESSION_KEYS_KEY)
    const raw = localStorage.getItem(PROFILES_KEY)
    if (!raw) return
    const parsed = JSON.parse(raw) as ApiProfile[]
    if (Array.isArray(parsed)) {
      const sanitized = parsed.map((p) => ({ ...p, apiKey: '' }))
      localStorage.setItem(PROFILES_KEY, JSON.stringify(sanitized))
    }
  } catch {
    // Ignore storage parse failures while clearing tokens.
  }
}

interface StoredModelCacheEntry {
  models: ApiModelInfo[]
  fetchedAt: number
}

function readModelCacheMap(): Record<string, StoredModelCacheEntry> {
  try {
    const raw = localStorage.getItem(MODEL_CACHE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object') return {}
    return parsed as Record<string, StoredModelCacheEntry>
  } catch {
    return {}
  }
}

export function loadCachedModels(
  cacheKey: string
): { models: ApiModelInfo[]; fetchedAt: number } | null {
  const map = readModelCacheMap()
  const entry = map[cacheKey]
  if (!entry || !Array.isArray(entry.models) || typeof entry.fetchedAt !== 'number') {
    return null
  }
  if (Date.now() - entry.fetchedAt > MODEL_CACHE_TTL_MS) {
    return null
  }
  return entry
}

export function saveCachedModels(cacheKey: string, models: ApiModelInfo[]): void {
  try {
    const map = readModelCacheMap()
    const now = Date.now()
    // Evict expired entries while writing
    for (const key of Object.keys(map)) {
      if (now - (map[key]?.fetchedAt || 0) > MODEL_CACHE_TTL_MS) {
        delete map[key]
      }
    }
    map[cacheKey] = { models, fetchedAt: now }
    localStorage.setItem(MODEL_CACHE_KEY, JSON.stringify(map))
  } catch {
    // Ignore localStorage quota errors
  }
}

export function clearCachedModels(cacheKey?: string): void {
  try {
    if (!cacheKey) {
      localStorage.removeItem(MODEL_CACHE_KEY)
      return
    }
    const map = readModelCacheMap()
    delete map[cacheKey]
    localStorage.setItem(MODEL_CACHE_KEY, JSON.stringify(map))
  } catch {
    // Ignore storage errors
  }
}

// IndexedDB local gallery (100% on-device storage)
const DB_NAME = 'hd-local-studio-db'
const DB_VERSION = 1
const STORE_NAME = 'gallery'

function openGalleryDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' })
        store.createIndex('createdAt', 'createdAt', { unique: false })
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

export async function saveGalleryItem(item: GalleryItem): Promise<void> {
  const db = await openGalleryDb()
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite')
    tx.objectStore(STORE_NAME).put(item)
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
  })
  db.close()
}

// Simpan ke galeri tanpa menelan error: balikin pesan error (mis. kuota IndexedDB habis)
export async function saveGalleryItemChecked(item: GalleryItem): Promise<string | null> {
  try {
    await saveGalleryItem(item)
    return null
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  }
}

export async function listGalleryItems(): Promise<GalleryItem[]> {
  const db = await openGalleryDb()
  const items = await new Promise<GalleryItem[]>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly')
    const req = tx.objectStore(STORE_NAME).getAll()
    req.onsuccess = () => resolve((req.result as GalleryItem[]) || [])
    req.onerror = () => reject(req.error)
  })
  db.close()
  return items.sort((a, b) => b.createdAt - a.createdAt)
}

export async function deleteGalleryItem(id: string): Promise<void> {
  const db = await openGalleryDb()
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite')
    tx.objectStore(STORE_NAME).delete(id)
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
  })
  db.close()
}

export async function clearGalleryItems(): Promise<void> {
  const db = await openGalleryDb()
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite')
    tx.objectStore(STORE_NAME).clear()
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
  })
  db.close()
}
