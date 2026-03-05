import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { getApiBaseUrl, getDefaultSessionId, WsVoiceClient } from '../services/wsVoiceClient'
import type {
  ConnectionState,
  EventLogEntry,
  HealthState,
  StructuredOutputPayload,
  VoiceEvent,
} from '../types/voice'

const MAX_LOG_ENTRIES = 120
const PCM_SAMPLE_RATE = 16000
const PCM_CHUNK_SAMPLES = 800
const MIN_RECORDING_MS = 700
const MIN_AUDIO_BYTES_FOR_STT = 9600
const SCRIPT_PROCESSOR_BUFFER_SIZE = 2048
const TURN_SILENCE_END_MS = 520
const BASE_VOICE_ACTIVITY_THRESHOLD = 0.01
const VOICE_ACTIVITY_MULTIPLIER = 3.4
const MIN_VOICE_ACTIVE_MS = 160
const TURN_MAX_DURATION_MS = 5500
const MAX_SILENT_TURN_MS = 9500
const PREVOICE_BUFFER_MS = 280
const ENABLE_BROWSER_STT = false
const AUTO_START_USER_TURN = true
const TURN_VAD_WARMUP_MS = 80
// Pausa de comprension: el humano oye la pregunta completa antes de responder.
const AUTO_START_AFTER_TURN_READY_MS = 250
const MIN_VOICE_CAPTURE_MS = 650
const VOICE_HANGOVER_MS = 300
const QUICK_CONFIRM_MIN_RECORDING_MS = 460
const QUICK_CONFIRM_MIN_AUDIO_BYTES_FOR_STT = 6400
const QUICK_CONFIRM_TURN_SILENCE_END_MS = 360
const QUICK_CONFIRM_MIN_VOICE_CAPTURE_MS = 430
const CONFIRMATION_MIN_TURN_RMS = 0.0045
const GENERAL_MIN_TURN_RMS = 0.0018

type AudioContextConstructor = typeof AudioContext
type BrowserSpeechRecognition = {
  lang: string
  continuous: boolean
  interimResults: boolean
  maxAlternatives: number
  onresult: ((event: { results?: ArrayLike<ArrayLike<{ transcript?: string }>> }) => void) | null
  onerror: ((event: { error?: string }) => void) | null
  onend: (() => void) | null
  start: () => void
  stop: () => void
}
type BrowserSpeechRecognitionConstructor = new () => BrowserSpeechRecognition
type LastSessionStatus = 'idle' | 'recording' | 'processing' | 'success' | 'error'

const getAudioContextConstructor = (): AudioContextConstructor | null => {
  const audioWindow = window as Window & { webkitAudioContext?: AudioContextConstructor }
  return window.AudioContext ?? audioWindow.webkitAudioContext ?? null
}

const getSpeechRecognitionConstructor = (): BrowserSpeechRecognitionConstructor | null => {
  const speechWindow = window as Window & {
    webkitSpeechRecognition?: BrowserSpeechRecognitionConstructor
    SpeechRecognition?: BrowserSpeechRecognitionConstructor
  }
  return speechWindow.SpeechRecognition ?? speechWindow.webkitSpeechRecognition ?? null
}

const IS_LITTLE_ENDIAN = (() => {
  const probe = new Uint16Array([0x00ff])
  return new Uint8Array(probe.buffer)[0] === 0xff
})()

const downsampleFloat32 = (
  input: Float32Array,
  inputRate: number,
  outputRate: number,
): Float32Array => {
  if (inputRate === outputRate) {
    return input
  }
  if (outputRate > inputRate) {
    throw new Error('No se puede upsamplear PCM en este flujo.')
  }

  const ratio = inputRate / outputRate
  const outputLength = Math.round(input.length / ratio)
  const output = new Float32Array(outputLength)
  let outputOffset = 0
  let inputOffset = 0

  while (outputOffset < outputLength) {
    const nextInputOffset = Math.round((outputOffset + 1) * ratio)
    let sum = 0
    let count = 0

    for (let i = inputOffset; i < nextInputOffset && i < input.length; i += 1) {
      sum += input[i]
      count += 1
    }

    output[outputOffset] = count > 0 ? sum / count : 0
    outputOffset += 1
    inputOffset = nextInputOffset
  }

  return output
}

const encodePcm16Le = (input: Float32Array): ArrayBuffer => {
  const pcm16 = new Int16Array(input.length)
  for (let i = 0; i < input.length; i += 1) {
    const s = Math.max(-1, Math.min(1, input[i]))
    pcm16[i] = s < 0 ? s * 0x8000 : s * 0x7fff
  }
  if (!IS_LITTLE_ENDIAN) {
    const out = new ArrayBuffer(input.length * 2)
    const view = new DataView(out)
    for (let i = 0; i < pcm16.length; i += 1) {
      view.setInt16(i * 2, pcm16[i], true)
    }
    return out
  }
  return pcm16.buffer
}

const concatFloat32 = (a: Float32Array, b: Float32Array): Float32Array => {
  if (a.length === 0) {
    return b
  }
  if (b.length === 0) {
    return a
  }
  const output = new Float32Array(a.length + b.length)
  output.set(a, 0)
  output.set(b, a.length)
  return output
}

const computeRms = (input: Float32Array): number => {
  if (input.length === 0) {
    return 0
  }
  let sumSquares = 0
  for (let i = 0; i < input.length; i += 1) {
    const sample = input[i]
    sumSquares += sample * sample
  }
  return Math.sqrt(sumSquares / input.length)
}

