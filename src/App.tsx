import { useEffect, useRef, useState } from 'react'
import { useVoiceSession } from './hooks/useVoiceSession'

function App() {
  const {
    connectionState,
    isRecording,
    ttsAudioUrl,
    startRecording,
    notifySpeakerPlaybackEnded,
  } = useVoiceSession()
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const [isSpeakerPlaying, setIsSpeakerPlaying] = useState(false)

  useEffect(() => {
    if (!audioRef.current || !ttsAudioUrl) {
      return
    }
    void audioRef.current.play().catch(() => {
      // El usuario aún puede usar el control manual si autoplay falla.
      notifySpeakerPlaybackEnded()
    })
  }, [notifySpeakerPlaybackEnded, ttsAudioUrl])

  useEffect(() => {
    const audioElement = audioRef.current
    if (!audioElement) {
      return
    }

    const onPlay = () => setIsSpeakerPlaying(true)
    const onPause = () => setIsSpeakerPlaying(false)
    const onEnd = () => {
      setIsSpeakerPlaying(false)
      notifySpeakerPlaybackEnded()
    }

    audioElement.addEventListener('play', onPlay)
    audioElement.addEventListener('pause', onPause)
    audioElement.addEventListener('ended', onEnd)
    return () => {
      audioElement.removeEventListener('play', onPlay)
      audioElement.removeEventListener('pause', onPause)
      audioElement.removeEventListener('ended', onEnd)
    }
  }, [notifySpeakerPlaybackEnded])

  // No bloquear el flujo de llamada por health-check; permite reintentar conexión manual.
  const canToggleRecording = connectionState !== 'connecting'
  const hasResponseAudio = Boolean(ttsAudioUrl)
  const startLabel =
    connectionState === 'disconnected'
      ? 'Iniciar llamada'
      : isRecording
        ? 'Escuchando...'
        : 'Responder'

  const handleSpeakerClick = () => {
    const audioElement = audioRef.current
    if (!audioElement || !ttsAudioUrl) {
      return
    }

    if (isSpeakerPlaying) {
      audioElement.pause()
      return
    }

    audioElement.currentTime = 0
    void audioElement.play().catch(() => {
      // Si autoplay falla por politicas del navegador, el usuario puede volver a pulsar.
    })
  }

  return (
    <main className="min-h-screen bg-slate-950 text-slate-100">
      <section className="mx-auto flex min-h-screen w-full max-w-3xl items-center justify-center p-6">
        <div className="w-full rounded-3xl border border-white/10 bg-white/5 p-10 shadow-2xl shadow-cyan-500/10 backdrop-blur-xl">
          <p className="text-center text-xs uppercase tracking-[0.18em] text-cyan-300/80">
            Simulador de seguridad bancaria
          </p>

          <div className="mt-10 flex items-center justify-center gap-10">
            <button
              onClick={() => void startRecording()}
              disabled={!canToggleRecording}
              aria-label={startLabel}
              className={`inline-flex h-28 w-28 items-center justify-center rounded-full border transition ${
                isRecording
                  ? 'border-rose-300/70 bg-rose-500/20 text-rose-100 shadow-lg shadow-rose-500/25'
                  : 'border-cyan-300/60 bg-cyan-400/20 text-cyan-100 shadow-lg shadow-cyan-500/25'
              } disabled:cursor-not-allowed disabled:border-slate-600 disabled:bg-slate-800/60 disabled:text-slate-500`}
            >
              <svg viewBox="0 0 96 96" className="h-14 w-14 fill-current" aria-hidden="true">
                <path d="M48 10c-9.94 0-18 8.06-18 18v20c0 9.94 8.06 18 18 18s18-8.06 18-18V28c0-9.94-8.06-18-18-18z" />
                <path d="M20 44a4 4 0 0 1 4 4v2c0 13.26 10.74 24 24 24s24-10.74 24-24v-2a4 4 0 1 1 8 0v2c0 16.27-12.01 29.72-27.66 31.92V92a4 4 0 1 1-8 0V81.92C28.01 79.72 16 66.27 16 50v-2a4 4 0 0 1 4-4z" />
              </svg>
            </button>

            <button
              onClick={handleSpeakerClick}
              disabled={!hasResponseAudio}
              aria-label="Reproducir respuesta de audio"
              className={`inline-flex h-24 w-24 items-center justify-center rounded-full border transition ${
                hasResponseAudio
                  ? 'border-emerald-300/60 bg-emerald-400/20 text-emerald-100 shadow-lg shadow-emerald-500/25'
                  : 'border-slate-600 bg-slate-800/60 text-slate-500'
              } ${isSpeakerPlaying ? 'animate-pulse' : ''} disabled:cursor-not-allowed`}
            >
              <svg viewBox="0 0 96 96" className="h-12 w-12 fill-current" aria-hidden="true">
                <path d="M18 36h14l20-16c2.62-2.1 6.53-.24 6.53 3.12v49.76c0 3.36-3.91 5.22-6.53 3.12L32 60H18c-4.42 0-8-3.58-8-8v-8c0-4.42 3.58-8 8-8z" />
                <circle cx="70" cy="34" r="5" />
                <circle cx="79" cy="48" r="5.5" />
                <circle cx="70" cy="62" r="5" />
              </svg>
            </button>
          </div>
        </div>
      </section>

      <audio ref={audioRef} src={ttsAudioUrl ?? undefined} hidden />
    </main>
  )
}

export default App
