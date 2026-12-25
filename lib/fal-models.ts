import { cleanExtras3d, type Extras3d } from './model3d'

// Comprehensive model registry with accurate parameters per model
// Based on official fal.ai documentation

export type ModelCategory = 'image' | 'video' | '3d'
export type InputType = 'text' | 'image' | 'video'

export interface ModelConfig {
  id: string
  name: string
  falModel: string
  editModel?: string            // fal endpoint to use when a reference image is supplied
  imageParam?: 'image_url' | 'image_urls' | 'start_image_url'  // how the reference image is passed (default image_url)
  // Takes a black-and-white PNG the size of the input image: white may change,
  // black stays exactly as it is (Nano Banana 3). Sent only with an input image.
  maskParam?: 'mask_url'
  // Reference-image support (subject/style refs, distinct from first/end frame):
  referenceParam?: 'image_urls' | 'elements' | 'input_image_urls' | 'subject_reference_image_url' | 'reference_image_urls'
  referenceModel?: string       // separate endpoint for references (omit if refs ride the editModel, e.g. Kling v3 elements)
  referenceCite?: '@Image' | '@Element'  // prompt citation token the model needs (auto-appended)
  // The referenceModel endpoint also takes the first/last frame, so a wired
  // frame and @-folder references can go in the same job (Kling 4.0). Without
  // it the two are separate modes and the video node asks the user to pick.
  referenceTakesFrames?: boolean
  // Models that take AUDIO as a real input (a file fal fetches), as opposed to
  // `supportsAudio`, which only says the model can GENERATE sound. Naming the
  // field here is what makes the video node draw an audio handle at all.
  // Kling 2.6 is deliberately not listed: its audio path converts a clip into
  // a fal voice_id rather than sending the file as an input field.
  audioParam?: 'reference_audio_urls'
  // 3D models: pictures of the object from other sides, one per named view,
  // on top of the front picture. Lists the view names the endpoint knows.
  views?: string[]
  // 3D models: how many polygons to aim for.
  faceCounts?: number[]
  defaultFaceCount?: number
  category: ModelCategory
  inputTypes: InputType[]
  aspectRatios: string[]
  durations?: string[]          // Only for video models
  resolutions?: string[]        // Optional resolution control
  // Optional quality control (GPT Image 2: low / medium / high). Price moves
  // with it far more than with resolution — see lib/fal-cost.ts.
  // For 3D models this is what comes back: 'textured' or 'geometry'.
  qualities?: string[]
  defaultQuality?: string
  supportsAudio?: boolean       // For video models with sound generation
  supportsLoop?: boolean        // For video models with loop option
  // True when the model declares 'text' in inputTypes but a prompt is
  // not required to run it. Used by Topaz: empty prompt → plug-n-play
  // endpoint, filled prompt → creative endpoint. Submit-route validation
  // skips the "prompt required" check when this is set.
  optionalPrompt?: boolean
  defaultAspectRatio: string
  defaultDuration?: string
  defaultResolution?: string
  description: string
}

// When the user switches model, keep whatever they had set if the new model
// offers the same option, otherwise fall back to that model's default. Saves
// re-picking 1080p / 16:9 / 10s on every model change. Exact-match only:
// '1080p' carries between video models, '2K' between image models, and
// anything the new model doesn't list falls back to its default.
export function carrySetting(
  previous: string | undefined,
  options: string[] | undefined,
  fallback: string | undefined,
): string {
  if (previous && options?.includes(previous)) return previous
  return fallback || ''
}

// ============================================
// MODEL REGISTRY - Accurate specs per model
// ============================================

