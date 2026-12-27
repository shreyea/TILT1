// src/context/PlayerContext.js
// Global audio player state — manages current track, queue, playback, repeat, shuffle
// Includes audio settings: crossfade, playback speed, bass boost (volume amplification)
//
// Playback engine: expo-audio playing a direct audio stream resolved via Piped
// (ad-free — we never load YouTube's player, so its ad system never triggers).
// If every Piped instance is unreachable for a track, we fall back to the
// YouTube IFrame bridge (YTBridge) as a last resort so playback doesn't just
// fail outright — that path does show YouTube's ads.
//
// Persists: audio settings, history, queue, last track via StorageService
import React, { createContext, useContext, useState, useRef, useCallback, useEffect } from 'react';
import { Platform, PermissionsAndroid, ToastAndroid } from 'react-native';
import { YTBridge } from '../components/YouTubePlayerBridge';
import { useAudioPlayer, useAudioPlayerStatus, setAudioModeAsync } from 'expo-audio';
import { getStreamUrl, logPlay, getRecommendations, getArtistTracks, getTrending } from '../api';
import * as Storage from '../services/StorageService';
import { trackArt } from '../utils/trackArt';
import { hasBackgroundService, updateBackground, onBackgroundCommand } from '../services/BackgroundService';
import { useTiltGestures, DEFAULT_TILT_MAP } from '../services/TiltGestureService';

const PlayerContext = createContext(null);

export const usePlayer = () => {
  const ctx = useContext(PlayerContext);
  if (!ctx) throw new Error('usePlayer must be inside PlayerProvider');
  return ctx;
};

// Repeat modes: 'off' | 'all' | 'one'
const REPEAT_MODES = ['off', 'all', 'one'];

// Number of ranked direct-audio candidates to try before giving up and
// falling back to the YouTube embed.
const MAX_DIRECT_CANDIDATES = 3;
const DIRECT_CANDIDATE_TIMEOUT_MS = 5000;
const FADE_IN_DURATION_MS = 2000;
const PREFETCH_LEAD_MS = 60000;
const HANDOFF_LEAD_MS = 1300;
const PREFETCH_TTL_MS = 20 * 60 * 1000;

// A stream that reports "playing" but whose position hasn't moved for this
// long is treated as dead (expired URL, dropped connection) and re-resolved.
const STALL_TIMEOUT_MS = 9000;
const MAX_RECOVERIES_PER_TRACK = 2;
// The YouTube player gets longer: an ad doesn't move the position.
const BRIDGE_STALL_TIMEOUT_MS = 45000;
const MAX_STALLED_SONGS = 3;

// Every queued track remembers how it got there, so starting a new song can
// drop an old playlist or autoplay run without touching songs the user
// deliberately queued. Untagged (restored) items count as 'context'.
const tagQueue = (tracks, source) => (tracks || []).map(t => ({ ...t, queueSource: source }));
const isManual = (t) => t.queueSource === 'manual';

const toSource = (candidate) =>
  candidate.headers ? { uri: candidate.url, headers: candidate.headers } : { uri: candidate.url };

// Picks what to play when the queue runs dry: similar tracks first, then the
// same artist, then whatever's trending — skipping anything heard recently.
async function findAutoplayTracks(seed, history) {
  const recent = new Set([seed?.id, ...history.slice(0, 40).map(t => t.id)]);
  const fresh = (list) => (list || []).filter(t => t?.id && !recent.has(t.id));

  const seedIds = [...new Set([seed?.id, ...history.slice(0, 3).map(t => t.id)])].filter(Boolean).slice(0, 3);
  let picks = fresh(await getRecommendations(seedIds));

  if (picks.length < 3 && seed?.artist) {
    const artist = seed.artist.split(',')[0].trim();
    picks = picks.concat(fresh(await getArtistTracks(artist, 12)));
  }
  if (picks.length < 3) {
    picks = picks.concat(fresh(await getTrending(15)));
  }

  const seen = new Set();
  return picks.filter(t => (seen.has(t.id) ? false : seen.add(t.id))).slice(0, 10);
}

// Waits for a just-replaced source on `player` to actually start loading
// real audio. Resolves true once we see a non-zero duration, false on timeout.
function waitForPlayableOrTimeout(player, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      try { player.removeListener('playbackStatusUpdate', onStatus); } catch (e) {}
      clearTimeout(timer);
      resolve(result);
    };
    const onStatus = (s) => {
      if (s?.isLoaded && s.duration > 0) finish(true);
    };
    player.addListener('playbackStatusUpdate', onStatus);
    const timer = setTimeout(() => finish(false), timeoutMs);
  });
}