const decodeBase64ToArrayBuffer = (value: string): ArrayBuffer => {
  const binary = window.atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes.buffer
}

export const useVoiceSession = () => {
  const apiBaseUrl = useMemo(() => getApiBaseUrl(), [])
  const sessionId = useMemo(() => getDefaultSessionId(), [])

  const [healthState, setHealthState] = useState<HealthState>('checking')
  const [healthDetail, setHealthDetail] = useState<string>('Verificando backend...')
  const [connectionState, setConnectionState] = useState<ConnectionState>('disconnected')
  const [isRecording, setIsRecording] = useState(false)
  const [finalTranscript, setFinalTranscript] = useState('')
  const [structuredOutput, setStructuredOutput] = useState<StructuredOutputPayload | null>(null)
  const [ttsAudioUrl, setTtsAudioUrl] = useState<string | null>(null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [eventLog, setEventLog] = useState<EventLogEntry[]>([])
  const [lastRawJsonMessage, setLastRawJsonMessage] = useState<string>('')
  const [lastSocketClose, setLastSocketClose] = useState<string>('')
  const [audioStats, setAudioStats] = useState({ chunks: 0, bytes: 0 })
  const [sessionRunId, setSessionRunId] = useState<string>('run-0')
  const [hasAttemptedSession, setHasAttemptedSession] = useState(false)
  const [autoSessionActive, setAutoSessionActive] = useState(false)
  const [turnReadyForRecording, setTurnReadyForRecording] = useState(false)
  const [lastSessionStatus, setLastSessionStatus] = useState<LastSessionStatus>('idle')
  const [lastSessionDetail, setLastSessionDetail] = useState<string>('Sin sesion reciente.')
  const [lastSessionAudioStats, setLastSessionAudioStats] = useState({ chunks: 0, bytes: 0 })

  const wsClientRef = useRef<WsVoiceClient | null>(null)
  const mediaStreamRef = useRef<MediaStream | null>(null)
  const audioContextRef = useRef<AudioContext | null>(null)
  const sourceNodeRef = useRef<MediaStreamAudioSourceNode | null>(null)
  const scriptProcessorRef = useRef<ScriptProcessorNode | null>(null)
  const muteNodeRef = useRef<GainNode | null>(null)
  const ttsChunksRef = useRef<ArrayBuffer[]>([])
  const pcmQueueRef = useRef<Float32Array>(new Float32Array(0))
  const recordingStartedAtRef = useRef<number>(0)
  const turnStartedAtRef = useRef<number>(0)
  const firstVoiceAtRef = useRef<number>(0)
  const lastVoiceAtRef = useRef<number>(0)
  const turnHasVoiceRef = useRef(false)
  const voicedAccumulatedMsRef = useRef(0)
  const voiceFloorRmsRef = useRef(0.0008)
  const preVoicePcmRef = useRef<Float32Array>(new Float32Array(0))
  const hasSentVoiceAudioRef = useRef(false)
  const turnStartedSpeakingSignaledRef = useRef(false)
  const turnAudioBytesRef = useRef(0)
  const turnSumSquaresRef = useRef(0)
  const turnSamplesRef = useRef(0)
  const finalizingTurnRef = useRef(false)
  const sentAudioChunksRef = useRef<number>(0)
  const sentAudioBytesRef = useRef<number>(0)
  const receivedWorkletFramesRef = useRef<number>(0)
  const objectUrlRef = useRef<string | null>(null)
  const manualCloseRef = useRef(false)
  const turnReadyFallbackTimerRef = useRef<number | null>(null)
  const autoStartTimerRef = useRef<number | null>(null)
  const turnReadyPendingAfterPlaybackRef = useRef(false)
  const isTtsPlayingRef = useRef(false)
  const speechRecognitionRef = useRef<BrowserSpeechRecognition | null>(null)
  const startRecordingRef = useRef<(() => Promise<void>) | null>(null)
  const connectionStateRef = useRef<ConnectionState>('disconnected')
  const autoSessionActiveRef = useRef(false)
  const isRecordingRef = useRef(false)
  const callStateRef = useRef<string>('ESPERANDO_IDENTIDAD')

  const appendLog = useCallback((type: string, detail: string) => {
    const entry: EventLogEntry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      timestamp: new Date().toLocaleTimeString(),
      type,
      detail,
    }

    setEventLog((prev) => [entry, ...prev].slice(0, MAX_LOG_ENTRIES))
  }, [])

  useEffect(() => {
    connectionStateRef.current = connectionState
  }, [connectionState])

  useEffect(() => {
    autoSessionActiveRef.current = autoSessionActive
  }, [autoSessionActive])

  useEffect(() => {
    isRecordingRef.current = isRecording
  }, [isRecording])

  const cleanAudioUrl = useCallback(() => {
    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current)
      objectUrlRef.current = null
    }
    setTtsAudioUrl(null)
  }, [])

  const clearTurnReadyFallback = useCallback(() => {
    if (turnReadyFallbackTimerRef.current !== null) {
      window.clearTimeout(turnReadyFallbackTimerRef.current)
      turnReadyFallbackTimerRef.current = null
    }
  }, [])

  const clearAutoStartTimer = useCallback(() => {
    if (autoStartTimerRef.current !== null) {
      window.clearTimeout(autoStartTimerRef.current)
      autoStartTimerRef.current = null
    }
  }, [])

  const scheduleAutoStart = useCallback(
    (delayMs: number) => {
      if (!AUTO_START_USER_TURN) {
        return
      }
      clearAutoStartTimer()
      autoStartTimerRef.current = window.setTimeout(() => {
        autoStartTimerRef.current = null
        if (
          autoSessionActiveRef.current &&
          !isRecordingRef.current &&
          connectionStateRef.current === 'connected'
        ) {
          void startRecordingRef.current?.()
        }
      }, delayMs)
    },
    [clearAutoStartTimer],
  )

  const releaseMediaStream = useCallback(() => {
    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach((track) => track.stop())
      mediaStreamRef.current = null
    }
  }, [])

  const stopPcmCapture = useCallback(async () => {
    if (scriptProcessorRef.current) {
      scriptProcessorRef.current.onaudioprocess = null
      scriptProcessorRef.current.disconnect()
      scriptProcessorRef.current = null
    }
    sourceNodeRef.current?.disconnect()
    sourceNodeRef.current = null
    muteNodeRef.current?.disconnect()
    muteNodeRef.current = null

    if (audioContextRef.current) {
      await audioContextRef.current.close()
      audioContextRef.current = null
    }
  }, [])

  const disconnectSocket = useCallback(() => {
    wsClientRef.current?.close()
    wsClientRef.current = null
  }, [])

  const sendPcmChunk = useCallback(
    (pcmFloat: Float32Array) => {
      if (pcmFloat.length === 0) {
        return
      }
      const pcmChunk = encodePcm16Le(pcmFloat)
      if (pcmChunk.byteLength === 0) {
        return
      }
      const wasSent = wsClientRef.current?.sendAudioChunk(pcmChunk) ?? false
      if (!wasSent) {
        return
      }
      sentAudioChunksRef.current += 1
      sentAudioBytesRef.current += pcmChunk.byteLength
      turnAudioBytesRef.current += pcmChunk.byteLength
      setAudioStats({
        chunks: sentAudioChunksRef.current,
        bytes: sentAudioBytesRef.current,
      })
    },
    [],
  )

  const flushPcmQueue = useCallback(() => {
    const queued = pcmQueueRef.current
    if (queued.length > 0) {
      sendPcmChunk(queued)
      pcmQueueRef.current = new Float32Array(0)
    }
  }, [sendPcmChunk])

  const finalizeCurrentTurn = useCallback(
    async (mode: 'manual' | 'auto') => {
      if (finalizingTurnRef.current || !isRecordingRef.current) {
        return
      }
      finalizingTurnRef.current = true
      try {
        const elapsedMs = Date.now() - recordingStartedAtRef.current
        const inConfirmationState =
          callStateRef.current === 'ESPERANDO_IDENTIDAD' ||
          callStateRef.current === 'ESPERANDO_CONFIRMACION_TX'
        const minRecordingMs = inConfirmationState
          ? QUICK_CONFIRM_MIN_RECORDING_MS
          : MIN_RECORDING_MS
        const minAudioBytes = inConfirmationState
          ? QUICK_CONFIRM_MIN_AUDIO_BYTES_FOR_STT
          : MIN_AUDIO_BYTES_FOR_STT
        if (mode === 'manual' && elapsedMs < minRecordingMs) {
          await new Promise<void>((resolve) => {
            window.setTimeout(resolve, minRecordingMs - elapsedMs)
          })
        }
        flushPcmQueue()
        if (receivedWorkletFramesRef.current === 0) {
          throw new Error(
            'No se detecto audio del microfono. Verifica permisos y habla de forma continua 2-3 segundos.',
          )
        }
        if (!turnHasVoiceRef.current || voicedAccumulatedMsRef.current < MIN_VOICE_ACTIVE_MS) {
          setLastSessionStatus('idle')
          setLastSessionDetail('Turno descartado: no se detecto voz clara.')
          setLastSessionAudioStats({
            chunks: sentAudioChunksRef.current,
            bytes: sentAudioBytesRef.current,
          })
          appendLog(
            'recorder',
            `Turno descartado por baja voz (voz_ms=${Math.round(voicedAccumulatedMsRef.current)}).`,
          )
          setIsRecording(false)
          isRecordingRef.current = false
          setConnectionState('connected')
          setTurnReadyForRecording(true)
          return
        }
        const turnRms =
          turnSamplesRef.current > 0
            ? Math.sqrt(turnSumSquaresRef.current / turnSamplesRef.current)
            : 0
        const inConfirmationStateForRms =
          callStateRef.current === 'ESPERANDO_IDENTIDAD' ||
          callStateRef.current === 'ESPERANDO_CONFIRMACION_TX'
        const minTurnRms = inConfirmationStateForRms
          ? CONFIRMATION_MIN_TURN_RMS
          : GENERAL_MIN_TURN_RMS
        if (turnRms < minTurnRms) {
          setLastSessionStatus('idle')
          setLastSessionDetail(
            `Turno descartado por baja energia de voz (rms=${turnRms.toFixed(4)}).`,
          )
          setLastSessionAudioStats({
            chunks: sentAudioChunksRef.current,
            bytes: sentAudioBytesRef.current,
          })
          appendLog(
            'recorder',
            `Turno descartado por energia baja (rms=${turnRms.toFixed(4)}, min=${minTurnRms.toFixed(4)}).`,
          )
          setIsRecording(false)
          isRecordingRef.current = false
          setConnectionState('connected')
          setTurnReadyForRecording(true)
          return
        }
        if (turnAudioBytesRef.current < minAudioBytes) {
          throw new Error('Se capturo muy poco audio en el turno. Habla un poco mas seguido.')
        }
        wsClientRef.current?.sendEndAudio()
        setLastSessionStatus('processing')
        setLastSessionDetail('Audio enviado. Procesando respuesta...')
        setLastSessionAudioStats({
          chunks: sentAudioChunksRef.current,
          bytes: sentAudioBytesRef.current,
        })
        appendLog(
          'recorder',
          `Turno enviado (${mode}). chunks=${sentAudioChunksRef.current}, bytes=${sentAudioBytesRef.current}`,
        )
        setIsRecording(false)
        isRecordingRef.current = false
        setConnectionState('processing')
      } catch (error) {
        setIsRecording(false)
        isRecordingRef.current = false
        setConnectionState('connected')
        const detail = error instanceof Error ? error.message : 'No se pudo enviar el audio del turno.'
        setErrorMessage(detail)
        setLastSessionStatus('error')
        setLastSessionDetail(detail)
        setLastSessionAudioStats({
          chunks: sentAudioChunksRef.current,
          bytes: sentAudioBytesRef.current,
        })
        setTurnReadyForRecording(true)
        appendLog('error', detail)
      } finally {
        finalizingTurnRef.current = false
      }
    },
    [appendLog, flushPcmQueue, releaseMediaStream, stopPcmCapture],
  )

  const resetConversation = useCallback(() => {
    setFinalTranscript('')
    setStructuredOutput(null)
    cleanAudioUrl()
    ttsChunksRef.current = []
    pcmQueueRef.current = new Float32Array(0)
    preVoicePcmRef.current = new Float32Array(0)
    hasSentVoiceAudioRef.current = false
    turnSumSquaresRef.current = 0
    turnSamplesRef.current = 0
    sentAudioChunksRef.current = 0
    sentAudioBytesRef.current = 0
    turnAudioBytesRef.current = 0
    turnHasVoiceRef.current = false
    voicedAccumulatedMsRef.current = 0
    voiceFloorRmsRef.current = 0.0008
    firstVoiceAtRef.current = 0
    turnStartedSpeakingSignaledRef.current = false
    finalizingTurnRef.current = false
    receivedWorkletFramesRef.current = 0
    setAudioStats({ chunks: 0, bytes: 0 })
    setLastRawJsonMessage('')
    setLastSocketClose('')
    setTurnReadyForRecording(false)
    turnReadyPendingAfterPlaybackRef.current = false
    clearTurnReadyFallback()
    clearAutoStartTimer()
  }, [cleanAudioUrl, clearAutoStartTimer, clearTurnReadyFallback])

  const handleVoiceEvent = useCallback(
    (event: VoiceEvent) => {
      switch (event.event) {
        case 'final_transcript':
          setErrorMessage(null)
          setFinalTranscript(event.text)
          appendLog('final_transcript', event.text)
          break
        case 'call_ringing':
          setErrorMessage(null)
          setConnectionState('processing')
          appendLog('call_ringing', 'Rin Rin... llamada de seguridad iniciada.')
          break
        case 'turn_to_user': {
          setErrorMessage(null)
          const waitingForPlayback = isTtsPlayingRef.current || connectionStateRef.current === 'playing'
          setConnectionState(waitingForPlayback ? 'playing' : 'connected')
          setTurnReadyForRecording(!waitingForPlayback)
          turnReadyPendingAfterPlaybackRef.current = waitingForPlayback
          clearTurnReadyFallback()
          appendLog(
            'turn_to_user',
            waitingForPlayback
              ? 'Turno cedido; esperando fin de audio del agente para abrir micro.'
              : 'Turno habilitado para responder.',
          )
          if (!waitingForPlayback && !isRecordingRef.current) {
            scheduleAutoStart(AUTO_START_AFTER_TURN_READY_MS)
          }
          break
        }
        case 'audio_interrupted':
        case 'stop_audio':
          // Barge-in: el usuario empezó a hablar, detener reproducción del agente.
          isTtsPlayingRef.current = false
          cleanAudioUrl()
          ttsChunksRef.current = []
          if (!isRecordingRef.current) {
            setConnectionState('connected')
          }
          appendLog('audio_interrupted', event.reason ?? 'Interrupción por voz del usuario.')
          break
        case 'structured_output':
          setErrorMessage(null)
          setStructuredOutput(event.payload)
          if (event.payload.call_state) {
            callStateRef.current = event.payload.call_state
          }
          setConnectionState('processing')
          appendLog('structured_output', 'Respuesta estructurada recibida.')
          if (autoSessionActiveRef.current && !isRecordingRef.current) {
            clearTurnReadyFallback()
            turnReadyFallbackTimerRef.current = window.setTimeout(() => {
              if (
                connectionStateRef.current === 'processing' &&
                ttsChunksRef.current.length === 0 &&
                !isRecordingRef.current
              ) {
                setConnectionState('connected')
                turnReadyPendingAfterPlaybackRef.current = true
              }
            }, 2000)
          }
          break
        case 'tts_audio': {
          try {
            const audioBuffer = decodeBase64ToArrayBuffer(event.audioBase64)
            if (audioBuffer.byteLength > 0) {
              ttsChunksRef.current.push(audioBuffer)
              appendLog('tts_audio', `Audio base64 recibido (${audioBuffer.byteLength} bytes).`)
            }
          } catch {
            appendLog('error', 'No se pudo decodificar audio base64 del agente.')
          }
          break
        }
        case 'audio_end': {
          setErrorMessage(null)
          setLastSessionStatus('success')
          setLastSessionDetail('Respuesta de audio completada.')
          setLastSessionAudioStats({
            chunks: sentAudioChunksRef.current,
            bytes: sentAudioBytesRef.current,
          })
          appendLog('audio_end', 'Fin de audio TTS.')
          if (ttsChunksRef.current.length > 0) {
            isTtsPlayingRef.current = true
            const audioBlob = new Blob(ttsChunksRef.current)
            const audioUrl = URL.createObjectURL(audioBlob)
            cleanAudioUrl()
            objectUrlRef.current = audioUrl
            setTtsAudioUrl(audioUrl)
            ttsChunksRef.current = []
            setConnectionState('playing')
          } else {
            isTtsPlayingRef.current = false
            setConnectionState('connected')
            if (turnReadyPendingAfterPlaybackRef.current) {
              setTurnReadyForRecording(true)
              turnReadyPendingAfterPlaybackRef.current = false
            }
          }
          clearTurnReadyFallback()
          break
        }
        case 'call_end':
          setErrorMessage(null)
          setConnectionState('disconnected')
          setAutoSessionActive(false)
          autoSessionActiveRef.current = false
          setTurnReadyForRecording(false)
          turnReadyPendingAfterPlaybackRef.current = false
          clearTurnReadyFallback()
          setLastSessionStatus('success')
          setLastSessionDetail(event.detail)
          appendLog('call_end', event.detail)
          break
        case 'error':
          const lowered = event.detail.toLowerCase()
          if (
            lowered.includes('relleno incorrecto') ||
            lowered.includes('incorrect padding') ||
            lowered.includes('padding')
          ) {
            const friendly =
              'Audio no valido para STT. Habla 2-3 segundos seguidos y evita cortar demasiado rapido.'
            setErrorMessage(friendly)
            setLastSessionStatus('error')
            setLastSessionDetail(friendly)
            setLastSessionAudioStats({
              chunks: sentAudioChunksRef.current,
              bytes: sentAudioBytesRef.current,
            })
            appendLog('error', `${friendly} (detalle original: ${event.detail})`)
          } else {
            setErrorMessage(event.detail)
            setAutoSessionActive(false)
            autoSessionActiveRef.current = false
            setTurnReadyForRecording(false)
            turnReadyPendingAfterPlaybackRef.current = false
            clearTurnReadyFallback()
            setLastSessionStatus('error')
            setLastSessionDetail(event.detail)
            setLastSessionAudioStats({
              chunks: sentAudioChunksRef.current,
              bytes: sentAudioBytesRef.current,
            })
            appendLog('error', event.detail)
          }
          break
      }
    },
    [appendLog, cleanAudioUrl, clearTurnReadyFallback],
  )

  const initSocket = useCallback(async () => {
    setConnectionState('connecting')
    setErrorMessage(null)

    const client = new WsVoiceClient(apiBaseUrl, {
      onOpen: () => {
        if (wsClientRef.current !== client) {
          return
        }
        setErrorMessage(null)
        setConnectionState('connected')
        appendLog('socket', `Conectado. session_id="${sessionId}"`)
      },
      onClose: (event) => {
        if (wsClientRef.current !== client) {
          return
        }
        const wasManualClose = manualCloseRef.current
        manualCloseRef.current = false
        setConnectionState('disconnected')
        setAutoSessionActive(false)
        autoSessionActiveRef.current = false
        setTurnReadyForRecording(false)
        clearTurnReadyFallback()
        clearAutoStartTimer()
        setLastSocketClose(`code=${event.code}, reason=${event.reason || 'n/a'}`)
        const isExpectedClose = event.code === 1000 || event.code === 1001
        if (!wasManualClose && !isExpectedClose) {
          setErrorMessage('La conexion WebSocket se cerro inesperadamente.')
          appendLog('socket', `Cierre inesperado de WebSocket (code=${event.code}).`)
        } else {
          appendLog('socket', `Conexion cerrada (code=${event.code}).`)
        }
        void stopPcmCapture()
        releaseMediaStream()
        setIsRecording(false)
        isRecordingRef.current = false
      },
      onError: () => {
        if (wsClientRef.current !== client) {
          return
        }
        setErrorMessage('Error de conexion WebSocket.')
        appendLog('socket', 'Error en WebSocket.')
      },
      onJsonEvent: handleVoiceEvent,
      onRawJsonMessage: (raw) => {
        if (wsClientRef.current !== client) {
          return
        }
        setLastRawJsonMessage(raw)
      },
      onBinaryChunk: (chunk) => {
        if (wsClientRef.current !== client) {
          return
        }
        ttsChunksRef.current.push(chunk)
      },
    })

    wsClientRef.current = client
    await client.connect(sessionId)
  }, [apiBaseUrl, appendLog, clearAutoStartTimer, clearTurnReadyFallback, handleVoiceEvent, sessionId])

  const startRecording = useCallback(async () => {
    if (isRecording || connectionState === 'connecting') {
      return
    }

    try {
      if (!autoSessionActive) {
        setAutoSessionActive(true)
        autoSessionActiveRef.current = true
        const runId = `run-${Date.now()}`
        setSessionRunId(runId)
        setHasAttemptedSession(true)
        setLastSessionStatus('processing')
        setLastSessionDetail('Iniciando simulacion de llamada...')
        setLastSessionAudioStats({ chunks: 0, bytes: 0 })
      }
      setErrorMessage(null)
      if (connectionState === 'disconnected') {
        resetConversation()
        manualCloseRef.current = true
        disconnectSocket()
        await initSocket()
        setConnectionState('connected')
        appendLog('call', 'Alerta de transaccion disparada. Esperando respuesta del agente.')
        return
      }
      if (!turnReadyForRecording) {
        return
      }
      appendLog('recorder', 'Turno usuario iniciado. Preparando captura...')

      const SpeechRecognitionClass = getSpeechRecognitionConstructor()
      if (ENABLE_BROWSER_STT && SpeechRecognitionClass) {
        const recognition = new SpeechRecognitionClass()
        speechRecognitionRef.current = recognition
        let transcriptSent = false

        recognition.lang = 'es-CO'
        recognition.continuous = false
        recognition.interimResults = false
        recognition.maxAlternatives = 1

        setIsRecording(true)
        isRecordingRef.current = true
        setConnectionState('listening')
        setTurnReadyForRecording(false)
        appendLog('recorder', 'Microfono listo para escuchar.')
        appendLog('recorder', 'Captura STT navegador iniciada.')

        recognition.onresult = (event) => {
          const text = String(event.results?.[0]?.[0]?.transcript ?? '').trim()
          if (!text) {
            return
          }
          transcriptSent = true
          setFinalTranscript(text)
          appendLog('final_transcript', text)
          wsClientRef.current?.sendUserText(text)
          setIsRecording(false)
          isRecordingRef.current = false
          setConnectionState('processing')
          setLastSessionStatus('processing')
          setLastSessionDetail('Texto enviado por STT. Procesando respuesta...')
        }

        recognition.onerror = () => {
          setIsRecording(false)
          isRecordingRef.current = false
          setConnectionState('connected')
          setTurnReadyForRecording(true)
          appendLog('error', 'STT del navegador no pudo reconocer audio en este turno.')
        }

        recognition.onend = () => {
          speechRecognitionRef.current = null
          if (!transcriptSent) {
            setIsRecording(false)
            isRecordingRef.current = false
            setConnectionState('connected')
            setTurnReadyForRecording(true)
          }
        }

        recognition.start()
        return
      }

      const hasPersistentCapture =
        mediaStreamRef.current &&
        audioContextRef.current &&
        scriptProcessorRef.current &&
        sourceNodeRef.current &&
        muteNodeRef.current
      if (!hasPersistentCapture) {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: { channelCount: 1 },
        })
        mediaStreamRef.current = stream
        const AudioContextClass = getAudioContextConstructor()
        if (!AudioContextClass) {
          throw new Error('Tu navegador no soporta Web Audio API.')
        }

        let audioContext: AudioContext
        try {
          audioContext = new AudioContextClass({ sampleRate: PCM_SAMPLE_RATE })
        } catch {
          audioContext = new AudioContextClass()
        }
        audioContextRef.current = audioContext
        if (audioContext.state === 'suspended') {
          await audioContext.resume()
        }
        appendLog('recorder', `AudioContext activo a ${audioContext.sampleRate}Hz.`)

        const sourceNode = audioContext.createMediaStreamSource(stream)
        sourceNodeRef.current = sourceNode

        const scriptProcessor = audioContext.createScriptProcessor(
          SCRIPT_PROCESSOR_BUFFER_SIZE,
          1,
          1,
        )
        scriptProcessorRef.current = scriptProcessor

        const muteNode = audioContext.createGain()
        muteNode.gain.value = 0
        muteNodeRef.current = muteNode

        scriptProcessor.onaudioprocess = (audioProcessingEvent: AudioProcessingEvent) => {
          if (!isRecordingRef.current) {
            return
          }
          const input = audioProcessingEvent.inputBuffer.getChannelData(0)
          if (!input || input.length === 0) {
            return
          }
          const mono = new Float32Array(input.length)
          mono.set(input)
          const downsampled = downsampleFloat32(mono, audioContext.sampleRate, PCM_SAMPLE_RATE)
          if (downsampled.length === 0) {
            return
          }
          receivedWorkletFramesRef.current += 1

          const rms = computeRms(downsampled)
          let frameSumSquares = 0
          for (let i = 0; i < downsampled.length; i += 1) {
            const sample = downsampled[i]
            frameSumSquares += sample * sample
          }
          turnSumSquaresRef.current += frameSumSquares
          turnSamplesRef.current += downsampled.length
          const now = Date.now()
          if (now - turnStartedAtRef.current < TURN_VAD_WARMUP_MS) {
            return
          }
          const adaptiveThreshold = Math.max(
            BASE_VOICE_ACTIVITY_THRESHOLD,
            voiceFloorRmsRef.current * VOICE_ACTIVITY_MULTIPLIER,
          )
          const isVoiceLike = rms >= adaptiveThreshold
          if (isVoiceLike) {
            voicedAccumulatedMsRef.current += (downsampled.length / PCM_SAMPLE_RATE) * 1000
            // Confirmamos voz real acumulada antes de empezar a enviar audio al STT.
            if (voicedAccumulatedMsRef.current >= MIN_VOICE_ACTIVE_MS) {
              turnHasVoiceRef.current = true
              if (!turnStartedSpeakingSignaledRef.current) {
                // Evita falsos "started_speaking" por ruido breve/eco del TTS.
                wsClientRef.current?.sendUserStartedSpeaking()
                turnStartedSpeakingSignaledRef.current = true
              }
            }
            if (firstVoiceAtRef.current === 0) {
              firstVoiceAtRef.current = now
            }
            lastVoiceAtRef.current = now
          } else {
            voiceFloorRmsRef.current = voiceFloorRmsRef.current * 0.98 + Math.min(rms, 0.0025) * 0.02
          }

          // Evita enviar silencio largo: buffer corto previo y envio desde primera voz.
          if (!turnHasVoiceRef.current) {
            preVoicePcmRef.current = concatFloat32(preVoicePcmRef.current, downsampled)
            const maxPreVoiceSamples = Math.max(
              PCM_CHUNK_SAMPLES,
              Math.floor((PCM_SAMPLE_RATE * PREVOICE_BUFFER_MS) / 1000),
            )
            if (preVoicePcmRef.current.length > maxPreVoiceSamples) {
              preVoicePcmRef.current = preVoicePcmRef.current.slice(
                preVoicePcmRef.current.length - maxPreVoiceSamples,
              )
            }
          } else {
            if (!hasSentVoiceAudioRef.current && preVoicePcmRef.current.length > 0) {
              pcmQueueRef.current = concatFloat32(pcmQueueRef.current, preVoicePcmRef.current)
              preVoicePcmRef.current = new Float32Array(0)
            }
            const withinHangover = now - lastVoiceAtRef.current <= VOICE_HANGOVER_MS
            if (!isVoiceLike && !withinHangover) {
              // Evita mandar silencio largo al STT: solo voz + cola corta.
              // No retornamos para permitir que siga la lógica de auto-finalización.
            } else {
              hasSentVoiceAudioRef.current = true
              pcmQueueRef.current = concatFloat32(pcmQueueRef.current, downsampled)
              while (pcmQueueRef.current.length >= PCM_CHUNK_SAMPLES) {
                const chunk = pcmQueueRef.current.slice(0, PCM_CHUNK_SAMPLES)
                sendPcmChunk(chunk)
                pcmQueueRef.current = pcmQueueRef.current.slice(PCM_CHUNK_SAMPLES)
              }
            }
          }

          const inConfirmationState =
            callStateRef.current === 'ESPERANDO_IDENTIDAD' ||
            callStateRef.current === 'ESPERANDO_CONFIRMACION_TX'
          const turnSilenceEndMs = inConfirmationState
            ? QUICK_CONFIRM_TURN_SILENCE_END_MS
            : TURN_SILENCE_END_MS
          const minVoiceCaptureMs = inConfirmationState
            ? QUICK_CONFIRM_MIN_VOICE_CAPTURE_MS
            : MIN_VOICE_CAPTURE_MS
          const minRecordingMs = inConfirmationState
            ? QUICK_CONFIRM_MIN_RECORDING_MS
            : MIN_RECORDING_MS
          const minAudioBytes = inConfirmationState
            ? QUICK_CONFIRM_MIN_AUDIO_BYTES_FOR_STT
            : MIN_AUDIO_BYTES_FOR_STT

          if (
            turnHasVoiceRef.current &&
            !finalizingTurnRef.current &&
            voicedAccumulatedMsRef.current >= MIN_VOICE_ACTIVE_MS &&
            turnAudioBytesRef.current >= minAudioBytes &&
            now - lastVoiceAtRef.current >= turnSilenceEndMs &&
            firstVoiceAtRef.current > 0 &&
            now - firstVoiceAtRef.current >= minVoiceCaptureMs &&
            now - turnStartedAtRef.current >= minRecordingMs
          ) {
            void finalizeCurrentTurn('auto')
            return
          }

          if (
            !finalizingTurnRef.current &&
            now - turnStartedAtRef.current >= TURN_MAX_DURATION_MS &&
            turnHasVoiceRef.current &&
            voicedAccumulatedMsRef.current >= MIN_VOICE_ACTIVE_MS &&
            turnAudioBytesRef.current >= minAudioBytes
          ) {
            void finalizeCurrentTurn('auto')
            return
          }

          if (
            !finalizingTurnRef.current &&
            !turnHasVoiceRef.current &&
            now - turnStartedAtRef.current >= MAX_SILENT_TURN_MS
          ) {
            void finalizeCurrentTurn('auto')
          }
        }

        sourceNode.connect(scriptProcessor)
        scriptProcessor.connect(muteNode)
        muteNode.connect(audioContext.destination)
      }

      setIsRecording(true)
      isRecordingRef.current = true
      setConnectionState('listening')
      setTurnReadyForRecording(false)
      wsClientRef.current?.sendAudioFormat(PCM_SAMPLE_RATE, 16, 1)
      appendLog('recorder', 'Microfono listo para escuchar.')
      turnReadyPendingAfterPlaybackRef.current = false
      recordingStartedAtRef.current = Date.now()
      turnStartedAtRef.current = Date.now()
      firstVoiceAtRef.current = 0
      lastVoiceAtRef.current = Date.now()
      turnHasVoiceRef.current = false
      voicedAccumulatedMsRef.current = 0
      voiceFloorRmsRef.current = 0.0008
      turnStartedSpeakingSignaledRef.current = false
      turnAudioBytesRef.current = 0
      turnSumSquaresRef.current = 0
      turnSamplesRef.current = 0
      finalizingTurnRef.current = false
      preVoicePcmRef.current = new Float32Array(0)
      hasSentVoiceAudioRef.current = false
      appendLog(
        'recorder',
        hasPersistentCapture
          ? 'Microfono persistente reutilizado para nuevo turno.'
          : 'Captura PCM 16kHz iniciada (script-processor).',
      )
    } catch (error) {
      await stopPcmCapture()
      releaseMediaStream()
      setConnectionState('connected')
      const detail =
        error instanceof Error
          ? error.message
          : 'No se pudo iniciar la sesion de voz.'
      setErrorMessage(detail)
      setAutoSessionActive(false)
      autoSessionActiveRef.current = false
      setTurnReadyForRecording(true)
      turnReadyPendingAfterPlaybackRef.current = false
      clearTurnReadyFallback()
      setLastSessionStatus('error')
      setLastSessionDetail(detail)
      appendLog('error', detail)
    }
  }, [
    autoSessionActive,
    appendLog,
    connectionState,
    disconnectSocket,
    finalizeCurrentTurn,
    initSocket,
    isRecording,
    releaseMediaStream,
    resetConversation,
    stopPcmCapture,
    sendPcmChunk,
    turnReadyForRecording,
    clearTurnReadyFallback,
  ])

  useEffect(() => {
    startRecordingRef.current = startRecording
  }, [startRecording])

  const stopRecording = useCallback(() => {
    if (!isRecording) {
      return
    }
    if (speechRecognitionRef.current) {
      speechRecognitionRef.current.stop()
      speechRecognitionRef.current = null
      setIsRecording(false)
      setConnectionState('connected')
      setTurnReadyForRecording(true)
      return
    }
    void finalizeCurrentTurn('manual')
  }, [finalizeCurrentTurn, isRecording])

  const reconnectSocket = useCallback(async () => {
    manualCloseRef.current = true
    disconnectSocket()
    ttsChunksRef.current = []

    try {
      await initSocket()
      appendLog('socket', 'Reconexion manual exitosa.')
    } catch (error) {
      const detail =
        error instanceof Error ? error.message : 'No se pudo reconectar WebSocket.'
      setErrorMessage(detail)
      appendLog('error', detail)
      setConnectionState('disconnected')
    }
  }, [appendLog, disconnectSocket, initSocket])

  const clearError = useCallback(() => {
    setErrorMessage(null)
  }, [])

  const notifySpeakerPlaybackEnded = useCallback(() => {
    isTtsPlayingRef.current = false
    if (isRecording) {
      return
    }
    if (connectionState === 'playing' || connectionState === 'processing') {
      setConnectionState('connected')
      if (turnReadyPendingAfterPlaybackRef.current || !turnReadyForRecording) {
        setTurnReadyForRecording(true)
        turnReadyPendingAfterPlaybackRef.current = false
      }
      if (autoSessionActiveRef.current && !isRecordingRef.current) {
        scheduleAutoStart(AUTO_START_AFTER_TURN_READY_MS)
      }
    }
  }, [connectionState, isRecording, scheduleAutoStart, turnReadyForRecording])

  useEffect(() => {
    const checkHealth = async () => {
      try {
        const response = await fetch(`${apiBaseUrl}/health`)
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`)
        }

        const payload = (await response.json()) as { status?: string }
        if (payload.status === 'ok') {
          setHealthState('ok')
          setHealthDetail('Backend disponible.')
          appendLog('health', 'Health check OK.')
          return
        }
        throw new Error('Respuesta health invalida.')
      } catch (error) {
        setHealthState('error')
        const detail =
          error instanceof Error ? error.message : 'No se pudo conectar al backend.'
        setHealthDetail(detail)
        appendLog('health', `Health check fallo: ${detail}`)
      }
    }

    void checkHealth()
  }, [apiBaseUrl, appendLog])

  useEffect(() => {
    return () => {
      manualCloseRef.current = true
      speechRecognitionRef.current?.stop()
      speechRecognitionRef.current = null
      clearTurnReadyFallback()
      clearAutoStartTimer()
      void stopPcmCapture()
      releaseMediaStream()
      disconnectSocket()
      cleanAudioUrl()
    }
  }, [
    cleanAudioUrl,
    clearAutoStartTimer,
    clearTurnReadyFallback,
    disconnectSocket,
    releaseMediaStream,
    stopPcmCapture,
  ])

  useEffect(() => {
    const isIdle =
      !isRecording &&
      connectionState === 'disconnected' &&
      audioStats.chunks === 0 &&
      !lastRawJsonMessage
    if (isIdle && healthState !== 'error') {
      if (errorMessage) {
        setErrorMessage(null)
      }
      if (hasAttemptedSession) {
        setHasAttemptedSession(false)
      }
      if (sessionRunId !== 'run-0') {
        setSessionRunId('run-0')
      }
    }
  }, [
    audioStats.chunks,
    connectionState,
    errorMessage,
    hasAttemptedSession,
    healthState,
    isRecording,
    lastRawJsonMessage,
    sessionRunId,
  ])

  return {
    apiBaseUrl,
    healthState,
    healthDetail,
    connectionState,
    isRecording,
    finalTranscript,
    structuredOutput,
    ttsAudioUrl,
    errorMessage,
    eventLog,
    lastRawJsonMessage,
    lastSocketClose,
    audioStats,
    lastSessionStatus,
    lastSessionDetail,
    lastSessionAudioStats,
    sessionRunId,
    hasAttemptedSession,
    startRecording,
    stopRecording,
    reconnectSocket,
    clearError,
    notifySpeakerPlaybackEnded,
  }
}
