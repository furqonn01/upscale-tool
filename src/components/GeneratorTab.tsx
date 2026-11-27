import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowUpRight,
  BrainCircuit,
  Download,
  ExternalLink,
  FileUp,
  Film,
  KeyRound,
  Loader2,
  PenTool,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  Square,
  Trash2,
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
  upscaleImageWithProfile,
} from '../engines/apiClient'
import type {
  ApiModelInfo,
  ApiProfile,
  ByokUpscalePreset,
  ByokUpscaleResolution,
  GalleryItem,
  ModelCategory,
  TokenStorageScope,
} from '../types'
import { formatBytes } from '../utils/device'
import { saveGalleryItemChecked } from '../utils/storage'
import { BeforeAfterSlider } from './BeforeAfterSlider'
import { ByokApiSettingsPanel } from './ByokApiSettingsPanel'
import { YouTubeVideoPlayer } from './YouTubeVideoPlayer'

interface GeneratorTabProps {
  activeProfile: ApiProfile
  profiles: ApiProfile[]
  tokenScope: TokenStorageScope
  incomingByokImage: { blob: Blob; title: string; nonce: number } | null
  onSaveProfiles: (
    profiles: ApiProfile[],
    activeId: string,
    tokenScope: TokenStorageScope
  ) => void
  onSendToUpscaler: (blob: Blob, title: string) => void
  onGalleryUpdated: () => void
}

type StudioSubTab = 'generate' | 'upscale' | 'sys1' | 'settings'
type GenerateKind = 'image' | 'video' | 'svg'

interface GeneratedCard {
  id: string
  kind: 'image' | 'video'
  blob: Blob | null
  url?: string
  remoteUrl?: string
  svgMarkup?: string
  title: string
  modeLabel: string
}

interface Sys1ResultCard {
  id: string
  title: string
  model: string
  answers: Record<string, unknown>
  raw: unknown
}

const STYLE_OPTIONS = [
  { value: '', label: 'Sesuai Prompt (Bebas)' },
  { value: 'Photorealistic 8K Cinematic', label: 'Photorealistic 8K' },
  { value: 'Anime Key Visual', label: 'Anime Key Visual' },
  { value: '3D Pixar / Unreal Render', label: '3D Render' },
  { value: 'Minimalist Vector Illustration', label: 'Minimalist Vector' },
  { value: 'Cyberpunk Neon Photography', label: 'Cyberpunk Neon' },
  { value: 'Watercolor Painting', label: 'Watercolor' },
]

const UPSCALE_PRESETS: Array<{ id: ByokUpscalePreset; label: string; desc: string }> = [
  { id: 'hd-general', label: 'HD Tajam', desc: 'Restorasi umum & anti-blur' },
  { id: 'portrait', label: 'Wajah / Portrait', desc: 'Detail kulit, mata & rambut' },
  { id: 'anime', label: 'Anime / Ilustrasi', desc: 'Garis bersih & warna tajam' },
  { id: 'text-product', label: 'Teks / Produk', desc: 'Tulisan & detail produk jelas' },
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

function readImageDimensions(blob: Blob): Promise<{ w: number; h: number }> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob)
    const img = new Image()
    img.onload = () => {
      resolve({ w: img.naturalWidth || img.width, h: img.naturalHeight || img.height })
      URL.revokeObjectURL(url)
    }
    img.onerror = () => {
      resolve({ w: 0, h: 0 })
      URL.revokeObjectURL(url)
    }
    img.src = url
  })
}

// Simpan hasil ke galeri. Blob kosong (URL provider diblok CORS) -> simpan tautannya saja,
// dan error kuota/IndexedDB dilaporkan ke UI, bukan ditelan diam-diam.
async function persistToGallery(
  item: GalleryItem,
  onWarn: (msg: string) => void
): Promise<void> {
  if (!item.blob && !item.remoteUrl) return
  const err = await saveGalleryItemChecked(item)
  if (err) {
    onWarn(`Hasil tampil, tapi gagal disimpan ke galeri lokal: ${err}`)
    return
  }
  if (!item.blob) {
    onWarn(
      'Provider hanya mengembalikan URL gambar (unduhan diblok CORS). Tersimpan sebagai tautan, bukan file lokal.'
    )
  }
}

