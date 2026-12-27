package expo.modules.tiltbackground

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.MediaMetadata
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import java.net.HttpURLConnection
import java.net.URL
import kotlin.concurrent.thread

/**
 * The lock-screen player, and what keeps Android from putting the app to sleep
 * between two songs. It plays nothing itself: the sound comes from expo-audio
 * or the YouTube player, and the buttons are passed on to the app's code.
 */
class TiltBackgroundService : Service() {
  interface Host {
    fun onAwake(awake: Boolean)
    fun onCommand(name: String, positionMs: Long)
  }

  private val handler = Handler(Looper.getMainLooper())
  private var session: MediaSession? = null
  private var wakeLock: PowerManager.WakeLock? = null
  private var artwork: Bitmap? = null
  private var artworkUrl: String? = null

  private val sleep = Runnable { setAwake(false) }
  private val quit = Runnable { stopSelf() }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    instance = this
    starting = false
    if (Build.VERSION.SDK_INT >= 26) {
      val channel = NotificationChannel(CHANNEL, "Now playing", NotificationManager.IMPORTANCE_LOW)
      channel.setShowBadge(false)
      getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
    }
    session = MediaSession(this, "Tilt").apply {
      setCallback(object : MediaSession.Callback() {
        override fun onPlay() = command("play")
        override fun onPause() = command("pause")
        override fun onStop() = command("pause")
        override fun onSkipToNext() = command("next")
        override fun onSkipToPrevious() = command("previous")
        override fun onSeekTo(pos: Long) = command("seek", pos)
      }, handler)
      isActive = true
    }
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val action = intent?.action
    show()
    if (action != null) command(action)
    return START_NOT_STICKY
  }

  private fun command(name: String, positionMs: Long = 0) {
    // Wake the app's code first: after a long pause its timers are frozen.
    setAwake(true)
    if (!state.playing) sleepSoon()
    host?.onCommand(name, positionMs)
  }

  private fun sleepSoon() {
    handler.removeCallbacks(sleep)
    handler.postDelayed(sleep, SLEEP_AFTER_MS)
  }

  private fun setAwake(awake: Boolean) {
    handler.removeCallbacks(sleep)
    if (awake) {
      if (wakeLock == null) {
        wakeLock = getSystemService(PowerManager::class.java)
          .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "tilt:playback")
          .apply { setReferenceCounted(false) }
      }
      // Renewed on every update; the limit only matters if the app hangs.
      wakeLock?.acquire(WAKE_LIMIT_MS)
    } else {
      wakeLock?.let { if (it.isHeld) it.release() }
    }
    host?.onAwake(awake)
  }

  /** Shows the current [state] on the lock screen and in the notification. */
  private fun show() {
    val now = state
    handler.removeCallbacks(quit)
    if (now.playing) {
      setAwake(true)
    } else {
      // Songs report "stopped" for a moment while the next one loads.
      sleepSoon()
      handler.postDelayed(quit, QUIT_AFTER_MS)
    }

    loadArtwork(now.artwork)
    session?.setMetadata(
      MediaMetadata.Builder()
        .putString(MediaMetadata.METADATA_KEY_TITLE, now.title)
        .putString(MediaMetadata.METADATA_KEY_ARTIST, now.artist)
        .putLong(MediaMetadata.METADATA_KEY_DURATION, if (now.durationMs > 0) now.durationMs.toLong() else -1L)
        .apply { artwork?.let { putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, it) } }
        .build()
    )
    session?.setPlaybackState(
      PlaybackState.Builder()
        .setActions(
          PlaybackState.ACTION_PLAY or PlaybackState.ACTION_PAUSE or PlaybackState.ACTION_PLAY_PAUSE or
            PlaybackState.ACTION_STOP or PlaybackState.ACTION_SKIP_TO_NEXT or
            PlaybackState.ACTION_SKIP_TO_PREVIOUS or PlaybackState.ACTION_SEEK_TO
        )
        .setState(
          if (now.playing) PlaybackState.STATE_PLAYING else PlaybackState.STATE_PAUSED,
          now.positionMs.toLong(),
          if (now.playing) now.speed else 0f
        )
        .build()
    )

    val notification = buildNotification(now)
    try {
      if (Build.VERSION.SDK_INT >= 29) {
        startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK)
      } else {
        startForeground(NOTIFICATION_ID, notification)
      }
    } catch (e: Exception) {
      android.util.Log.w("TiltBackground", "Could not stay in the foreground", e)
    }
  }

  @Suppress("DEPRECATION")
  private fun buildNotification(now: NowPlaying): Notification {
    val builder = if (Build.VERSION.SDK_INT >= 26) Notification.Builder(this, CHANNEL) else Notification.Builder(this)
    val open = packageManager.getLaunchIntentForPackage(packageName)?.let {
      PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    }
    return builder
      .setSmallIcon(android.R.drawable.ic_media_play)
      .setContentTitle(now.title)
      .setContentText(now.artist)
      .setLargeIcon(artwork)
      .setContentIntent(open)
      .setVisibility(Notification.VISIBILITY_PUBLIC)
      .setOnlyAlertOnce(true)
      .setShowWhen(false)
      .setOngoing(now.playing)
      .addAction(action(android.R.drawable.ic_media_previous, "Previous", "previous"))
      .addAction(
        if (now.playing) action(android.R.drawable.ic_media_pause, "Pause", "pause")
        else action(android.R.drawable.ic_media_play, "Play", "play")
      )
      .addAction(action(android.R.drawable.ic_media_next, "Next", "next"))
      .setStyle(
        Notification.MediaStyle()
          .setMediaSession(session?.sessionToken)
          .setShowActionsInCompactView(0, 1, 2)
      )
      .build()
  }

  @Suppress("DEPRECATION")
  private fun action(icon: Int, label: String, name: String): Notification.Action {
    val intent = Intent(this, TiltBackgroundService::class.java).setAction(name)
    val pending = PendingIntent.getService(this, name.hashCode(), intent, PendingIntent.FLAG_IMMUTABLE)
    return Notification.Action.Builder(icon, label, pending).build()
  }

  private fun loadArtwork(url: String?) {
    if (url == artworkUrl) return
    artworkUrl = url
    artwork = null
    if (url.isNullOrEmpty() || !url.startsWith("http")) return
    thread(name = "tilt-artwork") {
      val bitmap = runCatching {
        val connection = URL(url).openConnection() as HttpURLConnection
        connection.connectTimeout = 8000
        connection.readTimeout = 8000
        try {
          val bytes = connection.inputStream.use { it.readBytes() }
          val size = BitmapFactory.Options().apply { inJustDecodeBounds = true }
          BitmapFactory.decodeByteArray(bytes, 0, bytes.size, size)
          val options = BitmapFactory.Options().apply {
            inSampleSize = maxOf(1, minOf(size.outWidth, size.outHeight) / 400)
          }
          BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options)
        } finally {
          connection.disconnect()
        }
      }.getOrNull() ?: return@thread
      handler.post {
        if (instance === this && artworkUrl == url) {
          artwork = bitmap
          show()
        }
      }
    }
  }

  override fun onTaskRemoved(rootIntent: Intent?) {
    // Swiped away from the recent apps: the players go with the app.
    stopSelf()
    super.onTaskRemoved(rootIntent)
  }

  override fun onDestroy() {
    instance = null
    starting = false
    handler.removeCallbacksAndMessages(null)
    setAwake(false)
    session?.release()
    session = null
    super.onDestroy()
  }

  companion object {
    private const val CHANNEL = "tilt_now_playing"
    private const val NOTIFICATION_ID = 7301
    private const val SLEEP_AFTER_MS = 60_000L
    private const val QUIT_AFTER_MS = 15 * 60_000L
    private const val WAKE_LIMIT_MS = 30 * 60_000L

    var host: Host? = null
    private var state = NowPlaying()
    private var instance: TiltBackgroundService? = null
    private var starting = false

    /** Call on the main thread. Returns whether the service is (being) shown. */
    fun update(context: Context, next: NowPlaying): Boolean {
      state = next
      instance?.let { it.show(); return true }
      if (starting) return true
      if (!next.playing) return false
      return try {
        starting = true
        val intent = Intent(context, TiltBackgroundService::class.java)
        if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(intent) else context.startService(intent)
        true
      } catch (e: Exception) {
        starting = false
        android.util.Log.w("TiltBackground", "Could not start", e)
        false
      }
    }

    fun shutDown() {
      host = null
      instance?.stopSelf()
    }
  }
}