export const FAL_MODELS: ModelConfig[] = [
  // ===== IMAGE MODELS =====
  
  {
    id: 'nano-banana-2',
    name: 'Nano Banana 2',
    falModel: 'fal-ai/nano-banana-2',
    editModel: 'fal-ai/nano-banana-2/edit',
    imageParam: 'image_urls',
    category: 'image',
    inputTypes: ['text', 'image'],
    // Supports extreme aspect ratios
    aspectRatios: ['auto', '21:9', '16:9', '3:2', '4:3', '5:4', '1:1', '4:5', '3:4', '2:3', '9:16', '4:1', '1:4', '8:1', '1:8'],
    resolutions: ['0.5K', '1K', '2K', '4K'],
    defaultAspectRatio: 'auto',
    defaultResolution: '1K',
    description: 'Fast multimodal with extreme aspect ratio support'
  },
  
  {
    id: 'nano-banana-pro',
    name: 'Nano Banana Pro',
    falModel: 'fal-ai/nano-banana-pro',
    editModel: 'fal-ai/nano-banana-pro/edit',
    imageParam: 'image_urls',
    category: 'image',
    inputTypes: ['text', 'image'],
    aspectRatios: ['auto', '21:9', '16:9', '3:2', '4:3', '5:4', '1:1', '4:5', '3:4', '2:3', '9:16'],
    resolutions: ['1K', '2K', '4K'],
    defaultAspectRatio: '1:1',
    defaultResolution: '1K',
    description: 'Higher quality multimodal generation'
  },

  // Nano Banana 3 (Google, 8 Dec 2026), on fal under google/ rather than
  // fal-ai/. Endpoint IDs and inputs checked against fal's OpenAPI. Up to 8K;
  // edits take an optional mask (white = may change, black = kept as is).
  // Billed by tokens: see lib/fal-cost.ts.
  {
    id: 'nano-banana-3',
    name: 'Nano Banana 3',
    falModel: 'google/nano-banana-3',
    editModel: 'google/nano-banana-3/edit',
    imageParam: 'image_urls',
    maskParam: 'mask_url',
    category: 'image',
    inputTypes: ['text', 'image'],
    aspectRatios: ['auto', '21:9', '16:9', '3:2', '4:3', '5:4', '1:1', '4:5', '3:4', '2:3', '9:16', '4:1', '1:4', '8:1', '1:8'],
    resolutions: ['1K', '2K', '4K', '8K'],
    defaultAspectRatio: 'auto',
    defaultResolution: '1K',
    description: 'Google’s newest: precise edits that leave the rest alone, masks, transparent backgrounds, up to 8K'
  },
  
  {
    id: 'flux-schnell',
    name: 'FLUX Schnell',
    falModel: 'fal-ai/flux/schnell',
    category: 'image',
    inputTypes: ['text'],
    aspectRatios: ['21:9', '16:9', '4:3', '3:2', '1:1', '2:3', '3:4', '9:16'],
    defaultAspectRatio: '16:9',
    description: 'Fast 12B flow transformer, 4 steps'
  },
  
  {
    id: 'flux-dev',
    name: 'FLUX Dev',
    falModel: 'fal-ai/flux/dev',
    editModel: 'fal-ai/flux/dev/image-to-image',
    imageParam: 'image_url',
    category: 'image',
    inputTypes: ['text', 'image'],
    aspectRatios: ['21:9', '16:9', '4:3', '3:2', '1:1', '2:3', '3:4', '9:16'],
    defaultAspectRatio: '16:9',
    description: 'High quality 12B model, 28 steps'
  },

  {
    id: 'kling-o1',
    name: 'Kling o1',
    falModel: 'fal-ai/kling-image/o1',
    editModel: 'fal-ai/kling-image/o1',
    imageParam: 'image_urls',
    category: 'image',
    inputTypes: ['text', 'image'],
    aspectRatios: ['auto', '21:9', '16:9', '4:3', '3:2', '1:1', '2:3', '3:4', '9:16'],
    resolutions: ['1K', '2K'],
    defaultAspectRatio: 'auto',
    defaultResolution: '1K',
    description: 'Precise image edits with multi-image reference'
  },

  // ===== 2026 IMAGE MODELS =====
  // Added based on the fal.ai 2026 directory + best-of-2026 articles.
  // GPT Image 2 / FLUX.2 Pro / Ideogram v4 are the three image models
  // that consistently rank above everything else in current benchmarks.

  // GPT Image 2.6 (Nov 2026) comes in two variants on the same rate card:
  // Flare is the fast everyday model, Sunburst trades speed for finer detail
  // and steadier edits. Sizes, qualities and inputs work like GPT Image 2,
  // plus two higher quality levels (xhigh, max).
  {
    id: 'gpt-image-2.6-flare',
    name: 'GPT Image 2.6 Flare',
    falModel: 'openai/gpt-image-2.6/flare/text-to-image',
    editModel: 'openai/gpt-image-2.6/flare/edit',
    imageParam: 'image_urls',
    category: 'image',
    inputTypes: ['text', 'image'],
    aspectRatios: ['16:9', '4:3', '1:1', '3:4', '9:16'],
    resolutions: ['1K', '2K', '4K'],
    qualities: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultQuality: 'high',
    defaultAspectRatio: '4:3',
    defaultResolution: '2K',
    description: 'OpenAI\'s newest image model, fast version — crisp typography and quick edits. Up to 4K.'
  },

  {
    id: 'gpt-image-2.6-sunburst',
    name: 'GPT Image 2.6 Sunburst',
    falModel: 'openai/gpt-image-2.6/sunburst/text-to-image',
    editModel: 'openai/gpt-image-2.6/sunburst/edit',
    imageParam: 'image_urls',
    category: 'image',
    inputTypes: ['text', 'image'],
    aspectRatios: ['16:9', '4:3', '1:1', '3:4', '9:16'],
    resolutions: ['1K', '2K', '4K'],
    qualities: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultQuality: 'high',
    defaultAspectRatio: '4:3',
    defaultResolution: '2K',
    description: 'OpenAI\'s newest image model, precision version — the finest detail and most consistent edits. Up to 4K.'
  },

  {
    id: 'gpt-image-2',
    name: 'GPT Image 2',
    falModel: 'openai/gpt-image-2',
    editModel: 'openai/gpt-image-2/edit',
    imageParam: 'image_urls',
    category: 'image',
    inputTypes: ['text', 'image'],
    aspectRatios: ['16:9', '4:3', '1:1', '3:4', '9:16'],
    // Real output resolution tiers (mapped to image_size {w,h} in buildModelInput,
    // up to fal's 3840px / ~8.3MP ceiling).
    resolutions: ['1K', '2K', '4K'],
    // OpenAI's quality levels. Medium costs about a quarter of high.
    qualities: ['low', 'medium', 'high'],
    defaultQuality: 'high',
    defaultAspectRatio: '4:3',
    defaultResolution: '2K',
    description: 'OpenAI\'s top image model — extreme detail, fine typography. Up to 4K.'
  },

  // Seedream 5.5 (ByteDance, Nov 2026). Endpoint IDs and inputs checked against
  // fal's OpenAPI. Output size is exact pixels (see buildModelInput); wired
  // images and @-folder refs go to /edit as image_urls (fal keeps the last 10).
  {
    id: 'seedream-5.5',
    name: 'Seedream 5.5',
    falModel: 'bytedance/seedream/v5.5/text-to-image',
    editModel: 'bytedance/seedream/v5.5/edit',
    imageParam: 'image_urls',
    category: 'image',
    inputTypes: ['text', 'image'],
    aspectRatios: ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'],
    resolutions: ['1K', '2K'],
    defaultAspectRatio: '1:1',
    defaultResolution: '2K',
    description: 'ByteDance’s newest image model — strong text and realism, steady over many rounds of edits'
  },

  {
    id: 'flux-2-pro',
    name: 'FLUX.2 [pro]',
    falModel: 'fal-ai/flux-2-pro',
    category: 'image',
    inputTypes: ['text'],
    aspectRatios: ['21:9', '16:9', '4:3', '3:2', '1:1', '2:3', '3:4', '9:16'],
    defaultAspectRatio: '16:9',
    description: 'Black Forest Labs FLUX.2 — 4MP output, character consistency'
  },

  {
    id: 'ideogram-v4',
    name: 'Ideogram v4',
    falModel: 'ideogram/v4',
    category: 'image',
    inputTypes: ['text'],
    aspectRatios: ['16:9', '4:3', '1:1', '3:4', '9:16'],
    resolutions: ['TURBO', 'BALANCED', 'QUALITY'],
    defaultAspectRatio: '1:1',
    defaultResolution: 'BALANCED',
    description: 'Best-in-class for text-heavy images — logos, posters, signage'
  },

  // ===== VIDEO MODELS =====
  
  {
    id: 'seedance-1.5',
    name: 'Seedance 1.5',
    falModel: 'fal-ai/bytedance/seedance/v1.5/pro/text-to-video',
    editModel: 'fal-ai/bytedance/seedance/v1.5/pro/image-to-video',
    category: 'video',
    inputTypes: ['text', 'image'],
    aspectRatios: ['16:9', '9:16', '1:1'],
    durations: ['4s', '5s', '6s', '7s', '8s', '9s', '10s', '11s', '12s'],
    resolutions: ['480p', '720p', '1080p'],
    supportsAudio: false,
    defaultAspectRatio: '16:9',
    defaultDuration: '5s',
    defaultResolution: '720p',
    description: 'ByteDance cinematic video, 4-12s'
  },
  
  {
    id: 'seedance-2.0',
    name: 'Seedance 2.0',
    falModel: 'bytedance/seedance-2.0/text-to-video',
    editModel: 'bytedance/seedance-2.0/image-to-video',
    referenceModel: 'bytedance/seedance-2.0/reference-to-video',
    referenceParam: 'image_urls',
    referenceCite: '@Image',
    category: 'video',
    inputTypes: ['text', 'image'],
    aspectRatios: ['auto', '21:9', '16:9', '4:3', '1:1', '3:4', '9:16'],
    durations: ['auto', '4s', '5s', '6s', '7s', '8s', '9s', '10s', '11s', '12s', '13s', '14s', '15s'],
    resolutions: ['480p', '720p', '1080p'],
    supportsAudio: true,  // Native audio support!
    defaultAspectRatio: '16:9',
    defaultDuration: '5s',
    defaultResolution: '720p',
    description: 'Native audio, multi-shot editing, 4-15s'
  },

  {
    id: 'seedance-2.5',
    name: 'Seedance 2.5',
    // Endpoint IDs verified against fal's OpenAPI (Sept 2026). Same three
    // modes as 2.0; the /pro/ variants fal lists are empty placeholders.
    falModel: 'bytedance/seedance-2.5/text-to-video',
    editModel: 'bytedance/seedance-2.5/image-to-video',
    referenceModel: 'bytedance/seedance-2.5/reference-to-video',
    referenceParam: 'image_urls',
    referenceCite: '@Image',
    category: 'video',
    inputTypes: ['text', 'image'],
    aspectRatios: ['auto', '21:9', '16:9', '4:3', '1:1', '3:4', '9:16'],
    // fal accepts every whole second from 4 to 30 (plus auto). The list is
    // stepped past 15s so the dropdown stays usable.
    durations: ['auto', '4s', '5s', '6s', '7s', '8s', '9s', '10s', '11s', '12s', '13s', '14s', '15s', '18s', '20s', '24s', '25s', '30s'],
    resolutions: ['480p', '720p', '1080p'],
    supportsAudio: true,
    defaultAspectRatio: '16:9',
    defaultDuration: '5s',
    defaultResolution: '720p',
    description: 'Native audio, single-shot up to 30s, 50 multimodal refs'
  },
  
  {
    id: 'kling-1.0',
    name: 'Kling 1.0',
    falModel: 'fal-ai/kling-video/v1/standard/text-to-video',
    editModel: 'fal-ai/kling-video/v1/standard/image-to-video',
    category: 'video',
    inputTypes: ['text', 'image'],
    aspectRatios: ['16:9', '9:16', '1:1'],
    durations: ['5s', '10s'],
    supportsAudio: false,
    defaultAspectRatio: '16:9',
    defaultDuration: '5s',
    description: 'Kuaishou original video model'
  },

  {
    id: 'kling-1.5',
    name: 'Kling 1.5',
    falModel: 'fal-ai/kling-video/v1.5/pro/text-to-video',
    editModel: 'fal-ai/kling-video/v1.5/pro/image-to-video',
    category: 'video',
    inputTypes: ['text', 'image'],
    aspectRatios: ['16:9', '9:16', '1:1'],
    durations: ['5s', '10s'],
    supportsAudio: false,
    defaultAspectRatio: '16:9',
    defaultDuration: '5s',
    description: 'Improved motion and quality'
  },

  {
    id: 'kling-1.6',
    name: 'Kling 1.6',
    falModel: 'fal-ai/kling-video/v1.6/standard/text-to-video',
    editModel: 'fal-ai/kling-video/v1.6/standard/image-to-video',
    referenceModel: 'fal-ai/kling-video/v1.6/pro/elements',
    referenceParam: 'input_image_urls',
    referenceCite: '@Element',
    category: 'video',
    inputTypes: ['text', 'image'],
    aspectRatios: ['16:9', '9:16', '1:1'],
    durations: ['5s', '10s'],
    supportsAudio: false,
    defaultAspectRatio: '16:9',
    defaultDuration: '5s',
    description: 'Enhanced standard quality'
  },

  {
    id: 'kling-2.6',
    name: 'Kling 2.6 Pro',
    // Image-to-video only (no text-to-video variant). The "pro" tier is
    // the only one documented for v2.6 on fal as of June 2026.
    falModel: 'fal-ai/kling-video/v2.6/pro/image-to-video',
    editModel: 'fal-ai/kling-video/v2.6/pro/image-to-video',
    imageParam: 'start_image_url',
    category: 'video',
    inputTypes: ['text', 'image'],
    aspectRatios: [],          // Inherits from input image.
    durations: ['5s', '10s'],  // String enum on fal side ("5"/"10").
    supportsAudio: true,       // Native audio + voice control. Default ON server-side.
    defaultAspectRatio: '16:9',
    defaultDuration: '5s',
    description: 'Cinematic visuals, fluid motion, native audio + voice control'
  },

  {
    // Motion transfer: the character in the wired IMAGE performs the actions in
    // the wired reference VIDEO. Distinct endpoint from i2v — takes both an
    // image (subject) and a video (motion). No aspect/duration params; output
    // length follows the reference video.
    id: 'kling-2.6-motion-control-pro',
    name: 'Kling 2.6 Motion Control',
    falModel: 'fal-ai/kling-video/v2.6/pro/motion-control',
    editModel: 'fal-ai/kling-video/v2.6/pro/motion-control',
    category: 'video',
    inputTypes: ['text', 'image', 'video'],
    aspectRatios: [],
    durations: [],
    optionalPrompt: true,
    defaultAspectRatio: '16:9',
    description: 'Motion transfer — your subject image performs the actions from a reference video. Wire an image (who) + a video (the motion).'
  },

  {
    id: 'kling-3.0-standard',
    name: 'Kling 3.0',
    falModel: 'fal-ai/kling-video/v3/standard/text-to-video',
    editModel: 'fal-ai/kling-video/v3/standard/image-to-video',
    imageParam: 'start_image_url',
    referenceParam: 'elements',
    referenceCite: '@Element',
    category: 'video',
    inputTypes: ['text', 'image'],
    aspectRatios: ['16:9', '9:16', '1:1'],
    durations: ['3s', '4s', '5s', '6s', '7s', '8s', '9s', '10s', '11s', '12s', '13s', '14s', '15s'],
    supportsAudio: true,
    defaultAspectRatio: '16:9',
    defaultDuration: '5s',
    description: 'Top-tier cinematic with native audio, multi-shot'
  },

  {
    id: 'kling-3.0-pro',
    name: 'Kling 3.0 Pro',
    falModel: 'fal-ai/kling-video/v3/pro/text-to-video',
    editModel: 'fal-ai/kling-video/v3/pro/image-to-video',
    imageParam: 'start_image_url',
    referenceParam: 'elements',
    referenceCite: '@Element',
    category: 'video',
    inputTypes: ['text', 'image'],
    aspectRatios: ['16:9', '9:16', '1:1'],
    durations: ['3s', '4s', '5s', '6s', '7s', '8s', '9s', '10s', '11s', '12s', '13s', '14s', '15s'],
    supportsAudio: true,
    defaultAspectRatio: '16:9',
    defaultDuration: '5s',
    description: 'Enhanced pro version with multi-shot and element support'
  },

  {
    id: 'kling-3.0-4k',
    name: 'Kling 3.0 4K',
    falModel: 'fal-ai/kling-video/v3/4k/text-to-video',
    editModel: 'fal-ai/kling-video/v3/4k/image-to-video',
    imageParam: 'start_image_url',
    category: 'video',
    inputTypes: ['text', 'image'],
    aspectRatios: ['16:9', '9:16', '1:1'],
    durations: ['3s', '4s', '5s', '6s', '7s', '8s', '9s', '10s', '11s', '12s', '13s', '14s', '15s'],
    resolutions: ['4K'],
    supportsAudio: true,
    defaultAspectRatio: '16:9',
    defaultDuration: '5s',
    defaultResolution: '4K',
    description: 'Native 4K resolution, top-tier quality'
  },

  // Kling 4.0 (Oct 2026) lives under its own fal namespace (kling/v4/...), not
  // fal-ai/kling-video. Endpoint IDs and inputs checked against fal's OpenAPI
  // (Nov 2026). Text, image and reference modes; references go to
  // reference-to-video as elements (up to 7, cited @Element1...), and that
  // endpoint also accepts the first/last frame. The schema has no sound
  // switch, so there's no audio toggle. 4.0 runs 3-30s at 720p/1080p; Flash is
  // the cheaper 720p version, 3-20s.
  {
    id: 'kling-4.0',
    name: 'Kling 4.0',
    falModel: 'kling/v4/text-to-video',
    editModel: 'kling/v4/image-to-video',
    referenceModel: 'kling/v4/reference-to-video',
    referenceTakesFrames: true,
    imageParam: 'start_image_url',
    referenceParam: 'elements',
    referenceCite: '@Element',
    category: 'video',
    inputTypes: ['text', 'image'],
    aspectRatios: ['16:9', '9:16', '1:1', '21:9'],
    durations: ['3s', '4s', '5s', '6s', '7s', '8s', '9s', '10s', '11s', '12s', '13s', '14s', '15s', '20s', '25s', '30s'],
    resolutions: ['720p', '1080p'],
    defaultAspectRatio: '16:9',
    defaultDuration: '5s',
    defaultResolution: '1080p',
    description: "Kling's newest model: up to 30s at 1080p, multi-shot, up to 7 characters"
  },

  {
    id: 'kling-4.0-flash',
    name: 'Kling 4.0 Flash',
    falModel: 'kling/v4/flash/text-to-video',
    editModel: 'kling/v4/flash/image-to-video',
    referenceModel: 'kling/v4/flash/reference-to-video',
    referenceTakesFrames: true,
    imageParam: 'start_image_url',
    referenceParam: 'elements',
    referenceCite: '@Element',
    category: 'video',
    inputTypes: ['text', 'image'],
    aspectRatios: ['16:9', '9:16', '1:1', '21:9'],
    durations: ['3s', '4s', '5s', '6s', '7s', '8s', '9s', '10s', '11s', '12s', '13s', '14s', '15s', '20s'],
    resolutions: ['720p'],
    defaultAspectRatio: '16:9',
    defaultDuration: '5s',
    defaultResolution: '720p',
    description: 'Faster, cheaper Kling 4.0 at 720p, up to 20s'
  },

  // Kling o1 — FIRST-FRAME-LAST-FRAME video model. There's no
  // text-to-video or reference-to-video endpoint; the ONLY working
  // path is image-to-video. Wire a start image into image-in (required),
  // optionally wire an end image into end-frame-in, type a prompt
  // describing the transition, submit.
  //
  // The prompt can use `@Image1` to reference the start frame and
  // `@Image2` for the end frame, but most prompts just describe the
  // transition naturally — fal handles both forms.
  //
  // Duration is a STRING enum ("3" through "10"), unlike the integer
  // duration Kling 1.x/3.x use; buildModelInput's kling-o1 branch
  // sends the string form.
  {
    id: 'kling-o1-video',
    name: 'Kling o1',
    // Same endpoint for both falModel and editModel — there's no
    // text-only variant. Users who skip the start frame get a fal-side
    // "image required" error surfaced in the jobs panel.
    falModel: 'fal-ai/kling-video/o1/image-to-video',
    editModel: 'fal-ai/kling-video/o1/image-to-video',
    imageParam: 'start_image_url',
    category: 'video',
    inputTypes: ['text', 'image'],
    aspectRatios: [],  // Inherits from input image (300px min, 0.4:1 to 2.5:1)
    durations: ['3s', '4s', '5s', '6s', '7s', '8s', '9s', '10s'],
    supportsAudio: false,
    defaultAspectRatio: '16:9',
    defaultDuration: '5s',
    description: 'First-frame → last-frame interpolation with prompted transition'
  },

  {
    id: 'minimax-hailuo',
    name: 'MiniMax Hailuo',
    falModel: 'fal-ai/minimax/video-01',
    editModel: 'fal-ai/minimax/video-01/image-to-video',
    category: 'video',
    inputTypes: ['text', 'image'],
    aspectRatios: [],  // No aspect ratio control
    durations: ['6s'],  // Fixed duration
    supportsAudio: false,
    defaultAspectRatio: '16:9',
    defaultDuration: '6s',
    description: 'MiniMax Hailuo AI video, fixed 6s'
  },
  
  {
    id: 'minimax-hailuo-2.3',
    name: 'MiniMax Hailuo 2.3',
    falModel: 'fal-ai/minimax/hailuo-2.3/standard/text-to-video',
    editModel: 'fal-ai/minimax/hailuo-2.3/standard/image-to-video',
    category: 'video',
    inputTypes: ['text', 'image'],
    aspectRatios: [],  // No aspect ratio control
    durations: ['6s', '10s'],
    supportsAudio: false,
    defaultAspectRatio: '16:9',
    defaultDuration: '6s',
    description: 'Enhanced MiniMax, 768p fixed resolution'
  },
  
  {
    id: 'luma-ray2',
    name: 'Luma Ray2',
    falModel: 'fal-ai/luma-dream-machine/ray-2',
    editModel: 'fal-ai/luma-dream-machine/ray-2/image-to-video',
    category: 'video',
    inputTypes: ['text', 'image'],
    aspectRatios: ['16:9', '9:16', '4:3', '3:4', '21:9', '9:21'],
    durations: ['5s', '9s'],
    resolutions: ['540p', '720p', '1080p'],
    supportsAudio: false,
    supportsLoop: true,  // loop parameter
    defaultAspectRatio: '16:9',
    defaultDuration: '5s',
    defaultResolution: '720p',
    description: 'Realistic video with loop support'
  },

  // ===== 2026 VIDEO MODELS =====
  // Veo 3.1 is the current top tier (native audio, true 4K); Fast
  // variant cuts cost in half. Happy Horse is Alibaba's Wan-family
  // model with multilingual lip-sync. LTX-Video 13b is the strongest
  // open-source video option. PixVerse V6 leads stylised/anime output.

  {
    id: 'veo-3.1',
    name: 'Veo 3.1',
    falModel: 'fal-ai/veo3.1',
    editModel: 'fal-ai/veo3.1/image-to-video',
    referenceModel: 'fal-ai/veo3.1/reference-to-video',
    referenceParam: 'image_urls',
    category: 'video',
    inputTypes: ['text', 'image'],
    aspectRatios: ['16:9', '9:16'],
    durations: ['4s', '5s', '6s', '7s', '8s'],
    resolutions: ['720p', '1080p', '4K'],
    supportsAudio: true,
    defaultAspectRatio: '16:9',
    defaultDuration: '8s',
    defaultResolution: '720p',
    description: 'Google\'s top video model — true 4K, native synced audio'
  },

  {
    id: 'veo-3.1-fast',
    name: 'Veo 3.1 Fast',
    falModel: 'fal-ai/veo3.1/fast',
    editModel: 'fal-ai/veo3.1/fast/image-to-video',
    category: 'video',
    inputTypes: ['text', 'image'],
    aspectRatios: ['16:9', '9:16'],
    durations: ['4s', '5s', '6s', '7s', '8s'],
    resolutions: ['720p', '1080p', '4K'],
    supportsAudio: true,
    defaultAspectRatio: '16:9',
    defaultDuration: '8s',
    defaultResolution: '720p',
    description: 'Veo 3.1 Fast — half the cost, same model family'
  },

  // ---- Added Sept 2026 after checking the Artificial Analysis video arena
  // (blind human votes). Only models that rank at or near the top made it.

  {
    id: 'wan-3.0',
    name: 'Wan 3.0',
    // #1 in the arena with and without audio (Sept 2026). Endpoints and
    // fields verified against fal's OpenAPI.
    falModel: 'alibaba/wan-3.0/text-to-video',
    editModel: 'alibaba/wan-3.0/image-to-video',
    imageParam: 'start_image_url',
    referenceModel: 'alibaba/wan-3.0/reference-to-video',
    referenceParam: 'reference_image_urls',
    // Audio rides the reference-to-video endpoint only — the text- and
    // image-to-video endpoints have no audio input field at all, so
    // connecting audio forces the reference endpoint (see submit/route.ts).
    // fal caps this at 5 URLs totalling 15 seconds.
    audioParam: 'reference_audio_urls',
    // No @Image syntax: Wan reads refs positionally ("the woman in Image 1").
    category: 'video',
    inputTypes: ['text', 'image'],
    // 'adaptive' = follow the prompt / input image.
    aspectRatios: ['adaptive', '16:9', '4:3', '1:1', '3:4', '9:16'],
    // fal takes any whole number of seconds up to 30, or null to let the
    // model pick ("smart duration", shown as auto).
    durations: ['auto', '5s', '6s', '7s', '8s', '9s', '10s', '11s', '12s', '13s', '14s', '15s', '20s', '25s', '30s'],
    resolutions: ['480p', '720p', '1080p'],
    supportsAudio: true,
    defaultAspectRatio: '16:9',
    defaultDuration: '5s',
    defaultResolution: '1080p',
    description: 'Alibaba — #1 in blind votes, up to 30s at 1080p, native audio'
  },

  {
    id: 'minimax-h3-max',
    name: 'MiniMax H3 Max',
    // fal's own post-trained MiniMax H3: #1 image-to-video with audio in
    // the arena and very cheap. Sound is always generated (no off switch
    // on fal's side), so there is no audio toggle.
    falModel: 'minimax/h3-max/text-to-video',
    editModel: 'minimax/h3-max/image-to-video',
    referenceModel: 'minimax/h3-max/reference-to-video',
    referenceParam: 'reference_image_urls',
    category: 'video',
    inputTypes: ['text', 'image'],
    aspectRatios: ['16:9', '21:9', '4:3', '1:1', '3:4', '9:16'],
    durations: ['5s', '6s', '7s', '8s', '9s', '10s', '11s', '12s', '13s', '14s', '15s'],
    // Capital P is what fal expects. 1080P is refined up from 768P.
    resolutions: ['480P', '768P', '1080P'],
    defaultAspectRatio: '16:9',
    defaultDuration: '5s',
    defaultResolution: '768P',
    description: 'fal-tuned MiniMax H3 — top image-to-video, always with sound, 5-15s'
  },

  {
    id: 'gemini-omni-flash',
    name: 'Gemini Omni Flash',
    // Google's Omni Flash (preview). Top-2 in the arena. fal exposes very
    // few knobs: 16:9 or 9:16, 3-10s, audio always on, no resolution pick.
    falModel: 'fal-ai/gemini-omni-flash',
    editModel: 'fal-ai/gemini-omni-flash/image-to-video',
    category: 'video',
    inputTypes: ['text', 'image'],
    aspectRatios: ['16:9', '9:16'],
    durations: ['3s', '4s', '5s', '6s', '7s', '8s', '9s', '10s'],
    defaultAspectRatio: '16:9',
    defaultDuration: '8s',
    description: 'Google Omni Flash — cinematic 3-10s clips with native sound'
  },

  {
    id: 'happy-horse',
    name: 'Alibaba Happy Horse',
    falModel: 'alibaba/happy-horse/image-to-video',
    editModel: 'alibaba/happy-horse/image-to-video',  // i2v only
    category: 'video',
    inputTypes: ['image'],  // Image required; prompt optional guidance.
    optionalPrompt: true,
    aspectRatios: [],  // Inherits from input image.
    durations: ['3s', '4s', '5s', '6s', '7s', '8s', '9s', '10s', '11s', '12s', '13s', '14s', '15s'],
    resolutions: ['720p', '1080p'],
    // No supportsAudio: fal's endpoint has no audio on/off field, so a
    // toggle here would do nothing. Lip-sync is part of the model itself.
    defaultAspectRatio: '16:9',
    defaultDuration: '5s',
    defaultResolution: '1080p',
    description: 'Alibaba Wan-family — 1080p with multilingual lip-sync'
  },

  {
    id: 'ltx-video-13b',
    name: 'LTX-Video 13b',
    falModel: 'fal-ai/ltx-video-13b-distilled/image-to-video',
    editModel: 'fal-ai/ltx-video-13b-distilled/image-to-video',  // i2v only on this distilled variant
    category: 'video',
    inputTypes: ['text', 'image'],
    aspectRatios: ['9:16', '1:1', '16:9'],
    durations: ['5s'],  // Set by num_frames (121 @ 24fps); fixed for simplicity.
    resolutions: ['480p', '720p'],
    supportsAudio: false,
    defaultAspectRatio: '16:9',
    defaultDuration: '5s',
    defaultResolution: '720p',
    description: 'Lightricks LTX-Video — strongest open-source video model'
  },

  {
    id: 'pixverse-v6',
    name: 'PixVerse V6',
    falModel: 'fal-ai/pixverse/v6/image-to-video',
    editModel: 'fal-ai/pixverse/v6/image-to-video',
    category: 'video',
    inputTypes: ['text', 'image'],
    aspectRatios: [],  // Inherits from input image.
    durations: ['3s', '4s', '5s', '6s', '7s', '8s'],
    resolutions: ['360p', '540p', '720p', '1080p'],
    supportsAudio: true,
    defaultAspectRatio: '16:9',
    defaultDuration: '5s',
    defaultResolution: '720p',
    description: 'PixVerse V6 — stylised + anime leader, lifelike physics'
  },

  // ===== UPSCALERS =====
  // Wire your low-res clip into the video-in handle on the generator
  // node, pick this model, hit Generate. Output matches the input's
  // duration and aspect ratio — only the resolution changes.
  //
  // Both Standard and Creative modes hit the SAME fal endpoint
  // (fal-ai/topaz/upscale/video). The difference is the `model`
  // parameter in the body:
  //   - Standard → "Proteus" (Topaz's traditional upscaler — fast,
  //     accurate, best for clean source footage).
  //   - Creative → "Starlight HQ" (diffusion-based generative
  //     enhancement — slower but much better at restoring detail in
  //     low-quality source).
  // No prompt is sent in either mode — Topaz's API doesn't take one.
  {
    id: 'topaz-video-upscale',
    name: 'Topaz Video Upscale',
    falModel: 'fal-ai/topaz/upscale/video',  // ONE endpoint; mode picks the model param
    category: 'video',
    inputTypes: ['video'],          // No prompt — Topaz doesn't accept one.
    aspectRatios: [],               // Output inherits from input.
    durations: [],                  // Output inherits from input.
    resolutions: ['2x', '4x'],      // Reused as the upscale factor selector.
    supportsAudio: false,
    defaultAspectRatio: '16:9',
    defaultResolution: '2x',
    description: 'Upscale 2x or 4x. Standard = Proteus model (fast). Creative = Starlight HQ (diffusion-based, better restoration).'
  },

  // ===== DEPTH =====
  // A two-node chain: run a clip through Depth Anything Video to get a
  // temporally-consistent depth pass, then wire THAT into Wan VACE Depth to
  // re-render the shot in a new style while the original camera move and scene
  // geometry are preserved. (DepthCrafter does the same job but isn't hosted on
  // fal — Video Depth Anything is the maintained, API-available equivalent.)
  {
    id: 'depth-anything-video',
    name: 'Depth Anything Video',
    falModel: 'fal-ai/depth-anything-video',
    category: 'video',
    inputTypes: ['video'],     // No prompt — it just reads the clip.
    aspectRatios: [],          // Output inherits from input.
    durations: [],             // Output inherits from input.
    resolutions: ['auto', '360p', '480p', '720p', '1080p'],
    optionalPrompt: true,
    supportsAudio: false,
    defaultAspectRatio: '16:9',
    defaultResolution: 'auto',
    description: 'Per-frame depth map video, temporally consistent. Wire a clip into video-in. Feed the result into Wan VACE Depth to restyle a shot while keeping its camera move.'
  },
  {
    id: 'wan-vace-depth',
    name: 'Wan VACE Depth',
    falModel: 'fal-ai/wan-vace-14b/depth',
    category: 'video',
    inputTypes: ['text', 'video'],
    aspectRatios: ['auto', '16:9', '1:1', '9:16'],
    durations: ['5s', '10s', '15s'],  // mapped to num_frames at 16fps
    resolutions: ['auto', '240p', '360p', '480p', '580p', '720p'],
    supportsAudio: false,
    defaultAspectRatio: 'auto',
    defaultDuration: '5s',
    defaultResolution: '480p',
    description: 'Depth-conditioned video generation. Wire in a depth pass (or any video) + a prompt: the new render follows the source geometry and camera motion.'
  },

  // ----- IMAGE UPSCALERS -----
  // Used inside the Image Generator node: wire an image into image-in, pick the
  // upscaler, set 2x/4x, hit Generate. No prompt needed (optionalPrompt) — the
  // submit routes to editModel (same endpoint here) with the wired image_url.
  {
    id: 'topaz-image-upscale',
    name: 'Topaz Image Upscale',
    falModel: 'fal-ai/topaz/upscale/image',
    editModel: 'fal-ai/topaz/upscale/image',
    imageParam: 'image_url',
    category: 'image',
    inputTypes: ['image'],
    aspectRatios: [],
    resolutions: ['2x', '4x'],
    optionalPrompt: true,
    defaultAspectRatio: '1:1',
    defaultResolution: '2x',
    description: 'Topaz photo upscaler (Standard V2 model). Clean, accurate enlargement — the workhorse for stills.'
  },
  {
    id: 'clarity-image-upscale',
    name: 'Clarity Upscale',
    falModel: 'fal-ai/clarity-upscaler',
    editModel: 'fal-ai/clarity-upscaler',
    imageParam: 'image_url',
    category: 'image',
    inputTypes: ['image', 'text'],
    aspectRatios: [],
    resolutions: ['2x', '4x'],
    optionalPrompt: true,
    defaultAspectRatio: '1:1',
    defaultResolution: '2x',
    description: 'Detail-restoring creative upscaler. Optional prompt nudges what detail it invents — great for soft / low-quality source.'
  },
  {
    id: 'esrgan-image-upscale',
    name: 'ESRGAN Upscale',
    falModel: 'fal-ai/esrgan',
    editModel: 'fal-ai/esrgan',
    imageParam: 'image_url',
    category: 'image',
    inputTypes: ['image'],
    aspectRatios: [],
    resolutions: ['2x', '4x'],
    optionalPrompt: true,
    defaultAspectRatio: '1:1',
    defaultResolution: '2x',
    description: 'Fast, cheap classic upscaler (Real-ESRGAN). Best on already-clean source where you just need more pixels.'
  },
  // Nano Banana 3's own upscaler. Nano Banana 3 draws natively at 1K and 2K
  // and masked edits fail at 4K, so the way to a big masked result is: edit
  // at 2K, then upscale here. Resolutions are target tiers, not factors;
  // fal says 8K needs at least a 2K input. Billed by tokens (lib/fal-cost.ts).
  {
    id: 'nano-banana-3-upscale',
    name: 'Nano Banana 3 Upscale',
    falModel: 'google/nano-banana-3/upsample',
    editModel: 'google/nano-banana-3/upsample',
    imageParam: 'image_urls',
    category: 'image',
    inputTypes: ['image'],
    aspectRatios: [],
    resolutions: ['2K', '4K', '8K'],
    optionalPrompt: true,
    defaultAspectRatio: '1:1',
    defaultResolution: '4K',
    description: 'Google’s upscaler for Nano Banana 3: takes a picture to 2K, 4K or 8K and keeps everything where it is. Edit at 2K, then upscale here.'
  },

  // ===== 3D MODELS =====

  // Hunyuan 3D 3.6 (Tencent). On fal without the fal-ai/ prefix; endpoint IDs
  // and inputs checked against fal's OpenAPI. From a picture it goes to
  // image-to-3d (the editModel), from words alone to text-to-3d. fal removes
  // 3.1 on 8 Feb 2027, so only this version is offered.
  //
  // fal's own default is 2,000,000 polygons, which makes files too heavy to
  // work with; 500,000 is the default here.
  {
    id: 'hunyuan-3d-3.6',
    name: 'Hunyuan 3D 3.6',
    falModel: 'hunyuan-3d/v3.6/text-to-3d',
    editModel: 'hunyuan-3d/v3.6/image-to-3d',
    imageParam: 'image_url',
    category: '3d',
    inputTypes: ['text', 'image'],
    optionalPrompt: true,          // Only when a picture is given; the submit route checks.
    aspectRatios: [],
    resolutions: ['2k', '4k', '8k'],   // Texture size.
    qualities: ['textured', 'geometry'],
    views: ['back', 'left', 'right', 'left_front', 'right_front', 'top', 'bottom'],
    faceCounts: [10_000, 50_000, 200_000, 500_000, 1_000_000, 2_000_000],
    defaultFaceCount: 500_000,
    defaultAspectRatio: '',
    defaultResolution: '4k',
    defaultQuality: 'textured',
    description: 'Turns a picture (or a description) into a textured 3D model, as a GLB file for Blender and others'
  },
]

