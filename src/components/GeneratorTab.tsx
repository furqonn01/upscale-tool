import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowUpRight,
  BrainCircuit,
  Download,
  ExternalLink,
  Film,
  KeyRound,
  Loader2,
  PenTool,
  RefreshCw,
  Search,
  Sparkles,
  Square,
  Wand2,
} from 'lucide-react'
import {
  AGNES_FALLBACK_MODELS,
  categorizeModel,
  enhancePromptWithLlm,
  fetchProviderModels,
  generateImageWithProfile,
  generateSvgWithLlm,
  generateVideoWithProfile,
  getCachedProviderModels,
  isAgnesProvider,
  runDecisionWithSys1,
  svgMarkupToPngBlob,
} from '../engines/apiClient'
import type { ApiModelInfo, ApiProfile, ModelCategory } from '../types'
import { saveGalleryItem } from '../utils/storage'
import { YouTubeVideoPlayer } from './YouTubeVideoPlayer'

interface GeneratorTabProps {
  activeProfile: ApiProfile
  profiles: ApiProfile[]
  onSelectProfile: (id: string) => void
  onUpdateProfile: (updated: ApiProfile) => void
  onOpenSettings: () => void
  onSendToUpscaler: (blob: Blob, title: string) => void
  onGalleryUpdated: () => void
}

type GenMode = 'image-api' | 'video-api' | 'svg-nonvision' | 'decision-sys1'

interface GeneratedCard {
  id: string
  kind: 'image' | 'video' | 'decision'
  blob: Blob | null
  url?: string
  remoteUrl?: string
  svgMarkup?: string
  title: string
  modeLabel: string
  decisionAnswers?: Record<string, unknown>
  decisionRaw?: unknown
}

const STYLE_CHIPS = [
  'Photorealistic 8K Cinematic',
  'Anime Key Visual',
  '3D Pixar / Unreal Render',
  'Minimalist Vector Illustration',
  'Cyberpunk Neon Photography',
  'Watercolor Painting',
]

const DEFAULT_SYS1_QUESTIONS = JSON.stringify(
  {
    category: {
      type: 'choice',
      instructions: 'Classify the visual style or intent of the input state.',
      criteria: {
        photorealistic: 'Realistic photography or cinematic live action',
        illustration: '2D illustration, anime, or vector art',
        product: 'Product showcase or commercial design',
      },
    },
    needs_upscale: {
      type: 'noul',
      instructions: 'Estimate likelihood (0-1) that the output requires HD upscaling.',
    },
  },
  null,
  2
)

function targetCategoryForMode(mode: GenMode): ModelCategory {
  if (mode === 'image-api') return 'image'
  if (mode === 'video-api') return 'video'
  if (mode === 'decision-sys1') return 'decision'
  return 'text'
}

