# AI Voice Assistant Demo Frontend

Frontend React + Vite + TypeScript para consumir el backend de voz.

## Requisitos

- Node.js 18+
- Backend disponible en `http://127.0.0.1:8000` (o custom con variable de entorno)

## Cómo correr

1. Instalar dependencias:

```bash
npm install
```

2. (Opcional) configurar URL backend:

```bash
# .env
VITE_API_BASE_URL=http://127.0.0.1:8000
```

3. Iniciar frontend:

```bash
npm run dev
```

## Flujo de uso

1. Al abrir la app se ejecuta `GET /health` y se muestra el estado.
2. Presiona `Hablar`:
   - Abre WebSocket `/ws/voice`.
   - Envía init: `{"session_id":"demo_session"}`.
   - Inicia captura de micrófono con `MediaRecorder` y manda chunks binarios en vivo.
3. Durante la captura:
   - Se muestran `partial_transcript` y `final_transcript`.
   - Se muestra `live_search_preview`.
4. Presiona `Detener`:
   - Se envía `end_audio`.
   - Se renderiza `structured_output` cuando llega.
   - Se acumulan chunks TTS y al llegar `audio_end` se reproduce el audio.
5. Si hay fallos (micrófono, WS o backend), se muestra error claro en UI.

## Eventos WebSocket esperados

### Cliente -> Backend

- Init (primer mensaje):

```json
{"session_id":"demo_session"}
```

- Audio chunks binarios (streaming)
- Fin de audio:

```text
end_audio
```

### Backend -> Cliente

- `{"event":"partial_transcript","text":"..."}`
- `{"event":"final_transcript","text":"..."}`
- `{"event":"live_search_preview","payload":{"query":"...","hits":N,"sources":[...]}}`
- `{"event":"structured_output","payload":{"answer":"...","sources":[],"confidence":0.0,"speech_text":"..."}}`
- Binario: chunks de audio TTS
- `{"event":"audio_end"}`
- `{"event":"error","detail":"..."}`
