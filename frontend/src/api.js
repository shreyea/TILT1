import axios from 'axios';
import Constants from 'expo-constants';
import { getAudioStreamUrl } from './services/AudioStreamService';
import { getDirectAudioUrls } from './services/PipedStreamService';
import { resolveYouTubeStream } from './services/YouTubeStreamService';

function getDevHost() {
  try {
    const hostUri =
      Constants.expoConfig?.hostUri ||
      Constants.manifest2?.extra?.expoClient?.hostUri ||
      Constants.manifest?.debuggerHost;
    if (!hostUri) return null;
    return hostUri.split(':')[0];
  } catch (e) {
    return null;
  }
}

function getBaseUrl() {
  try {
    if (process.env.EXPO_PUBLIC_API_URL) return process.env.EXPO_PUBLIC_API_URL;
    const host = getDevHost();
    return host ? `http://${host}:8000` : 'http://localhost:8000';
  } catch (e) {
    return 'http://localhost:8000';
  }
}

const api = axios.create({
  baseURL: getBaseUrl(),
  timeout: 60000, // 60s — Render free tier cold starts can be slow
});

// ─── Request Deduplication ────────────────────────────────
// Identical GETs already in flight share one request. (Cancelling the second
// caller instead made it resolve empty — e.g. autoplay asking for
// recommendations at the same moment as the Home screen got nothing back.)
const inflight = new Map();
const plainGet = api.get.bind(api);

// Render's free tier sleeps and can take a minute to answer the first call.
// Lists and search keep asking until it is up; a song lookup doesn't wait,
// because it has other sources to turn to.
const WAKE_RETRY_DELAYS_MS = [3000, 6000, 10000];
const serverIsAsleep = (e) => !e.response || [502, 503, 504].includes(e.response.status);

async function rawGet(url, config = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await plainGet(url, config);
    } catch (e) {
      const giveUp = url === '/stream' || attempt >= WAKE_RETRY_DELAYS_MS.length
        || axios.isCancel(e) || config.signal?.aborted || !serverIsAsleep(e);
      if (giveUp) throw e;
      await new Promise(r => setTimeout(r, WAKE_RETRY_DELAYS_MS[attempt]));
      if (config.signal?.aborted) throw e;
    }
  }
}

api.get = (url, config = {}) => {
  // Abortable calls (live search) must stay independent.
  if (config.signal) return rawGet(url, config);
  const key = `${url}?${new URLSearchParams(config.params || {}).toString()}`;
  if (inflight.has(key)) return inflight.get(key);
  const request = rawGet(url, config).finally(() => inflight.delete(key));
  inflight.set(key, request);
  return request;
};

api.interceptors.response.use(
  (response) => response,
  (error) => {
    if (!axios.isCancel(error) && error.name !== 'CanceledError') {
      console.error(`API Error [${error.config?.url}]:`, error.response?.data || error.message);
    }
    return Promise.reject(error);
  }
);

// ─── API Methods ──────────────────────────────────────────

export const searchSongs = async (query, abortSignal) => {
  try {
    const res = await api.get('/search', { 
      params: { q: query },
      signal: abortSignal
    });
    return res.data.results || [];
  } catch (error) {
    if (!axios.isCancel(error) && error.name !== 'CanceledError') {
      console.error('Search failed:', error.message);
    }
    throw error;
  }
};

// ─── Audio Streaming ──────────────────────────────────────
// Sources are tried in order and we stop at the first that yields something,
// so a dead mirror costs nothing when an earlier source already worked:
//   1. YouTube's player API, resolved on the phone itself (native only)
//   2. Our backend's yt-dlp resolver + proxy (works when the backend runs on a
//      normal IP — e.g. locally for the web build; Render is bot-blocked)
//   3. Public Piped mirrors (community-run, frequently down)

const SERVER_REST_MS = 10 * 60 * 1000;
let serverFailures = 0;
let serverRetryAt = 0;

const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;

