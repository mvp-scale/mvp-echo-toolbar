---
paths:
  - "mvp-echo-toolbar/app/stt/**"
---

# STT Engine Rules

**Applies to**: `app/stt/`

## Temp File Handling

- Create temp files in OS temp directory
- Use unique filenames (timestamp + random)
- **Always delete after transcription**
- Handle cleanup on errors too

## Error Handling

- Never throw unhandled exceptions
- Return structured error responses
- Log errors for debugging
- Show user-friendly messages in UI

## Performance

- Keep models loaded between transcriptions
- Avoid reloading model on each request
