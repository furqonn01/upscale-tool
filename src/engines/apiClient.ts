import type {
  AgnesTextEndpoint,
  ApiModelInfo,
  ApiProfile,
  ByokUpscalePreset,
  ByokUpscaleResolution,
  ModelCategory,
} from '../types'
import { loadCachedModels, saveCachedModels } from '../utils/storage'

export const AGNES_FALLBACK_MODELS: ApiModelInfo[] = [
  { id: 'agnes-image-2.1-flash', category: 'image', ownedBy: 'agnes-ai', isFallback: true },
  { id: 'agnes-image-2.0-flash', category: 'image', ownedBy: 'agnes-ai', isFallback: true },
  { id: 'agnes-image-2.5-flash', category: 'image', ownedBy: 'agnes-ai', isFallback: true },
  { id: 'agnes-video-2.5', category: 'video', ownedBy: 'agnes-ai', isFallback: true },
  { id: 'agnes-video-2.5-flash', category: 'video', ownedBy: 'agnes-ai', isFallback: true },
  { id: 'agnes-3.0-flash', category: 'text', ownedBy: 'agnes-ai', isFallback: true },
  { id: 'agnes-3.0-pro', category: 'text', ownedBy: 'agnes-ai', isFallback: true },
  { id: 'agnes-2.5-flash', category: 'text', ownedBy: 'agnes-ai', isFallback: true },
  { id: 'agnes-2.0-flash', category: 'text', ownedBy: 'agnes-ai', isFallback: true },
  { id: 'agnes-3.5', category: 'text', ownedBy: 'agnes-ai', isFallback: true },
  { id: 'agnes-sys1-1.0', category: 'decision', ownedBy: 'agnes-ai', isFallback: true },
]

export function isAgnesProvider(profile: Pick<ApiProfile, 'kind' | 'baseUrl'>): boolean {
  return profile.kind === 'agnes' || /agnes-ai\.com/i.test(profile.baseUrl)
}

export function normalizeProviderBaseUrl(rawUrl: string, kind: ApiProfile['kind']): string {
  let url = rawUrl.trim()
  if (!url) return ''

  const endpointSuffixRe =
    /\/(?:chat\/completions|responses|messages|images\/generations|videos|systemone|models|agnesapi)$/i

  try {
    const parsed = new URL(url)
    if (endpointSuffixRe.test(parsed.pathname.replace(/\/+$/, ''))) {
      parsed.search = ''
      parsed.hash = ''
      url = parsed.toString()
    }
  } catch {
    // Keep raw string if URL is partial or non-standard
  }

  url = url.replace(/\/+$/, '')
  url = url.replace(endpointSuffixRe, '')
  url = url.replace(/\/+$/, '')

  if (kind === 'gemini') {
    if (!/\/v\d/i.test(url)) {
      return `${url}/v1beta`
    }
    return url
  }

  try {
    const parsed = new URL(url)
    if (parsed.pathname === '' || parsed.pathname === '/') {
      return `${url}/v1`
    }
  } catch {
    // Keep as-is if non-standard URL
  }
  return url
}

function getAgnesOriginBase(baseUrl: string): string {
  return baseUrl.replace(/\/v\d+\/?$/i, '')
}

function buildErrorMessage(err: unknown, baseUrl: string): string {
  const msg = err instanceof Error ? err.message : String(err)
  const isHttpsPage = typeof window !== 'undefined' && window.location.protocol === 'https:'
  const isLocalTarget = /^http:\/\/(localhost|127\.0\.0\.1)/i.test(baseUrl)

  if (/aborterror|aborted/i.test(msg)) {
    return 'Permintaan dibatalkan atau melebihi batas waktu (timeout).'
  }
  if (/failed to fetch|networkerror|load failed/i.test(msg)) {
    if (isHttpsPage && isLocalTarget) {
      return `Browser memblokir koneksi dari halaman HTTPS ke ${baseUrl} (Mixed Content / Private Network). Jalankan web ini di http://localhost atau aktifkan HTTPS/tunnel untuk 9Router.`
    }
    return `Gagal terhubung ke ${baseUrl}. Kemungkinan terblokir CORS browser atau server belum berjalan (jalankan lewat npm run dev agar proxy lokal Vite aktif).`
  }
  return msg
}

function authHeaders(apiKey: string, extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(extra || {}),
  }
  if (apiKey.trim()) {
    headers['Authorization'] = `Bearer ${apiKey.trim()}`
  }
  return headers
}

function extractBalancedJsonObjects(text: string): unknown[] {
  const parsed: unknown[] = []
  let i = 0
  while (i < text.length) {
    const start = text.indexOf('{', i)
    if (start === -1) break
    let depth = 0
    let inString = false
    let escaped = false
    let end = -1
    for (let j = start; j < text.length; j++) {
      const ch = text[j]
      if (escaped) {
        escaped = false
        continue
      }
      if (ch === '\\' && inString) {
        escaped = true
        continue
      }
      if (ch === '"') {
        inString = !inString
        continue
      }
      if (inString) continue
      if (ch === '{') depth++
      else if (ch === '}') {
        depth--
        if (depth === 0) {
          end = j
          break
        }
      }
    }
    if (end === -1) break
    try {
      parsed.push(JSON.parse(text.slice(start, end + 1)))
    } catch {
      // skip malformed chunk
    }
    i = end + 1
  }
  return parsed
}

async function parseFlexibleJson<T>(res: Response): Promise<T> {
  const raw = (await res.text()).trim()
  if (!raw) throw new Error('Server mengembalikan respons kosong')

  try {
    return JSON.parse(raw) as T
  } catch {
    const objects = extractBalancedJsonObjects(raw)
    if (objects.length === 0) {
      throw new Error(`Respons API bukan JSON valid: ${raw.slice(0, 200)}`)
    }

    const hasChoices = objects.some(
      (obj) =>
        typeof obj === 'object' &&
        obj !== null &&
        'choices' in obj &&
        Array.isArray((obj as { choices?: unknown[] }).choices)
    )
    if (hasChoices && objects.length > 1) {
      let mergedText = ''
      const mergedImages: Array<{ image_url?: { url?: string } }> = []
      for (const obj of objects) {
        const c = (obj as {
          choices?: Array<{
            message?: { content?: string; images?: Array<{ image_url?: { url?: string } }> }
            delta?: { content?: string; images?: Array<{ image_url?: { url?: string } }> }
          }>
        }).choices?.[0]
        if (c?.delta?.content) mergedText += c.delta.content
        else if (c?.message?.content) mergedText += c.message.content
        if (c?.delta?.images) mergedImages.push(...c.delta.images)
        if (c?.message?.images) mergedImages.push(...c.message.images)
      }
      if (mergedText || mergedImages.length > 0) {
        return {
          choices: [
            {
              message: {
                content: mergedText,
                ...(mergedImages.length > 0 ? { images: mergedImages } : {}),
              },
            },
          ],
        } as T
      }
    }

    return objects[0] as T
  }
}

const proxyPreferredOrigins = new Set<string>()

function getOriginSafe(url: string): string {
  try {
    return new URL(url).origin
  } catch {
    return ''
  }
}

async function fetchViaLocalProxy(url: string, init?: RequestInit): Promise<Response> {
  const headersRecord: Record<string, string> = {}
  if (init?.headers) {
    const h = new Headers(init.headers)
    h.forEach((v, k) => {
      headersRecord[k] = v
    })
  }
  const proxyRes = await fetch('/_proxy', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: init?.signal,
    body: JSON.stringify({
      url,
      method: init?.method || 'GET',
      headers: headersRecord,
      body: typeof init?.body === 'string' ? init.body : undefined,
    }),
  })
  // Static hosts (e.g. Vercel) return 404 or 405 for POST /_proxy without X-Proxy-Used.
  if (!proxyRes.headers.get('X-Proxy-Used')) {
    throw new Error('Local proxy unavailable')
  }
  return proxyRes
}

interface SmartFetchOptions extends RequestInit {
  timeoutMs?: number
}

