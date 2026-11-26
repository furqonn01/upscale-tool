import { useEffect, useMemo, useState } from 'react'
import {
  CheckCircle2,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Trash2,
  X,
  XCircle,
} from 'lucide-react'
import {
  getCachedProviderModels,
  isAgnesProvider,
  testApiConnection,
} from '../engines/apiClient'
import type {
  AgnesTextEndpoint,
  ApiModelInfo,
  ApiProfile,
  ApiProviderKind,
  ModelCategory,
  TokenStorageScope,
} from '../types'
import { clearStoredApiTokens } from '../utils/storage'

interface ApiSettingsModalProps {
  open: boolean
  profiles: ApiProfile[]
  activeId: string
  tokenScope: TokenStorageScope
  onClose: () => void
  onSave: (profiles: ApiProfile[], activeId: string, tokenScope: TokenStorageScope) => void
}

const CATEGORY_BADGE: Record<ModelCategory, { label: string; cls: string }> = {
  image: { label: 'IMG', cls: 'border-violet-500/40 bg-violet-500/15 text-violet-300' },
  video: { label: 'VID', cls: 'border-fuchsia-500/40 bg-fuchsia-500/15 text-fuchsia-300' },
  text: { label: 'TXT', cls: 'border-sky-500/40 bg-sky-500/15 text-sky-300' },
  decision: { label: 'SYS1', cls: 'border-amber-500/40 bg-amber-500/15 text-amber-300' },
  other: { label: 'ETC', cls: 'border-zinc-700 bg-zinc-800 text-zinc-400' },
}

