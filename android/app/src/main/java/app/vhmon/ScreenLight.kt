package app.vhmon

import android.app.Activity
import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.util.TypedValue
import android.view.Gravity
import android.view.WindowManager
import android.widget.TextView

/**
 * "Front light" for phones without a front LED: the screen becomes a full-brightness white light, even over
 * the lock screen. Turned on and off from the web. Opened through a full-screen-intent notification because
 * Android doesn't let background apps open screens directly.
 */
object ScreenLight {
    private const val CHANNEL = "vhmon-light"
    private const val NOTIF_ID = 5
    @Volatile var on = false; private set
    @Volatile internal var activity: ScreenLightActivity? = null
    /** Told when the white screen is really showing (true) or not (false): over the lock screen, the screen on. */
    @Volatile var onLit: ((Boolean) -> Unit)? = null

    fun set(ctx: Context, enable: Boolean) {
        on = enable
        val nm = ctx.getSystemService(NotificationManager::class.java)
        if (!enable) { activity?.finish(); nm.cancel(NOTIF_ID); return }
        nm.createNotificationChannel(NotificationChannel(CHANNEL, "Screen light", NotificationManager.IMPORTANCE_HIGH).apply { setSound(null, null) })
        val open = Intent(ctx, ScreenLightActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        val pi = PendingIntent.getActivity(ctx, 5, open, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        nm.notify(NOTIF_ID, Notification.Builder(ctx, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_vhmon).setContentTitle("Screen light is on").setContentText("Turned on from the web")
            .setCategory(Notification.CATEGORY_ALARM).setOngoing(true).setContentIntent(pi).setFullScreenIntent(pi, true).build())
        if (!(ctx.getSystemService(KeyguardManager::class.java)).isKeyguardLocked) runCatching { ctx.startActivity(open) }
    }
}

class ScreenLightActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (!ScreenLight.on) { finish(); return }
        ScreenLight.activity = this
        if (Build.VERSION.SDK_INT >= 27) { setShowWhenLocked(true); setTurnScreenOn(true) }
        else @Suppress("DEPRECATION") window.addFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        window.attributes = window.attributes.apply { screenBrightness = 1f }
        setContentView(TextView(this).apply {
            setBackgroundColor(Color.WHITE); setTextColor(Color.LTGRAY); gravity = Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f); setPadding(0, 0, 0, 48)
            text = "Light turned on from the web"
        })
    }
    override fun onResume() { super.onResume(); ScreenLight.onLit?.invoke(true) }
    override fun onPause() { ScreenLight.onLit?.invoke(false); super.onPause() }
    override fun onDestroy() { if (ScreenLight.activity === this) ScreenLight.activity = null; super.onDestroy() }
}