async function smartFetch(
  url: string,
  options?: SmartFetchOptions
): Promise<{ response: Response; viaProxy: boolean }> {
  const { timeoutMs, signal: externalSignal, ...init } = options || {}

  let timeoutId: ReturnType<typeof setTimeout> | undefined
  let timeoutController: AbortController | undefined
  let combinedSignal = externalSignal

  if (timeoutMs && timeoutMs > 0) {
    timeoutController = new AbortController()
    timeoutId = setTimeout(() => timeoutController?.abort(), timeoutMs)
    if (externalSignal) {
      if (externalSignal.aborted) {
        timeoutController.abort()
      } else {
        externalSignal.addEventListener('abort', () => timeoutController?.abort(), { once: true })
      }
    }
    combinedSignal = timeoutController.signal
  }

  const reqInit: RequestInit = {
    ...init,
    signal: combinedSignal,
  }

  try {
    const origin = getOriginSafe(url)
    if (origin && proxyPreferredOrigins.has(origin)) {
      try {
        const proxyRes = await fetchViaLocalProxy(url, reqInit)
        return { response: proxyRes, viaProxy: true }
      } catch (proxyErr) {
        proxyPreferredOrigins.delete(origin)
        if (externalSignal?.aborted || timeoutController?.signal.aborted) {
          throw proxyErr
        }
      }
    }

    try {
      const direct = await fetch(url, reqInit)
      return { response: direct, viaProxy: false }
    } catch (directErr) {
      if (externalSignal?.aborted || timeoutController?.signal.aborted) {
        throw directErr
      }
      try {
        const proxyRes = await fetchViaLocalProxy(url, reqInit)
        if (origin) proxyPreferredOrigins.add(origin)
        return { response: proxyRes, viaProxy: true }
      } catch {
        throw directErr
      }
    }
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId)
  }
}

export function categorizeModel(
  modelId: string,
  rawMeta?: Record<string, unknown>
): ModelCategory {
  const metaHint = [
    typeof rawMeta?.type === 'string' ? rawMeta.type : '',
    typeof rawMeta?.modality === 'string' ? rawMeta.modality : '',
    Array.isArray(rawMeta?.supported_generation_methods)
      ? rawMeta.supported_generation_methods.join(' ')
      : '',
  ]
    .filter(Boolean)
    .join(' ')

  const target = `${modelId} ${metaHint}`.toLowerCase()

  if (/(?:sys1|systemone|system-one)/i.test(target)) return 'decision'
  if (/(?:video|sora|veo|kling|runway|luma|pika|wan[-_]?2|hailuo|seedance)/i.test(target)) {
    return 'video'
  }
  if (
    /(?:image|imagen|dall-e|flux|sdxl|stable-diffusion|midjourney|ideogram|recraft|seedream|cogview|kolors|wanx|gpt-image)/i.test(
      target
    )
  ) {
    return 'image'
  }
  if (/(?:embedding|whisper|tts|moderation|rerank|transcribe|audio)/i.test(target)) {
    return 'other'
  }
  return 'text'
}

const CATEGORY_SORT_ORDER: Record<ModelCategory, number> = {
  image: 0,
  video: 1,
  text: 2,
  decision: 3,
  other: 4,
}

function hashApiKeyFingerprint(apiKey: string): string {
  const trimmed = apiKey.trim()
  if (!trimmed) return 'anon'
  let hash = 5381
  for (let i = 0; i < trimmed.length; i++) {
    hash = ((hash << 5) + hash) ^ trimmed.charCodeAt(i)
  }
  return (hash >>> 0).toString(36)
}

function buildModelCacheKey(profile: ApiProfile, baseUrl: string): string {
  return `${profile.kind}|${baseUrl}|${hashApiKeyFingerprint(profile.apiKey)}`
}

const MEMORY_MODEL_CACHE_TTL_MS = 15 * 60 * 1000
const memoryModelCache = new Map<string, { models: ApiModelInfo[]; fetchedAt: number }>()
const inFlightModelRequests = new Map<string, Promise<FetchModelsResult>>()

export interface FetchModelsResult {
  models: ApiModelInfo[]
  fromCache: boolean
  usedFallback: boolean
  viaProxy: boolean
  message: string
}

export function getCachedProviderModels(profile: ApiProfile): ApiModelInfo[] | null {
  const baseUrl = normalizeProviderBaseUrl(profile.baseUrl, profile.kind)
  if (!baseUrl) return null
  const cacheKey = buildModelCacheKey(profile, baseUrl)

  const mem = memoryModelCache.get(cacheKey)
  if (mem && Date.now() - mem.fetchedAt <= MEMORY_MODEL_CACHE_TTL_MS) {
    return mem.models
  }

  const stored = loadCachedModels(cacheKey)
  if (stored) {
    memoryModelCache.set(cacheKey, stored)
    return stored.models
  }
  return null
}

