package app.vhmon

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log

/**
 * vhmon must never stay off: after the phone restarts (or a power cut) and after the app is updated,
 * Android stops it — this starts it again by itself. If Android won't allow that from the background
 * (some newer versions limit camera services), a notification asks for one tap to start it.
 */
class StartReceiver : BroadcastReceiver() {
    override fun onReceive(ctx: Context, intent: Intent) {
        val action = intent.action ?: return
        if (action !in START_ACTIONS) return
        if (Device.load(ctx) == null || !Device.setupDone(ctx)) return // not paired yet: nothing to keep running
        Log.i("vhmon", "auto-start after $action")
        runCatching { VhmonService.start(ctx) }.onFailure {
            Log.w("vhmon", "auto-start refused: ${it.message}")
            askToStart(ctx)
        }
    }

    companion object {
        private val START_ACTIONS = setOf(Intent.ACTION_BOOT_COMPLETED, Intent.ACTION_MY_PACKAGE_REPLACED,
            "android.intent.action.QUICKBOOT_POWERON", "com.htc.intent.action.QUICKBOOT_POWERON")
        private const val CHANNEL = "vhmon-restart"
        private const val NOTIF_ID = 7

        /** Android didn't let vhmon start by itself: one tap on this brings it back. */
        fun askToStart(ctx: Context) {
            val nm = ctx.getSystemService(NotificationManager::class.java)
            nm.createNotificationChannel(NotificationChannel(CHANNEL, "vhmon stopped", NotificationManager.IMPORTANCE_HIGH)
                .apply { description = "When vhmon could not restart by itself" })
            val open = PendingIntent.getActivity(ctx, 0, Intent(ctx, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), PendingIntent.FLAG_IMMUTABLE)
            nm.notify(NOTIF_ID, Notification.Builder(ctx, CHANNEL)
                .setSmallIcon(android.R.drawable.ic_menu_camera)
                .setContentTitle("vhmon is off — tap to start it again")
                .setContentText("The camera can't be watched from the web until vhmon is running.")
                .setContentIntent(open).setAutoCancel(true).setOngoing(false).build())
        }
        fun clearAsk(ctx: Context) { ctx.getSystemService(NotificationManager::class.java).cancel(NOTIF_ID) }
    }
}
