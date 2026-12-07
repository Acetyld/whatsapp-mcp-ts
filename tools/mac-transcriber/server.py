"""Tiny OpenAI-compatible transcription server for Apple Silicon (mlx-whisper).

POST /v1/audio/transcriptions  (multipart: file, model, language) -> {"text": "..."}
Needs: pip install mlx-whisper fastapi uvicorn python-multipart
Run:   TRANSCRIBE_TOKEN=<long random> python server.py
Bind to localhost or your Tailscale address only, never to a public interface.
"""
import hmac
import os
import tempfile

import mlx_whisper
import uvicorn
from fastapi import FastAPI, File, Form, Header, HTTPException, UploadFile

TOKEN = os.environ.get("TRANSCRIBE_TOKEN", "")
MODEL = os.environ.get("WHISPER_MODEL", "mlx-community/whisper-large-v3-turbo")
HOST = os.environ.get("BIND_HOST", "127.0.0.1")
PORT = int(os.environ.get("PORT", "8765"))
MAX_BYTES = 50 * 1024 * 1024

if len(TOKEN) < 24:
    raise SystemExit("Set TRANSCRIBE_TOKEN to at least 24 characters")

app = FastAPI()


@app.get("/healthz")
def healthz():
    return {"ok": True}


@app.post("/v1/audio/transcriptions")
async def transcribe(
    file: UploadFile = File(...),
    language: str | None = Form(None),
    model: str | None = Form(None),  # ignored, the model is fixed on this machine
    authorization: str = Header(""),
):
    if not hmac.compare_digest(authorization, f"Bearer {TOKEN}"):
        raise HTTPException(401, "unauthorized")
    data = await file.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise HTTPException(413, "file too large")
    suffix = os.path.splitext(file.filename or "")[1] or ".ogg"
    with tempfile.NamedTemporaryFile(suffix=suffix) as tmp:
        tmp.write(data)
        tmp.flush()
        kwargs = {"path_or_hf_repo": MODEL}
        if language:
            kwargs["language"] = language
        result = mlx_whisper.transcribe(tmp.name, **kwargs)
    return {"text": (result.get("text") or "").strip()}


if __name__ == "__main__":
    uvicorn.run(app, host=HOST, port=PORT)