function normalizeModelList(rawItems: unknown[], isGemini = false): ApiModelInfo[] {
  const seen = new Set<string>()
  const list: ApiModelInfo[] = []

  for (const item of rawItems) {
    if (typeof item === 'string') {
      const id = item.trim()
      if (!id || seen.has(id)) continue
      seen.add(id)
      list.push({ id, category: categorizeModel(id) })
      continue
    }
    if (item && typeof item === 'object') {
      const obj = item as Record<string, unknown>
      let id =
        (typeof obj.id === 'string' && obj.id) ||
        (typeof obj.name === 'string' && obj.name) ||
        (typeof obj.model === 'string' && obj.model) ||
        ''
      if (isGemini) id = id.replace(/^models\//, '')
      id = id.trim()
      if (!id || seen.has(id)) continue
      seen.add(id)
      list.push({
        id,
        category: categorizeModel(id, obj),
        ownedBy: typeof obj.owned_by === 'string' ? obj.owned_by : undefined,
      })
    }
  }

  list.sort((a, b) => {
    const catDiff = CATEGORY_SORT_ORDER[a.category] - CATEGORY_SORT_ORDER[b.category]
    if (catDiff !== 0) return catDiff
    return a.id.localeCompare(b.id)
  })

  return list.slice(0, 500)
}

export async function fetchProviderModels(
  profile: ApiProfile,
  options?: { forceRefresh?: boolean; signal?: AbortSignal; allowFallback?: boolean }
): Promise<FetchModelsResult> {
  const baseUrl = normalizeProviderBaseUrl(profile.baseUrl, profile.kind)
  if (!baseUrl) {
    throw new Error('Base URL API belum diisi.')
  }

  const cacheKey = buildModelCacheKey(profile, baseUrl)
  if (!options?.forceRefresh) {
    const cached = getCachedProviderModels(profile)
    if (cached && cached.length > 0) {
      return {
        models: cached,
        fromCache: true,
        usedFallback: false,
        viaProxy: false,
        message: `${cached.length} model dimuat dari cache lokal.`,
      }
    }
  }

  if (!options?.signal) {
    const existing = inFlightModelRequests.get(cacheKey)
    if (existing) return existing
  }

  const run = async (): Promise<FetchModelsResult> => {
    if (profile.kind === 'gemini') {
      if (!profile.apiKey.trim()) {
        throw new Error('API Key Gemini belum diisi.')
      }
      const { response: res, viaProxy } = await smartFetch(
        `${baseUrl}/models?key=${encodeURIComponent(profile.apiKey.trim())}`,
        { timeoutMs: 12_000, signal: options?.signal }
      )
      if (!res.ok) {
        const text = await res.text()
        throw new Error(`Gemini API error (${res.status}): ${text.slice(0, 220)}`)
      }
      const data = await parseFlexibleJson<{ models?: unknown[] } | unknown[]>(res)
      const rawArr = Array.isArray(data) ? data : data.models || []
      const models = normalizeModelList(rawArr, true)
      if (models.length > 0) {
        memoryModelCache.set(cacheKey, { models, fetchedAt: Date.now() })
        saveCachedModels(cacheKey, models)
      }
      return {
        models,
        fromCache: false,
        usedFallback: false,
        viaProxy,
        message: `Terhubung ke Gemini API (${models.length} model terdeteksi${viaProxy ? ' via proxy lokal' : ''}).`,
      }
    }

    const { response: res, viaProxy } = await smartFetch(`${baseUrl}/models`, {
      headers: authHeaders(profile.apiKey),
      timeoutMs: 12_000,
      signal: options?.signal,
    })

    if (!res.ok) {
      const errText = await res.text().catch(() => '')
      if (options?.allowFallback && isAgnesProvider(profile)) {
        return {
          models: AGNES_FALLBACK_MODELS,
          fromCache: false,
          usedFallback: true,
          viaProxy,
          message: `Memakai preset model Agnes AI (HTTP ${res.status} pada /models${errText ? `: ${errText.slice(0, 80)}` : ''}).`,
        }
      }
      throw new Error(`GET /models error (${res.status}): ${errText.slice(0, 220)}`)
    }

    const data = await parseFlexibleJson<
      { data?: unknown[]; models?: unknown[] } | unknown[]
    >(res)
    const rawArr = Array.isArray(data)
      ? data
      : Array.isArray(data.data)
        ? data.data
        : Array.isArray(data.models)
          ? data.models
          : []

    const models = normalizeModelList(rawArr, false)
    if (models.length > 0) {
      memoryModelCache.set(cacheKey, { models, fetchedAt: Date.now() })
      saveCachedModels(cacheKey, models)
      return {
        models,
        fromCache: false,
        usedFallback: false,
        viaProxy,
        message: `Terhubung ke ${baseUrl} (${models.length} model tersedia${viaProxy ? ' via proxy lokal' : ''}).`,
      }
    }

    if (options?.allowFallback && isAgnesProvider(profile)) {
      return {
        models: AGNES_FALLBACK_MODELS,
        fromCache: false,
        usedFallback: true,
        viaProxy,
        message: 'Daftar model /models kosong, memakai preset model resmi Agnes AI.',
      }
    }

    return {
      models: [],
      fromCache: false,
      usedFallback: false,
      viaProxy,
      message: `Terhubung ke ${baseUrl}, namun daftar /models kosong.`,
    }
  }

  const promise = run().finally(() => {
    inFlightModelRequests.delete(cacheKey)
  })

  if (!options?.signal) {
    inFlightModelRequests.set(cacheKey, promise)
  }

  return promise
}

export async function testApiConnection(
  profile: ApiProfile
): Promise<{ ok: boolean; message: string; models?: ApiModelInfo[]; usedFallback?: boolean }> {
  const baseUrl = normalizeProviderBaseUrl(profile.baseUrl, profile.kind)
  if (!baseUrl) return { ok: false, message: 'Base URL wajib diisi.' }

  try {
    const fetched = await fetchProviderModels(profile, {
      forceRefresh: true,
      allowFallback: false,
    })
    return {
      ok: true,
      message: fetched.message,
      models: fetched.models,
      usedFallback: fetched.usedFallback,
    }
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err)

    // For 401/403 authentication errors, fail immediately with clear message
    if (/\(40[13]\)/.test(errMsg)) {
      return {
        ok: false,
        message: `Autentikasi ditolak oleh ${baseUrl}. Periksa kembali API Key Anda. (${errMsg})`,
      }
    }

    // Fallback ping via text endpoint if /models is disabled on a custom proxy (404/405/501)
    if (profile.kind !== 'gemini' && /\((404|405|501)\)/.test(errMsg)) {
      try {
        const textReply = await runTextCompletion(
          profile,
          'Reply with OK only.',
          'ping'
        )
        if (textReply) {
          return {
            ok: true,
            message: `Terhubung ke ${baseUrl} via text endpoint${isAgnesProvider(profile) ? ' (memakai preset model Agnes AI)' : ''}.`,
            models: isAgnesProvider(profile) ? AGNES_FALLBACK_MODELS : undefined,
            usedFallback: isAgnesProvider(profile),
          }
        }
      } catch (pingErr) {
        return { ok: false, message: buildErrorMessage(pingErr, baseUrl) }
      }
    }

    return { ok: false, message: buildErrorMessage(err, baseUrl) }
  }
}

async function callSingleTextEndpoint(
  baseUrl: string,
  profile: ApiProfile,
  endpoint: AgnesTextEndpoint,
  systemPrompt: string,
  userPrompt: string
): Promise<{ ok: boolean; status: number; text?: string; errorText?: string }> {
  const model = profile.textModel.trim() || (isAgnesProvider(profile) ? 'agnes-3.0-flash' : 'agnes-3.5')

  if (endpoint === 'responses') {
    const payload: Record<string, unknown> = {
      model,
      instructions: systemPrompt,
      input: userPrompt,
    }
    let { response: res } = await smartFetch(`${baseUrl}/responses`, {
      method: 'POST',
      headers: authHeaders(profile.apiKey),
      body: JSON.stringify(payload),
      timeoutMs: 45_000,
    })
    if ((res.status === 400 || res.status === 422) && 'instructions' in payload) {
      const fallbackRes = await smartFetch(`${baseUrl}/responses`, {
        method: 'POST',
        headers: authHeaders(profile.apiKey),
        body: JSON.stringify({
          model,
          input: `${systemPrompt}\n\n${userPrompt}`,
        }),
        timeoutMs: 45_000,
      })
      res = fallbackRes.response
    }
    if (!res.ok) {
      return { ok: false, status: res.status, errorText: await res.text() }
    }
    const data = await parseFlexibleJson<{
      output_text?: string
      output?: Array<{ content?: Array<{ text?: string }> }>
      choices?: Array<{ message?: { content?: string } }>
    }>(res)
    const content =
      data.output_text ||
      data.output
        ?.flatMap((o) => o.content || [])
        .map((c) => c.text || '')
        .join('') ||
      data.choices?.[0]?.message?.content ||
      ''
    return {
      ok: true,
      status: res.status,
      text: content.replace(/<think>[\s\S]*?<\/think>/gi, '').trim(),
    }
  }

  if (endpoint === 'messages') {
    const { response: res } = await smartFetch(`${baseUrl}/messages`, {
      method: 'POST',
      headers: authHeaders(profile.apiKey, {
        ...(profile.apiKey.trim() ? { 'x-api-key': profile.apiKey.trim() } : {}),
        'anthropic-version': '2023-06-01',
      }),
      body: JSON.stringify({
        model,
        max_tokens: 2048,
        system: systemPrompt,
        messages: [{ role: 'user', content: userPrompt }],
      }),
      timeoutMs: 45_000,
    })
    if (!res.ok) {
      return { ok: false, status: res.status, errorText: await res.text() }
    }
    const data = await parseFlexibleJson<{
      content?: Array<{ type?: string; text?: string }> | string
      choices?: Array<{ message?: { content?: string } }>
    }>(res)
    const rawText = Array.isArray(data.content)
      ? data.content.map((c) => c.text || '').join('')
      : typeof data.content === 'string'
        ? data.content
        : data.choices?.[0]?.message?.content || ''
    return {
      ok: true,
      status: res.status,
      text: rawText.replace(/<think>[\s\S]*?<\/think>/gi, '').trim(),
    }
  }

  const { response: res } = await smartFetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: authHeaders(profile.apiKey),
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      temperature: 0.7,
      stream: false,
    }),
    timeoutMs: 45_000,
  })
  if (!res.ok) {
    return { ok: false, status: res.status, errorText: await res.text() }
  }
  const data = await parseFlexibleJson<{
    choices?: Array<{ message?: { content?: string } }>
  }>(res)
  const rawContent = data.choices?.[0]?.message?.content || ''
  return {
    ok: true,
    status: res.status,
    text: rawContent.replace(/<think>[\s\S]*?<\/think>/gi, '').trim(),
  }
}

