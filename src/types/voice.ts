export type HealthState = 'checking' | 'ok' | 'error'

export type ConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'listening'
  | 'processing'
  | 'playing'

export interface StructuredOutputPayload {
  answer: string
  sources: string[]
  confidence: number
  speech_text: string
  call_state?: string
  should_close?: boolean
}

export interface ErrorPayload {
  detail: string
}

export type VoiceEvent =
  | { event: 'call_ringing' }
  | { event: 'turn_to_user' }
  | { event: 'stop_audio'; reason?: string }
  | { event: 'audio_interrupted'; reason?: string }
  | { event: 'final_transcript'; text: string }
  | { event: 'structured_output'; payload: StructuredOutputPayload }
  | { event: 'tts_audio'; audioBase64: string }
  | { event: 'audio_end' }
  | { event: 'call_end'; detail: string }
  | { event: 'error'; detail: string }

export interface EventLogEntry {
  id: string
  timestamp: string
  type: string
  detail: string
}