async function resolveVideoId(title, artist, id) {
  if (id && YOUTUBE_ID.test(id)) return id;

  // Backend search (ytmusicapi) is the dependable way to map a title to a video.
  try {
    const res = await api.get('/search', { params: { q: `${title} ${artist}` }, timeout: 20000 });
    const hit = (res.data.results || []).find(t => YOUTUBE_ID.test(t.id || ''));
    if (hit) return hit.id;
  } catch (e) {
    console.warn('[api] backend search for videoId failed:', e.message);
  }

  const piped = await getAudioStreamUrl(title, artist);
  return piped.videoId;
}

async function resolveViaBackend(title, artist, videoId) {
  const res = await api.get('/stream', {
    params: { title, artist, id: videoId },
    timeout: 10000,
  });
  return res.data?.url ? { url: res.data.url, source: 'backend' } : null;
}

export const getStreamUrl = async (title, artist, id) => {
  const videoId = await resolveVideoId(title, artist, id);
  const audioUrls = [];

  try {
    const yt = await resolveYouTubeStream(videoId);
    if (yt) audioUrls.push(yt);
  } catch (e) {
    console.warn('[api] on-device YouTube resolve failed:', e.message);
  }

  // Asked together, and left alone for a while once they keep failing: waiting
  // for each in turn meant up to half a minute of silence before every song.
  if (audioUrls.length === 0 && Date.now() >= serverRetryAt) {
    const [backend, piped] = await Promise.allSettled([
      resolveViaBackend(title, artist, videoId),
      getDirectAudioUrls(videoId),
    ]);
    if (backend.status === 'fulfilled' && backend.value) audioUrls.push(backend.value);
    if (piped.status === 'fulfilled') audioUrls.push(...piped.value);

    serverFailures = audioUrls.length ? 0 : serverFailures + 1;
    if (serverFailures >= 2) {
      serverFailures = 0;
      serverRetryAt = Date.now() + SERVER_REST_MS;
    }
  }

  console.log(`[api] ${videoId}: ${audioUrls.map(c => c.source || 'piped').join(', ') || 'no sources'}`);
  return { videoId, url: videoId, audioUrls };
};

// ─── Recommendations ───────────────────────────────────────

export const getRecommendations = async (trackIds) => {
  try {
    const res = await api.get('/recommendations', {
      params: { track_ids: trackIds.join(',') },
    });
    return res.data.results || [];
  } catch (error) {
    console.error('Recommendations failed:', error.message);
    return [];
  }
};

export const getBasedSuggestions = async () => {
  try {
    const res = await api.get('/based-suggestions');
    return res.data.results || [];
  } catch (error) {
    console.error('Based suggestions failed:', error.message);
    return [];
  }
};

// ─── Play Counts ──────────────────────────────────────────

export const logPlay = async (track) => {
  try {
    await api.post('/play', track);
  } catch (error) {
    // Silently fail
  }
};


// ─── Discovery ────────────────────────────────────────────

export const getTrending = async (limit = 20) => {
  try {
    const res = await api.get('/trending', { params: { limit } });
    return res.data.results || [];
  } catch (error) {
    console.error('Trending failed:', error.message);
    return [];
  }
};

export const getNewReleases = async (limit = 15) => {
  try {
    const res = await api.get('/new-releases', { params: { limit } });
    return res.data.results || [];
  } catch (error) {
    console.error('New releases failed:', error.message);
    return [];
  }
};

export const getMoodTracks = async (mood, limit = 15) => {
  try {
    const res = await api.get(`/mood/${mood}`, { params: { limit } });
    return res.data.results || [];
  } catch (error) {
    console.error('Mood tracks failed:', error.message);
    return [];
  }
};

// ─── Artist Discovery ─────────────────────────────────────

export const getArtistTracks = async (artistName, limit = 15) => {
  try {
    const res = await api.get(`/artist/${encodeURIComponent(artistName)}`, { params: { limit } });
    return res.data.results || [];
  } catch (error) {
    console.error('Artist tracks failed:', error.message);
    return [];
  }
};

export default api;
