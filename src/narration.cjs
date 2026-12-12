const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { speechCacheRole } = require('./model-sources.mjs');
const { wav } = require('./media.cjs');

// Keep existing cache keys compatible. Only the words actually spoken belong here.
function voiceKey(text, role, speech) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ text, role: speechCacheRole(role), speech }))
    .digest('hex');
}

// Tutor writes both its voice cache and narration track with media.wav(). Read
// only that fixed 48 kHz mono PCM format, without a decoder process per shot.
const format = wav(Buffer.alloc(0)).subarray(8, 40);
async function samples(file, signal, offset = 0, count) {
  let handle;
  try {
    signal.throwIfAborted();
    handle = await fs.open(file, 'r');
    const header = Buffer.alloc(44);
    await handle.read(header, 0, header.length, 0);
    if (header.toString('ascii', 0, 4) !== 'RIFF' || !header.subarray(8, 40).equals(format))
      return null;
    const bytes = header.readUInt32LE(40);
    const length = count == null ? bytes : count * 2;
    if (
      length < 9600 ||
      length % 2 ||
      offset < 0 ||
      offset * 2 + length > bytes ||
      (await handle.stat()).size !== bytes + 44
    )
      return null;
    const data = Buffer.alloc(length);
    const { bytesRead } = await handle.read(data, 0, length, 44 + offset * 2);
    return bytesRead === length ? data : null;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  } finally {
    await handle?.close();
  }
}

async function cachedVoice(dir, key, output, scene, signal) {
  const file = path.join(dir, key + '.wav');
  let pcm = await samples(file, signal);
  if (!pcm) {
    // A previous export also contains a lossless copy if the per-shot cache was removed.
    const plan = output?.plan;
    const old = plan?.scenes?.find((s) => s.id === scene.id);
    if (
      !old?.voice_duration ||
      !Number.isFinite(old.audio_start) ||
      !plan.models?.speech ||
      voiceKey(old.narration, plan.models.speech, plan.speech) !== key
    )
      return null;
    const intro = plan.content_start || 0;
    const offset = Math.round(intro * 48000) + Math.round((old.audio_start - intro) * 48000);
    pcm = await samples(
      path.join(output.dir, 'narration.wav'),
      signal,
      offset,
      Math.round(old.voice_duration * 48000),
    );
    if (!pcm) return null;
    await fs.writeFile(file, wav(pcm), { signal });
  }
  return { file, duration: pcm.length / 96000, pcm };
}

module.exports = { voiceKey, cachedVoice };