async function runTextCompletion(
  profile: ApiProfile,
  systemPrompt: string,
  userPrompt: string
): Promise<string> {
  const baseUrl = normalizeProviderBaseUrl(profile.baseUrl, profile.kind)
  if (!baseUrl) throw new Error('Base URL API belum diatur di Pengaturan API Key')

  try {
    if (profile.kind === 'gemini') {
      if (!profile.apiKey.trim()) throw new Error('API Key Gemini belum diisi')
      const model = profile.textModel.trim() || 'gemini-2.5-flash'
      const { response: res } = await smartFetch(
        `${baseUrl}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(profile.apiKey.trim())}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemPrompt }] },
            contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
          }),
          timeoutMs: 45_000,
        }
      )
      if (!res.ok) {
        const errText = await res.text()
        throw new Error(`Gemini error (${res.status}): ${errText.slice(0, 220)}`)
      }
      const data = await parseFlexibleJson<{
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>
      }>(res)
      const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || ''
      if (!text.trim()) throw new Error('Respons teks Gemini kosong')
      return text.trim()
    }

    const preferred: AgnesTextEndpoint = profile.textEndpointMode ?? 'chat-completions'
    const fallbackChain: AgnesTextEndpoint[] = isAgnesProvider(profile)
      ? [
          preferred,
          ...(['chat-completions', 'responses', 'messages'] as const).filter(
            (e) => e !== preferred
          ),
        ]
      : [preferred]

    let lastStatus = 0
    let lastErrText = ''

    for (const ep of fallbackChain) {
      const attempt = await callSingleTextEndpoint(baseUrl, profile, ep, systemPrompt, userPrompt)
      if (attempt.ok) {
        if (!attempt.text) throw new Error('Respons model teks kosong')
        return attempt.text
      }
      lastStatus = attempt.status
      lastErrText = attempt.errorText || ''
      if (attempt.status !== 404 && attempt.status !== 405) {
        break
      }
    }

    throw new Error(`API error (${lastStatus}): ${lastErrText.slice(0, 220)}`)
  } catch (err) {
    throw new Error(buildErrorMessage(err, baseUrl))
  }
}

export async function enhancePromptWithLlm(
  profile: ApiProfile,
  rawIdea: string,
  styleLabel: string
): Promise<{ prompt: string; negativePrompt: string }> {
  const system = `You are an expert AI image prompt engineer. Convert the user's idea (in Indonesian or English) into a vivid, high-detail English prompt for image generation in style "${styleLabel}".
Return ONLY valid JSON with keys "prompt" and "negativePrompt" (no markdown fences).`

  const raw = await runTextCompletion(profile, system, rawIdea)
  try {
    const cleaned = raw.replace(/^```json\s*/i, '').replace(/```$/i, '').trim()
    const parsed = JSON.parse(cleaned) as { prompt?: string; negativePrompt?: string }
    if (parsed.prompt) {
      return {
        prompt: parsed.prompt,
        negativePrompt:
          parsed.negativePrompt ||
          'blurry, lowres, jpeg artifacts, watermark, deformed hands, extra fingers, text',
      }
    }
  } catch {
    // Fallback if model returned plain text instead of JSON
  }
  return {
    prompt: raw,
    negativePrompt: 'blurry, lowres, jpeg artifacts, watermark, bad anatomy',
  }
}

export async function generateSvgWithLlm(
  profile: ApiProfile,
  prompt: string,
  width: number,
  height: number
): Promise<string> {
  const system = `You are a master vector artist. Generate a clean, rich, multi-layered SVG artwork for the user's description.
Rules:
- Output ONLY raw <svg ...>...</svg> markup, no markdown fences, no commentary.
- Set viewBox="0 0 ${width} ${height}" and width="${width}" height="${height}".
- Include gradients (<defs><linearGradient>...), atmospheric background, detailed foreground shapes, and clean colors.
- Do not use external image URLs or <script> tags.`

  const raw = await runTextCompletion(profile, system, prompt)
  const match = raw.match(/<svg[\s\S]*?<\/svg>/i)
  if (!match) {
    throw new Error('Model tidak mengembalikan markup <svg> yang valid')
  }
  return match[0].replace(/<script[\s\S]*?<\/script>/gi, '')
}

export async function svgMarkupToPngBlob(
  svgMarkup: string,
  width: number,
  height: number
): Promise<Blob> {
  const svgBlob = new Blob([svgMarkup], { type: 'image/svg+xml;charset=utf-8' })
  const url = URL.createObjectURL(svgBlob)
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image()
      el.onload = () => resolve(el)
      el.onerror = () => reject(new Error('Gagal merender SVG dari model AI'))
      el.src = url
    })
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('Canvas 2D gagal dibuat')
    ctx.drawImage(img, 0, 0, width, height)
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Gagal ekspor PNG'))), 'image/png')
    })
  } finally {
    URL.revokeObjectURL(url)
  }
}

async function dataUrlOrRemoteToBlob(src: string, signal?: AbortSignal): Promise<Blob> {
  if (src.startsWith('data:')) {
    const res = await fetch(src)
    return await res.blob()
  }
  const { response: res } = await smartFetch(src, { timeoutMs: 30_000, signal })
  if (!res.ok) throw new Error(`Gagal mengambil hasil gambar (HTTP ${res.status})`)
  return await res.blob()
}

function base64ToBlob(rawB64: string, mime = 'image/png'): Blob {
  let actualMime = mime
  let clean = rawB64.trim()
  const dataPrefixMatch = clean.match(/^data:([^;]+);base64,([\s\S]+)$/i)
  if (dataPrefixMatch) {
    actualMime = dataPrefixMatch[1] || mime
    clean = dataPrefixMatch[2]
  }
  clean = clean.replace(/\s+/g, '')
  const bin = atob(clean)
  const arr = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) {
    arr[i] = bin.charCodeAt(i)
  }
  return new Blob([arr], { type: actualMime })
}

function extractImageCandidate(payload: unknown): { b64?: string; url?: string } {
  if (!payload || typeof payload !== 'object') return {}
  const obj = payload as Record<string, unknown>

  const containers = [
    Array.isArray(obj.data) ? obj.data[0] : undefined,
    Array.isArray(obj.images) ? obj.images[0] : undefined,
    Array.isArray(obj.output) ? obj.output[0] : undefined,
    obj.result && typeof obj.result === 'object' && Array.isArray((obj.result as Record<string, unknown>).images)
      ? ((obj.result as Record<string, unknown>).images as unknown[])[0]
      : undefined,
    obj,
  ]

  for (const item of containers) {
    if (!item) continue
    if (typeof item === 'string') {
      if (item.startsWith('http://') || item.startsWith('https://') || item.startsWith('data:')) {
        return { url: item }
      }
      if (/^[A-Za-z0-9+/=]{64,}$/.test(item.trim())) {
        return { b64: item.trim() }
      }
      continue
    }
    if (typeof item === 'object') {
      const rec = item as Record<string, unknown>
      const b64 =
        (typeof rec.b64_json === 'string' && rec.b64_json) ||
        (typeof rec.base64 === 'string' && rec.base64) ||
        (typeof rec.image_base64 === 'string' && rec.image_base64)
      if (b64) return { b64 }

      const url =
        (typeof rec.url === 'string' && rec.url) ||
        (typeof rec.image_url === 'string' && rec.image_url) ||
        (rec.image_url &&
        typeof rec.image_url === 'object' &&
        typeof (rec.image_url as Record<string, unknown>).url === 'string'
          ? ((rec.image_url as Record<string, unknown>).url as string)
          : '') ||
        (typeof rec.image === 'string' && rec.image)
      if (url) {
        if (url.startsWith('http://') || url.startsWith('https://') || url.startsWith('data:')) {
          return { url }
        }
        return { b64: url }
      }
    }
  }
  return {}
}

export interface ImageGenerationResult {
  blob: Blob | null
  remoteUrl?: string
  mimeType: string
  usedMode: string
}

export async function generateImageWithProfile(
  profile: ApiProfile,
  prompt: string,
  options: {
    size: '1024x1024' | '1024x1792' | '1792x1024'
    negativePrompt?: string
    signal?: AbortSignal
  }
): Promise<ImageGenerationResult> {
  const baseUrl = normalizeProviderBaseUrl(profile.baseUrl, profile.kind)
  if (!baseUrl) throw new Error('Base URL belum diisi di Pengaturan API Key')

  const fullPrompt = options.negativePrompt?.trim()
    ? `${prompt}\n\nAvoid: ${options.negativePrompt.trim()}`
    : prompt

  const agnes = isAgnesProvider(profile)
  const imageModel =
    profile.imageModel.trim() ||
    (agnes ? 'agnes-image-2.1-flash' : profile.kind === 'gemini' ? 'gemini-2.0-flash-preview-image-generation' : 'dall-e-3')
  const modelCategory = categorizeModel(imageModel)

  if (modelCategory === 'video') {
    throw new Error(
      `Model "${imageModel}" adalah model Video Generator. Pindahkan mode di menu AI Generator ke "Video Gen API (Agnes)" agar memanggil POST /v1/videos + GET /agnesapi.`
    )
  }
  if (modelCategory === 'decision') {
    throw new Error(
      `Model "${imageModel}" adalah model Decision (Agnes Sys1). Gunakan mode "Decision (Sys1)" agar memanggil POST /v1/systemone.`
    )
  }

  const mode =
    profile.imageEndpointMode === 'auto'
      ? profile.kind === 'gemini'
        ? 'gemini-native'
        : 'images-api'
      : profile.imageEndpointMode

  try {
    if (mode === 'gemini-native') {
      if (!profile.apiKey.trim()) throw new Error('API Key Gemini belum diisi')
      const { response: res } = await smartFetch(
        `${baseUrl}/models/${encodeURIComponent(imageModel)}:generateContent?key=${encodeURIComponent(profile.apiKey.trim())}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: options.signal,
          timeoutMs: 90_000,
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: fullPrompt }] }],
            generationConfig: {
              responseModalities: ['TEXT', 'IMAGE'],
            },
          }),
        }
      )
      if (!res.ok) {
        const txt = await res.text()
        throw new Error(`Gemini Image error (${res.status}): ${txt.slice(0, 240)}`)
      }
      const data = await parseFlexibleJson<{
        candidates?: Array<{
          content?: {
            parts?: Array<{
              inlineData?: { data: string; mimeType?: string }
            }>
          }
        }>
      }>(res)
      const parts = data.candidates?.[0]?.content?.parts || []
      const imgPart = parts.find((p) => p.inlineData?.data)
      if (!imgPart?.inlineData?.data) {
        throw new Error(
          'Model Gemini tidak mengembalikan gambar. Pastikan model yang dipilih mendukung output gambar (misal gemini-2.0-flash-preview-image-generation).'
        )
      }
      const mimeType = imgPart.inlineData.mimeType || 'image/png'
      return {
        blob: base64ToBlob(imgPart.inlineData.data, mimeType),
        mimeType,
        usedMode: 'Gemini Native Image',
      }
    }

    let imagesApiNote = ''

    if (mode === 'images-api') {
      const payload: Record<string, unknown> = {
        model: imageModel,
        prompt: fullPrompt,
        size: options.size,
        n: 1,
      }
      if (/^dall-e/i.test(imageModel)) {
        payload.response_format = 'b64_json'
      }

      const postImages = (bodyObj: Record<string, unknown>) =>
        smartFetch(`${baseUrl}/images/generations`, {
          method: 'POST',
          headers: authHeaders(profile.apiKey),
          body: JSON.stringify(bodyObj),
          signal: options.signal,
          timeoutMs: 90_000,
        })

      let { response: res } = await postImages(payload)

      if (!res.ok && (res.status === 400 || res.status === 422)) {
        if ('response_format' in payload) {
          delete payload.response_format
          res = (await postImages(payload)).response
        }
        if (!res.ok && (res.status === 400 || res.status === 422) && 'n' in payload) {
          delete payload.n
          res = (await postImages(payload)).response
        }
        if (!res.ok && (res.status === 400 || res.status === 422) && 'size' in payload) {
          delete payload.size
          res = (await postImages(payload)).response
        }
      }

      if (res.ok) {
        const data = await parseFlexibleJson<unknown>(res)
        const candidate = extractImageCandidate(data)
        if (candidate.b64) {
          const blob = base64ToBlob(candidate.b64, 'image/png')
          return {
            blob,
            mimeType: blob.type || 'image/png',
            usedMode: '/v1/images/generations',
          }
        }
        if (candidate.url) {
          try {
            const blob = await dataUrlOrRemoteToBlob(candidate.url, options.signal)
            return {
              blob,
              mimeType: blob.type || 'image/png',
              usedMode: '/v1/images/generations',
            }
          } catch {
            if (!candidate.url.startsWith('data:')) {
              return {
                blob: null,
                remoteUrl: candidate.url,
                mimeType: 'image/png',
                usedMode: '/v1/images/generations',
              }
            }
          }
        }
        throw new Error(
          `Endpoint /v1/images/generations merespons sukses tetapi tidak berisi field gambar (data/url/b64_json).`
        )
      }

      const errTxt = await res.text()
      imagesApiNote = `/v1/images/generations (${res.status}): ${errTxt.slice(0, 220)}`

      // Never fall back an Agnes AI image model or explicit images-api setting to /v1/chat/completions
      const canFallbackToChat =
        profile.imageEndpointMode === 'auto' &&
        !agnes &&
        modelCategory !== 'image' &&
        (res.status === 404 || res.status === 405 || res.status === 501)

      if (!canFallbackToChat) {
        throw new Error(`Images API error (${res.status}): ${errTxt.slice(0, 240)}`)
      }
    }

    // Chat-multimodal image extraction (only when explicitly selected or non-Agnes auto fallback)
    const { response: chatRes } = await smartFetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: authHeaders(profile.apiKey),
      signal: options.signal,
      timeoutMs: 90_000,
      body: JSON.stringify({
        model: imageModel || profile.textModel.trim() || 'agnes-3.5',
        messages: [
          {
            role: 'user',
            content: `Generate an image (${options.size}): ${fullPrompt}`,
          },
        ],
        stream: false,
      }),
    })
    return await extractImageFromChatResponse(
      chatRes,
      imageModel,
      imagesApiNote,
      options.signal
    )
  } catch (err) {
    throw new Error(buildErrorMessage(err, baseUrl))
  }
}