export function PlayerProvider({ children }) {
  const [currentTrack, setCurrentTrack] = useState(null);
  const [queue, setQueue] = useState([]);
  const [history, setHistory] = useState([]);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [duration, setDuration] = useState(0);
  const [position, setPosition] = useState(0);
  const [volume, setVolume] = useState(1.0);
  const [repeatMode, setRepeatMode] = useState('off');
  const [shuffleOn, setShuffle] = useState(false);
  const [error, setError] = useState(null);

  // ─── Audio Settings ──────────────────────────────────────
  const [crossfadeDuration, setCrossfadeDuration] = useState(0); // seconds, 0 = off
  const [playbackSpeed, setPlaybackSpeed] = useState(1.0);
  const [bassBoostOn, setBassBoostOn] = useState(false);
  const [fadeInEnabled, setFadeInEnabled] = useState(false);
  const [tiltGesturesEnabled, setTiltGesturesEnabled] = useState(false);
  const [tiltGestureMap, setTiltGestureMap] = useState(DEFAULT_TILT_MAP);
  const [autoplayEnabled, setAutoplayEnabled] = useState(true);
  const [autoplayActive, setAutoplayActive] = useState(false);

  // ─── Playback Engine ─────────────────────────────────────
  // 'native' = expo-audio playing a direct, ad-free stream (normal case)
  // 'bridge' = YouTube IFrame fallback (only when Piped is fully unreachable)
  const playbackModeRef = useRef('native');
  const [playbackMode, setPlaybackMode] = useState('native');
  const player = useAudioPlayer(null, { updateInterval: 500 });
  const status = useAudioPlayerStatus(player);

  const soundRef = useRef(null);
  const fullQueueRef = useRef([]); // For repeat-all
  const crossfadeTimerRef = useRef(null);
  const prefetchRef = useRef(null);
  const prefetchingRef = useRef(null);
  const fadeInTimerRef = useRef(null);
  const currentTrackRef = useRef(null);
  const playLockRef = useRef(0); // Prevents double-play race conditions
  const isLoadingRef = useRef(false); // Prevents status callback from overriding isPlaying during load
  const endHandledRef = useRef(false); // Prevents double-firing track-end for native status updates
  const lastProgressRef = useRef({ at: 0, pos: -1 });
  const recoveringRef = useRef(false);
  const recoveriesRef = useRef(0);
  const stalledSongsRef = useRef(0);
  const prefetchFailedAtRef = useRef(0);
  const autoplayRef = useRef(true);
  const autoplayBusyRef = useRef(false);

  // Use refs to avoid stale closures in callbacks
  const queueRef = useRef(queue);
  const repeatModeRef = useRef(repeatMode);
  const shuffleOnRef = useRef(shuffleOn);
  const crossfadeRef = useRef(crossfadeDuration);
  const volumeRef = useRef(volume);
  const bassBoostRef = useRef(bassBoostOn);

  // Keep refs in sync
  useEffect(() => { queueRef.current = queue; }, [queue]);
  useEffect(() => { repeatModeRef.current = repeatMode; }, [repeatMode]);
  useEffect(() => { shuffleOnRef.current = shuffleOn; }, [shuffleOn]);
  useEffect(() => { crossfadeRef.current = crossfadeDuration; }, [crossfadeDuration]);
  useEffect(() => { volumeRef.current = volume; }, [volume]);
  useEffect(() => { bassBoostRef.current = bassBoostOn; }, [bassBoostOn]);
  useEffect(() => { autoplayRef.current = autoplayEnabled; }, [autoplayEnabled]);

  // Refs to avoid stale closures
  const positionRef = useRef(position);
  const historyRef = useRef(history);
  useEffect(() => { positionRef.current = position; }, [position]);
  useEffect(() => { historyRef.current = history; }, [history]);

  // Say it when a song can't be played; silence looks like a dead app.
  useEffect(() => {
    if (error && Platform.OS === 'android') ToastAndroid.show(error, ToastAndroid.LONG);
  }, [error]);

  // ─── Audio Session Setup ─────────────────────────────────

  useEffect(() => {
    setAudioModeAsync({
      playsInSilentMode: true,
      shouldPlayInBackground: true,
      interruptionMode: 'duckOthers',
    }).catch((e) => console.warn('Failed to set audio mode:', e));

    // Android 13+ gates notifications behind a runtime grant. The media
    // controls live in a foreground-service notification, so without this
    // there's no lock screen / notification player at all.
    if (Platform.OS === 'android' && Platform.Version >= 33) {
      PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS)
        .catch((e) => console.warn('Notification permission request failed:', e));
    }
  }, []);

  // ─── Restore Persisted State ────────────────────────────
  const initializedRef = useRef(false);

  useEffect(() => {
    if (initializedRef.current) return;
    initializedRef.current = true;

    (async () => {
      try {
        const [savedSettings, savedHistory, savedQueue, savedLastTrack] = await Promise.all([
          Storage.getAudioSettings(),
          Storage.getHistory(),
          Storage.getQueue(),
          Storage.getLastTrack(),
        ]);

        if (savedSettings) {
          setVolume(savedSettings.volume ?? 1.0);
          setCrossfadeDuration(savedSettings.crossfadeDuration ?? 0);
          setPlaybackSpeed(savedSettings.playbackSpeed ?? 1.0);
          setBassBoostOn(savedSettings.bassBoostOn ?? false);
          setFadeInEnabled(savedSettings.fadeInEnabled ?? false);
          setTiltGesturesEnabled(savedSettings.tiltGesturesEnabled ?? false);
          setTiltGestureMap({ ...DEFAULT_TILT_MAP, ...(savedSettings.tiltGestureMap || {}) });
          setAutoplayEnabled(savedSettings.autoplayEnabled ?? true);
        }

        if (savedHistory?.length > 0) {
          setHistory(savedHistory);
        }

        if (savedQueue?.length > 0) {
          setQueue(savedQueue);
          fullQueueRef.current = savedQueue;
        }

        if (savedLastTrack) {
          setCurrentTrack(savedLastTrack);
          currentTrackRef.current = savedLastTrack;
        }
      } catch (e) {
        console.warn('Failed to restore persisted state:', e);
      }
    })();
  }, []);

  // ─── Persist on Change ──────────────────────────────────

  // Debounce timer refs for persistence
  const persistHistoryTimer = useRef(null);
  const persistQueueTimer = useRef(null);
  const persistSettingsTimer = useRef(null);

  // Persist history (debounced)
  useEffect(() => {
    if (!initializedRef.current) return;
    clearTimeout(persistHistoryTimer.current);
    persistHistoryTimer.current = setTimeout(() => {
      Storage.saveHistory(history);
    }, 1000);
    return () => clearTimeout(persistHistoryTimer.current);
  }, [history]);

  // Persist queue (debounced)
  useEffect(() => {
    if (!initializedRef.current) return;
    clearTimeout(persistQueueTimer.current);
    persistQueueTimer.current = setTimeout(() => {
      Storage.saveQueue(queue);
    }, 1000);
    return () => clearTimeout(persistQueueTimer.current);
  }, [queue]);

  // Persist current track
  useEffect(() => {
    if (!initializedRef.current || !currentTrack) return;
    Storage.saveLastTrack(currentTrack);
  }, [currentTrack]);

  // Persist audio settings (debounced)
  useEffect(() => {
    if (!initializedRef.current) return;
    clearTimeout(persistSettingsTimer.current);
    persistSettingsTimer.current = setTimeout(() => {
      Storage.saveAudioSettings({
        volume,
        crossfadeDuration,
        playbackSpeed,
        bassBoostOn,
        fadeInEnabled,
        tiltGesturesEnabled,
        tiltGestureMap,
        autoplayEnabled,
      });
    }, 500);
    return () => clearTimeout(persistSettingsTimer.current);
  }, [volume, crossfadeDuration, playbackSpeed, bassBoostOn, fadeInEnabled, tiltGesturesEnabled, tiltGestureMap, autoplayEnabled]);

  // Resolve the next song ahead of time, whichever engine is playing, so the
  // change of songs needs no network round-trip (see playTrackInternal).
  const prefetchNextRef = useRef(null);
  prefetchNextRef.current = (posMs, durMs) => {
    const nextUp = queueRef.current[0];
    if (!nextUp || durMs <= 0 || durMs - posMs > PREFETCH_LEAD_MS) return;
    if (prefetchRef.current?.id === nextUp.id || prefetchingRef.current === nextUp.id) return;
    if (Date.now() - prefetchFailedAtRef.current < 10000) return;
    prefetchingRef.current = nextUp.id;
    getStreamUrl(nextUp.title, nextUp.artist, nextUp.id)
      .then((data) => {
        // No direct stream is an answer too: the YouTube player starts at once.
        if (data?.videoId) prefetchRef.current = { id: nextUp.id, data, at: Date.now() };
      })
      .catch(() => { prefetchFailedAtRef.current = Date.now(); })
      .finally(() => { if (prefetchingRef.current === nextUp.id) prefetchingRef.current = null; });
  };

  // ─── Native (expo-audio) Status → App State ──────────────

  useEffect(() => {
    if (playbackModeRef.current !== 'native' || !status) return;

    const posMs = (status.currentTime || 0) * 1000;
    const durMs = (status.duration || 0) * 1000;
    if (Math.abs(posMs - lastProgressRef.current.pos) > 200) {
      lastProgressRef.current = { at: Date.now(), pos: posMs };
    }
    setPosition(posMs);
    positionRef.current = posMs;
    setDuration(durMs);

    if (!isLoadingRef.current) {
      setIsPlaying(status.playing);
    }

    // Crossfade near end
    if (
      crossfadeRef.current > 0 &&
      durMs > 0 && posMs > 0 &&
      durMs - posMs <= crossfadeRef.current * 1000 &&
      !crossfadeTimerRef.current &&
      queueRef.current.length > 0
    ) {
      crossfadeTimerRef.current = 'active';
      const q = queueRef.current;
      const [next, ...rest] = q;
      queueRef.current = rest;
      setQueue(rest);
      playTrackRef.current(next, true);
    }

    prefetchNextRef.current(posMs, durMs);

    // While the next song is loading, the player can still report the
    // previous one as ended — acting on that would skip the new song.
    if (isLoadingRef.current) return;
    const ended = status.didJustFinish || status.playbackState === 'ended'
      || (durMs > 0 && posMs >= durMs - 400 && !status.playing && !!soundRef.current?.playing);
    // Hand off to the next song a moment BEFORE this one ends, while the player
    // is still playing: Android keeps the media service in the foreground and
    // the app alive, so this works with the screen off. Waiting for the end
    // lets the system demote the app first, and the next song then only
    // started once the app was reopened.
    const upNext = queueRef.current[0];
    if (
      upNext && status.playing && durMs > 0 && durMs - posMs <= HANDOFF_LEAD_MS &&
      repeatModeRef.current !== 'one' && !crossfadeTimerRef.current && !endHandledRef.current &&
      prefetchRef.current?.id === upNext.id && prefetchRef.current.data.audioUrls?.length > 0
    ) {
      endHandledRef.current = true;
      handleTrackEndRef.current();
      return;
    }

    if (ended && !crossfadeTimerRef.current && !endHandledRef.current) {
      endHandledRef.current = true;
      handleTrackEndRef.current();
    }
  }, [status]);

  // ─── YouTube Bridge Setup (fallback path only) ───────────

  useEffect(() => {
    const onTimeUpdate = (data) => {
      if (playbackModeRef.current !== 'bridge' || !data) return;
      const posMs = data.currentTime ? data.currentTime * 1000 : 0;
      const durMs = data.duration ? data.duration * 1000 : 0;
      if (Math.abs(posMs - lastProgressRef.current.pos) > 200) {
        lastProgressRef.current = { at: Date.now(), pos: posMs };
        if (posMs > 1000) stalledSongsRef.current = 0;
      }
      setPosition(posMs);
      positionRef.current = posMs;
      setDuration(durMs);
      prefetchNextRef.current(posMs, durMs);

      if (
        crossfadeRef.current > 0 &&
        durMs > 0 && posMs > 0 &&
        durMs - posMs <= crossfadeRef.current * 1000 &&
        !crossfadeTimerRef.current &&
        queueRef.current.length > 0
      ) {
        crossfadeTimerRef.current = 'active';
        const q = queueRef.current;
        const [next, ...rest] = q;
        queueRef.current = rest;
        setQueue(rest);
        playTrackRef.current(next, true);
      }
    };

    const onStateChange = (data) => {
      if (playbackModeRef.current !== 'bridge' || !data) return;
      if (data.state === 'playing' && !isLoadingRef.current) {
        setIsPlaying(true);
        if (soundRef.current) soundRef.current.playing = true;
        lastProgressRef.current.at = Date.now();
      } else if (data.state === 'paused' && !isLoadingRef.current) {
        setIsPlaying(false);
        // Also when a call or another app paused it, so that the next press
        // of play resumes instead of pausing again.
        if (soundRef.current) soundRef.current.playing = false;
      }
    };

    const onEnded = () => {
      if (playbackModeRef.current !== 'bridge') return;
      if (!crossfadeTimerRef.current) {
        handleTrackEndRef.current();
      }
    };

    const onError = (data) => {
      if (playbackModeRef.current !== 'bridge') return;
      console.error('[YTBridge] Playback error:', data?.code);
      setIsLoading(false);
      isLoadingRef.current = false;
      // Several in a row is not about the songs: keep the rest of the queue.
      stalledSongsRef.current += 1;
      if (stalledSongsRef.current >= MAX_STALLED_SONGS) {
        stalledSongsRef.current = 0;
        soundRef.current = null;
        setIsPlaying(false);
        setError(`YouTube could not play this (code ${data?.code}). Press play to try again.`);
        return;
      }
      setError('Playback error. Trying next track...');
      setTimeout(() => handleTrackEndRef.current(), 1000);
    };

    const onGone = () => {
      if (playbackModeRef.current !== 'bridge' || !soundRef.current) return;
      if (soundRef.current.playing) {
        YTBridge.play(soundRef.current.videoId, positionRef.current / 1000);
      } else {
        // Nothing is loaded any more: play starts the song again.
        soundRef.current = null;
      }
    };

    YTBridge.on('gone', onGone);
    YTBridge.on('timeUpdate', onTimeUpdate);
    YTBridge.on('stateChange', onStateChange);
    YTBridge.on('ended', onEnded);
    YTBridge.on('error', onError);

    return () => {
      YTBridge.off('gone', onGone);
      YTBridge.off('timeUpdate', onTimeUpdate);
      YTBridge.off('stateChange', onStateChange);
      YTBridge.off('ended', onEnded);
      YTBridge.off('error', onError);
      YTBridge.stop();
      if (crossfadeTimerRef.current && crossfadeTimerRef.current !== 'active') {
        clearInterval(crossfadeTimerRef.current);
      }
      if (fadeInTimerRef.current) clearInterval(fadeInTimerRef.current);
    };
  }, []);

  // Ramps volume 0 → target so a new track eases in instead of starting abruptly.
  const applyFadeIn = useCallback((targetVolume) => {
    if (fadeInTimerRef.current) clearInterval(fadeInTimerRef.current);

    const steps = 20;
    let step = 0;
    try { player.volume = 0; } catch (e) { return; }

    fadeInTimerRef.current = setInterval(() => {
      step++;
      try {
        player.volume = Math.min(targetVolume, (step / steps) * targetVolume);
      } catch (e) {}
      if (step >= steps) {
        clearInterval(fadeInTimerRef.current);
        fadeInTimerRef.current = null;
      }
    }, FADE_IN_DURATION_MS / steps);
  }, [player]);

  // ─── Play a Track ────────────────────────────────────────

  const playTrackInternal = async (track, isCrossfading = false) => {
    // Increment lock — any in-flight play calls with a stale lock will bail out
    const myLock = ++playLockRef.current;

    setError(null);
    setIsLoading(true);
    isLoadingRef.current = true;
    setCurrentTrack(track);
    currentTrackRef.current = track;
    endHandledRef.current = false;
    if (!track.__recovery) recoveriesRef.current = 0;
    lastProgressRef.current = { at: Date.now(), pos: -1 };

    try {
      if (fadeInTimerRef.current) {
        clearInterval(fadeInTimerRef.current);
        fadeInTimerRef.current = null;
      }

      // Reset crossfade marker for new track
      if (!isCrossfading) {
        crossfadeTimerRef.current = null;
      }

      // The next song's stream is resolved while the current one plays, so the
      // handoff (often with the screen off) needs no network round-trip.
      const pre = prefetchRef.current;
      const cached = !track.__recovery && pre && pre.id === track.id
        && Date.now() - pre.at < PREFETCH_TTL_MS ? pre.data : null;
      prefetchRef.current = null;

      // Stop whatever was playing on either engine
      if (!cached) { try { player.pause(); } catch (e) {} }
      YTBridge.stop();

      console.log(`[PlayerContext] Resolving stream for: ${track.title} by ${track.artist}${cached ? ' (prefetched)' : ''}`);
      const streamData = cached || await getStreamUrl(track.title, track.artist, track.id);
      console.log(`[PlayerContext] videoId: ${streamData?.videoId}, ${streamData?.audioUrls?.length || 0} direct candidate(s)`);

      // If another playTrack was called while we were fetching, bail out
      if (playLockRef.current !== myLock) return;

      const videoId = streamData?.videoId || streamData?.url;
      if (!videoId) {
        throw new Error('Could not find video for this song');
      }

      const candidates = (streamData?.audioUrls || []).slice(0, MAX_DIRECT_CANDIDATES);
      let played = false;

      // Try direct, ad-free audio streams first — no YouTube player is ever
      // loaded on this path, so there's no ad system to trigger.
      for (const candidate of candidates) {
        if (playLockRef.current !== myLock) return;
        try {
          player.replace(toSource(candidate));
          player.play();
          const ok = await waitForPlayableOrTimeout(player, DIRECT_CANDIDATE_TIMEOUT_MS);
          if (playLockRef.current !== myLock) return;
          if (ok) {
            played = true;
            break;
          }
        } catch (e) {
          console.warn('[PlayerContext] Direct stream candidate failed:', e.message);
        }
      }

      if (playLockRef.current !== myLock) return;

      if (played) {
        playbackModeRef.current = 'native';
        setPlaybackMode('native');
        soundRef.current = { playing: true, mode: 'native', videoId };
      } else {
        // Every Piped instance was unreachable/rate-limited for this track —
        // fall back to the official YouTube embed so playback doesn't just
        // fail. This path does show YouTube's ads.
        console.warn('[PlayerContext] All direct audio sources failed — falling back to YouTube embed (ads)');
        try { player.pause(); if (!hasBackgroundService) player.clearLockScreenControls(); } catch (e) {}
        playbackModeRef.current = 'bridge';
        setPlaybackMode('bridge');
        lastProgressRef.current = { at: Date.now(), pos: -1 };
        setPosition(0);
        positionRef.current = 0;
        YTBridge.play(videoId);
        soundRef.current = { playing: true, mode: 'bridge', videoId };
      }

      setIsPlaying(true);
      setIsLoading(false);
      isLoadingRef.current = false;
      // The fade into this song is over. Left set, it would keep this song's own
      // end from starting the next one.
      crossfadeTimerRef.current = null;

      // Apply volume + speed on whichever engine is active
      const effectiveVol = bassBoostRef.current ? Math.min(volumeRef.current * 1.3, 1.0) : volumeRef.current;
      if (playbackModeRef.current === 'native') {
        if (fadeInEnabled) {
          applyFadeIn(effectiveVol);
        } else {
          player.volume = effectiveVol;
        }
        if (playbackSpeed !== 1.0) player.setPlaybackRate(playbackSpeed);
        // Android has its own lock-screen player, kept across songs.
        if (!hasBackgroundService) try {
          player.setActiveForLockScreen(true, {
            title: track.title,
            artist: track.artist,
            albumTitle: track.album || '',
            artworkUrl: trackArt(track) || '',
          }, { showSeekForward: true, showSeekBackward: true });
        } catch (e) {
          console.warn('Lock screen controls unavailable:', e);
        }
      } else {
        YTBridge.setVolume(effectiveVol);
        if (playbackSpeed !== 1.0) YTBridge.setPlaybackRate(playbackSpeed);
      }

      // Add to history
      setHistory(prev => [track, ...prev.filter(t => t.id !== track.id)].slice(0, 50));

      // Line up what comes next now, while this song plays — not after it ends.
      prefillAutoplayRef.current(track);

      // Log play to backend
      try {
        logPlay(track);
      } catch (e) {}
    } catch (e) {
      if (playLockRef.current !== myLock) return;
      console.error('Play failed:', e);
      crossfadeTimerRef.current = null;
      setError(`Failed to play "${track.title}"`);
      setIsLoading(false);
      isLoadingRef.current = false;
      setIsPlaying(false);
    }
  };

  // Stable ref for playTrackInternal
  const playTrackRef = useRef(playTrackInternal);
  playTrackRef.current = playTrackInternal;

  // A song the user picks directly replaces whatever list was playing (an
  // old playlist or autoplay run) but keeps songs they queued by hand.
  const playTrack = useCallback((track) => {
    const kept = queueRef.current.filter(isManual);
    queueRef.current = kept;
    setQueue(kept);
    fullQueueRef.current = [track];
    return playTrackRef.current(track);
  }, []);

  // Tapping a song inside Up Next jumps to it; everything after it stays.
  const playFromQueue = useCallback((index) => {
    const q = queueRef.current;
    const target = q[index];
    if (!target) return;
    const rest = q.slice(index + 1);
    queueRef.current = rest;
    setQueue(rest);
    return playTrackRef.current(target);
  }, []);

  // ─── Track End Handler ───────────────────────────────────

  const handleTrackEnd = useCallback(() => {
    const rm = repeatModeRef.current;
    const q = queueRef.current;
    const sh = shuffleOnRef.current;

    if (rm === 'one') {
      // Replay current track on whichever engine is active
      if (playbackModeRef.current === 'native') {
        player.seekTo(0);
        player.play();
      } else {
        YTBridge.seekTo(0);
        YTBridge.resume();
      }
      endHandledRef.current = false;
      return;
    }

    if (q.length > 0) {
      const [next, ...rest] = q;
      queueRef.current = rest;
      setQueue(rest);
      playTrackRef.current(next);
    } else if (rm === 'all' && fullQueueRef.current.length > 0) {
      const reloaded = sh
        ? shuffleArray([...fullQueueRef.current])
        : [...fullQueueRef.current];
      setQueue(reloaded.slice(1));
      playTrackRef.current(reloaded[0]);
    } else if (autoplayRef.current) {
      startAutoplayRef.current();
    } else {
      if (soundRef.current) soundRef.current.playing = false;
      setIsPlaying(false);
    }
  }, [player]);

  // ─── handleTrackEnd ref for the bridge/native event listeners ────
  const handleTrackEndRef = useRef(handleTrackEnd);
  handleTrackEndRef.current = handleTrackEnd;

  // ─── Controls ────────────────────────────────────────────

  // ─── Autoplay ────────────────────────────────────────────
  // Picks are fetched as soon as a song starts with nothing queued after it,
  // so by the time it ends the next song is already in Up Next. Fetching only
  // at the end meant waiting on a sleeping server in silence, often with the
  // screen off. One job per seed song is shared by the prefill and the
  // end-of-queue path so they never race each other.
  const autoplayJobRef = useRef({ seedId: null, promise: null });

  const getAutoplayPicks = useCallback((seed) => {
    const job = autoplayJobRef.current;
    if (seed?.id && job.seedId === seed.id && job.promise) return job.promise;

    const promise = (async () => {
      let picks = await findAutoplayTracks(seed, historyRef.current).catch(() => []);
      if (picks.length === 0) {
        // The backend may still be waking up — give it one more go.
        await new Promise(r => setTimeout(r, 12000));
        picks = await findAutoplayTracks(seed, historyRef.current).catch(() => []);
      }
      return picks;
    })();

    autoplayJobRef.current = { seedId: seed?.id, promise };
    promise.then((picks) => {
      if (picks.length === 0 && autoplayJobRef.current.promise === promise) {
        autoplayJobRef.current = { seedId: null, promise: null };
      }
    });
    return promise;
  }, []);

  const canAutoplay = () => autoplayRef.current && repeatModeRef.current === 'off';

  const prefillAutoplay = useCallback(async (seed) => {
    if (!seed || !canAutoplay() || queueRef.current.length > 0) return;
    const picks = await getAutoplayPicks(seed);
    // Only fill if nothing changed while we were fetching.
    if (!picks.length || !canAutoplay()) return;
    if (currentTrackRef.current?.id !== seed.id || queueRef.current.length > 0) return;
    const tagged = tagQueue(picks, 'auto');
    queueRef.current = tagged;
    setQueue(tagged);
  }, [getAutoplayPicks]);
  const prefillAutoplayRef = useRef(prefillAutoplay);
  prefillAutoplayRef.current = prefillAutoplay;

  // The queue ran dry at the end of a song (the prefill failed or is late).
  const startAutoplay = useCallback(async () => {
    const seed = currentTrackRef.current;
    if (!seed) return;
    setIsLoading(true);
    isLoadingRef.current = true;
    const picks = await getAutoplayPicks(seed);

    // A late prefill (or the user) may have filled the queue meanwhile.
    if (queueRef.current.length > 0) {
      const [next, ...rest] = queueRef.current;
      queueRef.current = rest;
      setQueue(rest);
      await playTrackRef.current(next);
      return;
    }
    if (!picks.length) {
      setIsLoading(false);
      isLoadingRef.current = false;
      if (soundRef.current) soundRef.current.playing = false;
      setIsPlaying(false);
      return;
    }
    const [first, ...rest] = tagQueue(picks, 'auto');
    queueRef.current = rest;
    setQueue(rest);
    await playTrackRef.current(first);
  }, [getAutoplayPicks]);
  const startAutoplayRef = useRef(startAutoplay);
  startAutoplayRef.current = startAutoplay;

  // Derived rather than tracked: autoplay is active while its picks are queued.
  useEffect(() => {
    setAutoplayActive(queue.some(t => t.queueSource === 'auto'));
  }, [queue]);

  // Turning autoplay off removes what it queued; turning it on fills the queue.
  useEffect(() => {
    if (!initializedRef.current) return;
    if (!autoplayEnabled) {
      const kept = queueRef.current.filter(t => t.queueSource !== 'auto');
      if (kept.length !== queueRef.current.length) {
        queueRef.current = kept;
        setQueue(kept);
      }
    } else if (currentTrackRef.current && soundRef.current) {
      prefillAutoplayRef.current(currentTrackRef.current);
    }
  }, [autoplayEnabled]);

  // ─── Stall watchdog ──────────────────────────────────────
  // Stream URLs expire and mobile connections drop. If we believe we're
  // playing but the position hasn't moved, fetch a fresh stream and resume
  // from where it stopped; after repeated failures, move on to the next song.
  const recoverStream = useCallback(async () => {
    const track = currentTrackRef.current;
    if (!track || recoveringRef.current) return;
    recoveringRef.current = true;
    const resumeAt = Math.max(0, positionRef.current);

    try {
      if (recoveriesRef.current >= MAX_RECOVERIES_PER_TRACK) {
        console.warn('[Watchdog] stream keeps dying — skipping track');
        setError('This song kept dropping — skipped to the next one.');
        handleTrackEndRef.current();
        return;
      }
      recoveriesRef.current += 1;
      console.warn(`[Watchdog] stall at ${Math.round(resumeAt / 1000)}s — re-resolving (attempt ${recoveriesRef.current})`);

      const data = await getStreamUrl(track.title, track.artist, track.id);
      const candidate = data?.audioUrls?.[0];
      if (!candidate || currentTrackRef.current?.id !== track.id) return;

      player.replace(toSource(candidate));
      player.play();
      const ok = await waitForPlayableOrTimeout(player, DIRECT_CANDIDATE_TIMEOUT_MS);
      if (ok && resumeAt > 1500) await player.seekTo(resumeAt / 1000);
      lastProgressRef.current = { at: Date.now(), pos: -1 };
    } catch (e) {
      console.warn('[Watchdog] recovery failed:', e);
    } finally {
      recoveringRef.current = false;
    }
  }, [player]);

  // The same for the YouTube player: start it again once, then move on. Gives
  // up after a few songs so that a lost connection doesn't empty the queue.
  const checkBridge = () => {
    if (!soundRef.current?.playing || isLoadingRef.current) return;
    if (Date.now() - lastProgressRef.current.at <= BRIDGE_STALL_TIMEOUT_MS) return;
    lastProgressRef.current = { at: Date.now(), pos: -1 };

    if (recoveriesRef.current < 1) {
      recoveriesRef.current += 1;
      if (!YTBridge.isReady()) YTBridge.reload();
      YTBridge.play(soundRef.current.videoId, positionRef.current / 1000);
      return;
    }
    stalledSongsRef.current += 1;
    if (stalledSongsRef.current < MAX_STALLED_SONGS) {
      handleTrackEndRef.current();
      return;
    }
    stalledSongsRef.current = 0;
    YTBridge.stop();
    soundRef.current = null;
    setIsPlaying(false);
    setError('Playback stopped. Check your connection and press play.');
  };

  useEffect(() => {
    const id = setInterval(() => {
      if (playbackModeRef.current === 'bridge') { checkBridge(); return; }
      if (!soundRef.current?.playing || isLoadingRef.current || recoveringRef.current) return;
      if (Date.now() - lastProgressRef.current.at <= STALL_TIMEOUT_MS) return;

      const state = player.currentStatus?.playbackState;
      const dur = player.duration || 0;

      // A finished song isn't a stall — hand it to the end-of-track logic.
      if (state === 'ended' || (dur > 0 && player.currentTime >= dur - 1.5)) {
        if (!endHandledRef.current) {
          endHandledRef.current = true;
          handleTrackEndRef.current();
        }
        return;
      }
      // Paused by the system (a call, another app) — respect it, don't restart.
      if (!player.playing && state === 'ready') {
        soundRef.current.playing = false;
        return;
      }
      recoverStream();
    }, 3000);
    return () => clearInterval(id);
  }, [recoverStream, player]);

  const togglePlay = useCallback(() => {
    // After a restart the last track is restored but nothing is loaded yet —
    // pressing play should start it rather than silently doing nothing.
    if (!soundRef.current) {
      if (currentTrackRef.current) playTrackRef.current(currentTrackRef.current);
      return;
    }
    if (playbackModeRef.current === 'native') {
      if (player.playing) {
        player.pause();
        soundRef.current.playing = false;
      } else {
        const dur = player.duration || 0;
        if (dur > 0 && player.currentTime >= dur - 0.5) player.seekTo(0);
        player.play();
        soundRef.current.playing = true;
        lastProgressRef.current = { at: Date.now(), pos: -1 };
      }
    } else {
      if (soundRef.current.playing) {
        YTBridge.pause();
        soundRef.current.playing = false;
      } else {
        YTBridge.resume();
        soundRef.current.playing = true;
      }
    }
  }, [player]);

  const seekTo = useCallback(async (ms) => {
    if (playbackModeRef.current === 'native') {
      await player.seekTo(ms / 1000);
    } else {
      YTBridge.seekTo(ms / 1000);
    }
    announceRef.current(ms);
  }, [player]);

  // ─── Background service & lock screen (Android) ──────────
  const announceRef = useRef(null);
  const announcedRef = useRef(false);
  announceRef.current = (positionMs = positionRef.current) => {
    // A song restored after a restart isn't shown until it is played.
    if (!currentTrack || (!announcedRef.current && !isPlaying && !isLoading)) return;
    announcedRef.current = true;
    updateBackground({
      title: currentTrack.title || '',
      artist: currentTrack.artist || '',
      artwork: trackArt(currentTrack) || null,
      // Loading counts as playing: that is when the app must not fall asleep.
      playing: isPlaying || isLoading,
      positionMs: isLoading ? 0 : positionMs,
      durationMs: isLoading ? 0 : duration,
      speed: playbackSpeed,
    });
  };
  const wholeDuration = Math.round(duration / 1000);
  useEffect(() => {
    announceRef.current();
  }, [currentTrack, isPlaying, isLoading, wholeDuration, playbackSpeed]);

  const changeVolume = useCallback(async (vol) => {
    setVolume(vol);
    // A manual change wins over an in-progress fade-in ramp.
    if (fadeInTimerRef.current) {
      clearInterval(fadeInTimerRef.current);
      fadeInTimerRef.current = null;
    }
    const effectiveVol = bassBoostRef.current ? Math.min(vol * 1.3, 1.0) : vol;
    if (playbackModeRef.current === 'native') {
      player.volume = effectiveVol;
    } else {
      YTBridge.setVolume(effectiveVol);
    }
  }, [player]);

  // ─── Tilt Gestures (optional motion controls) ────────────
  const toggleTiltGestures = useCallback((enabled) => {
    setTiltGesturesEnabled(enabled);
  }, []);

  const updateTiltGesture = useCallback((direction, action) => {
    setTiltGestureMap(prev => ({ ...prev, [direction]: action }));
  }, []);

  const playNext = useCallback(() => {
    const q = queueRef.current;
    const rm = repeatModeRef.current;
    const sh = shuffleOnRef.current;

    if (q.length === 0) {
      if (rm === 'all' && fullQueueRef.current.length > 0) {
        const reloaded = sh
          ? shuffleArray([...fullQueueRef.current])
          : [...fullQueueRef.current];
        setQueue(reloaded.slice(1));
        playTrackRef.current(reloaded[0]);
      } else if (autoplayRef.current) {
        startAutoplayRef.current();
      }
      return;
    }
    const [next, ...rest] = q;
    queueRef.current = rest;
    setQueue(rest);
    playTrackRef.current(next);
  }, []);

  const playPrevious = useCallback(() => {
    // Use refs to avoid stale closures
    if (positionRef.current > 3000) {
      // If more than 3 seconds in, restart current track
      if (playbackModeRef.current === 'native') {
        player.seekTo(0);
      } else {
        YTBridge.seekTo(0);
      }
      return;
    }
    const h = historyRef.current;
    if (h.length > 1) {
      const prev = h[1]; // [0] is current
      playTrackRef.current(prev);
    }
  }, [player]);

  // Buttons on the lock screen, in the notification and on headphones.
  const commandRef = useRef(null);
  commandRef.current = ({ name, positionMs }) => {
    const playing = playbackModeRef.current === 'native'
      ? player.playing : !!soundRef.current?.playing;
    if (name === 'next') playNext();
    else if (name === 'previous') playPrevious();
    else if (name === 'seek') seekTo(positionMs);
    else if ((name === 'play' && !playing) || (name === 'pause' && playing)) togglePlay();
  };
  useEffect(() => onBackgroundCommand((event) => commandRef.current(event)), []);

  // Tilt gestures need every transport action defined above this point.
  useTiltGestures({
    enabled: tiltGesturesEnabled,
    gestureMap: tiltGestureMap,
    volume,
    changeVolume,
    togglePlay,
    playNext,
    playPrevious,
  });

  // ─── Queue Management ───────────────────────────────────

  // Hand-queued songs go ahead of autoplay picks, like "play next" would.
  const addToQueue = useCallback((track) => {
    const q = queueRef.current;
    const firstAuto = q.findIndex(t => t.queueSource === 'auto');
    const item = { ...track, queueSource: 'manual' };
    const next = firstAuto === -1
      ? [...q, item]
      : [...q.slice(0, firstAuto), item, ...q.slice(firstAuto)];
    queueRef.current = next;
    setQueue(next);
  }, []);

  const clearQueue = useCallback(() => {
    queueRef.current = [];
    setQueue([]);
  }, []);

  const removeFromQueue = useCallback((index) => {
    const next = queueRef.current.filter((_, i) => i !== index);
    queueRef.current = next;
    setQueue(next);
  }, []);

  // Drag-to-reorder from the Up Next list.
  const reorderQueue = useCallback((next) => {
    queueRef.current = next;
    setQueue(next);
  }, []);

  // ─── Shuffle & Repeat ───────────────────────────────────

  const toggleShuffle = useCallback(() => {
    setShuffle(prev => {
      if (!prev) {
        // Turning shuffle ON — randomize current queue
        const shuffled = shuffleArray([...queueRef.current]);
        queueRef.current = shuffled;
        setQueue(shuffled);
      }
      return !prev;
    });
  }, []);

  const cycleRepeat = useCallback(() => {
    setRepeatMode(prev => {
      const idx = REPEAT_MODES.indexOf(prev);
      return REPEAT_MODES[(idx + 1) % REPEAT_MODES.length];
    });
  }, []);

  // ─── Audio Settings Actions ─────────────────────────────

  const updateCrossfade = useCallback((seconds) => {
    setCrossfadeDuration(seconds);
  }, []);

  const updatePlaybackSpeed = useCallback((speed) => {
    setPlaybackSpeed(speed);
    if (playbackModeRef.current === 'native') {
      player.setPlaybackRate(speed);
    } else {
      YTBridge.setPlaybackRate(speed);
    }
  }, [player]);

  const toggleBassBoost = useCallback((enabled) => {
    setBassBoostOn(enabled);
    const effectiveVol = enabled ? Math.min(volumeRef.current * 1.3, 1.0) : volumeRef.current;
    if (playbackModeRef.current === 'native') {
      player.volume = effectiveVol;
    } else {
      YTBridge.setVolume(effectiveVol);
    }
  }, [player]);

  const toggleFadeIn = useCallback((enabled) => {
    setFadeInEnabled(enabled);
  }, []);

  const toggleAutoplay = useCallback((enabled) => {
    setAutoplayEnabled(enabled);
  }, []);

  // ─── Listening Time ─────────────────────────────────────
  // Counted in a ref (a per-second state update would re-render every screen)
  // and read on demand by the hourglass.
  const isPlayingRef = useRef(false);
  isPlayingRef.current = isPlaying;
  const listeningRef = useRef({ total: 0, days: {} });

  const dayKey = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };

  useEffect(() => {
    let loaded = false;
    Storage.getListening().then((saved) => {
      const cur = listeningRef.current;
      // Merge anything counted before the saved data arrived.
      const days = { ...(saved?.days || {}) };
      Object.keys(cur.days).forEach(k => { days[k] = (days[k] || 0) + cur.days[k]; });
      listeningRef.current = { total: (saved?.total || 0) + cur.total, days };
      loaded = true;
    });
    let sinceSave = 0;
    const id = setInterval(() => {
      if (!isPlayingRef.current || isLoadingRef.current) return;
      const l = listeningRef.current;
      const k = dayKey();
      l.total += 1000;
      l.days[k] = (l.days[k] || 0) + 1000;
      sinceSave += 1;
      if (sinceSave >= 15 && loaded) {
        sinceSave = 0;
        Storage.saveListening(l);
      }
    }, 1000);
    return () => {
      clearInterval(id);
      if (loaded) Storage.saveListening(listeningRef.current);
    };
  }, []);

  const getListening = useCallback(() => ({
    total: listeningRef.current.total,
    today: listeningRef.current.days[dayKey()] || 0,
  }), []);

  // ─── Play All (playlist or search results) ──────────────

  const playAll = useCallback((tracks, startIndex = 0) => {
    if (!tracks || tracks.length === 0) return;
    const sh = shuffleOnRef.current;

    // The first track must be the one clicked (or index 0)
    const first = tracks[startIndex] || tracks[0];

    // The rest of the tracks
    let rest = tracks.filter((_, i) => i !== startIndex);

    if (sh) {
      rest = shuffleArray([...rest]);
    }

    const tagged = [...queueRef.current.filter(isManual), ...tagQueue(rest, 'context')];
    queueRef.current = tagged;
    setQueue(tagged);
    fullQueueRef.current = tracks;
    playTrackRef.current(first);
  }, []);

  const value = {
    // State
    currentTrack,
    queue,
    history,
    isPlaying,
    isLoading,
    duration,
    position,
    volume,
    repeatMode,
    shuffleOn,
    error,
    // Audio settings state
    crossfadeDuration,
    playbackSpeed,
    bassBoostOn,
    fadeInEnabled,
    tiltGesturesEnabled,
    tiltGestureMap,
    autoplayEnabled,
    autoplayActive,
    // Playback engine (for the audio visualizer — real sample data is only
    // available in 'native' mode; 'bridge' means the YouTube embed fallback
    // is active and has no sampling access)
    player,
    playbackMode,
    // Actions
    playTrack,
    togglePlay,
    seekTo,
    changeVolume,
    playNext,
    playPrevious,
    addToQueue,
    playFromQueue,
    clearQueue,
    removeFromQueue,
    reorderQueue,
    getListening,
    toggleShuffle,
    cycleRepeat,
    playAll,
    setError,
    // Audio settings actions
    updateCrossfade,
    updatePlaybackSpeed,
    toggleBassBoost,
    toggleFadeIn,
    toggleTiltGestures,
    toggleAutoplay,
    updateTiltGesture,
  };

  return (
    <PlayerContext.Provider value={value}>
      {children}
    </PlayerContext.Provider>
  );
}

// ─── Utility ─────────────────────────────────────────────────

function shuffleArray(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}