// Helper functions
export function getModelById(id: string): ModelConfig | undefined {
  return FAL_MODELS.find(m => m.id === id)
}

export function getModelsByCategory(category: ModelCategory): ModelConfig[] {
  return FAL_MODELS.filter(m => m.category === category)
}

export function getImageModels(): ModelConfig[] {
  return getModelsByCategory('image')
}

export function getVideoModels(): ModelConfig[] {
  return getModelsByCategory('video')
}

export function get3dModels(): ModelConfig[] {
  return getModelsByCategory('3d')
}

/** Hunyuan 3D 3.6: a front picture (plus other sides), or a prompt. Never both. */
function build3dInput(
  model: ModelConfig,
  prompt: string,
  o: { imageUrl?: string; views?: { view: string; url: string }[]; quality?: string; resolution?: string; faceCount?: number; pbr?: boolean; extras?: Extras3d },
): Record<string, any> {
  const geometryOnly = (o.quality || model.defaultQuality) === 'geometry'
  const texture = o.resolution && model.resolutions?.includes(o.resolution) ? o.resolution : model.defaultResolution
  const faces = Number(o.faceCount)
  const x = cleanExtras3d(o.extras)
  const input: Record<string, any> = {
    generate_type: geometryOnly ? 'Geometry' : 'Normal',
    face_count: Number.isInteger(faces) && faces >= 1000 && faces <= 2_000_000 ? faces : model.defaultFaceCount,
    face_strict_mode: x.exactPolygons === true,
  }
  if (o.imageUrl) {
    // The image endpoint has no prompt field.
    input.image_url = o.imageUrl
    if (o.views?.length) input.view_images = o.views.map((v) => ({ view: v.view, image_url: v.url }))
  } else {
    input.prompt = (prompt || '').slice(0, 1024)
  }
  // Texture settings mean nothing on an untextured model.
  if (!geometryOnly) {
    input.texture_resolution = texture
    input.texture_format = x.textureFormat ?? 'jpeg'
    input.enable_pbr = o.pbr === true
    input.seamless_texture = x.seamless === true
    if (o.imageUrl) {
      input.bake_lighting = x.bakeLighting === true
      if (o.views?.length && x.creaseShadows) input.ao_strength = x.creaseShadows
    } else if (x.style) input.style = x.style
  }
  return input
}