async function extractImageFromChatResponse(
  chatRes: Response,
  imageModel: string,
  extraNote: string,
  signal?: AbortSignal
): Promise<ImageGenerationResult> {
  if (!chatRes.ok) {
    const errTxt = await chatRes.text()
    throw new Error(
      `Endpoint /chat/completions error (${chatRes.status}): ${errTxt.slice(0, 220)}${extraNote ? ` | Sebelumnya ${extraNote}` : ''}`
    )
  }

  interface ChatPart {
    type?: string
    text?: string
    image_url?: { url?: string } | string
    url?: string
    b64_json?: string
    inlineData?: { data?: string; mimeType?: string }
    source?: { data?: string; media_type?: string }
  }

  const chatJson = await parseFlexibleJson<{
    choices?: Array<{
      message?: {
        content?: string | ChatPart[]
        images?: Array<{ image_url?: { url?: string }; url?: string; b64_json?: string } | string>
      }
    }>
  }>(chatRes)

  const msg = chatJson.choices?.[0]?.message
  const firstImgItem = msg?.images?.[0]
  if (typeof firstImgItem === 'string') {
    const blob = await dataUrlOrRemoteToBlob(firstImgItem, signal)
    return { blob, mimeType: blob.type || 'image/png', usedMode: 'Chat Multimodal' }
  }
  if (firstImgItem?.b64_json) {
    return {
      blob: base64ToBlob(firstImgItem.b64_json, 'image/png'),
      mimeType: 'image/png',
      usedMode: 'Chat Multimodal',
    }
  }
  const inlineImgUrl = firstImgItem?.image_url?.url || firstImgItem?.url
  if (inlineImgUrl) {
    const blob = await dataUrlOrRemoteToBlob(inlineImgUrl, signal)
    return { blob, mimeType: blob.type || 'image/png', usedMode: 'Chat Multimodal' }
  }

  let textContent = ''
  if (Array.isArray(msg?.content)) {
    for (const part of msg.content) {
      if (part.inlineData?.data) {
        const mime = part.inlineData.mimeType || 'image/png'
        return {
          blob: base64ToBlob(part.inlineData.data, mime),
          mimeType: mime,
          usedMode: 'Chat InlineData',
        }
      }
      if (part.source?.data) {
        const mime = part.source.media_type || 'image/png'
        return {
          blob: base64ToBlob(part.source.data, mime),
          mimeType: mime,
          usedMode: 'Chat Source',
        }
      }
      if (part.b64_json) {
        return {
          blob: base64ToBlob(part.b64_json, 'image/png'),
          mimeType: 'image/png',
          usedMode: 'Chat Base64',
        }
      }
      const partUrl =
        typeof part.image_url === 'string'
          ? part.image_url
          : part.image_url?.url || part.url
      if (partUrl) {
        const blob = await dataUrlOrRemoteToBlob(partUrl, signal)
        return { blob, mimeType: blob.type || 'image/png', usedMode: 'Chat Content Image' }
      }
      if (part.text) textContent += `${part.text}\n`
    }
  } else if (typeof msg?.content === 'string') {
    textContent = msg.content
  }

  const dataUrlMatch = textContent.match(/data:image\/[a-zA-Z0-9+.-]+;base64,[A-Za-z0-9+/=]+/)
  if (dataUrlMatch) {
    const blob = await dataUrlOrRemoteToBlob(dataUrlMatch[0], signal)
    return { blob, mimeType: blob.type || 'image/png', usedMode: 'Chat Base64' }
  }

  const mdUrlMatch = textContent.match(/!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/)
  const rawUrlMatch = textContent.match(
    /https?:\/\/[^\s"'<>]+\.(?:png|jpe?g|webp)(?:\?[^\s"'<>]*)?/i
  )
  const imgUrl = mdUrlMatch?.[1] || rawUrlMatch?.[0]
  if (imgUrl) {
    const blob = await dataUrlOrRemoteToBlob(imgUrl, signal)
    return { blob, mimeType: blob.type || 'image/png', usedMode: 'Chat Image URL' }
  }

  const replyPreview = textContent.trim().slice(0, 140)
  throw new Error(
    `Model "${imageModel}" tidak mengembalikan file gambar. Pastikan memakai model Image Generator (misal agnes-image-2.1-flash / dall-e-3 / gpt-image-1).${extraNote ? ` [Info ${extraNote}]` : ''}${replyPreview ? ` [Balasan model: "${replyPreview}"]` : ''}`
  )
}

const BYOK_UPSCALE_PRESETS: Record<ByokUpscalePreset, string> = {
  'hd-general':
    'Upscale and restore this image to ultra-crisp high definition. Remove JPEG compression artifacts, blur, and noise while strictly preserving the exact subject, composition, pose, colors, and details.',
  portrait:
    'Upscale and enhance this portrait photo to crisp high definition. Restore natural skin texture, sharp eyes, eyelashes, and hair strands while strictly preserving facial identity, expression, lighting, and background.',
  anime:
    'Upscale this anime/illustration artwork to crisp high definition. Clean up compression artifacts and jagged edges into razor-sharp line art and vibrant smooth shading without altering character design or composition.',
  'text-product':
    'Upscale and sharpen this photo/product/document to ultra-clear high definition. Make edges, logos, textures, and text crisp and legible while strictly keeping original layout, typography, and colors.',
}

async function prepareImageForApi(
  sourceBlob: Blob,
  maxSide = 1536
): Promise<{
  dataUrl: string
  base64: string
  mimeType: string
  width: number
  height: number
  pixelSize: '1024x1024' | '1024x768' | '768x1024'
  uploadBlob: Blob
}> {
  const objectUrl = URL.createObjectURL(sourceBlob)
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image()
      el.onload = () => resolve(el)
      el.onerror = () => reject(new Error('Gagal membaca file gambar untuk upscale BYOK'))
      el.src = objectUrl
    })

    const origW = img.naturalWidth || img.width || 512
    const origH = img.naturalHeight || img.height || 512
    const scale = Math.min(1, maxSide / Math.max(origW, origH))
    const width = Math.max(1, Math.round(origW * scale))
    const height = Math.max(1, Math.round(origH * scale))

    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('Canvas 2D gagal dibuat')
    ctx.drawImage(img, 0, 0, width, height)

    const usePng = sourceBlob.type === 'image/png' && Math.max(width, height) <= 1024
    const mimeType = usePng ? 'image/png' : 'image/jpeg'
    const dataUrl = canvas.toDataURL(mimeType, usePng ? undefined : 0.92)
    const commaIdx = dataUrl.indexOf(',')
    const base64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl

    const uploadBlob = await new Promise<Blob>((resolve) => {
      canvas.toBlob(
        (b) => resolve(b || sourceBlob),
        mimeType,
        usePng ? undefined : 0.92
      )
    })

    const ratio = origW / Math.max(1, origH)
    const pixelSize: '1024x1024' | '1024x768' | '768x1024' =
      ratio > 1.15 ? '1024x768' : ratio < 0.85 ? '768x1024' : '1024x1024'

    return { dataUrl, base64, mimeType, width, height, pixelSize, uploadBlob }
  } finally {
    URL.revokeObjectURL(objectUrl)
  }
}

