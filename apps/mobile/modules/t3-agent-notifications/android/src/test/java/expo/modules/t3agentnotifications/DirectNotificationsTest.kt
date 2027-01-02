package expo.modules.t3agentnotifications

import android.app.Notification
import androidx.lifecycle.Lifecycle
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [24, 26, 33, 36], manifest = Config.NONE)
class DirectNotificationsTest : AgentNotificationsFixture() {
  private fun message(id: String) = mapOf(
    "t3_kind" to DirectNotifications.KIND,
    "environment_id" to "environment",
    "id" to id,
    "title" to "Fix the build",
    "body" to "Tests pass",
    "path" to "/threads/environment/thread",
  )

  private fun configure(enabled: Boolean) =
    DirectNotifications.configure(context, enabled, "t3code-preview", listOf("environment"))

  @Before
  fun enable() = configure(enabled = true)

  @Test
  fun showsWithoutAnAccountAndSurvivesSigningOut() {
    AgentNotifications.clear(context)
    DirectNotifications.receive(context, message("one"))
    AgentNotifications.clear(context)
    val shown = manager.activeNotifications.single().notification
    assertEquals("Fix the build", shown.extras.getString(Notification.EXTRA_TITLE))
    assertEquals("Tests pass", shown.extras.getString(Notification.EXTRA_TEXT))
  }

  @Test
  fun tapOpensTheThread() {
    DirectNotifications.receive(context, message("one"))
    val tap = manager.activeNotifications.single().notification.contentIntent
    assertEquals(
      "t3code-preview://threads/environment/thread",
      shadowOf(tap).savedIntent.data.toString()
    )
  }

  @Test
  fun showsWhileItsThreadIsOnScreen() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    DirectNotifications.receive(context, message("one"))
    assertEquals(1, manager.activeNotifications.size)
  }

  @Test
  fun repeatedDeliveryStaysDismissed() {
    DirectNotifications.receive(context, message("one"))
    manager.cancelAll()
    DirectNotifications.receive(context, message("one"))
    assertTrue(manager.activeNotifications.isEmpty())
  }

  @Test
  fun separateMessagesStaySeparate() {
    DirectNotifications.receive(context, message("one"))
    DirectNotifications.receive(context, message("two"))
    assertEquals(2, manager.activeNotifications.size)
  }

  @Test
  fun dropsMessagesFromRemovedMachines() {
    DirectNotifications.receive(context, message("one") + ("environment_id" to "removed"))
    assertTrue(manager.activeNotifications.isEmpty())
  }

  @Test
  fun showsNothingWhenSwitchedOff() {
    configure(enabled = false)
    DirectNotifications.receive(context, message("one"))
    assertTrue(manager.activeNotifications.isEmpty())
  }
}