// Build input params based on model config - handles model-specific API differences
export function buildModelInput(
  model: ModelConfig,
  prompt: string,
  options: {
    aspectRatio?: string
    duration?: string
    resolution?: string
    quality?: string
    enableAudio?: boolean
    enableLoop?: boolean
    imageUrl?: string
    endImageUrl?: string
    referenceImageUrls?: string[]
    // Grouped reference images — preferred over the flat
    // referenceImageUrls because it preserves per-subject boundaries so
    // element-based models (Kling v3) can build one element per group.
    // If both are supplied, groups win.
    referenceGroups?: { urls: string[] }[]
    seed?: number
    // Topaz upscaler mode — picks which underlying Topaz model variant
    // to send. Doesn't affect any other model.
    upscaleMode?: 'standard' | 'creative'
    colormap?: string
    /** Fal-fetchable audio URLs for models declaring `audioParam`. */
    audioUrls?: string[]
    // Kling 2.6 voice IDs — comma-separated string of fal-issued voice
    // IDs from the create-voice endpoint. Server splits into array;
    // max 2 used by fal even if more supplied.
    voiceIds?: string
    // Mask for models with maskParam (already a fetchable URL).
    maskUrl?: string
    // 3D models: other sides of the object, polygon target, PBR maps.
    views?: { view: string; url: string }[]
    faceCount?: number
    pbr?: boolean
    extras?: Extras3d
  } = {}
): Record<string, any> {
  if (model.category === '3d') return build3dInput(model, prompt, options)
  const input: Record<string, any> = {}
  // Derive a flat URL list whichever shape the caller used.
  const folderRefsFlat: string[] = options.referenceGroups
    ? options.referenceGroups.flatMap((g) => g.urls)
    : options.referenceImageUrls || []

  // Attach a reference image using the field name(s) the endpoint expects:
  //  - image_urls (array): Nano Banana / Kling o1 image. Folder-mention refs
  //    merge into the same array — for these models every URL is a peer
  //    reference, so a connected image + N mentioned-folder photos all go in.
  //  - video models: set BOTH image_url AND start_image_url. Kling endpoints
  //    require start_image_url (first frame); others use image_url. fal
  //    ignores unknown fields, so sending both is safe + covers every video
  //    endpoint. Folder refs ride separately via referenceParam (handled
  //    below) since video models distinguish first-frame from subject refs.
  //  - image_url (singular, e.g. FLUX image-to-image): falls back to the
  //    first folder-mention ref when no connected image is provided.
  if (model.inputTypes.includes('image')) {
    const primary = options.imageUrl
    const folderRefs = folderRefsFlat

    if (model.imageParam === 'image_urls') {
      const all = primary ? [primary, ...folderRefs] : folderRefs
      if (all.length > 0) input.image_urls = all
    } else if (model.category === 'video') {
      if (primary) {
        input.image_url = primary
        input.start_image_url = primary
      }
      // folderRefs handled below via model.referenceParam
    } else {
      // Singular image_url (FLUX i2i etc.) — only one slot, prefer the
      // explicit connected image but fall back to the first folder ref.
      const pick = primary || folderRefs[0]
      if (pick) input.image_url = pick
    }

    // FLUX image-to-image strength: how much to change the input. fal's
    // default (0.95) nearly ignores the reference; 0.6 keeps it clearly visible.
    if (model.id === 'flux-dev' && (primary || folderRefs.length > 0)) {
      input.strength = 0.6
    }
  }

  // End/last frame (video image-to-video only). Kling v1.x calls it
  // tail_image_url; everything else uses end_image_url. Same endpoint as the
  // first frame, so this never changes which endpoint we submit to.
  if (options.endImageUrl && model.category === 'video') {
    const endParam = ['kling-1.0', 'kling-1.5', 'kling-1.6'].includes(model.id)
      ? 'tail_image_url'
      : 'end_image_url'
    input[endParam] = options.endImageUrl
  }

  // Reference images (subject/style). Shape depends on the model:
  //  - elements: [{frontal_image_url, reference_image_urls}, …] one entry
  //    per subject (Kling v3). The prompt cites @Element{N} which binds
  //    to the N-th element.
  //  - subject_reference_image_url: single string (MiniMax)
  //  - image_urls / input_image_urls: plain array (Seedance 2.0, Kling
  //    o1/1.6). The prompt cites @Image{N} which binds to the N-th URL.
  // The prompt is rewritten on the client (lib/mention-prompt.ts) so the
  // citation indices already match the order of refs/elements we build.
  if (folderRefsFlat.length && model.referenceParam) {
    if (model.referenceParam === 'elements') {
      // Build one element per group. With no per-group structure we fall
      // back to one big element so refs are at least attached.
      const groups = options.referenceGroups && options.referenceGroups.length
        ? options.referenceGroups
        : [{ urls: folderRefsFlat }]
      // Kling 4.0 takes at most 7 elements with 1-3 extra views each.
      const isKling4 = model.id === 'kling-4.0' || model.id === 'kling-4.0-flash'
      const elements = groups
        .filter((g) => g.urls.length > 0)
        .slice(0, isKling4 ? 7 : undefined)
        .map((g) => ({
          frontal_image_url: g.urls[0],
          // Kling v3's schema demands reference_image_urls be a non-empty
          // array. If the user only put one photo in this folder, reuse
          // the same URL so the request is well-formed — the model just
          // gets one image's worth of info, which is the same as having
          // a single reference anyway.
          reference_image_urls:
            g.urls.length > 1 ? g.urls.slice(1, isKling4 ? 4 : undefined) : [g.urls[0]],
        }))
      if (elements.length > 0) input.elements = elements
    } else if (model.referenceParam === 'subject_reference_image_url') {
      input.subject_reference_image_url = folderRefsFlat[0]
    } else {
      input[model.referenceParam] = folderRefsFlat
    }
  }

  // IMAGE UPSCALERS — the wired image is already on input.image_url (set by the
  // central image-attach above). Each just adds its factor/model params; no
  // prompt is sent except Clarity, which takes an optional guidance prompt.
  if (model.id === 'topaz-image-upscale') {
    input.upscale_factor = options.resolution === '4x' ? 4 : 2
    input.model = 'Standard V2'
    input.output_format = 'jpeg'
    return input
  }
  if (model.id === 'clarity-image-upscale') {
    input.upscale_factor = options.resolution === '4x' ? 4 : 2
    if (prompt && prompt.trim()) input.prompt = prompt
    return input
  }
  if (model.id === 'nano-banana-3-upscale') {
    // One picture in, one out: never folder refs, never a prompt (the
    // endpoint takes neither).
    if (input.image_urls) input.image_urls = input.image_urls.slice(0, 1)
    input.resolution = options.resolution && model.resolutions?.includes(options.resolution) ? options.resolution : model.defaultResolution
    // An 8K PNG is about 100 MB; JPEG is half that and comes back sooner.
    if (input.resolution === '8K') input.output_format = 'jpeg'
    return input
  }
  if (model.id === 'esrgan-image-upscale') {
    input.scale = options.resolution === '4x' ? 4 : 2
    input.model = 'RealESRGAN_x4plus'
    return input
  }

  // FLUX models - image_size must be a {width,height} object (NOT a "WxH"
  // string, which fal rejects with a 422 validation error).
  if (model.id.includes('flux')) {
    input.prompt = prompt
    // image_size only applies to text-to-image; for image-to-image the output
    // follows the input image, and fal ignores image_size anyway.
    if (!options.imageUrl) {
      const aspectRatio = options.aspectRatio || model.defaultAspectRatio
      const sizeMap: Record<string, { width: number; height: number }> = {
        '21:9': { width: 1856, height: 768 },
        '16:9': { width: 1536, height: 768 },
        '4:3': { width: 1408, height: 1056 },
        '3:2': { width: 1344, height: 896 },
        '1:1': { width: 1024, height: 1024 },
        '2:3': { width: 896, height: 1344 },
        '3:4': { width: 1056, height: 1408 },
        '9:16': { width: 768, height: 1536 },
      }
      input.image_size = sizeMap[aspectRatio] || { width: 1024, height: 1024 }
    }
    if (options.seed !== undefined) input.seed = options.seed
    return input
  }

  // SEEDREAM 5.5 — image_size takes exact {width, height}. fal requires
  // 921,600 to 4,624,220 total pixels; every size below is a multiple of 16
  // inside that window. 1K stays under fal's 2.61 MP price step, 2K is above it.
  if (model.id === 'seedream-5.5') {
    input.prompt = prompt
    const ratio = options.aspectRatio && model.aspectRatios.includes(options.aspectRatio) ? options.aspectRatio : model.defaultAspectRatio
    const tier = options.resolution && model.resolutions?.includes(options.resolution) ? options.resolution : model.defaultResolution || '2K'
    const SEEDREAM_SIZES: Record<string, { width: number; height: number }> = {
      '21:9-1K': { width: 1536, height: 656 },  '21:9-2K': { width: 3024, height: 1296 },
      '16:9-1K': { width: 1360, height: 768 },  '16:9-2K': { width: 2560, height: 1440 },
      '4:3-1K':  { width: 1152, height: 864 },  '4:3-2K':  { width: 2304, height: 1728 },
      '1:1-1K':  { width: 1024, height: 1024 }, '1:1-2K':  { width: 2048, height: 2048 },
      '3:4-1K':  { width: 864,  height: 1152 }, '3:4-2K':  { width: 1728, height: 2304 },
      '9:16-1K': { width: 768,  height: 1360 }, '9:16-2K': { width: 1440, height: 2560 },
    }
    input.image_size = SEEDREAM_SIZES[`${ratio}-${tier}`] || SEEDREAM_SIZES['1:1-2K']
    return input
  }

  // NANO BANANA models
  if (model.id.includes('nano-banana')) {
    // prompt is always a plain string. The reference image (image_urls) is
    // attached centrally above and routed to the /edit endpoint in submit.
    input.prompt = prompt
    // Use aspect_ratio for nano banana
    if (options.aspectRatio && model.aspectRatios.includes(options.aspectRatio)) {
      input.aspect_ratio = options.aspectRatio
    } else {
      input.aspect_ratio = model.defaultAspectRatio
    }
    // Resolution parameter
    if (model.resolutions) {
      if (options.resolution && model.resolutions.includes(options.resolution)) {
        input.resolution = options.resolution
      } else if (model.defaultResolution) {
        input.resolution = model.defaultResolution
      }
    }
    if (options.seed !== undefined) input.seed = options.seed
    if (model.id === 'nano-banana-3') {
      // An 8K PNG is about 100 MB; JPEG is half that and comes back sooner.
      if (input.resolution === '8K') input.output_format = 'jpeg'
      if (options.maskUrl && model.maskParam) input[model.maskParam] = options.maskUrl
    }
    return input
  }

  // KLING IMAGE (o1) model
  if (model.id === 'kling-o1') {
    input.prompt = prompt
    if (options.aspectRatio && model.aspectRatios.includes(options.aspectRatio)) {
      input.aspect_ratio = options.aspectRatio
    } else {
      input.aspect_ratio = model.defaultAspectRatio
    }
    if (model.resolutions && options.resolution && model.resolutions.includes(options.resolution)) {
      input.resolution = options.resolution
    } else if (model.defaultResolution) {
      input.resolution = model.defaultResolution
    }
    return input
  }

  // SEEDANCE 1.5 model
  if (model.id === 'seedance-1.5') {
    input.prompt = prompt
    if (options.aspectRatio && model.aspectRatios.includes(options.aspectRatio)) {
      input.aspect_ratio = options.aspectRatio
    } else {
      input.aspect_ratio = model.defaultAspectRatio
    }
    if (options.duration && model.durations && model.durations.includes(options.duration)) {
      input.duration = parseInt(options.duration) // Convert "5s" to 5
    } else if (model.defaultDuration) {
      input.duration = parseInt(model.defaultDuration)
    }
    if (model.resolutions && options.resolution && model.resolutions.includes(options.resolution)) {
      input.resolution = options.resolution
    } else if (model.defaultResolution) {
      input.resolution = model.defaultResolution
    }
    return input
  }

  // SEEDANCE 2.0 / 2.5 — identical input schema (2.5 just allows up to 30s)
  if (model.id === 'seedance-2.0' || model.id === 'seedance-2.5') {
    input.prompt = prompt
    // aspect_ratio can be "auto" or specific ratio
    if (options.aspectRatio && model.aspectRatios.includes(options.aspectRatio)) {
      input.aspect_ratio = options.aspectRatio
    } else {
      input.aspect_ratio = model.defaultAspectRatio
    }
    // duration can be "auto" or numeric
    if (options.duration && model.durations && model.durations.includes(options.duration)) {
      input.duration = options.duration === 'auto' ? 'auto' : parseInt(options.duration)
    } else if (model.defaultDuration) {
      input.duration = model.defaultDuration === 'auto' ? 'auto' : parseInt(model.defaultDuration)
    }
    if (model.resolutions && options.resolution && model.resolutions.includes(options.resolution)) {
      input.resolution = options.resolution
    } else if (model.defaultResolution) {
      input.resolution = model.defaultResolution
    }
    // Always send the boolean. fal defaults generate_audio to TRUE, so
    // leaving it out when the toggle is off silently produced sound anyway.
    input.generate_audio = !!options.enableAudio
    return input
  }

  // KLING o1 — has its own schema: prompt + start_image_url +
  // optional end_image_url + duration STRING enum. start_image_url
  // and end_image_url are attached by submit/route.ts. No aspect
  // ratio (inherits from input), no resolution, no audio.
  if (model.id === 'kling-o1-video') {
    input.prompt = prompt
    if (options.duration && model.durations?.includes(options.duration)) {
      // fal expects the duration as a string ("5"), not an integer (5).
      input.duration = options.duration.replace(/s$/, '')
    } else {
      input.duration = (model.defaultDuration || '5s').replace(/s$/, '')
    }
    return input
  }

  // KLING 2.6 PRO — image-to-video with native audio + voice control.
  // Duration is a STRING enum (like Kling o1), not an integer. fal's
  // server-side default for generate_audio is `true`; we still send
  // the user's toggle state explicitly so toggling off actually saves
  // them the audio-tier cost (~2x the base rate).
  if (model.id === 'kling-2.6') {
    input.prompt = prompt
    if (options.duration && model.durations?.includes(options.duration)) {
      input.duration = options.duration.replace(/s$/, '')  // "5s" → "5"
    } else {
      input.duration = (model.defaultDuration || '5s').replace(/s$/, '')
    }
    // Always send the boolean — defaulting to fal's `true` would silently
    // bill the user 2x for a setting they couldn't see.
    input.generate_audio = !!options.enableAudio
    // Voice IDs: split comma-separated input, trim, dedupe, cap at 2 per
    // fal's documented max. Only sent when the user supplied at least one.
    if (options.voiceIds && options.voiceIds.trim()) {
      const ids = Array.from(
        new Set(
          options.voiceIds
            .split(',')
            .map(s => s.trim())
            .filter(Boolean),
        ),
      ).slice(0, 2)
      if (ids.length > 0) input.voice_ids = ids
    }
    return input
  }

  // KLING 2.6 MOTION CONTROL — subject image + reference motion video.
  // image_url (subject) is set by the central image-attach above; video_url
  // (motion) is attached by the submit route from the connected video. Here we
  // add the required character_orientation and the optional prompt. 'image'
  // keeps the subject's framing and caps the output at ~10s.
  if (model.id === 'kling-2.6-motion-control-pro') {
    if (prompt && prompt.trim()) input.prompt = prompt
    input.character_orientation = 'image'
    input.keep_original_sound = false
    return input
  }

  // KLING 4.0 / 4.0 Flash — integer seconds, resolution, aspect ratio. The
  // image-to-video mode takes its shape from the first frame and ignores
  // aspect_ratio. No audio field in the schema, so none is sent.
  if (model.id === 'kling-4.0' || model.id === 'kling-4.0-flash') {
    input.prompt = prompt
    input.aspect_ratio = options.aspectRatio && model.aspectRatios.includes(options.aspectRatio)
      ? options.aspectRatio
      : model.defaultAspectRatio
    input.duration = parseInt(
      options.duration && model.durations?.includes(options.duration) ? options.duration : model.defaultDuration || '5s',
    )
    input.resolution = options.resolution && model.resolutions?.includes(options.resolution)
      ? options.resolution
      : model.defaultResolution
    return input
  }

  // KLING VIDEO models (1.0, 1.5, 1.6, 3.0, 3.0 Pro, 3.0 4K)
  if (model.id.includes('kling')) {
    input.prompt = prompt
    if (options.aspectRatio && model.aspectRatios.includes(options.aspectRatio)) {
      input.aspect_ratio = options.aspectRatio
    } else {
      input.aspect_ratio = model.defaultAspectRatio
    }
    // Duration as integer in seconds
    if (options.duration && model.durations && model.durations.includes(options.duration)) {
      input.duration = parseInt(options.duration)
    } else if (model.defaultDuration) {
      input.duration = parseInt(model.defaultDuration)
    }
    // Resolution for 3.0 4K variant only
    if (model.id === 'kling-3.0-4k' && model.resolutions) {
      input.resolution = '4K'
    }
    // Audio for Kling 3.0/Pro. Always send the boolean: fal's default is
    // TRUE, so an omitted field is "yes, with sound", not "no".
    if (model.supportsAudio) input.generate_audio = !!options.enableAudio
    return input
  }

  // LUMA RAY2 model
  if (model.id === 'luma-ray2') {
    input.prompt = prompt
    // aspect_ratio parameter
    if (options.aspectRatio && model.aspectRatios.includes(options.aspectRatio)) {
      input.aspect_ratio = options.aspectRatio
    } else {
      input.aspect_ratio = model.defaultAspectRatio
    }
    // duration as seconds
    if (options.duration && model.durations && model.durations.includes(options.duration)) {
      input.duration = parseInt(options.duration)
    } else if (model.defaultDuration) {
      input.duration = parseInt(model.defaultDuration)
    }
    // resolution parameter
    if (model.resolutions && options.resolution && model.resolutions.includes(options.resolution)) {
      input.resolution = options.resolution
    } else if (model.defaultResolution) {
      input.resolution = model.defaultResolution
    }
    // loop parameter
    if (options.enableLoop) {
      input.loop = true
    }
    return input
  }

  // MINIMAX HAILUO models - minimal params
  if (model.id === 'minimax-hailuo') {
    input.prompt = prompt
    // No aspect_ratio, duration, or resolution params - fixed outputs
    return input
  }

  if (model.id === 'minimax-hailuo-2.3') {
    input.prompt = prompt
    // Only duration parameter
    if (options.duration && model.durations && model.durations.includes(options.duration)) {
      input.duration = options.duration === '6s' ? 6 : 10
    } else {
      input.duration = 6
    }
    // No aspect_ratio or resolution control - fixed 768p output
    return input
  }

  // GPT IMAGE 2 — image_size accepts a custom {width,height} up to 3840px /
  // ~8.3MP, so the resolution dropdown maps to REAL output sizes (1K/2K/4K)
  // per aspect ratio. `quality` is a SEPARATE fidelity param (sent 'high').
  // Every size below is a multiple of 16, ≤3840px edge, and within fal's
  // 0.66–8.29 MP pixel window. GPT Image 2.6 has the same size rules.
  if (model.id === 'gpt-image-2' || model.id === 'gpt-image-2.6-flare' || model.id === 'gpt-image-2.6-sunburst') {
    input.prompt = prompt
    const ratio = options.aspectRatio || model.defaultAspectRatio
    const tier = options.resolution || model.defaultResolution || '2K'
    const GPT_SIZES: Record<string, { width: number; height: number }> = {
      '16:9-1K': { width: 1280, height: 720 },  '16:9-2K': { width: 2048, height: 1152 }, '16:9-4K': { width: 3840, height: 2160 },
      '4:3-1K':  { width: 1024, height: 768 },   '4:3-2K':  { width: 2048, height: 1536 }, '4:3-4K':  { width: 3200, height: 2400 },
      '1:1-1K':  { width: 1024, height: 1024 },  '1:1-2K':  { width: 2048, height: 2048 }, '1:1-4K':  { width: 2880, height: 2880 },
      '3:4-1K':  { width: 768,  height: 1024 },  '3:4-2K':  { width: 1536, height: 2048 }, '3:4-4K':  { width: 2400, height: 3200 },
      '9:16-1K': { width: 720,  height: 1280 },  '9:16-2K': { width: 1152, height: 2048 }, '9:16-4K': { width: 2160, height: 3840 },
    }
    input.image_size = GPT_SIZES[`${ratio}-${tier}`] || GPT_SIZES['16:9-2K']
    input.quality =
      options.quality && model.qualities?.includes(options.quality)
        ? options.quality
        : model.defaultQuality || 'high'
    // 2.6's schema has no seed field.
    if (options.seed !== undefined && model.id === 'gpt-image-2') input.seed = options.seed
    return input
  }

  // FLUX.2 [pro] / IDEOGRAM v4 — share an `image_size` field that accepts
  // {width, height}. Aspect-ratio dropdown values map to fixed pixel sizes.
  if (
    model.id === 'flux-2-pro' ||
    model.id === 'ideogram-v4'
  ) {
    input.prompt = prompt
    const ratio = options.aspectRatio || model.defaultAspectRatio
    const sizeMap: Record<string, { width: number; height: number }> = {
      '21:9':  { width: 1856, height: 768 },
      '16:9':  { width: 1536, height: 768 },
      '4:3':   { width: 1408, height: 1056 },
      '3:2':   { width: 1344, height: 896 },
      '1:1':   { width: 1024, height: 1024 },
      '2:3':   { width: 896,  height: 1344 },
      '3:4':   { width: 1056, height: 1408 },
      '9:16':  { width: 768,  height: 1536 },
    }
    input.image_size = sizeMap[ratio] || { width: 1024, height: 1024 }

    // Per-model extras:
    if (model.id === 'ideogram-v4') {
      // resolution selector doubles as the rendering_speed picker.
      input.rendering_speed = options.resolution || model.defaultResolution || 'BALANCED'
    }
    if (model.id === 'flux-2-pro') {
      if (options.seed !== undefined) input.seed = options.seed
    }
    return input
  }

  // VEO 3.1 / VEO 3.1 FAST — same input schema, different endpoint.
  // Native audio toggle is generate_audio and defaults to TRUE on fal's
  // side, so it is always sent explicitly. Resolution includes true 4K.
  // Duration capped at 8s per fal's docs.
  if (model.id === 'veo-3.1' || model.id === 'veo-3.1-fast') {
    input.prompt = prompt
    if (options.aspectRatio && model.aspectRatios.includes(options.aspectRatio)) {
      input.aspect_ratio = options.aspectRatio
    } else {
      input.aspect_ratio = model.defaultAspectRatio
    }
    if (options.duration && model.durations?.includes(options.duration)) {
      input.duration = parseInt(options.duration)
    } else if (model.defaultDuration) {
      input.duration = parseInt(model.defaultDuration)
    }
    if (model.resolutions && options.resolution && model.resolutions.includes(options.resolution)) {
      input.resolution = options.resolution
    } else if (model.defaultResolution) {
      input.resolution = model.defaultResolution
    }
    input.generate_audio = !!options.enableAudio
    return input
  }

  // ALIBABA HAPPY HORSE — image-to-video only. Prompt optional,
  // attached if supplied. Resolution + duration straightforward.
  if (model.id === 'happy-horse') {
    if (prompt && prompt.trim()) input.prompt = prompt
    if (options.duration && model.durations?.includes(options.duration)) {
      input.duration = parseInt(options.duration)
    } else if (model.defaultDuration) {
      input.duration = parseInt(model.defaultDuration)
    }
    if (model.resolutions && options.resolution && model.resolutions.includes(options.resolution)) {
      input.resolution = options.resolution
    } else if (model.defaultResolution) {
      input.resolution = model.defaultResolution
    }
    return input
  }

  // LTX-VIDEO 13B (distilled) — image-to-video only on this variant.
  // Duration is implicit in num_frames; we don't expose it. The
  // distilled model takes resolution + aspect_ratio + num_frames.
  if (model.id === 'ltx-video-13b') {
    input.prompt = prompt
    if (model.resolutions && options.resolution && model.resolutions.includes(options.resolution)) {
      input.resolution = options.resolution
    } else if (model.defaultResolution) {
      input.resolution = model.defaultResolution
    }
    if (options.aspectRatio && model.aspectRatios.includes(options.aspectRatio)) {
      input.aspect_ratio = options.aspectRatio
    } else {
      input.aspect_ratio = model.defaultAspectRatio
    }
    input.num_frames = 121  // ≈ 5 s at 24 fps; fixed for now.
    return input
  }

  // PIXVERSE V6 — image-to-video. Optional audio via generate_audio_switch.
  if (model.id === 'pixverse-v6') {
    input.prompt = prompt
    if (options.duration && model.durations?.includes(options.duration)) {
      input.duration = parseInt(options.duration)
    } else if (model.defaultDuration) {
      input.duration = parseInt(model.defaultDuration)
    }
    if (model.resolutions && options.resolution && model.resolutions.includes(options.resolution)) {
      input.resolution = options.resolution
    } else if (model.defaultResolution) {
      input.resolution = model.defaultResolution
    }
    input.generate_audio_switch = !!options.enableAudio
    return input
  }

  // TOPAZ VIDEO UPSCALE — video_url is attached by the submit route
  // from the connected video-in handle. The resolution selector is
  // reused as the upscale-factor picker: "2x" → 2, "4x" → 4.
  //
  // Mode controls the underlying Topaz model variant:
  //   - Standard → "Proteus" (traditional upscaler, fast)
  //   - Creative → "Starlight HQ" (diffusion-based, better restoration)
  // Both go to the same fal endpoint; no prompt is ever sent.
  if (model.id === 'topaz-video-upscale') {
    input.upscale_factor = options.resolution === '4x' ? 4 : 2
    input.model = options.upscaleMode === 'creative' ? 'Starlight HQ' : 'Proteus'
    return input
  }

  // DEPTH ANYTHING VIDEO — video_url is attached by the submit route from the
  // connected video-in handle. No prompt. Largest model + greyscale output,
  // since the depth pass is meant to be fed into a depth-conditioned model
  // (a colormapped preview would corrupt the depth values).
  if (model.id === 'depth-anything-video') {
    input.model = 'VDA-Large'
    // Grayscale (the default) is the raw depth data — the only variant a
    // depth-conditioned model downstream can read correctly. The colormaps are
    // display-only, for when the depth pass is the deliverable itself.
    const ALLOWED = ['grayscale', 'turbo', 'inferno', 'magma', 'viridis']
    input.colormap = ALLOWED.includes(String(options.colormap)) ? options.colormap : 'grayscale'
    if (options.resolution && options.resolution !== 'auto') {
      input.resolution = options.resolution
    }
    return input
  }

  // WAN VACE DEPTH — depth-conditioned generation. video_url (the depth pass or
  // any source clip) comes from the submit route. num_frames is derived from the
  // duration picker at the default 16fps, clamped to fal's 81–241 range.
  if (model.id === 'wan-vace-depth') {
    input.prompt = prompt
    const secs = Number(String(options.duration || '5s').replace(/[^0-9.]/g, '')) || 5
    input.num_frames = Math.max(81, Math.min(241, Math.round(secs * 16) + 1))
    if (options.resolution && options.resolution !== 'auto') {
      input.resolution = options.resolution
    }
    if (options.aspectRatio && options.aspectRatio !== 'auto') {
      input.aspect_ratio = options.aspectRatio
    }
    return input
  }

  // WAN 3.0 — first frame rides start_image_url (set generically above),
  // end frame end_image_url. `audio` defaults TRUE on fal's side, so it is
  // always sent. Duration null = let the model pick.
  if (model.id === 'wan-3.0') {
    input.prompt = prompt
    input.aspect_ratio =
      options.aspectRatio && model.aspectRatios.includes(options.aspectRatio)
        ? options.aspectRatio
        : model.defaultAspectRatio
    const dur =
      options.duration && model.durations?.includes(options.duration)
        ? options.duration
        : model.defaultDuration
    input.duration = !dur || dur === 'auto' ? null : parseInt(dur)
    if (model.resolutions && options.resolution && model.resolutions.includes(options.resolution)) {
      input.resolution = options.resolution
    } else if (model.defaultResolution) {
      input.resolution = model.defaultResolution
    }
    input.audio = !!options.enableAudio
    // Reference audio: in practice Wan uses the supplied clip itself as the
    // shot's audio and lip-syncs to it. Only the reference-to-video endpoint
    // accepts it; fal's cap is 5 URLs totalling 15 seconds, and it rejects the
    // whole request if that is exceeded, so trim to 5 here rather than letting
    // the submit fail.
    if (options.audioUrls?.length) {
      input.reference_audio_urls = options.audioUrls.slice(0, 5)
    }
    return input
  }

  // MINIMAX H3 MAX — prompt_expansion_mode is a required field ('balanced'
  // returns in ~1s, 'quality' spends up to 30s rewriting the prompt).
  // Image-to-video has no aspect_ratio: the frame decides. Sound is always
  // generated; fal offers no switch.
  if (model.id === 'minimax-h3-max') {
    input.prompt = prompt
    input.prompt_expansion_mode = 'balanced'
    if (!options.imageUrl) {
      input.aspect_ratio =
        options.aspectRatio && model.aspectRatios.includes(options.aspectRatio)
          ? options.aspectRatio
          : model.defaultAspectRatio
    }
    if (options.duration && model.durations?.includes(options.duration)) {
      input.duration = parseInt(options.duration)
    } else if (model.defaultDuration) {
      input.duration = parseInt(model.defaultDuration)
    }
    if (model.resolutions && options.resolution && model.resolutions.includes(options.resolution)) {
      input.resolution = options.resolution
    } else if (model.defaultResolution) {
      input.resolution = model.defaultResolution
    }
    return input
  }

  // GEMINI OMNI FLASH — prompt, 16:9 / 9:16, integer duration 3-10. No
  // resolution field, no audio switch (always on).
  if (model.id === 'gemini-omni-flash') {
    input.prompt = prompt
    input.aspect_ratio =
      options.aspectRatio && model.aspectRatios.includes(options.aspectRatio)
        ? options.aspectRatio
        : model.defaultAspectRatio
    if (options.duration && model.durations?.includes(options.duration)) {
      input.duration = parseInt(options.duration)
    } else if (model.defaultDuration) {
      input.duration = parseInt(model.defaultDuration)
    }
    return input
  }

  // Default fallback (shouldn't reach here)
  input.prompt = prompt
  return input
}