export function ApiSettingsModal({
  open,
  profiles,
  activeId,
  tokenScope,
  onClose,
  onSave,
}: ApiSettingsModalProps) {
  const [draftProfiles, setDraftProfiles] = useState<ApiProfile[]>(profiles)
  const [selectedId, setSelectedId] = useState<string>(activeId)
  const [draftScope, setDraftScope] = useState<TokenStorageScope>(tokenScope)
  const [showKey, setShowKey] = useState(false)
  const [testing, setTesting] = useState(false)
  const [modelSearch, setModelSearch] = useState('')
  const [categoryFilter, setCategoryFilter] = useState<'all' | ModelCategory>('all')
  const [testResult, setTestResult] = useState<{
    ok: boolean
    message: string
    models?: ApiModelInfo[]
    fromCache?: boolean
    usedFallback?: boolean
  } | null>(null)

  const active = draftProfiles.find((p) => p.id === selectedId) ?? draftProfiles[0]

  useEffect(() => {
    if (!open || !active) return
    const cached = getCachedProviderModels(active)
    if (cached && cached.length > 0) {
      setTestResult({
        ok: true,
        message: `${cached.length} model dimuat dari cache lokal. Klik "Tes Koneksi & Cek Model" untuk menyegarkan dari server.`,
        models: cached,
        fromCache: true,
      })
    } else {
      setTestResult(null)
    }
    setModelSearch('')
    setCategoryFilter('all')
    // Hydrate cache only when opening or switching profile tab
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, selectedId])

  const filteredModels = useMemo(() => {
    const list = testResult?.models || []
    const q = modelSearch.trim().toLowerCase()
    return list.filter((m) => {
      if (categoryFilter !== 'all' && m.category !== categoryFilter) return false
      if (q && !m.id.toLowerCase().includes(q)) return false
      return true
    })
  }, [testResult?.models, modelSearch, categoryFilter])

  const categoryCounts = useMemo(() => {
    const list = testResult?.models || []
    const counts: Record<'all' | ModelCategory, number> = {
      all: list.length,
      image: 0,
      video: 0,
      text: 0,
      decision: 0,
      other: 0,
    }
    for (const m of list) {
      counts[m.category] = (counts[m.category] || 0) + 1
    }
    return counts
  }, [testResult?.models])

  if (!open) return null

  const updateActive = (patch: Partial<ApiProfile>) => {
    setDraftProfiles((prev) =>
      prev.map((p) => (p.id === active.id ? { ...p, ...patch } : p))
    )
    const connectionFieldChanged =
      'baseUrl' in patch || 'kind' in patch || 'apiKey' in patch
    if (connectionFieldChanged) {
      setTestResult(null)
    }
  }

  const addNewProfile = () => {
    const newId = `custom-${Date.now()}`
    const created: ApiProfile = {
      id: newId,
      name: 'Agnes AI / Custom Gateway',
      kind: 'agnes',
      baseUrl: 'https://apihub.agnes-ai.com/v1',
      apiKey: '',
      textModel: 'agnes-3.0-flash',
      imageModel: 'agnes-image-2.1-flash',
      videoModel: 'agnes-video-2.5',
      imageEndpointMode: 'images-api',
      textEndpointMode: 'chat-completions',
    }
    setDraftProfiles((prev) => [...prev, created])
    setSelectedId(newId)
    setTestResult(null)
  }

  const removeActiveProfile = () => {
    if (draftProfiles.length <= 1) return
    const next = draftProfiles.filter((p) => p.id !== active.id)
    setDraftProfiles(next)
    setSelectedId(next[0].id)
    setTestResult(null)
  }

  const runTest = async () => {
    setTesting(true)
    setTestResult(null)
    const res = await testApiConnection(active)
    setTestResult(res)
    setTesting(false)
  }

  const assignModelSmart = (m: ApiModelInfo) => {
    if (m.category === 'image') {
      updateActive({ imageModel: m.id })
    } else if (m.category === 'video') {
      updateActive({ videoModel: m.id })
    } else {
      updateActive({ textModel: m.id })
    }
  }

  const handleSave = () => {
    onSave(draftProfiles, active.id, draftScope)
    onClose()
  }

  const handleClearAllTokens = () => {
    clearStoredApiTokens()
    const cleared = draftProfiles.map((p) => ({ ...p, apiKey: '' }))
    setDraftProfiles(cleared)
    onSave(cleared, active.id, draftScope)
    setTestResult({
      ok: true,
      message: 'Semua token API telah dihapus dari penyimpanan browser ini.',
    })
  }

  const agnesActive = isAgnesProvider(active)

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/75 p-0 backdrop-blur-sm sm:items-center sm:p-4">
      <div className="flex max-h-[92dvh] w-full max-w-2xl flex-col overflow-hidden rounded-t-2xl border border-zinc-800 bg-zinc-900 shadow-2xl sm:rounded-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-3.5">
          <div className="flex items-center gap-2">
            <KeyRound className="h-5 w-5 text-violet-400" />
            <div>
              <h2 className="text-sm font-semibold text-white sm:text-base">
                Pengaturan API Key &amp; Gateway (BYOK)
              </h2>
              <p className="text-[11px] text-zinc-400">
                Support Agnes AI Hub, 9Router, OpenAI-Compatible, &amp; Gemini Native
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-white"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-4 overflow-y-auto p-4">
          {/* Profile tabs */}
          <div className="flex flex-wrap items-center gap-1.5">
            {draftProfiles.map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => setSelectedId(p.id)}
                className={`rounded-xl border px-3 py-1.5 text-xs font-medium transition ${
                  p.id === active.id
                    ? 'border-violet-500 bg-violet-600 text-white'
                    : 'border-zinc-700 bg-zinc-950/60 text-zinc-300 hover:border-zinc-600'
                }`}
              >
                {p.name}
              </button>
            ))}
            <button
              type="button"
              onClick={addNewProfile}
              className="inline-flex items-center gap-1 rounded-xl border border-dashed border-zinc-700 px-2.5 py-1.5 text-xs text-zinc-300 hover:border-violet-500 hover:text-white"
            >
              <Plus className="h-3.5 w-3.5" />
              Tambah Profil
            </button>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-xs text-zinc-400">Nama Profil</label>
              <input
                type="text"
                value={active.name}
                onChange={(e) => updateActive({ name: e.target.value })}
                className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none focus:border-violet-500"
              />
            </div>

            <div>
              <label className="mb-1 block text-xs text-zinc-400">Tipe Provider</label>
              <select
                value={active.kind}
                onChange={(e) => {
                  const kind = e.target.value as ApiProviderKind
                  if (kind === 'agnes') {
                    updateActive({
                      kind,
                      baseUrl: 'https://apihub.agnes-ai.com/v1',
                      textModel: active.textModel.startsWith('agnes-')
                        ? active.textModel
                        : 'agnes-3.0-flash',
                      imageModel: active.imageModel.includes('agnes-image')
                        ? active.imageModel
                        : 'agnes-image-2.1-flash',
                      videoModel: active.videoModel || 'agnes-video-2.5',
                      imageEndpointMode: 'images-api',
                      textEndpointMode: active.textEndpointMode || 'chat-completions',
                    })
                    return
                  }
                  updateActive({
                    kind,
                    baseUrl:
                      kind === '9router'
                        ? 'http://localhost:20128/v1'
                        : kind === 'gemini'
                          ? 'https://generativelanguage.googleapis.com/v1beta'
                          : 'https://api.openai.com/v1',
                    imageEndpointMode: kind === 'gemini' ? 'gemini-native' : 'auto',
                  })
                }}
                className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none focus:border-violet-500"
              >
                <option value="agnes">Agnes AI (apihub.agnes-ai.com)</option>
                <option value="9router">9Router (OpenAI-Compatible Gateway)</option>
                <option value="openai-compatible">OpenAI-Compatible (OpenRouter / Custom)</option>
                <option value="gemini">Google Gemini API (Native)</option>
              </select>
            </div>
          </div>

          <div>
            <label className="mb-1 block text-xs text-zinc-400">Base URL Endpoint</label>
            <input
              type="url"
              value={active.baseUrl}
              onChange={(e) => updateActive({ baseUrl: e.target.value })}
              placeholder={
                agnesActive ? 'https://apihub.agnes-ai.com/v1' : 'http://localhost:20128/v1'
              }
              className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-100 outline-none focus:border-violet-500"
            />
            {agnesActive && (
              <p className="mt-1 text-[10px] text-zinc-500">
                Agnes AI Base URL: <span className="font-mono text-zinc-300">https://apihub.agnes-ai.com/v1</span>
              </p>
            )}
          </div>

          <div>
            <label className="mb-1 block text-xs text-zinc-400">
              API Key (Hanya disimpan di browser ini — tidak global)
            </label>
            <div className="flex gap-2">
              <input
                type={showKey ? 'text' : 'password'}
                value={active.apiKey}
                onChange={(e) => updateActive({ apiKey: e.target.value })}
                placeholder="Tempel API Key dari Agnes AI / 9Router / Gemini / OpenAI..."
                className="flex-1 rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-100 outline-none focus:border-violet-500"
              />
              <button
                type="button"
                onClick={() => setShowKey((s) => !s)}
                className="rounded-xl border border-zinc-700 bg-zinc-950 px-3 text-zinc-300 hover:bg-zinc-800"
                title={showKey ? 'Sembunyikan' : 'Tampilkan'}
              >
                {showKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </div>
            {active.apiKey.trim().startsWith('AIza') && active.kind !== 'gemini' && (
              <p className="mt-1.5 text-[11px] text-amber-300">
                Key Anda diawali <span className="font-mono">AIza...</span> (Google Gemini). Pilih tab profil{' '}
                <strong>Google Gemini API (BYOK)</strong> di atas atau ubah Tipe Provider ke <strong>Google Gemini API</strong>.
              </p>
            )}

            {/* Browser-only token storage controls */}
            <div className="mt-2.5 rounded-xl border border-zinc-800 bg-zinc-950/70 p-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-emerald-300">
                  <ShieldCheck className="h-3.5 w-3.5" />
                  Penyimpanan Token Browser (Bukan Global)
                </span>
                <button
                  type="button"
                  onClick={handleClearAllTokens}
                  className="inline-flex items-center gap-1 rounded-lg border border-red-500/30 bg-red-500/10 px-2 py-1 text-[11px] font-medium text-red-300 hover:bg-red-500/20"
                >
                  <Trash2 className="h-3 w-3" />
                  Hapus Semua Token
                </button>
              </div>
              <div className="mt-2 grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  onClick={() => setDraftScope('local')}
                  className={`rounded-lg border px-2.5 py-1.5 text-left text-[11px] transition ${
                    draftScope === 'local'
                      ? 'border-violet-500 bg-violet-500/15 text-violet-200'
                      : 'border-zinc-800 bg-zinc-900/60 text-zinc-400 hover:border-zinc-700'
                  }`}
                >
                  <div className="font-semibold">Browser Ini (Persisten)</div>
                  <div className="text-[10px] opacity-80">localStorage browser lokal</div>
                </button>
                <button
                  type="button"
                  onClick={() => setDraftScope('session')}
                  className={`rounded-lg border px-2.5 py-1.5 text-left text-[11px] transition ${
                    draftScope === 'session'
                      ? 'border-violet-500 bg-violet-500/15 text-violet-200'
                      : 'border-zinc-800 bg-zinc-900/60 text-zinc-400 hover:border-zinc-700'
                  }`}
                >
                  <div className="font-semibold">Tab Ini Saja (Sementara)</div>
                  <div className="text-[10px] opacity-80">sessionStorage, hilang saat tutup tab</div>
                </button>
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <label className="mb-1 block text-xs text-zinc-400">
                Model Teks (Prompt &amp; SVG)
              </label>
              <input
                type="text"
                value={active.textModel}
                onChange={(e) => updateActive({ textModel: e.target.value })}
                placeholder="agnes-3.0-flash"
                className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-100 outline-none focus:border-violet-500"
              />
            </div>

            <div>
              <label className="mb-1 block text-xs text-zinc-400">
                Model Gambar (Image Gen)
              </label>
              <input
                type="text"
                value={active.imageModel}
                onChange={(e) => updateActive({ imageModel: e.target.value })}
                placeholder="agnes-image-2.1-flash"
                className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-100 outline-none focus:border-violet-500"
              />
            </div>

            <div>
              <label className="mb-1 block text-xs text-zinc-400">
                Model Video (Video Gen)
              </label>
              <input
                type="text"
                value={active.videoModel || ''}
                onChange={(e) => updateActive({ videoModel: e.target.value })}
                placeholder="agnes-video-2.5"
                className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-100 outline-none focus:border-violet-500"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-xs text-zinc-400">Mode Endpoint Gambar</label>
              <select
                value={active.imageEndpointMode}
                onChange={(e) =>
                  updateActive({
                    imageEndpointMode: e.target.value as ApiProfile['imageEndpointMode'],
                  })
                }
                className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none focus:border-violet-500"
              >
                <option value="images-api">Khusus POST /v1/images/generations (Agnes / DALL-E)</option>
                <option value="auto">Otomatis (/images/generations lalu fallback Chat)</option>
                <option value="chat-multimodal">Khusus /v1/chat/completions (Image URL/Base64)</option>
                <option value="gemini-native">Khusus Gemini Native Image</option>
              </select>
            </div>

            {active.kind !== 'gemini' && (
              <div>
                <label className="mb-1 block text-xs text-zinc-400">Endpoint Model Teks</label>
                <select
                  value={active.textEndpointMode || 'chat-completions'}
                  onChange={(e) =>
                    updateActive({
                      textEndpointMode: e.target.value as AgnesTextEndpoint,
                    })
                  }
                  className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none focus:border-violet-500"
                >
                  <option value="chat-completions">POST /v1/chat/completions (OpenAI)</option>
                  <option value="responses">POST /v1/responses (Responses API)</option>
                  <option value="messages">POST /v1/messages (Anthropic Messages)</option>
                </select>
              </div>
            )}
          </div>

          {/* Test connection */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-800 bg-zinc-950/60 p-3">
            <button
              type="button"
              disabled={testing}
              onClick={runTest}
              className="inline-flex items-center gap-2 rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs font-medium text-zinc-100 hover:bg-zinc-700 disabled:opacity-50"
            >
              {testing ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <RefreshCw className="h-3.5 w-3.5" />
              )}
              Tes Koneksi &amp; Muat Semua Model
            </button>

            {draftProfiles.length > 1 && (
              <button
                type="button"
                onClick={removeActiveProfile}
                className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs text-rose-400 hover:bg-rose-500/10"
              >
                <Trash2 className="h-3.5 w-3.5" />
                Hapus Profil
              </button>
            )}
          </div>

          {testResult && (
            <div
              className={`rounded-xl border p-3 text-xs ${
                testResult.ok
                  ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200'
                  : 'border-rose-500/40 bg-rose-500/10 text-rose-200'
              }`}
            >
              <div className="flex items-start gap-2">
                {testResult.ok ? (
                  <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
                ) : (
                  <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                )}
                <span>{testResult.message}</span>
              </div>

              {testResult.models && testResult.models.length > 0 && (
                <div className="mt-3 space-y-2.5 border-t border-emerald-500/20 pt-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[11px] text-emerald-300">
                      Klik model untuk otomatis mengisi slot sesuai kategorinya, atau gunakan tombol TXT / IMG / VID:
                    </span>
                    <span className="rounded bg-zinc-950/80 px-2 py-0.5 text-[10px] text-zinc-300">
                      {testResult.usedFallback
                        ? 'Preset Agnes AI'
                        : testResult.fromCache
                          ? 'Cache Lokal'
                          : 'Live API'}
                    </span>
                  </div>

                  {/* Search & Category Filter */}
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                    <div className="relative flex-1">
                      <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
                      <input
                        type="text"
                        value={modelSearch}
                        onChange={(e) => setModelSearch(e.target.value)}
                        placeholder="Cari model (misal agnes-image, video, flash)..."
                        className="w-full rounded-lg border border-zinc-700 bg-zinc-950/90 py-1.5 pl-8 pr-2.5 text-[11px] text-zinc-100 outline-none focus:border-emerald-400"
                      />
                    </div>
                    <div className="flex flex-wrap gap-1">
                      {(
                        [
                          { id: 'all', label: 'Semua' },
                          { id: 'image', label: 'Gambar' },
                          { id: 'video', label: 'Video' },
                          { id: 'text', label: 'Teks' },
                          { id: 'decision', label: 'Sys1' },
                        ] as const
                      ).map((cat) => (
                        <button
                          key={cat.id}
                          type="button"
                          onClick={() => setCategoryFilter(cat.id)}
                          className={`rounded-md border px-2 py-1 text-[10px] font-medium transition ${
                            categoryFilter === cat.id
                              ? 'border-emerald-400 bg-emerald-500/20 text-emerald-100'
                              : 'border-zinc-700 bg-zinc-950/70 text-zinc-400 hover:text-zinc-200'
                          }`}
                        >
                          {cat.label} ({categoryCounts[cat.id] || 0})
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="max-h-48 space-y-1 overflow-y-auto pr-1">
                    {filteredModels.length === 0 ? (
                      <div className="py-2 text-center text-[11px] text-zinc-400">
                        Tidak ada model yang cocok dengan pencarian.
                      </div>
                    ) : (
                      filteredModels.map((m) => {
                        const badge = CATEGORY_BADGE[m.category]
                        const isSelected =
                          active.textModel === m.id ||
                          active.imageModel === m.id ||
                          active.videoModel === m.id
                        return (
                          <div
                            key={m.id}
                            className={`flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 ${
                              isSelected
                                ? 'border-emerald-400/60 bg-emerald-950/40'
                                : 'border-zinc-800 bg-zinc-950/70'
                            }`}
                          >
                            <button
                              type="button"
                              onClick={() => assignModelSmart(m)}
                              className="flex min-w-0 flex-1 items-center gap-2 text-left"
                              title="Klik untuk isi otomatis ke slot model yang sesuai"
                            >
                              <span
                                className={`shrink-0 rounded border px-1.5 py-0.5 font-mono text-[9px] font-semibold ${badge.cls}`}
                              >
                                {badge.label}
                              </span>
                              <span className="truncate font-mono text-[11px] text-zinc-100">
                                {m.id}
                              </span>
                            </button>
                            <div className="flex shrink-0 items-center gap-1">
                              <button
                                type="button"
                                onClick={() => updateActive({ textModel: m.id })}
                                className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                  active.textModel === m.id
                                    ? 'bg-sky-500 text-white'
                                    : 'bg-zinc-800 text-zinc-300 hover:bg-zinc-700'
                                }`}
                              >
                                TXT
                              </button>
                              <button
                                type="button"
                                onClick={() => updateActive({ imageModel: m.id })}
                                className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                  active.imageModel === m.id
                                    ? 'bg-violet-500 text-white'
                                    : 'bg-zinc-800 text-zinc-300 hover:bg-zinc-700'
                                }`}
                              >
                                IMG
                              </button>
                              <button
                                type="button"
                                onClick={() => updateActive({ videoModel: m.id })}
                                className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                  active.videoModel === m.id
                                    ? 'bg-fuchsia-500 text-white'
                                    : 'bg-zinc-800 text-zinc-300 hover:bg-zinc-700'
                                }`}
                              >
                                VID
                              </button>
                            </div>
                          </div>
                        )
                      })
                    )}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 border-t border-zinc-800 px-4 py-3 safe-pb">
          <button
            type="button"
            onClick={onClose}
            className="rounded-xl border border-zinc-700 px-4 py-2 text-xs font-medium text-zinc-300 hover:bg-zinc-800"
          >
            Batal
          </button>
          <button
            type="button"
            onClick={handleSave}
            className="rounded-xl bg-violet-600 px-4 py-2 text-xs font-semibold text-white hover:bg-violet-500"
          >
            Simpan &amp; Gunakan Profil Ini
          </button>
        </div>
      </div>
    </div>
  )
}
