// src/services/StorageService.js
// Centralized persistent local storage using AsyncStorage.
// Data lives in the app's native sandbox — survives app close, force-kill,
// and phone restart. Only wiped if the user uninstalls the app.
import AsyncStorage from '@react-native-async-storage/async-storage';

// ─── Storage Keys ─────────────────────────────────────────────
const KEYS = {
  THEME: '@tilt_theme',
  AUDIO_SETTINGS: '@tilt_audio_settings',
  HISTORY: '@tilt_history',
  HOME_FEED: '@tilt_home_feed',
  INTRO_SHOWN: '@tilt_intro_shown',
  LAST_TRACK: '@tilt_last_track',
  QUEUE: '@tilt_queue',
  LIKED_SONGS: '@tilt_liked_songs',
  PLAYLISTS: '@tilt_playlists',
  SEARCH_HISTORY: '@tilt_search_history',
  LISTENING: '@tilt_listening',
  // Playlist tracks are keyed per-playlist: @tilt_pl_tracks_{id}
};

const PLAYLIST_TRACKS_PREFIX = '@tilt_pl_tracks_';

// ─── Helpers ──────────────────────────────────────────────────

async function getJSON(key, fallback = null) {
  try {
    const raw = await AsyncStorage.getItem(key);
    return raw != null ? JSON.parse(raw) : fallback;
  } catch (e) {
    console.warn(`StorageService: Failed to read ${key}`, e);
    return fallback;
  }
}

async function setJSON(key, value) {
  try {
    await AsyncStorage.setItem(key, JSON.stringify(value));
  } catch (e) {
    console.warn(`StorageService: Failed to write ${key}`, e);
  }
}

// ─── Theme ────────────────────────────────────────────────────

export async function getTheme() {
  return getJSON(KEYS.THEME, 'Teal');
}

export async function saveTheme(themeName) {
  return setJSON(KEYS.THEME, themeName);
}

// ─── Audio Settings ───────────────────────────────────────────
// { volume, crossfadeDuration, playbackSpeed, bassBoostOn, fadeInEnabled }

const DEFAULT_AUDIO_SETTINGS = {
  volume: 1.0,
  crossfadeDuration: 0,
  playbackSpeed: 1.0,
  bassBoostOn: false,
  fadeInEnabled: false,
  tiltGesturesEnabled: false,
  tiltGestureMap: { left: 'volumeUp', right: 'volumeDown', forward: 'next', back: 'previous' },
};

export async function getAudioSettings() {
  return getJSON(KEYS.AUDIO_SETTINGS, DEFAULT_AUDIO_SETTINGS);
}

export async function saveAudioSettings(settings) {
  return setJSON(KEYS.AUDIO_SETTINGS, settings);
}

// ─── Listening History ────────────────────────────────────────

export async function getHistory() {
  return getJSON(KEYS.HISTORY, []);
}

export async function saveHistory(history) {
  // Cap at 50 entries
  return setJSON(KEYS.HISTORY, (history || []).slice(0, 50));
}

// ─── Home Lists (shown while the server wakes up) ─────────────

export async function getHomeFeed() {
  return getJSON(KEYS.HOME_FEED, null);
}

export async function saveHomeFeed(feed) {
  return setJSON(KEYS.HOME_FEED, feed);
}

// ─── Intro Screen ─────────────────────────────────────────────

export async function getIntroShown() {
  return getJSON(KEYS.INTRO_SHOWN, false);
}

export async function saveIntroShown(shown) {
  return setJSON(KEYS.INTRO_SHOWN, shown);
}

// ─── Last Played Track (for resume) ──────────────────────────

export async function getLastTrack() {
  return getJSON(KEYS.LAST_TRACK, null);
}

export async function saveLastTrack(track) {
  return setJSON(KEYS.LAST_TRACK, track);
}

// ─── Queue ────────────────────────────────────────────────────

export async function getQueue() {
  return getJSON(KEYS.QUEUE, []);
}

export async function saveQueue(queue) {
  return setJSON(KEYS.QUEUE, queue || []);
}

// ─── Liked Songs Cache ───────────────────────────────────────

export async function getLikedSongs() {
  return getJSON(KEYS.LIKED_SONGS, []);
}

export async function saveLikedSongs(songs) {
  return setJSON(KEYS.LIKED_SONGS, songs || []);
}

// ─── Search History ──────────────────────────────────────────
// Most recent first, de-duplicated case-insensitively, capped at 10.

const SEARCH_HISTORY_LIMIT = 10;

export async function getSearchHistory() {
  return getJSON(KEYS.SEARCH_HISTORY, []);
}

export async function addSearchHistory(term) {
  const clean = (term || '').trim();
  if (clean.length < 2) return getSearchHistory();
  const current = await getSearchHistory();
  const next = [clean, ...current.filter(t => t.toLowerCase() !== clean.toLowerCase())]
    .slice(0, SEARCH_HISTORY_LIMIT);
  await setJSON(KEYS.SEARCH_HISTORY, next);
  return next;
}

export async function removeSearchHistory(term) {
  const next = (await getSearchHistory()).filter(t => t !== term);
  await setJSON(KEYS.SEARCH_HISTORY, next);
  return next;
}

export async function clearSearchHistory() {
  await setJSON(KEYS.SEARCH_HISTORY, []);
  return [];
}

// ─── Listening Time ──────────────────────────────────────────
// { total: ms, days: { 'YYYY-MM-DD': ms } } — last 60 days kept.

export async function getListening() {
  return getJSON(KEYS.LISTENING, { total: 0, days: {} });
}

export async function saveListening(data) {
  const days = data?.days || {};
  const keys = Object.keys(days).sort().slice(-60);
  const trimmed = {};
  keys.forEach(k => { trimmed[k] = days[k]; });
  return setJSON(KEYS.LISTENING, { total: data?.total || 0, days: trimmed });
}

// ─── Playlists ───────────────────────────────────────────────

export async function getPlaylists() {
  return getJSON(KEYS.PLAYLISTS, []);
}

export async function savePlaylists(playlists) {
  return setJSON(KEYS.PLAYLISTS, playlists || []);
}

// ─── Playlist Tracks (per-playlist) ─────────────────────────

export async function getPlaylistTracks(playlistId) {
  return getJSON(`${PLAYLIST_TRACKS_PREFIX}${playlistId}`, []);
}

export async function savePlaylistTracks(playlistId, tracks) {
  return setJSON(`${PLAYLIST_TRACKS_PREFIX}${playlistId}`, tracks || []);
}

export async function removePlaylistTracks(playlistId) {
  try {
    await AsyncStorage.removeItem(`${PLAYLIST_TRACKS_PREFIX}${playlistId}`);
  } catch (e) {
    console.warn(`StorageService: Failed to remove playlist tracks ${playlistId}`, e);
  }
}

// ─── Bulk Operations ─────────────────────────────────────────

/**
 * Clear ALL app data from local storage.
 * Use with caution — this is a full reset.
 */
export async function clearAll() {
  try {
    const keys = await AsyncStorage.getAllKeys();
    const tiltKeys = keys.filter(k => k.startsWith('@tilt_'));
    if (tiltKeys.length > 0) {
      await AsyncStorage.multiRemove(tiltKeys);
    }
  } catch (e) {
    console.warn('StorageService: Failed to clear all data', e);
  }
}