export function GeneratorTab({
  activeProfile,
  profiles,
  tokenScope,
  incomingByokImage,
  onSaveProfiles,
  onSendToUpscaler,
  onGalleryUpdated,
}: GeneratorTabProps) {
  const [studioTab, setStudioTab] = useState<StudioSubTab>('generate')
  const [genKind, setGenKind] = useState<GenerateKind>('image')

  // Simplified single prompt state
  const [prompt, setPrompt] = useState('')
  const [negativePrompt, setNegativePrompt] = useState(
    'blurry, lowres, jpeg artifacts, watermark, bad anatomy'
  )
  const [stylePreset, setStylePreset] = useState('')
  const [size, setSize] = useState<'1024x1024' | '1024x1792' | '1792x1024'>('1024x1024')
  const [batchCount, setBatchCount] = useState<1 | 2 | 4>(1)

  // Video options
  const [videoMode, setVideoMode] = useState<'text' | 'keyframe' | 'reference'>('text')
  const [videoFirstFrame, setVideoFirstFrame] = useState<File | null>(null)
  const [videoLastFrame, setVideoLastFrame] = useState<File | null>(null)
  const [videoRefImages, setVideoRefImages] = useState<File[]>([])
  const [videoSeconds, setVideoSeconds] = useState<'5' | '10'>('5')
  const [videoAspect, setVideoAspect] = useState<'16:9' | '9:16' | '1:1'>('16:9')
  const [videoResolution, setVideoResolution] = useState<'720P' | '1080P'>('720P')

  // Generate execution state
  const [enhancing, setEnhancing] = useState(false)
  const [generating, setGenerating] = useState(false)
  const [statusMsg, setStatusMsg] = useState<string | null>(null)
  const [progressPct, setProgressPct] = useState<number | null>(null)
  const [genError, setGenError] = useState<string | null>(null)
  const [results, setResults] = useState<GeneratedCard[]>([])

  // BYOK Upscale state
  const upscaleFileRef = useRef<HTMLInputElement>(null)
  const [upscaleSourceBlob, setUpscaleSourceBlob] = useState<Blob | null>(null)
  const [upscaleSourceName, setUpscaleSourceName] = useState('gambar')
  const [upscaleBeforeUrl, setUpscaleBeforeUrl] = useState<string | null>(null)
  const [upscaleSourceDims, setUpscaleSourceDims] = useState<{ w: number; h: number } | null>(null)
  const [upscaleAfterBlob, setUpscaleAfterBlob] = useState<Blob | null>(null)
  const [upscaleAfterUrl, setUpscaleAfterUrl] = useState<string | null>(null)
  const [upscaleAfterRemoteUrl, setUpscaleAfterRemoteUrl] = useState<string | null>(null)
  const [upscaleAfterDims, setUpscaleAfterDims] = useState<{ w: number; h: number } | null>(null)
  const [upscalePreset, setUpscalePreset] = useState<ByokUpscalePreset>('hd-general')
  const [upscaleResolution, setUpscaleResolution] = useState<ByokUpscaleResolution>('2K')
  const [upscaleInstruction, setUpscaleInstruction] = useState('')
  const [upscaling, setUpscaling] = useState(false)
  const [upscaleError, setUpscaleError] = useState<string | null>(null)
  const [upscaleUsedMode, setUpscaleUsedMode] = useState<string | null>(null)

  // Sys1 Decision state
  const [decisionModel, setDecisionModel] = useState('agnes-sys1-1.0')
  const [sys1State, setSys1State] = useState('')
  const [sys1QuestionsJson, setSys1QuestionsJson] = useState(DEFAULT_SYS1_QUESTIONS)
  const [sys1Running, setSys1Running] = useState(false)
  const [sys1Error, setSys1Error] = useState<string | null>(null)
  const [sys1Results, setSys1Results] = useState<Sys1ResultCard[]>([])

  // Model loader state
  const [availableModels, setAvailableModels] = useState<ApiModelInfo[]>(() => {
    const cached = getCachedProviderModels(activeProfile)
    if (cached && cached.length > 0) return cached
    return isAgnesProvider(activeProfile) ? AGNES_FALLBACK_MODELS : []
  })
  const [modelsLoading, setModelsLoading] = useState(false)
  const [modelSourceNote, setModelSourceNote] = useState<string>('')

  const resultsRef = useRef<GeneratedCard[]>([])
  const upscaleUrlsRef = useRef<{ before: string | null; after: string | null }>({
    before: null,
    after: null,
  })
  const activeAbortRef = useRef<AbortController | null>(null)
  const upscaleAbortRef = useRef<AbortController | null>(null)

  useEffect(() => {
    resultsRef.current = results
  }, [results])

  useEffect(() => {
    upscaleUrlsRef.current = { before: upscaleBeforeUrl, after: upscaleAfterUrl }
  }, [upscaleBeforeUrl, upscaleAfterUrl])

  useEffect(() => {
    return () => {
      activeAbortRef.current?.abort()
      upscaleAbortRef.current?.abort()
      for (const r of resultsRef.current) {
        if (r.url?.startsWith('blob:')) URL.revokeObjectURL(r.url)
      }
      if (upscaleUrlsRef.current.before?.startsWith('blob:')) {
        URL.revokeObjectURL(upscaleUrlsRef.current.before)
      }
      if (upscaleUrlsRef.current.after?.startsWith('blob:')) {
        URL.revokeObjectURL(upscaleUrlsRef.current.after)
      }
    }
  }, [])

  const updateActiveProfile = useCallback(
    (updated: ApiProfile) => {
      onSaveProfiles(
        profiles.map((p) => (p.id === updated.id ? updated : p)),
        activeProfile.id,
        tokenScope
      )
    },
    [profiles, activeProfile.id, tokenScope, onSaveProfiles]
  )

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
          agnes ? `Preset Agnes (${AGNES_FALLBACK_MODELS.length})` : 'Belum ada key'
        )
        return
      }

      if (forceRefresh) setModelsLoading(true)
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
              ? `Cache (${res.models.length})`
              : `Live (${res.models.length})`
        )
      } catch {
        if (signal?.aborted) return
        if (agnes) {
          setAvailableModels(AGNES_FALLBACK_MODELS)
          setModelSourceNote(`Preset Agnes (${AGNES_FALLBACK_MODELS.length})`)
        } else {
          setModelSourceNote('Gagal load model')
        }
      } finally {
        if (!signal?.aborted) setModelsLoading(false)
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

  const loadSourceForByokUpscale = useCallback(async (blob: Blob, title: string) => {
    const nextBeforeUrl = URL.createObjectURL(blob)
    const dims = await readImageDimensions(blob)
    setUpscaleBeforeUrl((prev) => {
      if (prev?.startsWith('blob:')) URL.revokeObjectURL(prev)
      return nextBeforeUrl
    })
    setUpscaleAfterUrl((prev) => {
      if (prev?.startsWith('blob:')) URL.revokeObjectURL(prev)
      return null
    })
    setUpscaleSourceBlob(blob)
    setUpscaleSourceName(title || 'foto')
    setUpscaleSourceDims(dims.w > 0 ? dims : null)
    setUpscaleAfterBlob(null)
    setUpscaleAfterRemoteUrl(null)
    setUpscaleAfterDims(null)
    setUpscaleUsedMode(null)
    setUpscaleError(null)
  }, [])

  useEffect(() => {
    if (!incomingByokImage) return
    const timer = setTimeout(() => {
      setStudioTab('upscale')
      void loadSourceForByokUpscale(incomingByokImage.blob, incomingByokImage.title)
    }, 0)
    return () => clearTimeout(timer)
  }, [incomingByokImage, loadSourceForByokUpscale])

  const needsApiKey = !activeProfile.apiKey.trim() && activeProfile.kind !== '9router'

  const activeGenModelValue = useMemo(() => {
    if (genKind === 'image') return activeProfile.imageModel
    if (genKind === 'video') return activeProfile.videoModel || 'agnes-video-2.5'
    return activeProfile.textModel
  }, [genKind, activeProfile])

  const setActiveGenModelValue = (nextModel: string) => {
    if (genKind === 'image') updateActiveProfile({ ...activeProfile, imageModel: nextModel })
    else if (genKind === 'video') updateActiveProfile({ ...activeProfile, videoModel: nextModel })
    else updateActiveProfile({ ...activeProfile, textModel: nextModel })
  }

  const expectedGenCategory: ModelCategory =
    genKind === 'image' ? 'image' : genKind === 'video' ? 'video' : 'text'

  const groupedGenModels = useMemo(() => {
    return {
      primary: availableModels.filter((m) => m.category === expectedGenCategory),
      secondary: availableModels.filter((m) => m.category !== expectedGenCategory),
    }
  }, [availableModels, expectedGenCategory])

  const imageModelsOnly = useMemo(
    () => ({
      primary: availableModels.filter((m) => m.category === 'image'),
      secondary: availableModels.filter((m) => m.category !== 'image'),
    }),
    [availableModels]
  )

  const activeModelCategory = useMemo(
    () => categorizeModel(activeGenModelValue),
    [activeGenModelValue]
  )

  const hasGenMismatch =
    Boolean(activeGenModelValue.trim()) &&
    ((genKind === 'image' &&
      (activeModelCategory === 'video' || activeModelCategory === 'decision')) ||
      (genKind === 'video' &&
        (activeModelCategory === 'image' || activeModelCategory === 'decision')))

  const activeGenEndpoint = useMemo(() => {
    if (genKind === 'image') {
      if (activeProfile.kind === 'gemini' || activeProfile.imageEndpointMode === 'gemini-native') {
        return 'POST :generateContent'
      }
      if (activeProfile.imageEndpointMode === 'chat-multimodal') {
        return 'POST /v1/chat/completions'
      }
      return 'POST /v1/images/generations'
    }
    if (genKind === 'video') return 'POST /v1/videos'
    const ep = activeProfile.textEndpointMode || 'chat-completions'
    return ep === 'responses'
      ? 'POST /v1/responses'
      : ep === 'messages'
        ? 'POST /v1/messages'
        : 'POST /v1/chat/completions'
  }, [genKind, activeProfile.kind, activeProfile.imageEndpointMode, activeProfile.textEndpointMode])

  const handleEnhancePrompt = async () => {
    const idea = prompt.trim()
    if (!idea) {
      setGenError('Tulis ide prompt dulu sebelum dipercantik.')
      return
    }
    setGenError(null)
    setEnhancing(true)
    try {
      const enhanced = await enhancePromptWithLlm(
        activeProfile,
        idea,
        stylePreset || 'High Detail'
      )
      setPrompt(enhanced.prompt)
      setNegativePrompt(enhanced.negativePrompt)
    } catch (err) {
      setGenError(err instanceof Error ? err.message : 'Gagal mempercantik prompt')
    } finally {
      setEnhancing(false)
    }
  }

  const handleGenerate = async () => {
    const basePrompt = prompt.trim()
    if (!basePrompt) {
      setGenError('Masukkan prompt terlebih dahulu.')
      return
    }
    const finalPrompt = stylePreset ? `${basePrompt}, ${stylePreset}` : basePrompt

    setGenError(null)
    const ctrl = new AbortController()
    activeAbortRef.current = ctrl
    setGenerating(true)
    setProgressPct(null)

    if (genKind === 'video') {
      const videoModel = activeProfile.videoModel?.trim() || 'agnes-video-2.5'
      setStatusMsg(`Memulai video (${videoModel})...`)
      try {
        const res = await generateVideoWithProfile(activeProfile, finalPrompt, {
          model: videoModel,
          mode: videoMode,
          firstFrame: videoFirstFrame,
          lastFrame: videoLastFrame,
          referenceImages: videoRefImages,
          seconds: videoSeconds,
          aspectRatio: videoAspect,
          resolution: videoResolution,
          signal: ctrl.signal,
          onProgress: (stage, pct) => {
            setStatusMsg(stage)
            if (typeof pct === 'number') setProgressPct(pct)
          },
        })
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
        await persistToGallery(
          {
            id: card.id,
            kind: 'generated-video',
            title: basePrompt.slice(0, 48),
            createdAt: Date.now(),
            mimeType: res.mimeType,
            blob: res.blob ?? undefined,
            remoteUrl: res.remoteUrl,
            meta: card.modeLabel,
          },
          (m) => setGenError(m)
        )
        onGalleryUpdated()
      } catch (err) {
        setGenError(err instanceof Error ? err.message : 'Gagal generate video')
      } finally {
        setGenerating(false)
        setStatusMsg(null)
        setProgressPct(null)
        activeAbortRef.current = null
      }
      return
    }

    const count = genKind === 'svg' ? 1 : batchCount
    const nextCards: GeneratedCard[] = []

    try {
      for (let i = 0; i < count; i++) {
        setStatusMsg(
          count > 1
            ? `Membuat gambar ${i + 1}/${count}...`
            : genKind === 'svg'
              ? `Membuat SVG (${activeProfile.textModel})...`
              : `Membuat gambar (${activeProfile.imageModel})...`
        )

        if (genKind === 'svg') {
          const [w, h] = size.split('x').map(Number)
          const svgMarkup = await generateSvgWithLlm(activeProfile, finalPrompt, w, h)
          const pngBlob = await svgMarkupToPngBlob(svgMarkup, w, h)
          const url = URL.createObjectURL(pngBlob)
          const card: GeneratedCard = {
            id: `svg-${Date.now()}-${i}`,
            kind: 'image',
            blob: pngBlob,
            url,
            svgMarkup,
            title: `vector-${Date.now()}`,
            modeLabel: `SVG (${activeProfile.textModel})`,
          }
          nextCards.push(card)
          await persistToGallery(
            {
              id: card.id,
              kind: 'generated-svg',
              title: basePrompt.slice(0, 48),
              createdAt: Date.now(),
              mimeType: 'image/png',
              blob: pngBlob,
              width: w,
              height: h,
              meta: card.modeLabel,
            },
            (m) => setGenError(m)
          )
        } else {
          const res = await generateImageWithProfile(activeProfile, finalPrompt, {
            size,
            negativePrompt,
            signal: ctrl.signal,
          })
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
          await persistToGallery(
            {
              id: card.id,
              kind: 'generated-image',
              title: basePrompt.slice(0, 48),
              createdAt: Date.now(),
              mimeType: res.mimeType,
              blob: res.blob ?? undefined,
              remoteUrl: res.remoteUrl,
              meta: card.modeLabel,
            },
            (m) => setGenError(m)
          )
        }
      }

      setResults((prev) => [...nextCards, ...prev])
      onGalleryUpdated()
    } catch (err) {
      if (nextCards.length > 0) {
        setResults((prev) => [...nextCards, ...prev])
        onGalleryUpdated()
      }
      setGenError(err instanceof Error ? err.message : 'Gagal generate gambar')
    } finally {
      setGenerating(false)
      setStatusMsg(null)
      activeAbortRef.current = null
    }
  }

  const handleRunByokUpscale = async () => {
    if (!upscaleSourceBlob) {
      setUpscaleError('Pilih gambar terlebih dahulu untuk di-upscale.')
      return
    }
    setUpscaleError(null)
    const ctrl = new AbortController()
    upscaleAbortRef.current = ctrl
    setUpscaling(true)

    try {
      const res = await upscaleImageWithProfile(activeProfile, upscaleSourceBlob, {
        preset: upscalePreset,
        resolution: upscaleResolution,
        customInstruction: upscaleInstruction,
        model: activeProfile.imageModel,
        signal: ctrl.signal,
      })

      const nextAfterUrl = res.blob ? URL.createObjectURL(res.blob) : res.remoteUrl || null
      setUpscaleAfterUrl((prev) => {
        if (prev?.startsWith('blob:')) URL.revokeObjectURL(prev)
        return nextAfterUrl
      })
      setUpscaleAfterBlob(res.blob)
      setUpscaleAfterRemoteUrl(res.remoteUrl || null)
      setUpscaleUsedMode(`${activeProfile.imageModel} • ${res.usedMode}`)

      const dims = res.blob ? await readImageDimensions(res.blob) : null
      setUpscaleAfterDims(dims && dims.w > 0 ? dims : null)
      await persistToGallery(
        {
          id: `byok-up-${Date.now()}`,
          kind: 'upscale-photo',
          title: `${upscaleSourceName} (BYOK ${upscaleResolution})`,
          createdAt: Date.now(),
          mimeType: res.mimeType,
          blob: res.blob ?? undefined,
          remoteUrl: res.remoteUrl,
          width: dims?.w || undefined,
          height: dims?.h || undefined,
          meta: `BYOK Upscale (${activeProfile.imageModel})`,
        },
        (m) => setUpscaleError(m)
      )
      onGalleryUpdated()
    } catch (err) {
      setUpscaleError(err instanceof Error ? err.message : 'Gagal upscale dengan BYOK key')
    } finally {
      setUpscaling(false)
      upscaleAbortRef.current = null
    }
  }

  const handleRunSys1 = async () => {
    const stateInput = sys1State.trim() || prompt.trim()
    if (!stateInput) {
      setSys1Error('Masukkan teks State yang ingin dievaluasi.')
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
      setSys1Error(
        `Format JSON Questions tidak valid: ${err instanceof Error ? err.message : 'invalid JSON'}`
      )
      return
    }

    setSys1Error(null)
    setSys1Running(true)
    try {
      const res = await runDecisionWithSys1(activeProfile, {
        model: decisionModel,
        state: stateInput,
        questions: parsedQuestions,
      })
      setSys1Results((prev) => [
        {
          id: `sys1-${Date.now()}`,
          title: stateInput.slice(0, 60),
          model: res.model,
          answers: res.answers,
          raw: res.raw,
        },
        ...prev,
      ])
    } catch (err) {
      setSys1Error(err instanceof Error ? err.message : 'Gagal menjalankan Agnes Sys1')
    } finally {
      setSys1Running(false)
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

  const downloadUpscaledByok = () => {
    if (!upscaleAfterUrl) return
    const a = document.createElement('a')
    a.href = upscaleAfterUrl
    a.download = `${upscaleSourceName.replace(/\.[^.]+$/, '')}-byok-${upscaleResolution}.png`
    if (upscaleAfterRemoteUrl && !upscaleAfterBlob) {
      a.target = '_blank'
      a.rel = 'noopener noreferrer'
    }
    a.click()
  }

  return (
    <div className="space-y-4">
      {/* Unified Compact Header Strip */}
      <div className="flex flex-col gap-3 rounded-2xl border border-zinc-800 bg-zinc-900/70 p-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className={`h-2.5 w-2.5 shrink-0 rounded-full ${
              needsApiKey ? 'bg-amber-400' : 'bg-emerald-400'
            }`}
          />
          <select
            value={activeProfile.id}
            onChange={(e) => onSaveProfiles(profiles, e.target.value, tokenScope)}
            aria-label="Pilih Profil BYOK"
            className="min-w-0 max-w-[230px] flex-1 rounded-xl border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-xs font-semibold text-zinc-100 outline-none focus:border-violet-500"
          >
            {profiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <button
            type="button"
            disabled={modelsLoading}
            onClick={() => void loadModels(true)}
            title="Muat ulang daftar model dari API"
            className="inline-flex items-center gap-1 rounded-xl border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-[11px] font-medium text-zinc-300 hover:border-violet-500 hover:text-white disabled:opacity-50"
          >
            <RefreshCw className={`h-3 w-3 ${modelsLoading ? 'animate-spin' : ''}`} />
            <span className="hidden sm:inline">{modelSourceNote || 'Muat Model'}</span>
          </button>
        </div>

        {/* Unified BYOK Sub-tabs */}
        <div className="flex flex-wrap gap-1 rounded-xl border border-zinc-800 bg-zinc-950/70 p-1">
          {(
            [
              { id: 'generate', label: 'Generate', icon: Sparkles },
              { id: 'upscale', label: 'Upscale AI', icon: Wand2 },
              { id: 'sys1', label: 'Sys1', icon: BrainCircuit },
              { id: 'settings', label: 'API & Model', icon: KeyRound },
            ] as const
          ).map((tab) => {
            const Icon = tab.icon
            const active = studioTab === tab.id
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setStudioTab(tab.id)}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                  active
                    ? 'bg-violet-600 text-white'
                    : 'text-zinc-400 hover:text-zinc-100'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{tab.label}</span>
                {tab.id === 'settings' && needsApiKey && (
                  <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />
                )}
              </button>
            )
          })}
        </div>
      </div>

      {/* Slim Key Notice */}
      {needsApiKey && studioTab !== 'settings' && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2 text-xs text-amber-200">
          <span>
            API Key untuk <strong>{activeProfile.name}</strong> belum diisi.
          </span>
          <button
            type="button"
            onClick={() => setStudioTab('settings')}
            className="rounded-lg bg-amber-500/20 px-2.5 py-1 text-[11px] font-semibold text-amber-100 hover:bg-amber-500/30"
          >
            Atur API Key
          </button>
        </div>
      )}

      {/* SUB-TAB 1: GENERATE */}
      {studioTab === 'generate' && (
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
          <div className="space-y-4 rounded-2xl border border-zinc-800 bg-zinc-900/60 p-4 lg:col-span-5">
            {/* Simple 3-type switcher */}
            <div className="grid grid-cols-3 gap-1.5 rounded-xl border border-zinc-800 bg-zinc-950/60 p-1">
              {(
                [
                  { id: 'image', label: 'Gambar', icon: Sparkles },
                  { id: 'video', label: 'Video', icon: Film },
                  { id: 'svg', label: 'Vector SVG', icon: PenTool },
                ] as const
              ).map((item) => {
                const Icon = item.icon
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setGenKind(item.id)}
                    className={`inline-flex items-center justify-center gap-1.5 rounded-lg py-2 text-xs font-semibold transition ${
                      genKind === item.id
                        ? 'bg-violet-600 text-white'
                        : 'text-zinc-400 hover:text-zinc-200'
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5" />
                    {item.label}
                  </button>
                )
              })}
            </div>

            {/* Compact Model Picker */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <label className="text-xs text-zinc-400">Model</label>
                <span className="rounded bg-zinc-950 px-2 py-0.5 font-mono text-[10px] text-violet-300">
                  {activeGenEndpoint}
                </span>
              </div>
              {availableModels.length > 0 ? (
                <select
                  value={
                    availableModels.some((m) => m.id === activeGenModelValue)
                      ? activeGenModelValue
                      : '__custom__'
                  }
                  onChange={(e) => {
                    if (e.target.value !== '__custom__') setActiveGenModelValue(e.target.value)
                  }}
                  className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-100 outline-none focus:border-violet-500"
                >
                  <option value="__custom__">Custom ({activeGenModelValue || 'ketik di opsi lanjutan'})</option>
                  {groupedGenModels.primary.length > 0 && (
                    <optgroup label={`Direkomendasikan (${expectedGenCategory})`}>
                      {groupedGenModels.primary.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.id}
                        </option>
                      ))}
                    </optgroup>
                  )}
                  {groupedGenModels.secondary.length > 0 && (
                    <optgroup label="Model Lainnya">
                      {groupedGenModels.secondary.map((m) => (
                        <option key={m.id} value={m.id}>
                          [{m.category}] {m.id}
                        </option>
                      ))}
                    </optgroup>
                  )}
                </select>
              ) : (
                <input
                  type="text"
                  value={activeGenModelValue}
                  onChange={(e) => setActiveGenModelValue(e.target.value)}
                  className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-100 outline-none focus:border-violet-500"
                />
              )}

              {hasGenMismatch && (
                <div className="flex items-center justify-between gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-200">
                  <span className="inline-flex items-center gap-1">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                    Model ini bertipe {activeModelCategory}.
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      if (activeModelCategory === 'video') setGenKind('video')
                      else if (activeModelCategory === 'decision') setStudioTab('sys1')
                      else if (activeModelCategory === 'image') setGenKind('image')
                    }}
                    className="rounded bg-amber-500/20 px-2 py-0.5 font-semibold text-amber-100"
                  >
                    Pindah
                  </button>
                </div>
              )}
            </div>

            {/* Single Prompt Box + Inline Enhance */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <label className="text-xs text-zinc-400">Prompt</label>
                <button
                  type="button"
                  disabled={enhancing}
                  onClick={handleEnhancePrompt}
                  className="inline-flex items-center gap-1 rounded-lg border border-violet-500/40 bg-violet-600/15 px-2.5 py-1 text-[11px] font-semibold text-violet-200 hover:bg-violet-600/25 disabled:opacity-50"
                >
                  {enhancing ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Wand2 className="h-3 w-3" />
                  )}
                  Percantik Prompt
                </button>
              </div>
              <textarea
                rows={4}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                placeholder="Deskripsikan gambar atau video yang ingin dibuat (Indonesia / Inggris)..."
                className="w-full rounded-xl border border-zinc-700 bg-zinc-950 p-3 text-xs text-zinc-100 outline-none focus:border-violet-500"
              />
            </div>

            {/* Compact Style + Size/Video Controls */}
            {genKind === 'video' ? (
              <div className="space-y-3">
                <div>
                  <label className="mb-1 block text-[11px] text-zinc-400">Mode Video</label>
                  <div className="grid grid-cols-3 gap-1.5">
                    {(
                      [
                        { id: 'text', label: 'Teks' },
                        { id: 'keyframe', label: 'Keyframe' },
                        { id: 'reference', label: 'Referensi' },
                      ] as const
                    ).map((m) => (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => setVideoMode(m.id)}
                        className={`rounded-xl border py-1.5 text-xs font-semibold transition ${
                          videoMode === m.id
                            ? 'border-fuchsia-500 bg-fuchsia-500/20 text-white'
                            : 'border-zinc-800 bg-zinc-950/60 text-zinc-400 hover:border-zinc-700'
                        }`}
                      >
                        {m.label}
                      </button>
                    ))}
                  </div>
                </div>

                {videoMode === 'keyframe' && (
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-2.5">
                      <div className="mb-1 flex items-center justify-between text-[11px] text-zinc-400">
                        <span>First Frame</span>
                        {videoFirstFrame && (
                          <button
                            type="button"
                            onClick={() => setVideoFirstFrame(null)}
                            className="text-rose-400 hover:underline"
                          >
                            Hapus
                          </button>
                        )}
                      </div>
                      <input
                        type="file"
                        accept="image/*"
                        onChange={(e) => setVideoFirstFrame(e.target.files?.[0] || null)}
                        className="w-full text-[11px] text-zinc-300 file:mr-2 file:rounded-lg file:border-0 file:bg-zinc-800 file:px-2 file:py-1 file:text-[11px] file:text-zinc-200"
                      />
                    </div>
                    <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-2.5">
                      <div className="mb-1 flex items-center justify-between text-[11px] text-zinc-400">
                        <span>Last Frame (Opsional)</span>
                        {videoLastFrame && (
                          <button
                            type="button"
                            onClick={() => setVideoLastFrame(null)}
                            className="text-rose-400 hover:underline"
                          >
                            Hapus
                          </button>
                        )}
                      </div>
                      <input
                        type="file"
                        accept="image/*"
                        onChange={(e) => setVideoLastFrame(e.target.files?.[0] || null)}
                        className="w-full text-[11px] text-zinc-300 file:mr-2 file:rounded-lg file:border-0 file:bg-zinc-800 file:px-2 file:py-1 file:text-[11px] file:text-zinc-200"
                      />
                    </div>
                  </div>
                )}

                {videoMode === 'reference' && (
                  <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-2.5">
                    <div className="mb-1 flex items-center justify-between text-[11px] text-zinc-400">
                      <span>Gambar Referensi ({videoRefImages.length}/4)</span>
                      {videoRefImages.length > 0 && (
                        <button
                          type="button"
                          onClick={() => setVideoRefImages([])}
                          className="text-rose-400 hover:underline"
                        >
                          Hapus Semua
                        </button>
                      )}
                    </div>
                    <input
                      type="file"
                      accept="image/*"
                      multiple
                      onChange={(e) =>
                        setVideoRefImages(Array.from(e.target.files || []).slice(0, 4))
                      }
                      className="w-full text-[11px] text-zinc-300 file:mr-2 file:rounded-lg file:border-0 file:bg-zinc-800 file:px-2 file:py-1 file:text-[11px] file:text-zinc-200"
                    />
                  </div>
                )}

                <div className="grid grid-cols-3 gap-2">
                  <div>
                    <label className="mb-1 block text-[11px] text-zinc-400">Durasi</label>
                    <select
                      value={videoSeconds}
                      onChange={(e) => setVideoSeconds(e.target.value as '5' | '10')}
                      className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-2 py-2 text-xs text-zinc-200 outline-none"
                    >
                      <option value="5">5 detik</option>
                      <option value="10">10 detik</option>
                    </select>
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] text-zinc-400">Aspek</label>
                    <select
                      value={videoAspect}
                      onChange={(e) => setVideoAspect(e.target.value as '16:9' | '9:16' | '1:1')}
                      className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-2 py-2 text-xs text-zinc-200 outline-none"
                    >
                      <option value="16:9">16:9</option>
                      <option value="9:16">9:16</option>
                      <option value="1:1">1:1</option>
                    </select>
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] text-zinc-400">Resolusi</label>
                    <select
                      value={videoResolution}
                      onChange={(e) => setVideoResolution(e.target.value as '720P' | '1080P')}
                      className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-2 py-2 text-xs text-zinc-200 outline-none"
                    >
                      <option value="720P">720P</option>
                      <option value="1080P">1080P</option>
                    </select>
                  </div>
                </div>
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label className="mb-1 block text-[11px] text-zinc-400">Gaya Visual</label>
                  <select
                    value={stylePreset}
                    onChange={(e) => setStylePreset(e.target.value)}
                    className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-2.5 py-2 text-xs text-zinc-200 outline-none"
                  >
                    {STYLE_OPTIONS.map((opt) => (
                      <option key={opt.label} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-zinc-400">Ukuran</label>
                  <select
                    value={size}
                    onChange={(e) =>
                      setSize(e.target.value as '1024x1024' | '1024x1792' | '1792x1024')
                    }
                    className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-2.5 py-2 text-xs text-zinc-200 outline-none"
                  >
                    <option value="1024x1024">1:1 Persegi</option>
                    <option value="1024x1792">9:16 Story</option>
                    <option value="1792x1024">16:9 Banner</option>
                  </select>
                </div>
              </div>
            )}

            {/* Collapsible Advanced Options */}
            <details className="rounded-xl border border-zinc-800 bg-zinc-950/50 px-3 py-2 text-xs">
              <summary className="inline-flex cursor-pointer items-center gap-1.5 font-medium text-zinc-400 hover:text-zinc-200">
                <SlidersHorizontal className="h-3.5 w-3.5" />
                Opsi Lanjutan (Batch, Negative Prompt, Model Manual)
              </summary>
              <div className="mt-3 space-y-2.5">
                <div>
                  <label className="mb-1 block text-[11px] text-zinc-400">ID Model Manual</label>
                  <input
                    type="text"
                    value={activeGenModelValue}
                    onChange={(e) => setActiveGenModelValue(e.target.value)}
                    className="w-full rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 font-mono text-xs text-zinc-100 outline-none"
                  />
                </div>
                {genKind === 'image' && (
                  <>
                    <div>
                      <label className="mb-1 block text-[11px] text-zinc-400">Negative Prompt</label>
                      <input
                        type="text"
                        value={negativePrompt}
                        onChange={(e) => setNegativePrompt(e.target.value)}
                        className="w-full rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-300 outline-none"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-[11px] text-zinc-400">Jumlah Batch</label>
                      <div className="grid grid-cols-3 gap-1.5">
                        {([1, 2, 4] as const).map((n) => (
                          <button
                            key={n}
                            type="button"
                            onClick={() => setBatchCount(n)}
                            className={`rounded-lg border py-1.5 text-xs font-semibold ${
                              batchCount === n
                                ? 'border-violet-500 bg-violet-600 text-white'
                                : 'border-zinc-800 bg-zinc-900 text-zinc-300'
                            }`}
                          >
                            {n}×
                          </button>
                        ))}
                      </div>
                    </div>
                  </>
                )}
              </div>
            </details>

            {generating && progressPct !== null && (
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
                <div
                  className="h-full bg-gradient-to-r from-violet-500 to-fuchsia-500 transition-all"
                  style={{ width: `${Math.max(4, Math.min(100, progressPct))}%` }}
                />
              </div>
            )}

            {genError && (
              <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-200">
                {genError}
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
                    {genKind === 'video' ? 'Buat Video' : 'Generate'}
                  </>
                )}
              </button>
              {generating && (
                <button
                  type="button"
                  onClick={() => activeAbortRef.current?.abort()}
                  className="inline-flex items-center gap-1 rounded-xl border border-rose-500/40 bg-rose-500/15 px-3 py-3 text-xs font-semibold text-rose-200"
                >
                  <Square className="h-3.5 w-3.5 fill-current" />
                  Batal
                </button>
              )}
            </div>
          </div>

          {/* Results Grid */}
          <div className="space-y-3 lg:col-span-7">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-zinc-200">
                Hasil ({results.length})
              </h3>
              <span className="text-xs text-zinc-500">Otomatis tersimpan di Galeri</span>
            </div>

            {results.length === 0 ? (
              <div className="flex min-h-[340px] flex-col items-center justify-center rounded-2xl border border-zinc-800 bg-zinc-900/40 p-6 text-center">
                <Sparkles className="mb-3 h-8 w-8 text-violet-400/70" />
                <p className="text-sm font-medium text-zinc-300">Siap Membuat Konten AI</p>
                <p className="mt-1 max-w-md text-xs text-zinc-500">
                  Tulis prompt di sebelah kiri untuk membuat gambar, video, atau SVG menggunakan API Key Anda sendiri.
                </p>
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                {results.map((card) =>
                  card.kind === 'video' ? (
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
                              MP4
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
                              URL
                            </a>
                          )}
                        </div>
                      </div>
                    </div>
                  ) : (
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
                        <div className="truncate font-mono text-[11px] text-zinc-400">
                          {card.modeLabel}
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {card.blob && (
                            <button
                              type="button"
                              onClick={() => {
                                setStudioTab('upscale')
                                void loadSourceForByokUpscale(card.blob!, card.title)
                              }}
                              className="inline-flex flex-1 items-center justify-center gap-1 rounded-lg bg-violet-600 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-violet-500"
                            >
                              <Wand2 className="h-3.5 w-3.5" />
                              Upscale BYOK
                            </button>
                          )}
                          {card.blob && (
                            <button
                              type="button"
                              onClick={() => onSendToUpscaler(card.blob!, card.title)}
                              className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-800 px-2 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-700"
                              title="Kirim ke Upscaler Lokal (WebGL/ONNX)"
                            >
                              <ArrowUpRight className="h-3.5 w-3.5" />
                              Lokal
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
                          {card.svgMarkup && (
                            <button
                              type="button"
                              onClick={() => downloadCard(card, true)}
                              className="inline-flex items-center gap-1 rounded-lg border border-sky-500/40 bg-sky-500/10 px-2 py-1.5 text-xs font-medium text-sky-200 hover:bg-sky-500/20"
                            >
                              SVG
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  )
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* SUB-TAB 2: BYOK AI UPSCALE */}
      {studioTab === 'upscale' && (
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
          <div className="space-y-4 rounded-2xl border border-zinc-800 bg-zinc-900/60 p-4 lg:col-span-5">
            <input
              ref={upscaleFileRef}
              type="file"
              accept="image/*"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0]
                if (file) {
                  void loadSourceForByokUpscale(file, file.name)
                }
                e.target.value = ''
              }}
            />

            {!upscaleSourceBlob ? (
              <button
                type="button"
                onClick={() => upscaleFileRef.current?.click()}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault()
                  const file = e.dataTransfer.files?.[0]
                  if (file && file.type.startsWith('image/')) {
                    void loadSourceForByokUpscale(file, file.name)
                  }
                }}
                className="flex w-full flex-col items-center justify-center rounded-2xl border-2 border-dashed border-zinc-700 bg-zinc-950/60 p-6 text-center transition hover:border-violet-500"
              >
                <FileUp className="mb-2 h-7 w-7 text-violet-400" />
                <span className="text-xs font-semibold text-zinc-200">
                  Pilih atau Tarik Foto ke Sini
                </span>
                <span className="mt-1 text-[11px] text-zinc-500">
                  Upscale &amp; restorasi HD memakai model API Key Anda
                </span>
              </button>
            ) : (
              <div className="flex items-center justify-between gap-2 rounded-xl border border-zinc-800 bg-zinc-950/70 p-3">
                <div className="min-w-0">
                  <div className="truncate text-xs font-semibold text-zinc-100">
                    {upscaleSourceName}
                  </div>
                  <div className="text-[11px] text-zinc-400">
                    {upscaleSourceDims ? `${upscaleSourceDims.w}×${upscaleSourceDims.h} • ` : ''}
                    {formatBytes(upscaleSourceBlob.size)}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => upscaleFileRef.current?.click()}
                    className="rounded-lg border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-[11px] font-medium text-zinc-200 hover:bg-zinc-700"
                  >
                    Ganti
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (upscaleBeforeUrl?.startsWith('blob:')) {
                        URL.revokeObjectURL(upscaleBeforeUrl)
                      }
                      if (upscaleAfterUrl?.startsWith('blob:')) {
                        URL.revokeObjectURL(upscaleAfterUrl)
                      }
                      setUpscaleSourceBlob(null)
                      setUpscaleBeforeUrl(null)
                      setUpscaleAfterBlob(null)
                      setUpscaleAfterUrl(null)
                      setUpscaleAfterRemoteUrl(null)
                      setUpscaleSourceDims(null)
                      setUpscaleAfterDims(null)
                      setUpscaleUsedMode(null)
                    }}
                    className="rounded-lg border border-zinc-800 p-1 text-zinc-400 hover:text-rose-400"
                    title="Hapus"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            )}

            {/* Image Model Selector for Upscale */}
            <div>
              <label className="mb-1 block text-xs text-zinc-400">Model Gambar BYOK</label>
              {availableModels.length > 0 ? (
                <select
                  value={
                    availableModels.some((m) => m.id === activeProfile.imageModel)
                      ? activeProfile.imageModel
                      : '__custom__'
                  }
                  onChange={(e) => {
                    if (e.target.value !== '__custom__') {
                      updateActiveProfile({ ...activeProfile, imageModel: e.target.value })
                    }
                  }}
                  className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-100 outline-none focus:border-violet-500"
                >
                  <option value="__custom__">Custom ({activeProfile.imageModel})</option>
                  {imageModelsOnly.primary.length > 0 && (
                    <optgroup label="Model Gambar">
                      {imageModelsOnly.primary.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.id}
                        </option>
                      ))}
                    </optgroup>
                  )}
                  {imageModelsOnly.secondary.length > 0 && (
                    <optgroup label="Model Lainnya">
                      {imageModelsOnly.secondary.map((m) => (
                        <option key={m.id} value={m.id}>
                          [{m.category}] {m.id}
                        </option>
                      ))}
                    </optgroup>
                  )}
                </select>
              ) : (
                <input
                  type="text"
                  value={activeProfile.imageModel}
                  onChange={(e) =>
                    updateActiveProfile({ ...activeProfile, imageModel: e.target.value })
                  }
                  className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-100 outline-none focus:border-violet-500"
                />
              )}
            </div>

            {/* Preset Restorasi */}
            <div>
              <label className="mb-1.5 block text-xs text-zinc-400">Preset Restorasi</label>
              <div className="grid grid-cols-2 gap-2">
                {UPSCALE_PRESETS.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => setUpscalePreset(p.id)}
                    className={`rounded-xl border p-2 text-left transition ${
                      upscalePreset === p.id
                        ? 'border-violet-500 bg-violet-500/15 text-white'
                        : 'border-zinc-800 bg-zinc-950/60 text-zinc-400 hover:border-zinc-700'
                    }`}
                  >
                    <div className="text-xs font-semibold">{p.label}</div>
                    <div className="text-[10px] opacity-80">{p.desc}</div>
                  </button>
                ))}
              </div>
            </div>

            {/* Target Resolution */}
            <div>
              <label className="mb-1.5 block text-xs text-zinc-400">Target Resolusi</label>
              <div className="grid grid-cols-3 gap-2">
                {(['1K', '2K', '4K'] as const).map((resOpt) => (
                  <button
                    key={resOpt}
                    type="button"
                    onClick={() => setUpscaleResolution(resOpt)}
                    className={`rounded-xl border py-2 text-xs font-semibold transition ${
                      upscaleResolution === resOpt
                        ? 'border-violet-500 bg-violet-600 text-white'
                        : 'border-zinc-800 bg-zinc-950/60 text-zinc-300 hover:border-zinc-700'
                    }`}
                  >
                    {resOpt === '2K' ? '2K (HD)' : resOpt === '4K' ? '4K (UHD)' : '1K'}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <label className="mb-1 block text-xs text-zinc-400">
                Instruksi Tambahan (Opsional)
              </label>
              <input
                type="text"
                value={upscaleInstruction}
                onChange={(e) => setUpscaleInstruction(e.target.value)}
                placeholder="Contoh: pertahankan warna asli, fokus tajamkan tulisan..."
                className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none focus:border-violet-500"
              />
            </div>

            {upscaleError && (
              <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-200">
                {upscaleError}
              </div>
            )}

            <div className="flex gap-2">
              <button
                type="button"
                disabled={upscaling || !upscaleSourceBlob}
                onClick={handleRunByokUpscale}
                className="flex flex-1 items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-violet-600 to-fuchsia-600 px-4 py-3 text-sm font-semibold text-white shadow-lg shadow-violet-600/20 transition hover:brightness-110 disabled:opacity-50"
              >
                {upscaling ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    Memproses BYOK HD...
                  </>
                ) : (
                  <>
                    <Wand2 className="h-4 w-4" />
                    Upscale dengan BYOK
                  </>
                )}
              </button>
              {upscaling && (
                <button
                  type="button"
                  onClick={() => upscaleAbortRef.current?.abort()}
                  className="inline-flex items-center gap-1 rounded-xl border border-rose-500/40 bg-rose-500/15 px-3 py-3 text-xs font-semibold text-rose-200"
                >
                  <Square className="h-3.5 w-3.5 fill-current" />
                  Batal
                </button>
              )}
            </div>
          </div>

          {/* Right Preview / Comparison */}
          <div className="space-y-3 lg:col-span-7">
            {!upscaleBeforeUrl ? (
              <div className="flex min-h-[360px] flex-col items-center justify-center rounded-2xl border border-zinc-800 bg-zinc-900/40 p-6 text-center">
                <Wand2 className="mb-3 h-8 w-8 text-violet-400/70" />
                <p className="text-sm font-medium text-zinc-300">Upscale AI via BYOK Key</p>
                <p className="mt-1 max-w-md text-xs text-zinc-500">
                  Upload gambar di sebelah kiri atau klik <strong>Upscale BYOK</strong> pada hasil Generate / Galeri untuk meningkatkan resolusi via Agnes AI, Gemini, atau OpenAI.
                </p>
              </div>
            ) : (
              <>
                <BeforeAfterSlider
                  beforeUrl={upscaleBeforeUrl}
                  afterUrl={upscaleAfterUrl}
                  beforeLabel={
                    upscaleSourceDims
                      ? `Asli (${upscaleSourceDims.w}×${upscaleSourceDims.h})`
                      : 'Asli'
                  }
                  afterLabel={
                    upscaleAfterDims
                      ? `BYOK HD (${upscaleAfterDims.w}×${upscaleAfterDims.h})`
                      : 'Hasil BYOK HD'
                  }
                />

                {upscaleAfterUrl && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-zinc-800 bg-zinc-900/70 p-3">
                    <span className="truncate font-mono text-[11px] text-zinc-400">
                      {upscaleUsedMode}
                      {upscaleAfterDims
                        ? ` • ${upscaleAfterDims.w}×${upscaleAfterDims.h}`
                        : ''}
                    </span>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={downloadUpscaledByok}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-violet-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-violet-500"
                      >
                        <Download className="h-3.5 w-3.5" />
                        Unduh HD
                      </button>
                      {upscaleAfterBlob && (
                        <button
                          type="button"
                          onClick={() => onSendToUpscaler(upscaleAfterBlob, upscaleSourceName)}
                          className="inline-flex items-center gap-1 rounded-xl border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-700"
                        >
                          <ArrowUpRight className="h-3.5 w-3.5" />
                          Upscaler Lokal
                        </button>
                      )}
                      {upscaleAfterRemoteUrl && !upscaleAfterBlob && (
                        <a
                          href={upscaleAfterRemoteUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 rounded-xl border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-700"
                        >
                          <ExternalLink className="h-3.5 w-3.5" />
                          Buka URL
                        </a>
                      )}
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      )}

      {/* SUB-TAB 3: AGNES SYS1 DECISION */}
      {studioTab === 'sys1' && (
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
          <div className="space-y-3 rounded-2xl border border-zinc-800 bg-zinc-900/60 p-4 lg:col-span-5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-zinc-200">Agnes Sys1 Decision</span>
              <span className="rounded bg-zinc-950 px-2 py-0.5 font-mono text-[10px] text-amber-300">
                POST /v1/systemone
              </span>
            </div>

            <div>
              <label className="mb-1 block text-xs text-zinc-400">Model Decision</label>
              <input
                type="text"
                value={decisionModel}
                onChange={(e) => setDecisionModel(e.target.value)}
                className="w-full rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-100 outline-none focus:border-amber-500"
              />
            </div>

            <div>
              <label className="mb-1 block text-xs text-zinc-400">State / Konteks</label>
              <textarea
                rows={3}
                value={sys1State}
                onChange={(e) => setSys1State(e.target.value)}
                placeholder="Contoh: User mengunggah foto buram dan ingin hasil lebih tajam untuk cetak..."
                className="w-full rounded-xl border border-zinc-700 bg-zinc-950 p-3 text-xs text-zinc-100 outline-none focus:border-amber-500"
              />
            </div>

            <div>
              <label className="mb-1 block text-xs text-zinc-400">Questions Schema (JSON)</label>
              <textarea
                rows={7}
                value={sys1QuestionsJson}
                onChange={(e) => setSys1QuestionsJson(e.target.value)}
                className="w-full rounded-xl border border-zinc-700 bg-zinc-950 p-2.5 font-mono text-[11px] text-zinc-200 outline-none focus:border-amber-500"
              />
            </div>

            {sys1Error && (
              <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-200">
                {sys1Error}
              </div>
            )}

            <button
              type="button"
              disabled={sys1Running}
              onClick={handleRunSys1}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-amber-600 px-4 py-2.5 text-xs font-semibold text-white hover:bg-amber-500 disabled:opacity-50"
            >
              {sys1Running ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Mengevaluasi...
                </>
              ) : (
                <>
                  <BrainCircuit className="h-4 w-4" />
                  Evaluasi Decision Sys1
                </>
              )}
            </button>
          </div>

          <div className="space-y-3 lg:col-span-7">
            {sys1Results.length === 0 ? (
              <div className="flex min-h-[320px] flex-col items-center justify-center rounded-2xl border border-zinc-800 bg-zinc-900/40 p-6 text-center">
                <BrainCircuit className="mb-3 h-8 w-8 text-amber-400/70" />
                <p className="text-sm font-medium text-zinc-300">Agnes Sys1 Decision</p>
                <p className="mt-1 max-w-md text-xs text-zinc-500">
                  Evaluasi kondisi dan dapatkan keputusan terstruktur dari endpoint <span className="font-mono">/v1/systemone</span>.
                </p>
              </div>
            ) : (
              sys1Results.map((item) => (
                <div
                  key={item.id}
                  className="space-y-3 rounded-2xl border border-amber-500/30 bg-zinc-900/80 p-4"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-xs font-semibold text-amber-300">
                      {item.model}
                    </span>
                    <span className="truncate text-[11px] text-zinc-400">{item.title}</span>
                  </div>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {Object.entries(item.answers).map(([k, v]) => (
                      <div
                        key={k}
                        className="rounded-xl border border-zinc-800 bg-zinc-950/70 p-2.5"
                      >
                        <div className="font-mono text-[11px] font-semibold text-zinc-300">
                          {k}
                        </div>
                        <pre className="mt-1 whitespace-pre-wrap font-mono text-[11px] text-amber-200">
                          {JSON.stringify(v, null, 2)}
                        </pre>
                      </div>
                    ))}
                  </div>
                  <details className="text-[11px] text-zinc-400">
                    <summary className="cursor-pointer hover:text-zinc-200">
                      JSON Lengkap
                    </summary>
                    <pre className="mt-2 max-h-48 overflow-auto rounded-lg bg-zinc-950 p-2 font-mono text-[10px] text-zinc-300">
                      {JSON.stringify(item.raw, null, 2)}
                    </pre>
                  </details>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* SUB-TAB 4: API & MODEL SETTINGS (INLINE) */}
      {studioTab === 'settings' && (
        <ByokApiSettingsPanel
          profiles={profiles}
          activeId={activeProfile.id}
          tokenScope={tokenScope}
          onSave={onSaveProfiles}
          onModelsRefreshed={(models) => {
            setAvailableModels(models)
            setModelSourceNote(`Live (${models.length})`)
          }}
        />
      )}
    </div>
  )
}