export function GeneratorTab({
  activeProfile,
  profiles,
  onSelectProfile,
  onUpdateProfile,
  onOpenSettings,
  onSendToUpscaler,
  onGalleryUpdated,
}: GeneratorTabProps) {
  const [genMode, setGenMode] = useState<GenMode>('image-api')
  const [rawIdea, setRawIdea] = useState('')
  const [prompt, setPrompt] = useState('')
  const [negativePrompt, setNegativePrompt] = useState(
    'blurry, lowres, jpeg artifacts, watermark, bad anatomy'
  )
  const [stylePreset, setStylePreset] = useState(STYLE_CHIPS[0])
  const [size, setSize] = useState<'1024x1024' | '1024x1792' | '1792x1024'>('1024x1024')
  const [batchCount, setBatchCount] = useState<1 | 2 | 4>(1)

  // Video options (Agnes POST /v1/videos + GET /agnesapi)
  const [videoSeconds, setVideoSeconds] = useState<'5' | '10'>('5')
  const [videoAspect, setVideoAspect] = useState<'16:9' | '9:16' | '1:1'>('16:9')
  const [videoResolution, setVideoResolution] = useState<'720P' | '1080P'>('720P')

  // Decision Sys1 options (Agnes POST /v1/systemone)
  const [decisionModel, setDecisionModel] = useState('agnes-sys1-1.0')
  const [sys1State, setSys1State] = useState('')
  const [sys1QuestionsJson, setSys1QuestionsJson] = useState(DEFAULT_SYS1_QUESTIONS)

  // Model Loader API state
  const [availableModels, setAvailableModels] = useState<ApiModelInfo[]>(() => {
    const cached = getCachedProviderModels(activeProfile)
    if (cached && cached.length > 0) return cached
    return isAgnesProvider(activeProfile) ? AGNES_FALLBACK_MODELS : []
  })
  const [modelsLoading, setModelsLoading] = useState(false)
  const [modelSourceNote, setModelSourceNote] = useState<string>('')
  const [modelSearch, setModelSearch] = useState('')

  const [enhancing, setEnhancing] = useState(false)
  const [generating, setGenerating] = useState(false)
  const [statusMsg, setStatusMsg] = useState<string | null>(null)
  const [progressPct, setProgressPct] = useState<number | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [results, setResults] = useState<GeneratedCard[]>([])

  const resultsRef = useRef<GeneratedCard[]>([])
  const activeAbortRef = useRef<AbortController | null>(null)

  useEffect(() => {
    resultsRef.current = results
  }, [results])

  useEffect(() => {
    return () => {
      activeAbortRef.current?.abort()
      for (const r of resultsRef.current) {
        if (r.url?.startsWith('blob:')) URL.revokeObjectURL(r.url)
      }
    }
  }, [])

  const loadModels = useCallback(
    async (forceRefresh = false, signal?: AbortSignal) => {
      const agnes = isAgnesProvider(activeProfile)
      const hasAuthOrLocal =
        Boolean(activeProfile.apiKey.trim()) || activeProfile.kind === '9router'

      if (!hasAuthOrLocal && !forceRefresh) {
        await Promise.resolve()
        if (signal?.aborted) return
        setAvailableModels(agnes ? AGNES_FALLBACK_MODELS : [])
        setModelSourceNote(
          agnes ? 'Preset Agnes AI (isi API Key untuk load model live)' : 'Isi API Key untuk load model'
        )
        return
      }

      if (forceRefresh) {
        setModelsLoading(true)
      }
      try {
        const res = await fetchProviderModels(activeProfile, {
          forceRefresh,
          signal,
          allowFallback: agnes,
        })
        if (signal?.aborted) return
        setAvailableModels(res.models)
        setModelSourceNote(
          res.usedFallback
            ? `Preset Agnes (${res.models.length})`
            : res.fromCache
              ? `Cache (${res.models.length} model)`
              : `Live API (${res.models.length} model)`
        )
      } catch (err) {
        if (signal?.aborted) return
        if (agnes) {
          setAvailableModels(AGNES_FALLBACK_MODELS)
          setModelSourceNote('Preset Agnes AI (gagal load live)')
        } else {
          setModelSourceNote(
            err instanceof Error ? err.message.slice(0, 80) : 'Gagal load model'
          )
        }
      } finally {
        if (!signal?.aborted) {
          setModelsLoading(false)
        }
      }
    },
    [activeProfile]
  )

  useEffect(() => {
    const ctrl = new AbortController()
    const timer = setTimeout(() => {
      void loadModels(false, ctrl.signal)
    }, 0)
    return () => {
      clearTimeout(timer)
      ctrl.abort()
    }
  }, [loadModels])

  const activeModelValue = useMemo(() => {
    if (genMode === 'image-api') return activeProfile.imageModel
    if (genMode === 'video-api') return activeProfile.videoModel || 'agnes-video-2.5'
    if (genMode === 'decision-sys1') return decisionModel
    return activeProfile.textModel
  }, [genMode, activeProfile, decisionModel])

  const setActiveModelValue = (nextModel: string) => {
    if (genMode === 'image-api') {
      onUpdateProfile({ ...activeProfile, imageModel: nextModel })
    } else if (genMode === 'video-api') {
      onUpdateProfile({ ...activeProfile, videoModel: nextModel })
    } else if (genMode === 'decision-sys1') {
      setDecisionModel(nextModel)
    } else {
      onUpdateProfile({ ...activeProfile, textModel: nextModel })
    }
  }

  const orderedModelsForMode = useMemo(() => {
    const targetCat = targetCategoryForMode(genMode)
    const q = modelSearch.trim().toLowerCase()
    const filtered = availableModels.filter((m) =>
      q ? m.id.toLowerCase().includes(q) : true
    )
    const primary = filtered.filter((m) => m.category === targetCat)
    const secondary = filtered.filter((m) => m.category !== targetCat)
    return { primary, secondary }
  }, [availableModels, genMode, modelSearch])

  const activeModelCategory = useMemo(
    () => categorizeModel(activeModelValue),
    [activeModelValue]
  )

  const expectedCategory = targetCategoryForMode(genMode)
  const hasModeMismatch =
    Boolean(activeModelValue.trim()) &&
    ((genMode === 'image-api' &&
      (activeModelCategory === 'video' || activeModelCategory === 'decision')) ||
      (genMode === 'video-api' &&
        (activeModelCategory === 'image' || activeModelCategory === 'decision')) ||
      (genMode === 'decision-sys1' && activeModelCategory !== 'decision'))

  const targetEndpointBadge = useMemo(() => {
    if (genMode === 'image-api') {
      if (activeProfile.kind === 'gemini' || activeProfile.imageEndpointMode === 'gemini-native') {
        return 'POST /v1beta/models/...:generateContent'
      }
      if (activeProfile.imageEndpointMode === 'chat-multimodal') {
        return 'POST /v1/chat/completions'
      }
      return 'POST /v1/images/generations'
    }
    if (genMode === 'video-api') {
      return 'POST /v1/videos + GET /agnesapi'
    }
    if (genMode === 'decision-sys1') {
      return 'POST /v1/systemone'
    }
    const ep = activeProfile.textEndpointMode || 'chat-completions'
    return ep === 'responses'
      ? 'POST /v1/responses'
      : ep === 'messages'
        ? 'POST /v1/messages'
        : 'POST /v1/chat/completions'
  }, [genMode, activeProfile.kind, activeProfile.imageEndpointMode, activeProfile.textEndpointMode])

  const handleEnhancePrompt = async () => {
    const idea = rawIdea.trim() || prompt.trim()
    if (!idea) {
      setErrorMsg('Tulis ide singkat dulu sebelum diracik.')
      return
    }
    setErrorMsg(null)
    setEnhancing(true)
    try {
      const enhanced = await enhancePromptWithLlm(activeProfile, idea, stylePreset)
      setPrompt(enhanced.prompt)
      setNegativePrompt(enhanced.negativePrompt)
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Gagal meracik prompt')
    } finally {
      setEnhancing(false)
    }
  }

  const handleCancelGeneration = () => {
    activeAbortRef.current?.abort()
  }

  const handleGenerate = async () => {
    setErrorMsg(null)

    if (genMode === 'decision-sys1') {
      const stateInput = sys1State.trim() || prompt.trim() || rawIdea.trim()
      if (!stateInput) {
        setErrorMsg('Masukkan teks State / skenario yang ingin dievaluasi oleh Agnes Sys1.')
        return
      }
      let parsedQuestions: Record<string, unknown>
      try {
        const qObj = JSON.parse(sys1QuestionsJson) as unknown
        if (!qObj || typeof qObj !== 'object' || Array.isArray(qObj)) {
          throw new Error('Questions harus berupa JSON object')
        }
        parsedQuestions = qObj as Record<string, unknown>
      } catch (err) {
        setErrorMsg(
          `Format JSON Questions tidak valid: ${err instanceof Error ? err.message : 'invalid JSON'}`
        )
        return
      }

      const ctrl = new AbortController()
      activeAbortRef.current = ctrl
      setGenerating(true)
      setProgressPct(null)
      setStatusMsg(`Menjalankan Agnes Sys1 (${decisionModel})...`)

      try {
        const res = await runDecisionWithSys1(activeProfile, {
          model: decisionModel,
          state: stateInput,
          questions: parsedQuestions,
          signal: ctrl.signal,
        })
        const card: GeneratedCard = {
          id: `sys1-${Date.now()}`,
          kind: 'decision',
          blob: null,
          title: stateInput.slice(0, 48),
          modeLabel: `Sys1 Decision (${res.model})`,
          decisionAnswers: res.answers,
          decisionRaw: res.raw,
        }
        setResults((prev) => [card, ...prev])
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : 'Gagal menjalankan Agnes Sys1')
      } finally {
        setGenerating(false)
        setStatusMsg(null)
        activeAbortRef.current = null
      }
      return
    }

    const finalPrompt = prompt.trim() || rawIdea.trim()
    if (!finalPrompt) {
      setErrorMsg('Masukkan prompt atau ide terlebih dahulu.')
      return
    }

    const ctrl = new AbortController()
    activeAbortRef.current = ctrl
    setGenerating(true)
    setProgressPct(null)

    if (genMode === 'video-api') {
      const videoModel = activeProfile.videoModel?.trim() || 'agnes-video-2.5'
      setStatusMsg(`Memulai pembuatan video via ${videoModel}...`)
      try {
        const res = await generateVideoWithProfile(
          activeProfile,
          `${finalPrompt}, ${stylePreset}`,
          {
            model: videoModel,
            seconds: videoSeconds,
            aspectRatio: videoAspect,
            resolution: videoResolution,
            signal: ctrl.signal,
            onProgress: (stage, pct) => {
              setStatusMsg(stage)
              if (typeof pct === 'number') setProgressPct(pct)
            },
          }
        )
        const url = res.blob ? URL.createObjectURL(res.blob) : res.remoteUrl
        const card: GeneratedCard = {
          id: `vid-${Date.now()}`,
          kind: 'video',
          blob: res.blob,
          url,
          remoteUrl: res.remoteUrl,
          title: `ai-video-${Date.now()}`,
          modeLabel: `${videoModel} (${res.usedMode})`,
        }
        setResults((prev) => [card, ...prev])

        if (res.blob) {
          await saveGalleryItem({
            id: card.id,
            kind: 'generated-video',
            title: finalPrompt.slice(0, 48),
            createdAt: Date.now(),
            mimeType: res.mimeType,
            blob: res.blob,
            meta: card.modeLabel,
          }).catch(() => undefined)
          onGalleryUpdated()
        }
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : 'Gagal generate video')
      } finally {
        setGenerating(false)
        setStatusMsg(null)
        setProgressPct(null)
        activeAbortRef.current = null
      }
      return
    }

    const count = genMode === 'svg-nonvision' ? 1 : batchCount
    const nextCards: GeneratedCard[] = []

    try {
      for (let i = 0; i < count; i++) {
        setStatusMsg(
          count > 1
            ? `Membuat gambar ${i + 1}/${count}...`
            : genMode === 'svg-nonvision'
              ? `Membuat ilustrasi vector SVG via ${activeProfile.textModel}...`
              : `Membuat gambar via ${activeProfile.imageModel}...`
        )

        if (genMode === 'svg-nonvision') {
          const [w, h] = size.split('x').map(Number)
          const svgMarkup = await generateSvgWithLlm(
            activeProfile,
            `${finalPrompt} (${stylePreset})`,
            w,
            h
          )
          const pngBlob = await svgMarkupToPngBlob(svgMarkup, w, h)
          const url = URL.createObjectURL(pngBlob)
          const card: GeneratedCard = {
            id: `svg-${Date.now()}-${i}`,
            kind: 'image',
            blob: pngBlob,
            url,
            svgMarkup,
            title: `vector-${Date.now()}`,
            modeLabel: `SVG Vector (${activeProfile.textModel})`,
          }
          nextCards.push(card)

          await saveGalleryItem({
            id: card.id,
            kind: 'generated-svg',
            title: finalPrompt.slice(0, 48),
            createdAt: Date.now(),
            mimeType: 'image/png',
            blob: pngBlob,
            width: w,
            height: h,
            meta: card.modeLabel,
          }).catch(() => undefined)
        } else {
          const res = await generateImageWithProfile(
            activeProfile,
            `${finalPrompt}, ${stylePreset}`,
            { size, negativePrompt, signal: ctrl.signal }
          )
          const url = res.blob ? URL.createObjectURL(res.blob) : res.remoteUrl
          const card: GeneratedCard = {
            id: `gen-${Date.now()}-${i}`,
            kind: 'image',
            blob: res.blob,
            url,
            remoteUrl: res.remoteUrl,
            title: `ai-gen-${Date.now()}-${i + 1}`,
            modeLabel: `${activeProfile.imageModel} (${res.usedMode})`,
          }
          nextCards.push(card)

          if (res.blob) {
            await saveGalleryItem({
              id: card.id,
              kind: 'generated-image',
              title: finalPrompt.slice(0, 48),
              createdAt: Date.now(),
              mimeType: res.mimeType,
              blob: res.blob,
              meta: card.modeLabel,
            }).catch(() => undefined)
          }
        }
      }

      setResults((prev) => [...nextCards, ...prev])
      onGalleryUpdated()
    } catch (err) {
      if (nextCards.length > 0) {
        setResults((prev) => [...nextCards, ...prev])
        onGalleryUpdated()
      }
      setErrorMsg(err instanceof Error ? err.message : 'Gagal generate gambar')
    } finally {
      setGenerating(false)
      setStatusMsg(null)
      activeAbortRef.current = null
    }
  }

  const downloadCard = (card: GeneratedCard, asSvg = false) => {
    const a = document.createElement('a')
    if (asSvg && card.svgMarkup) {
      const svgBlob = new Blob([card.svgMarkup], { type: 'image/svg+xml;charset=utf-8' })
      const url = URL.createObjectURL(svgBlob)
      a.href = url
      a.download = `${card.title}.svg`
      a.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
      return
    }
    if (!card.url) return
    a.href = card.url
    a.download = card.kind === 'video' ? `${card.title}.mp4` : `${card.title}.png`
    if (card.remoteUrl && !card.blob) {
      a.target = '_blank'
      a.rel = 'noopener noreferrer'
    }
    a.click()
  }

  return (
    <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
      {/* Left Prompt & Generator Controls */}
      <div className="space-y-4 lg:col-span-5">
        {/* Active Gateway & Model Loader Bar */}
        <div className="space-y-2.5 rounded-2xl border border-zinc-800 bg-zinc-900/70 p-3.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <span
                className={`h-2.5 w-2.5 shrink-0 rounded-full ${
                  activeProfile.apiKey.trim() || activeProfile.kind === '9router'
                    ? 'bg-emerald-400'
                    : 'bg-amber-400'
                }`}
              />
              <select
                value={activeProfile.id}
                onChange={(e) => onSelectProfile(e.target.value)}
                aria-label="Pilih Profil API"
                className="min-w-0 flex-1 rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-xs font-semibold text-zinc-100 outline-none focus:border-violet-500"
              >
                {profiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>
            <button
              type="button"
              onClick={onOpenSettings}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs font-medium text-zinc-100 hover:bg-zinc-700"
            >
              <KeyRound className="h-3.5 w-3.5 text-violet-400" />
              Atur Key
            </button>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-400">
            <span className="truncate font-mono">{modelSourceNote || 'Siap memuat model'}</span>
            <button
              type="button"
              disabled={modelsLoading}
              onClick={() => void loadModels(true)}
              className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-950 px-2 py-1 text-[11px] font-medium text-zinc-200 hover:border-violet-500 disabled:opacity-50"
            >
              <RefreshCw className={`h-3 w-3 ${modelsLoading ? 'animate-spin' : ''}`} />
              Muat Model API
            </button>
          </div>
        </div>

        <div className="space-y-4 rounded-2xl border border-zinc-800 bg-zinc-900/60 p-4">
          {/* Generation Mode */}
          <div>
            <label className="mb-2 block text-xs font-semibold uppercase tracking-wider text-zinc-400">
              Mode AI Generator
            </label>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setGenMode('image-api')}
                className={`rounded-xl border p-2.5 text-left transition ${
                  genMode === 'image-api'
                    ? 'border-violet-500 bg-violet-500/15 text-white'
                    : 'border-zinc-800 bg-zinc-950/50 text-zinc-400 hover:border-zinc-700'
                }`}
              >
                <div className="inline-flex items-center gap-1.5 text-xs font-semibold">
                  <Sparkles className="h-3.5 w-3.5 text-violet-400" />
                  Image Gen API
                </div>
                <div className="mt-0.5 text-[10px] opacity-80">
                  Agnes Image / DALL-E / Gemini
                </div>
              </button>

              <button
                type="button"
                onClick={() => setGenMode('video-api')}
                className={`rounded-xl border p-2.5 text-left transition ${
                  genMode === 'video-api'
                    ? 'border-fuchsia-500 bg-fuchsia-500/15 text-white'
                    : 'border-zinc-800 bg-zinc-950/50 text-zinc-400 hover:border-zinc-700'
                }`}
              >
                <div className="inline-flex items-center gap-1.5 text-xs font-semibold">
                  <Film className="h-3.5 w-3.5 text-fuchsia-400" />
                  Video Gen API
                </div>
                <div className="mt-0.5 text-[10px] opacity-80">
                  Agnes Video (/v1/videos)
                </div>
              </button>

              <button
                type="button"
                onClick={() => setGenMode('svg-nonvision')}
                className={`rounded-xl border p-2.5 text-left transition ${
                  genMode === 'svg-nonvision'
                    ? 'border-sky-500 bg-sky-500/15 text-white'
                    : 'border-zinc-800 bg-zinc-950/50 text-zinc-400 hover:border-zinc-700'
                }`}
              >
                <div className="inline-flex items-center gap-1.5 text-xs font-semibold">
                  <PenTool className="h-3.5 w-3.5 text-sky-400" />
                  Vector SVG (Teks)
                </div>
                <div className="mt-0.5 text-[10px] opacity-80">
                  Agnes 3.0 / 3.5 / semua LLM
                </div>
              </button>

              <button
                type="button"
                onClick={() => setGenMode('decision-sys1')}
                className={`rounded-xl border p-2.5 text-left transition ${
                  genMode === 'decision-sys1'
                    ? 'border-amber-500 bg-amber-500/15 text-white'
                    : 'border-zinc-800 bg-zinc-950/50 text-zinc-400 hover:border-zinc-700'
                }`}
              >
                <div className="inline-flex items-center gap-1.5 text-xs font-semibold">
                  <BrainCircuit className="h-3.5 w-3.5 text-amber-400" />
                  Decision (Sys1)
                </div>
                <div className="mt-0.5 text-[10px] opacity-80">
                  Agnes Sys1 (/v1/systemone)
                </div>
              </button>
            </div>
          </div>

          {/* Inline Model Selector & Endpoint Indicator */}
          <div className="space-y-2 rounded-xl border border-zinc-800 bg-zinc-950/60 p-3">
            <div className="flex items-center justify-between gap-2">
              <label className="text-xs font-medium text-zinc-300">
                Model Aktif ({expectedCategory.toUpperCase()})
              </label>
              <span className="rounded bg-zinc-900 px-2 py-0.5 font-mono text-[10px] text-violet-300">
                {targetEndpointBadge}
              </span>
            </div>

            {availableModels.length > 0 && (
              <div className="space-y-1.5">
                {availableModels.length > 8 && (
                  <div className="relative">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3 w-3 -translate-y-1/2 text-zinc-500" />
                    <input
                      type="text"
                      value={modelSearch}
                      onChange={(e) => setModelSearch(e.target.value)}
                      placeholder="Filter daftar model..."
                      className="w-full rounded-lg border border-zinc-800 bg-zinc-900 py-1 pl-7 pr-2 text-[11px] text-zinc-200 outline-none focus:border-violet-500"
                    />
                  </div>
                )}
                <select
                  value={
                    availableModels.some((m) => m.id === activeModelValue)
                      ? activeModelValue
                      : '__custom__'
                  }
                  onChange={(e) => {
                    if (e.target.value !== '__custom__') {
                      setActiveModelValue(e.target.value)
                    }
                  }}
                  className="w-full rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 font-mono text-xs text-zinc-100 outline-none focus:border-violet-500"
                >
                  <option value="__custom__">-- Custom / ketik manual di bawah --</option>
                  {orderedModelsForMode.primary.length > 0 && (
                    <optgroup label={`Direkomendasikan (${expectedCategory})`}>
                      {orderedModelsForMode.primary.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.id}
                          {m.isFallback ? ' (preset)' : ''}
                        </option>
                      ))}
                    </optgroup>
                  )}
                  {orderedModelsForMode.secondary.length > 0 && (
                    <optgroup label="Model Lainnya">
                      {orderedModelsForMode.secondary.map((m) => (
                        <option key={m.id} value={m.id}>
                          [{m.category}] {m.id}
                        </option>
                      ))}
                    </optgroup>
                  )}
                </select>
              </div>
            )}

            <input
              type="text"
              value={activeModelValue}
              onChange={(e) => setActiveModelValue(e.target.value)}
              placeholder="Atau ketik ID model manual..."
              className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 font-mono text-xs text-zinc-200 outline-none focus:border-violet-500"
            />

            {hasModeMismatch && (
              <div className="flex items-start justify-between gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-2 text-[11px] text-amber-200">
                <div className="flex items-start gap-1.5">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
                  <span>
                    Model <span className="font-mono">{activeModelValue}</span> bertipe{' '}
                    <strong>{activeModelCategory}</strong>, tidak cocok untuk mode ini.
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    if (activeModelCategory === 'video') setGenMode('video-api')
                    else if (activeModelCategory === 'decision') setGenMode('decision-sys1')
                    else if (activeModelCategory === 'image') setGenMode('image-api')
                  }}
                  className="shrink-0 rounded bg-amber-500/20 px-2 py-0.5 font-semibold text-amber-100 hover:bg-amber-500/30"
                >
                  Pindah Mode
                </button>
              </div>
            )}
          </div>

          {genMode === 'decision-sys1' ? (
            <div className="space-y-3">
              <div>
                <label className="mb-1 block text-xs text-zinc-400">
                  State / Konteks yang Dievaluasi
                </label>
                <textarea
                  rows={3}
                  value={sys1State}
                  onChange={(e) => setSys1State(e.target.value)}
                  placeholder="Contoh: User ingin membuat poster neon cyberpunk resolusi rendah menjadi 4K tajam..."
                  className="w-full rounded-xl border border-zinc-700 bg-zinc-950 p-3 text-xs text-zinc-100 outline-none focus:border-amber-500"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs text-zinc-400">
                  Questions Schema (JSON)
                </label>
                <textarea
                  rows={7}
                  value={sys1QuestionsJson}
                  onChange={(e) => setSys1QuestionsJson(e.target.value)}
                  className="w-full rounded-xl border border-zinc-700 bg-zinc-950 p-2.5 font-mono text-[11px] text-zinc-200 outline-none focus:border-amber-500"
                />
              </div>
            </div>
          ) : (
            <>
              {/* Non-vision Prompt Studio */}
              <div className="space-y-2 rounded-xl border border-zinc-800 bg-zinc-950/50 p-3">
                <label className="block text-xs font-medium text-zinc-300">
                  1. Ide Singkat (Bahasa Indonesia / Inggris)
                </label>
                <div className="flex flex-col gap-2 sm:flex-row">
                  <input
                    type="text"
                    value={rawIdea}
                    onChange={(e) => setRawIdea(e.target.value)}
                    placeholder="Contoh: Kucing oranye pakai jaket cyberpunk di Jakarta malam..."
                    className="flex-1 rounded-xl border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs text-zinc-100 outline-none focus:border-violet-500"
                  />
                  <button
                    type="button"
                    disabled={enhancing}
                    onClick={handleEnhancePrompt}
                    className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-violet-500/50 bg-violet-600/20 px-3 py-2 text-xs font-semibold text-violet-200 hover:bg-violet-600/30 disabled:opacity-50"
                  >
                    {enhancing ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Wand2 className="h-3.5 w-3.5" />
                    )}
                    Racik Prompt AI
                  </button>
                </div>
                <p className="text-[11px] text-zinc-500">
                  Memakai model teks ({activeProfile.textModel}) untuk menyusun prompt detail.
                </p>
              </div>

              {/* Style Chips */}
              <div>
                <label className="mb-1.5 block text-xs text-zinc-400">Gaya Visual</label>
                <div className="flex flex-wrap gap-1.5">
                  {STYLE_CHIPS.map((s) => (
                    <button
                      key={s}
                      type="button"
                      onClick={() => setStylePreset(s)}
                      className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition ${
                        stylePreset === s
                          ? 'border-violet-500 bg-violet-600 text-white'
                          : 'border-zinc-800 bg-zinc-950/60 text-zinc-400 hover:border-zinc-700'
                      }`}
                    >
                      {s}
                    </button>
                  ))}
                </div>
              </div>

              {/* Detailed Prompt */}
              <div>
                <label className="mb-1 block text-xs text-zinc-400">2. Prompt Akhir</label>
                <textarea
                  rows={3}
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                  placeholder="Tulis prompt lengkap di sini atau pakai tombol 'Racik Prompt AI' di atas..."
                  className="w-full rounded-xl border border-zinc-700 bg-zinc-950 p-3 text-xs text-zinc-100 outline-none focus:border-violet-500"
                />
              </div>

              {genMode === 'image-api' && (
                <div>
                  <label className="mb-1 block text-xs text-zinc-400">
                    Negative Prompt (Opsional)
                  </label>
                  <input
                    type="text"
                    value={negativePrompt}
                    onChange={(e) => setNegativePrompt(e.target.value)}
                    className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2 text-xs text-zinc-300 outline-none focus:border-violet-500"
                  />
                </div>
              )}

              {genMode === 'video-api' ? (
                <div className="grid grid-cols-3 gap-2">
                  <div>
                    <label className="mb-1 block text-xs text-zinc-400">Durasi</label>
                    <select
                      value={videoSeconds}
                      onChange={(e) => setVideoSeconds(e.target.value as '5' | '10')}
                      className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-2 py-2 text-xs text-zinc-200 outline-none focus:border-fuchsia-500"
                    >
                      <option value="5">5 detik</option>
                      <option value="10">10 detik</option>
                    </select>
                  </div>
                  <div>
                    <label className="mb-1 block text-xs text-zinc-400">Aspek</label>
                    <select
                      value={videoAspect}
                      onChange={(e) =>
                        setVideoAspect(e.target.value as '16:9' | '9:16' | '1:1')
                      }
                      className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-2 py-2 text-xs text-zinc-200 outline-none focus:border-fuchsia-500"
                    >
                      <option value="16:9">16:9</option>
                      <option value="9:16">9:16</option>
                      <option value="1:1">1:1</option>
                    </select>
                  </div>
                  <div>
                    <label className="mb-1 block text-xs text-zinc-400">Resolusi</label>
                    <select
                      value={videoResolution}
                      onChange={(e) => setVideoResolution(e.target.value as '720P' | '1080P')}
                      className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-2 py-2 text-xs text-zinc-200 outline-none focus:border-fuchsia-500"
                    >
                      <option value="720P">720P</option>
                      <option value="1080P">1080P</option>
                    </select>
                  </div>
                </div>
              ) : (
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="mb-1 block text-xs text-zinc-400">Rasio / Ukuran</label>
                    <select
                      value={size}
                      onChange={(e) =>
                        setSize(e.target.value as '1024x1024' | '1024x1792' | '1792x1024')
                      }
                      className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-2.5 py-2 text-xs text-zinc-200 outline-none focus:border-violet-500"
                    >
                      <option value="1024x1024">1:1 Persegi (1024×1024)</option>
                      <option value="1024x1792">9:16 HP / Story (1024×1792)</option>
                      <option value="1792x1024">16:9 Laptop / Banner (1792×1024)</option>
                    </select>
                  </div>

                  <div>
                    <label className="mb-1 block text-xs text-zinc-400">Jumlah Batch</label>
                    <div className="grid grid-cols-3 gap-1.5">
                      {([1, 2, 4] as const).map((n) => (
                        <button
                          key={n}
                          type="button"
                          disabled={genMode === 'svg-nonvision' && n > 1}
                          onClick={() => setBatchCount(n)}
                          className={`rounded-xl border py-2 text-xs font-semibold ${
                            (genMode === 'svg-nonvision' ? 1 : batchCount) === n
                              ? 'border-violet-500 bg-violet-600 text-white'
                              : 'border-zinc-800 bg-zinc-950/60 text-zinc-300 disabled:opacity-40'
                          }`}
                        >
                          {n}×
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              )}
            </>
          )}

          {generating && progressPct !== null && (
            <div className="space-y-1">
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
                <div
                  className="h-full bg-gradient-to-r from-violet-500 to-fuchsia-500 transition-all"
                  style={{ width: `${Math.max(4, Math.min(100, progressPct))}%` }}
                />
              </div>
            </div>
          )}

          {errorMsg && (
            <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-200">
              {errorMsg}
            </div>
          )}

          <div className="flex gap-2">
            <button
              type="button"
              disabled={generating}
              onClick={handleGenerate}
              className="flex flex-1 items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-violet-600 to-fuchsia-600 px-4 py-3 text-sm font-semibold text-white shadow-lg shadow-violet-600/20 transition hover:brightness-110 disabled:opacity-50"
            >
              {generating ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span className="truncate">{statusMsg || 'Generating...'}</span>
                </>
              ) : (
                <>
                  <Sparkles className="h-4 w-4" />
                  {genMode === 'video-api'
                    ? 'Generate Video (BYOK)'
                    : genMode === 'decision-sys1'
                      ? 'Evaluasi Decision Sys1'
                      : 'Generate Sekarang (BYOK)'}
                </>
              )}
            </button>

            {generating && (
              <button
                type="button"
                onClick={handleCancelGeneration}
                className="inline-flex items-center gap-1.5 rounded-xl border border-rose-500/40 bg-rose-500/15 px-3 py-3 text-xs font-semibold text-rose-200 hover:bg-rose-500/25"
                title="Batalkan"
              >
                <Square className="h-3.5 w-3.5 fill-current" />
                Batal
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Right Results Grid */}
      <div className="space-y-4 lg:col-span-7">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold text-zinc-200">
            Hasil Generate Sesi Ini ({results.length})
          </h3>
          <span className="text-xs text-zinc-500">Otomatis tersimpan di Galeri Lokal</span>
        </div>

        {results.length === 0 ? (
          <div className="flex min-h-[340px] flex-col items-center justify-center rounded-2xl border border-zinc-800 bg-zinc-900/40 p-6 text-center">
            <Sparkles className="mb-3 h-8 w-8 text-violet-400/70" />
            <p className="text-sm font-medium text-zinc-300">
              Belum ada hasil yang dibuat di sesi ini
            </p>
            <p className="mt-1 max-w-md text-xs text-zinc-500">
              Support penuh Agnes AI (<span className="font-mono">apihub.agnes-ai.com/v1</span>) untuk Image (<span className="font-mono">/images/generations</span>), Video (<span className="font-mono">/videos</span> + <span className="font-mono">/agnesapi</span>), Text, dan Sys1 Decision, plus 9Router &amp; Gemini.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            {results.map((card) => {
              if (card.kind === 'decision') {
                return (
                  <div
                    key={card.id}
                    className="col-span-1 space-y-3 rounded-2xl border border-amber-500/30 bg-zinc-900/80 p-4 sm:col-span-2"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-amber-300">
                        <BrainCircuit className="h-4 w-4" />
                        {card.modeLabel}
                      </span>
                      <span className="truncate text-[11px] text-zinc-400">{card.title}</span>
                    </div>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      {Object.entries(card.decisionAnswers || {}).map(([key, val]) => (
                        <div
                          key={key}
                          className="rounded-xl border border-zinc-800 bg-zinc-950/70 p-2.5"
                        >
                          <div className="font-mono text-[11px] font-semibold text-zinc-300">
                            {key}
                          </div>
                          <pre className="mt-1 whitespace-pre-wrap font-mono text-[11px] text-amber-200">
                            {JSON.stringify(val, null, 2)}
                          </pre>
                        </div>
                      ))}
                    </div>
                    <details className="text-[11px] text-zinc-400">
                      <summary className="cursor-pointer hover:text-zinc-200">
                        Lihat JSON Lengkap
                      </summary>
                      <pre className="mt-2 max-h-48 overflow-auto rounded-lg bg-zinc-950 p-2 font-mono text-[10px] text-zinc-300">
                        {JSON.stringify(card.decisionRaw, null, 2)}
                      </pre>
                    </details>
                  </div>
                )
              }

              if (card.kind === 'video') {
                return (
                  <div
                    key={card.id}
                    className="col-span-1 overflow-hidden rounded-2xl border border-zinc-800 bg-zinc-900/70 sm:col-span-2"
                  >
                    <div className="aspect-video bg-zinc-950">
                      {card.url ? (
                        <YouTubeVideoPlayer src={card.url} title={card.title} compact />
                      ) : (
                        <div className="flex h-full items-center justify-center text-xs text-zinc-400">
                          Video tersedia di URL eksternal
                        </div>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2 p-3">
                      <span className="truncate font-mono text-[11px] text-zinc-400">
                        {card.modeLabel}
                      </span>
                      <div className="flex items-center gap-1.5">
                        {card.url && (
                          <button
                            type="button"
                            onClick={() => downloadCard(card, false)}
                            className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-800 px-2.5 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-700"
                          >
                            <Download className="h-3.5 w-3.5" />
                            Unduh MP4
                          </button>
                        )}
                        {card.remoteUrl && (
                          <a
                            href={card.remoteUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-800 px-2.5 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-700"
                          >
                            <ExternalLink className="h-3.5 w-3.5" />
                            Buka URL
                          </a>
                        )}
                      </div>
                    </div>
                  </div>
                )
              }

              return (
                <div
                  key={card.id}
                  className="overflow-hidden rounded-2xl border border-zinc-800 bg-zinc-900/70"
                >
                  <div className="checkerboard-bg aspect-square overflow-hidden">
                    {card.url && (
                      <img
                        src={card.url}
                        alt={card.title}
                        className="h-full w-full object-contain"
                      />
                    )}
                  </div>
                  <div className="space-y-2 p-3">
                    <div className="flex items-center justify-between text-[11px] text-zinc-400">
                      <span className="truncate font-mono">{card.modeLabel}</span>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {card.blob && (
                        <button
                          type="button"
                          onClick={() => onSendToUpscaler(card.blob!, card.title)}
                          className="inline-flex flex-1 items-center justify-center gap-1 rounded-lg bg-violet-600 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-violet-500"
                        >
                          <ArrowUpRight className="h-3.5 w-3.5" />
                          HD-kan di Upscaler
                        </button>
                      )}
                      {card.url && (
                        <button
                          type="button"
                          onClick={() => downloadCard(card, false)}
                          className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-800 px-2.5 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-700"
                        >
                          <Download className="h-3.5 w-3.5" />
                          PNG
                        </button>
                      )}
                      {card.remoteUrl && !card.blob && (
                        <a
                          href={card.remoteUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-800 px-2.5 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-700"
                        >
                          <ExternalLink className="h-3.5 w-3.5" />
                          Buka URL
                        </a>
                      )}
                      {card.svgMarkup && (
                        <button
                          type="button"
                          onClick={() => downloadCard(card, true)}
                          className="inline-flex items-center gap-1 rounded-lg border border-sky-500/40 bg-sky-500/10 px-2.5 py-1.5 text-xs font-medium text-sky-200 hover:bg-sky-500/20"
                        >
                          SVG
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
