import { useEffect, useRef, useState } from 'react';
import { AudioLines, LoaderCircle, Mic2, Pause, Play, RotateCcw, X } from 'lucide-react';
import { api, clock, endpoint, voiceName } from './workbench';

function previewTime(value) {
  const tenths = Math.round(value * 10);
  return clock(tenths / 10) + '.' + (tenths % 10);
}

// The parent keys this player by shot, spoken text and voice settings. Editing
// captions leaves playback intact. Changing the words retires the old player.
export default function NarrationPreview({ project, scene, speech, disabled }) {
  const audioRef = useRef(null);
  const request = useRef(null);
  const [clip, setClip] = useState(null);
  const [position, setPosition] = useState(0);
  const [state, setState] = useState('idle');
  const [error, setError] = useState('');
  const text = scene.narration.trim();
  const playing = state === 'playing';
  const loading = state === 'loading';
  const unavailable = !text || text.length > 500;

  useEffect(() => {
    const audio = audioRef.current;
    const source = audio.closest('.storyboard')?.querySelector('.scene-media video');
    const pause = () => audio.pause();
    source?.addEventListener('play', pause);
    return () => {
      source?.removeEventListener('play', pause);
      request.current?.abort();
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    };
  }, []);

  useEffect(() => {
    if (!playing) return;
    const audio = audioRef.current;
    let frame;
    const tick = () => {
      setPosition(audio.currentTime);
      frame = requestAnimationFrame(tick);
    };
    tick();
    return () => cancelAnimationFrame(frame);
  }, [playing]);

  const reset = () => {
    request.current?.abort();
    const audio = audioRef.current;
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    setState('idle');
    setPosition(0);
    setClip(null);
    setError('');
  };

  const toggle = async () => {
    const audio = audioRef.current;
    if (loading) return reset();
    if (playing) return audio.pause();
    const controller = new AbortController();
    request.current = controller;
    setError('');
    setState('loading');
    try {
      if (!clip) {
        const url = endpoint(project, 'narration-preview');
        const result = await api(
          url,
          { sceneId: scene.id, narration: text },
          { signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        setClip(result);
        audio.src = url + '/' + result.key;
      }
      audio.closest('.storyboard')?.querySelector('.scene-media video')?.pause();
      if (audio.ended) audio.currentTime = 0;
      await audio.play();
    } catch (err) {
      if (controller.signal.aborted) return;
      if (err.name === 'NotAllowedError') {
        setState('paused');
        return;
      }
      reset();
      setError(err.name === 'NotSupportedError' ? '音频加载失败，请重新试听。' : err.message);
    }
  };

  const Icon = loading ? LoaderCircle : playing ? Pause : state === 'ended' ? RotateCcw : Play;
  const label = loading
    ? '取消'
    : playing
      ? '暂停'
      : state === 'ended'
        ? '重播'
        : clip
          ? '继续'
          : '试听';
  const hint = !text
    ? '无声分镜，填写解说词后可试听'
    : text.length > 500
      ? '解说词超过 500 字，请拆分'
      : clip
        ? label + '本段解说'
        : '按当前音色试听。首次合成可能消耗余额，制作时可复用。';
  return (
    <div className="narration-preview">
      <div className="section-label">
        <span>解说词</span>
        <div className="narration-actions">
          <span className="voice-chip">
            <Mic2 size={13} />
            {voiceName(speech?.voice)} · {speech?.rate ?? 1}×
          </span>
          <button
            type="button"
            className="listen-button"
            disabled={disabled || unavailable}
            title={hint}
            aria-label={label + '解说词'}
            onClick={toggle}
          >
            <Icon size={14} className={loading ? 'animate-spin' : undefined} />
            {label}
          </button>
        </div>
      </div>
      <audio
        ref={audioRef}
        onPlaying={() => setState('playing')}
        onPause={(event) => {
          if (event.currentTarget.hasAttribute('src') && !event.currentTarget.ended)
            setState('paused');
        }}
        onEnded={(event) => {
          setPosition(event.currentTarget.duration);
          setState('ended');
        }}
        onTimeUpdate={(event) => setPosition(event.currentTarget.currentTime)}
      />
      {loading && !clip && (
        <div className="listen-note" role="status">
          正在准备本段配音…
        </div>
      )}
      {error && (
        <div className="listen-note" role="alert">
          {error}
        </div>
      )}
      {clip && (
        <div className="listen-bar">
          <span>
            <AudioLines size={15} />
            {clip.reused ? '复用配音' : '本段试听'}
          </span>
          <input
            type="range"
            min={0}
            max={clip.duration}
            step="0.01"
            value={position}
            aria-label="试听进度"
            onChange={(e) => {
              const time = Number(e.target.value);
              audioRef.current.currentTime = time;
              setPosition(time);
              if (state === 'ended') setState('paused');
            }}
          />
          <time>
            {previewTime(position)} / {previewTime(clip.duration)}
          </time>
          <button type="button" aria-label="关闭试听" onClick={reset}>
            <X size={15} />
          </button>
        </div>
      )}
    </div>
  );
}
