// Deepgram: the voice the understudy uses when it hands back.
// Relative paths: the gateway already points at api.deepgram.com.
import { gw } from './gw.mjs';

export async function speak(text, voice = 'aura-2-thalia-en') {
  const r = await gw('deepgram', `/v1/speak?model=${encodeURIComponent(voice)}&encoding=mp3`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { text },
  });
  if (!r.ok) throw new Error(`deepgram tts failed: ${r.status} ${r.text.slice(0, 300)}`);
  if (!Buffer.isBuffer(r.body)) throw new Error('deepgram tts returned non-audio');
  return r.body;
}

export async function transcribe(buffer, mime = 'audio/webm') {
  const r = await gw('deepgram', '/v1/listen?model=nova-3&smart_format=true&punctuate=true', {
    method: 'POST',
    headers: { 'content-type': mime },
    body: buffer,
  });
  if (!r.ok) throw new Error(`deepgram stt failed: ${r.status} ${r.text.slice(0, 300)}`);
  return r.body?.results?.channels?.[0]?.alternatives?.[0]?.transcript || '';
}
