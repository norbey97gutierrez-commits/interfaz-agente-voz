import type { VoiceEvent } from '../types/voice'

const DEFAULT_API_BASE_URL = 'http://127.0.0.1:8000'
const DEFAULT_SESSION_ID = 'demo_session'

interface VoiceSocketHandlers {
  onOpen?: () => void
  onClose?: (event: CloseEvent) => void
  onError?: (error: Event) => void
  onRawJsonMessage?: (raw: string) => void
  onJsonEvent?: (event: VoiceEvent) => void
  onBinaryChunk?: (chunk: ArrayBuffer) => void
}

const isAbsoluteUrl = (value: string): boolean => /^https?:\/\//i.test(value)
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null
const asString = (value: unknown): string | null =>
  typeof value === 'string' ? value : null
const asNumber = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null
const asStringArray = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []

const normalizeVoiceEvent = (input: unknown): VoiceEvent | null => {
  if (!isObject(input)) {
    return null
  }

  const event = asString(input.event)
  if (!event) {
    return null
  }

  if (event === 'final_transcript') {
    const payload = isObject(input.payload) ? input.payload : null
    const text = asString(input.text) ?? asString(payload?.text) ?? ''
    return { event, text }
  }

  if (event === 'call_ringing') return { event }
  if (event === 'turn_to_user') return { event }
  if (event === 'audio_interrupted') {
    const payload = isObject(input.payload) ? input.payload : null
    const reason = asString(input.reason) ?? asString(payload?.reason) ?? undefined
    return { event, reason }
  }
  if (event === 'stop_audio') {
    const payload = isObject(input.payload) ? input.payload : null
    const reason = asString(input.reason) ?? asString(payload?.reason) ?? undefined
    return { event, reason }
  }

  if (event === 'structured_output') {
    const payload = isObject(input.payload) ? input.payload : input
    return {
      event,
      payload: {
        answer: asString(payload.answer) ?? '',
        sources: asStringArray(payload.sources),
        confidence: asNumber(payload.confidence) ?? 0,
        speech_text: asString(payload.speech_text) ?? '',
        call_state: asString(payload.call_state) ?? undefined,
        should_close: payload.should_close === true,
      },
    }
  }

  if (event === 'tts_audio') {
    const payload = isObject(input.payload) ? input.payload : null
    const audioBase64 = asString(input.audio_base64) ?? asString(payload?.audio_base64) ?? ''
    return { event, audioBase64 }
  }

  if (event === 'audio_end') {
    return { event }
  }

  if (event === 'call_end') {
    const payload = isObject(input.payload) ? input.payload : null
    const detail =
      asString(input.detail) ?? asString(payload?.detail) ?? asString(input.message) ?? 'Llamada finalizada.'
    return { event, detail }
  }

  if (event === 'error') {
    const payload = isObject(input.payload) ? input.payload : null
    const detail =
      asString(input.detail) ?? asString(payload?.detail) ?? asString(input.message) ?? 'Error desconocido.'
    return { event, detail }
  }

  return null
}

export const getApiBaseUrl = (): string => {
  const configuredBase = import.meta.env.VITE_API_BASE_URL?.trim()
  if (configuredBase) {
    return configuredBase
  }

  // En desarrollo usamos proxy de Vite para evitar errores CORS.
  return import.meta.env.DEV ? '/api' : DEFAULT_API_BASE_URL
}

export const buildVoiceWsUrl = (apiBaseUrl: string): string => {
  if (isAbsoluteUrl(apiBaseUrl)) {
    const base = new URL(apiBaseUrl)
    const protocol = base.protocol === 'https:' ? 'wss:' : 'ws:'
    return `${protocol}//${base.host}/ws/voice`
  }

  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${protocol}//${window.location.host}/ws/voice`
}

export const getDefaultSessionId = (): string => DEFAULT_SESSION_ID

export class WsVoiceClient {
  private ws: WebSocket | null = null
  private hasSentInit = false
  private readonly apiBaseUrl: string
  private readonly handlers: VoiceSocketHandlers

  constructor(apiBaseUrl: string, handlers: VoiceSocketHandlers) {
    this.apiBaseUrl = apiBaseUrl
    this.handlers = handlers
  }

  connect(sessionId = DEFAULT_SESSION_ID): Promise<void> {
    if (this.ws) {
      this.close(1000, 'restart_session')
    }
    this.hasSentInit = false

    return new Promise((resolve, reject) => {
      const wsUrl = buildVoiceWsUrl(this.apiBaseUrl)
      const socket = new WebSocket(wsUrl)
      socket.binaryType = 'arraybuffer'

      socket.onopen = () => {
        this.ws = socket
        socket.send(JSON.stringify({ session_id: sessionId, event: 'Start_Transaction_Alert' }))
        this.hasSentInit = true
        this.handlers.onOpen?.()
        resolve()
      }

      socket.onerror = (error) => {
        this.handlers.onError?.(error)
        reject(new Error('No se pudo abrir la conexión WebSocket.'))
      }

      socket.onclose = (event) => {
        this.hasSentInit = false
        this.handlers.onClose?.(event)
      }

      socket.onmessage = (message) => {
        if (typeof message.data === 'string') {
          this.handlers.onRawJsonMessage?.(message.data)
          try {
            const parsed = JSON.parse(message.data) as unknown
            const normalized = normalizeVoiceEvent(parsed)
            if (normalized) {
              this.handlers.onJsonEvent?.(normalized)
            }
          } catch {
            this.handlers.onJsonEvent?.({
              event: 'error',
              detail: `Mensaje JSON inválido: ${message.data}`,
            })
          }
          return
        }

        if (message.data instanceof ArrayBuffer) {
          this.handlers.onBinaryChunk?.(message.data)
          return
        }

        if (message.data instanceof Blob) {
          void message.data.arrayBuffer().then((buffer) => {
            this.handlers.onBinaryChunk?.(buffer)
          })
        }
      }
    })
  }

  sendAudioChunk(chunk: ArrayBuffer): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.hasSentInit) {
      return false
    }
    if (!(chunk instanceof ArrayBuffer)) {
      return false
    }
    this.ws.send(chunk)
    return true
  }

  sendEndAudio(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.hasSentInit) {
      return
    }
    this.ws.send('end_audio')
  }

  sendUserText(text: string): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.hasSentInit) {
      return false
    }
    this.ws.send(
      JSON.stringify({
        type: 'user_text',
        payload: { text },
      }),
    )
    return true
  }

  sendUserListening(): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.hasSentInit) {
      return false
    }
    this.ws.send(
      JSON.stringify({
        type: 'user_listening',
        payload: { state: 'started' },
      }),
    )
    return true
  }

  sendUserStartedSpeaking(): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.hasSentInit) {
      return false
    }
    this.ws.send(
      JSON.stringify({
        type: 'user_started_speaking',
      }),
    )
    return true
  }

  sendAudioFormat(sampleRate: number, bitsPerSample = 16, channels = 1): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.hasSentInit) {
      return false
    }
    this.ws.send(
      JSON.stringify({
        type: 'audio_format',
        payload: {
          sample_rate: sampleRate,
          bits_per_sample: bitsPerSample,
          channels,
        },
      }),
    )
    return true
  }

  close(code = 1000, reason = 'manual_close'): void {
    if (!this.ws) {
      return
    }
    this.ws.close(code, reason)
    this.ws = null
    this.hasSentInit = false
  }
}
