package expo.modules.t3agentnotifications

import android.content.Context
import android.content.SharedPreferences
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat

/**
 * Notifications a paired machine sends straight to this device. They need no T3 Connect
 * account, so they keep their own state: signing out clears everything in [AgentNotifications].
 */
object DirectNotifications {
  const val KIND = "t3_direct"
  private const val STORE = "t3-direct-notifications"
  private const val TAG = "t3-direct:"
  private const val MAX_SEEN = 64

  @Synchronized
  fun configure(
    context: Context,
    enabled: Boolean,
    scheme: String,
    environmentIds: List<String>
  ) {
    store(context).edit().putBoolean("enabled", enabled).putString("scheme", scheme)
      .putStringSet("environments", environmentIds.toSet()).apply()
  }

  /** Shown even when its thread is on screen: the user asked to be notified. */
  @Synchronized
  fun receive(context: Context, data: Map<String, String>) {
    val prefs = store(context)
    val id = data["id"]?.takeIf { it.isNotBlank() } ?: return
    if (!prefs.getBoolean("enabled", false)) return
    // A machine removed from the app while it was unreachable still holds this device's token.
    if (data["environment_id"] !in prefs.getStringSet("environments", null).orEmpty()) return
    if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) return
    val seen = prefs.getString("seen", null)?.split('\n').orEmpty()
    if (id in seen) return
    prefs.edit().putString("seen", (seen.takeLast(MAX_SEEN - 1) + id).joinToString("\n")).apply()

    AgentNotifications.channels(context)
    val body = data["body"].orEmpty().take(600)
    val scheme = prefs.getString("scheme", null) ?: "t3code"
    val tag = "$TAG$id"
    AgentNotifications.manager(context).notify(
      tag,
      0,
      AgentNotifications.base(context, AgentNotifications.ALERT_CHANNEL)
        .setContentTitle(data["title"].orEmpty().take(120))
        .setContentText(body)
        .setStyle(NotificationCompat.BigTextStyle().bigText(body))
        .setAutoCancel(true)
        .setContentIntent(
          AgentNotifications.contentIntent(context, scheme, data["path"], tag.hashCode())
        )
        .build()
    )
  }

  private fun store(context: Context): SharedPreferences =
    context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
}
