package expo.modules.tiltbackground

import android.content.Context
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactContext
import com.facebook.react.jstasks.HeadlessJsTaskConfig
import com.facebook.react.jstasks.HeadlessJsTaskContext
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record

class NowPlaying : Record {
  @Field var title: String = ""
  @Field var artist: String = ""
  @Field var artwork: String? = null
  @Field var playing: Boolean = false
  @Field var positionMs: Double = 0.0
  @Field var durationMs: Double = 0.0
  @Field var speed: Float = 1f
}

/**
 * Keeps the app's own code running while music plays with the screen off.
 *
 * React Native freezes setTimeout and fetch as soon as the app leaves the
 * screen, unless a "headless task" is active. The service holds one for as
 * long as music plays, so the player can load the next song by itself.
 */
class TiltBackgroundModule : Module() {
  private var taskId: Int? = null

  private fun reactContext() = appContext.reactContext as? ReactContext

  private fun startTask() {
    if (taskId != null) return
    val context = reactContext() ?: return
    if (!context.hasActiveReactInstance()) return
    taskId = runCatching {
      HeadlessJsTaskContext.getInstance(context)
        .startTask(HeadlessJsTaskConfig("TiltBackground", Arguments.createMap(), 0, true))
    }.getOrNull()
  }

  private fun finishTask() {
    val id = taskId ?: return
    taskId = null
    val context = reactContext() ?: return
    runCatching { HeadlessJsTaskContext.getInstance(context).finishTask(id) }
  }

  private val host = object : TiltBackgroundService.Host {
    override fun onAwake(awake: Boolean) = if (awake) startTask() else finishTask()
    override fun onCommand(name: String, positionMs: Long) {
      runCatching { sendEvent("command", mapOf("name" to name, "positionMs" to positionMs.toDouble())) }
    }
  }

  override fun definition() = ModuleDefinition {
    Name("TiltBackground")

    Events("command")

    AsyncFunction("update") { state: NowPlaying ->
      val context: Context = appContext.reactContext?.applicationContext
        ?: return@AsyncFunction false
      TiltBackgroundService.host = host
      TiltBackgroundService.update(context, state)
    }.runOnQueue(Queues.MAIN)

    OnDestroy {
      if (TiltBackgroundService.host === host) TiltBackgroundService.shutDown()
    }
  }
}