async function resolveImageResponse(
  res: Response,
  usedMode: string,
  signal?: AbortSignal
): Promise<ImageGenerationResult> {
  const data = await parseFlexibleJson<unknown>(res)
  const candidate = extractImageCandidate(data)
  if (candidate.b64) {
    const blob = base64ToBlob(candidate.b64, 'image/png')
    return {
      blob,
      mimeType: blob.type || 'image/png',
      usedMode,
    }
  }
  if (candidate.url) {
    try {
      const blob = await dataUrlOrRemoteToBlob(candidate.url, signal)
      return {
        blob,
        mimeType: blob.type || 'image/png',
        usedMode,
      }
    } catch {
      if (!candidate.url.startsWith('data:')) {
        return {
          blob: null,
          remoteUrl: candidate.url,
          mimeType: 'image/png',
          usedMode,
        }
      }
    }
  }
  throw new Error(
    `Endpoint ${usedMode} merespons sukses tetapi tidak berisi gambar hasil.`
  )
}

export async function upscaleImageWithProfile(
  profile: ApiProfile,
  sourceBlob: Blob,
  options: {
    preset: ByokUpscalePreset
    resolution: ByokUpscaleResolution
    customInstruction?: string
    model?: string
    signal?: AbortSignal
  }
): Promise<ImageGenerationResult> {
  const baseUrl = normalizeProviderBaseUrl(profile.baseUrl, profile.kind)
  if (!baseUrl) throw new Error('Base URL belum diisi di pengaturan API & Model')

  const agnes = isAgnesProvider(profile)
  const imageModel = (
    options.model ||
    profile.imageModel ||
    (agnes
      ? 'agnes-image-2.1-flash'
      : profile.kind === 'gemini'
        ? 'gemini-2.0-flash-preview-image-generation'
        : 'gpt-image-1')
  ).trim()

  const modelCategory = categorizeModel(imageModel)
  if (modelCategory === 'video' || modelCategory === 'decision') {
    throw new Error(
      `Model "${imageModel}" adalah model ${modelCategory}, bukan model gambar. Pilih model Image (misal agnes-image-2.1-flash / gemini-2.0-flash-preview-image-generation / gpt-image-1).`
    )
  }

  const basePrompt = BYOK_UPSCALE_PRESETS[options.preset]
  const upscalePrompt = options.customInstruction?.trim()
    ? `${basePrompt} Target quality: ${options.resolution}. Additional instruction: ${options.customInstruction.trim()}`
    : `${basePrompt} Target quality: ${options.resolution}.`

  try {
    const prepared = await prepareImageForApi(sourceBlob)

    // 1. Gemini Native Image-to-Image Upscale
    if (profile.kind === 'gemini' || profile.imageEndpointMode === 'gemini-native') {
      if (!profile.apiKey.trim()) throw new Error('API Key Gemini belum diisi')
      const { response: res } = await smartFetch(
        `${baseUrl}/models/${encodeURIComponent(imageModel)}:generateContent?key=${encodeURIComponent(profile.apiKey.trim())}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: options.signal,
          timeoutMs: 90_000,
          body: JSON.stringify({
            contents: [
              {
                role: 'user',
                parts: [
                  { inlineData: { mimeType: prepared.mimeType, data: prepared.base64 } },
                  { text: upscalePrompt },
                ],
              },
            ],
            generationConfig: {
              responseModalities: ['TEXT', 'IMAGE'],
            },
          }),
        }
      )
      if (!res.ok) {
        const txt = await res.text()
        throw new Error(`Gemini Upscale error (${res.status}): ${txt.slice(0, 240)}`)
      }
      const data = await parseFlexibleJson<{
        candidates?: Array<{
          content?: { parts?: Array<{ inlineData?: { data: string; mimeType?: string } }> }
        }>
      }>(res)
      const imgPart = (data.candidates?.[0]?.content?.parts || []).find((p) => p.inlineData?.data)
      if (!imgPart?.inlineData?.data) {
        throw new Error('Model Gemini tidak mengembalikan gambar hasil upscale.')
      }
      const mimeType = imgPart.inlineData.mimeType || 'image/png'
      return {
        blob: base64ToBlob(imgPart.inlineData.data, mimeType),
        mimeType,
        usedMode: 'Gemini Native Upscale',
      }
    }

    // 2. Chat Multimodal explicitly selected
    if (profile.imageEndpointMode === 'chat-multimodal') {
      const { response: chatRes } = await smartFetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: authHeaders(profile.apiKey),
        signal: options.signal,
        timeoutMs: 90_000,
        body: JSON.stringify({
          model: imageModel,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: upscalePrompt },
                { type: 'image_url', image_url: { url: prepared.dataUrl } },
              ],
            },
          ],
          stream: false,
        }),
      })
      return await extractImageFromChatResponse(chatRes, imageModel, '', options.signal)
    }

    // 3. Agnes AI (/v1/images/generations with image / extra_body.image)
    if (agnes) {
      const postAgnes = (bodyObj: Record<string, unknown>) =>
        smartFetch(`${baseUrl}/images/generations`, {
          method: 'POST',
          headers: authHeaders(profile.apiKey),
          signal: options.signal,
          timeoutMs: 90_000,
          body: JSON.stringify(bodyObj),
        })

      let { response: res } = await postAgnes({
        model: imageModel,
        prompt: upscalePrompt,
        size: options.resolution,
        image: [prepared.dataUrl],
      })

      if (!res.ok && (res.status === 400 || res.status === 422)) {
        res = (
          await postAgnes({
            model: imageModel,
            prompt: upscalePrompt,
            size: prepared.pixelSize,
            extra_body: { image: [prepared.dataUrl] },
          })
        ).response
      }
      if (!res.ok && (res.status === 400 || res.status === 422)) {
        res = (
          await postAgnes({
            model: imageModel,
            prompt: upscalePrompt,
            image: [prepared.dataUrl],
          })
        ).response
      }

      if (!res.ok) {
        const txt = await res.text()
        throw new Error(`Agnes Upscale error (${res.status}): ${txt.slice(0, 240)}`)
      }

      return await resolveImageResponse(res, 'Agnes Image Upscale', options.signal)
    }

    // 4. OpenAI-Compatible / 9Router: try multipart /images/edits then JSON /images/generations
    let editsRes: Response | null = null
    try {
      const formData = new FormData()
      formData.append(
        'image',
        prepared.uploadBlob,
        prepared.mimeType === 'image/png' ? 'source.png' : 'source.jpg'
      )
      formData.append('model', imageModel)
      formData.append('prompt', upscalePrompt)
      formData.append('size', prepared.pixelSize)

      const headers: Record<string, string> = {}
      if (profile.apiKey.trim()) {
        headers['Authorization'] = `Bearer ${profile.apiKey.trim()}`
      }
      editsRes = await fetch(`${baseUrl}/images/edits`, {
        method: 'POST',
        headers,
        body: formData,
        signal: options.signal,
      })
    } catch {
      editsRes = null
    }

    if (editsRes && editsRes.ok) {
      return await resolveImageResponse(editsRes, '/v1/images/edits', options.signal)
    }

    if (editsRes && editsRes.status !== 404 && editsRes.status !== 405 && editsRes.status !== 501) {
      const errTxt = await editsRes.text().catch(() => '')
      // Try JSON fallback only on 400/422/415; auth errors fail immediately
      if (editsRes.status === 401 || editsRes.status === 403) {
        throw new Error(`Images Edits error (${editsRes.status}): ${errTxt.slice(0, 220)}`)
      }
    }

    const { response: genRes } = await smartFetch(`${baseUrl}/images/generations`, {
      method: 'POST',
      headers: authHeaders(profile.apiKey),
      signal: options.signal,
      timeoutMs: 90_000,
      body: JSON.stringify({
        model: imageModel,
        prompt: upscalePrompt,
        size: prepared.pixelSize,
        image: [prepared.dataUrl],
      }),
    })

    if (!genRes.ok) {
      const txt = await genRes.text()
      throw new Error(`BYOK Upscale error (${genRes.status}): ${txt.slice(0, 240)}`)
    }

    return await resolveImageResponse(genRes, '/v1/images/generations', options.signal)
  } catch (err) {
    throw new Error(buildErrorMessage(err, baseUrl))
  }
}

export interface VideoGenerationResult {
  blob: Blob | null
  remoteUrl?: string
  videoId: string
  mimeType: string
  usedMode: string
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Dibatalkan oleh pengguna'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error('Dibatalkan oleh pengguna'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export async function generateVideoWithProfile(
  profile: ApiProfile,
  prompt: string,
  options: {
    model?: string
    mode?: 'text' | 'keyframe' | 'reference'
    firstFrame?: Blob | null
    lastFrame?: Blob | null
    referenceImages?: Blob[]
    seconds: '5' | '10'
    aspectRatio: '16:9' | '9:16' | '1:1'
    resolution: '720P' | '1080P'
    signal?: AbortSignal
    onProgress?: (stage: string, percent?: number) => void
  }
): Promise<VideoGenerationResult> {
  const baseUrl = normalizeProviderBaseUrl(profile.baseUrl, profile.kind)
  if (!baseUrl) throw new Error('Base URL belum diisi di Pengaturan API Key')

  const model = (options.model || profile.videoModel || 'agnes-video-2.5').trim()
  const videoMode = options.mode ?? 'text'

  if (videoMode === 'keyframe' && !options.firstFrame && !options.lastFrame) {
    throw new Error('Mode keyframe membutuhkan minimal gambar First Frame atau Last Frame.')
  }
  if (videoMode === 'reference' && (!options.referenceImages || options.referenceImages.length === 0)) {
    throw new Error('Mode reference membutuhkan minimal 1 gambar referensi.')
  }

  try {
    options.onProgress?.(`Mengirim tugas video (${videoMode}) ke ${model}...`, 5)

    const fullPayload: Record<string, unknown> = {
      model,
      prompt,
      mode: videoMode,
      seconds: options.seconds,
      size: options.resolution,
      aspect_ratio: options.aspectRatio,
    }

    if (videoMode === 'keyframe') {
      if (options.firstFrame) {
        const first = await prepareImageForApi(options.firstFrame)
        fullPayload.first_frame = first.dataUrl
      }
      if (options.lastFrame) {
        const last = await prepareImageForApi(options.lastFrame)
        fullPayload.last_frame = last.dataUrl
      }
    } else if (videoMode === 'reference' && options.referenceImages) {
      const preparedRefs = await Promise.all(
        options.referenceImages.slice(0, 4).map((blob) => prepareImageForApi(blob))
      )
      fullPayload.images = preparedRefs.map((p) => p.dataUrl)
    }

    const postVideo = (bodyObj: Record<string, unknown>) =>
      smartFetch(`${baseUrl}/videos`, {
        method: 'POST',
        headers: authHeaders(profile.apiKey),
        body: JSON.stringify(bodyObj),
        signal: options.signal,
        timeoutMs: 45_000,
      })

    let { response: createRes } = await postVideo(fullPayload)
    if (!createRes.ok && (createRes.status === 400 || createRes.status === 422)) {
      const minimalPayload: Record<string, unknown> = {
        model,
        prompt,
        mode: videoMode,
        seconds: options.seconds,
      }
      if (typeof fullPayload.first_frame === 'string') {
        minimalPayload.first_frame = fullPayload.first_frame
      }
      if (typeof fullPayload.last_frame === 'string') {
        minimalPayload.last_frame = fullPayload.last_frame
      }
      if (Array.isArray(fullPayload.images)) {
        minimalPayload.images = fullPayload.images
      }
      createRes = (await postVideo(minimalPayload)).response

      if (
        !createRes.ok &&
        (createRes.status === 400 || createRes.status === 422) &&
        videoMode === 'text' &&
        !isAgnesProvider(profile)
      ) {
        createRes = (
          await postVideo({
            model,
            prompt,
            seconds: options.seconds,
          })
        ).response
      }
    }

    if (!createRes.ok) {
      const txt = await createRes.text()
      throw new Error(`Video API error (${createRes.status}): ${txt.slice(0, 240)}`)
    }

    const createJson = await parseFlexibleJson<{
      video_id?: string
      id?: string
      task_id?: string
      status?: string
      url?: string
      video_url?: string
      data?: { video_id?: string; id?: string; url?: string }
    }>(createRes)

    const directUrl = createJson.url || createJson.video_url || createJson.data?.url
    const videoId =
      createJson.video_id ||
      createJson.id ||
      createJson.task_id ||
      createJson.data?.video_id ||
      createJson.data?.id ||
      ''

    if (directUrl && (!videoId || /completed|succeeded|success/i.test(createJson.status || ''))) {
      options.onProgress?.('Mengunduh video hasil...', 95)
      try {
        const blob = await dataUrlOrRemoteToBlob(directUrl, options.signal)
        return {
          blob,
          remoteUrl: directUrl,
          videoId: videoId || `vid-${Date.now()}`,
          mimeType: blob.type || 'video/mp4',
          usedMode: 'POST /v1/videos',
        }
      } catch {
        return {
          blob: null,
          remoteUrl: directUrl,
          videoId: videoId || `vid-${Date.now()}`,
          mimeType: 'video/mp4',
          usedMode: 'POST /v1/videos',
        }
      }
    }

    if (!videoId) {
      throw new Error('Server tidak mengembalikan video_id dari POST /v1/videos.')
    }

    const originBase = getAgnesOriginBase(baseUrl)
    const pollCandidates = [
      `${originBase}/agnesapi?video_id=${encodeURIComponent(videoId)}&model_name=${encodeURIComponent(model)}`,
      `${baseUrl}/agnesapi?video_id=${encodeURIComponent(videoId)}&model_name=${encodeURIComponent(model)}`,
      `${baseUrl}/videos/${encodeURIComponent(videoId)}`,
    ]
    let activePollIdx = 0

    for (let attempt = 1; attempt <= 100; attempt++) {
      await sleepWithAbort(3000, options.signal)

      let pollRes: Response | null = null
      while (activePollIdx < pollCandidates.length) {
        const resObj = await smartFetch(pollCandidates[activePollIdx], {
          method: 'GET',
          headers: authHeaders(profile.apiKey),
          signal: options.signal,
          timeoutMs: 20_000,
        })
        if (
          (resObj.response.status === 404 || resObj.response.status === 405) &&
          activePollIdx < pollCandidates.length - 1
        ) {
          activePollIdx++
          continue
        }
        pollRes = resObj.response
        break
      }

      if (!pollRes) {
        throw new Error('Endpoint polling video (/agnesapi) tidak ditemukan.')
      }
      if (!pollRes.ok) {
        const txt = await pollRes.text()
        throw new Error(`Polling video error (${pollRes.status}): ${txt.slice(0, 220)}`)
      }

      const pollData = await parseFlexibleJson<{
        status?: string
        state?: string
        progress?: number
        url?: string
        video_url?: string
        output_url?: string
        error?: string | { message?: string }
        message?: string
        data?: { status?: string; progress?: number; url?: string; video_url?: string }
      }>(pollRes)

      const statusRaw = (
        pollData.status ||
        pollData.state ||
        pollData.data?.status ||
        'processing'
      ).toLowerCase()
      const progress =
        typeof pollData.progress === 'number'
          ? pollData.progress
          : typeof pollData.data?.progress === 'number'
            ? pollData.data.progress
            : undefined

      const videoUrl =
        pollData.url ||
        pollData.video_url ||
        pollData.output_url ||
        pollData.data?.url ||
        pollData.data?.video_url

      if (/fail|error|cancel/.test(statusRaw)) {
        const errDetail =
          typeof pollData.error === 'string'
            ? pollData.error
            : pollData.error?.message || pollData.message || statusRaw
        throw new Error(`Pembuatan video gagal: ${errDetail}`)
      }

      if (videoUrl || /complete|succeed|success|done|finish/.test(statusRaw)) {
        if (!videoUrl) {
          throw new Error('Tugas video selesai tetapi server tidak menyertakan URL video.')
        }
        options.onProgress?.('Mengunduh file video MP4...', 95)
        try {
          const blob = await dataUrlOrRemoteToBlob(videoUrl, options.signal)
          return {
            blob,
            remoteUrl: videoUrl,
            videoId,
            mimeType: blob.type || 'video/mp4',
            usedMode: 'POST /v1/videos + GET /agnesapi',
          }
        } catch {
          return {
            blob: null,
            remoteUrl: videoUrl,
            videoId,
            mimeType: 'video/mp4',
            usedMode: 'POST /v1/videos + GET /agnesapi',
          }
        }
      }

      options.onProgress?.(
        `Status: ${statusRaw} (ID: ${videoId.slice(0, 12)}...)`,
        progress ?? Math.min(90, 10 + attempt * 2)
      )
    }

    throw new Error(
      `Timeout menunggu video selesai (video_id: ${videoId}). Anda dapat mencoba lagi beberapa saat lagi.`
    )
  } catch (err) {
    throw new Error(buildErrorMessage(err, baseUrl))
  }
}

export interface DecisionSys1Result {
  id?: string
  model: string
  answers: Record<string, unknown>
  usage?: Record<string, unknown>
  raw: unknown
}

export async function runDecisionWithSys1(
  profile: ApiProfile,
  options: {
    model?: string
    state: string
    questions: Record<string, unknown>
    signal?: AbortSignal
  }
): Promise<DecisionSys1Result> {
  const baseUrl = normalizeProviderBaseUrl(profile.baseUrl, profile.kind)
  if (!baseUrl) throw new Error('Base URL belum diisi di Pengaturan API Key')

  const model = (options.model || 'agnes-sys1-1.0').trim()

  try {
    const { response: res } = await smartFetch(`${baseUrl}/systemone`, {
      method: 'POST',
      headers: authHeaders(profile.apiKey),
      signal: options.signal,
      timeoutMs: 30_000,
      body: JSON.stringify({
        model,
        state: options.state,
        questions: options.questions,
      }),
    })

    if (!res.ok) {
      const txt = await res.text()
      throw new Error(`SystemOne error (${res.status}): ${txt.slice(0, 240)}`)
    }

    const data = await parseFlexibleJson<{
      id?: string
      model?: string
      answers?: Record<string, unknown>
      usage?: Record<string, unknown>
    }>(res)

    return {
      id: data.id,
      model: data.model || model,
      answers: data.answers || {},
      usage: data.usage,
      raw: data,
    }
  } catch (err) {
    throw new Error(buildErrorMessage(err, baseUrl))
  }
}
