package app.vhmon

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.util.Calendar
import java.util.UUID

/**
 * Alarms set from the web: the phone rings at a time in **its own** time zone, once or daily.
 * Kept in preferences and scheduled with AlarmManager.setAlarmClock (exact, survives Doze).
 * Rescheduled whenever vhmon starts; after a reboot that means once vhmon is running again (step 7).
 */
object Alarms {
    /** [label] is the reminder text; [mode] "speak" = show + read aloud, "ring" = loud alarm sound + show. */
    data class Alarm(val id: String, val time: String, val label: String, val daily: Boolean, val mode: String = "speak", val lang: String? = null)

    private fun prefs(ctx: Context) = ctx.getSharedPreferences("vhmon-alarms", Context.MODE_PRIVATE)

    fun list(ctx: Context): List<Alarm> = runCatching {
        val a = JSONArray(prefs(ctx).getString("alarms", "[]"))
        (0 until a.length()).map { i -> a.getJSONObject(i).let { Alarm(it.getString("id"), it.getString("time"), it.optString("label"), it.optBoolean("daily"), it.optString("mode", "speak"), it.optString("lang").ifEmpty { null }) } }
    }.getOrDefault(emptyList())

    private fun save(ctx: Context, list: List<Alarm>) = prefs(ctx).edit().putString("alarms",
        JSONArray(list.map { JSONObject().put("id", it.id).put("time", it.time).put("label", it.label).put("daily", it.daily).put("mode", it.mode).put("lang", it.lang ?: "") }).toString()).apply()

    fun add(ctx: Context, time: String, label: String, daily: Boolean, mode: String, lang: String?): Alarm? {
        if (!Regex("([01]\\d|2[0-3]):[0-5]\\d").matches(time)) return null
        val list = list(ctx)
        if (list.size >= 30) return null
        val a = Alarm(UUID.randomUUID().toString().take(8), time, label.trim().take(200), daily, if (mode == "ring") "ring" else "speak",
            lang?.takeIf { Regex("[a-z]{2,3}(-[A-Z]{2})?").matches(it) })
        save(ctx, list + a)
        schedule(ctx, a)
        return a
    }

    fun remove(ctx: Context, id: String) {
        list(ctx).firstOrNull { it.id == id }?.let { cancel(ctx, it) }
        save(ctx, list(ctx).filterNot { it.id == id })
    }

    /** After it rang: a one-off alarm is removed, a daily one is set for tomorrow. Returns the alarm. */
    fun fired(ctx: Context, id: String): Alarm? {
        val a = list(ctx).firstOrNull { it.id == id } ?: return null
        if (a.daily) schedule(ctx, a) else save(ctx, list(ctx).filterNot { it.id == id })
        return a
    }

    fun rescheduleAll(ctx: Context) = list(ctx).forEach { schedule(ctx, it) }

    fun canExact(ctx: Context) = Build.VERSION.SDK_INT < 31 || (ctx.getSystemService(AlarmManager::class.java)).canScheduleExactAlarms()

    /** Next time this alarm rings, in epoch ms (phone's local time zone). */
    fun next(a: Alarm): Long {
        val (h, m) = a.time.split(":").map { it.toInt() }
        val c = Calendar.getInstance().apply { set(Calendar.HOUR_OF_DAY, h); set(Calendar.MINUTE, m); set(Calendar.SECOND, 0); set(Calendar.MILLISECOND, 0) }
        if (c.timeInMillis <= System.currentTimeMillis() + 1000) c.add(Calendar.DAY_OF_YEAR, 1)
        return c.timeInMillis
    }

    fun toJson(ctx: Context) = JSONArray(list(ctx).map {
        JSONObject().put("id", it.id).put("time", it.time).put("label", it.label).put("daily", it.daily).put("mode", it.mode).put("lang", it.lang ?: JSONObject.NULL).put("next", next(it))
    })

    private fun pending(ctx: Context, a: Alarm) = PendingIntent.getBroadcast(ctx, a.id.hashCode(),
        Intent(ctx, AlarmReceiver::class.java).putExtra("id", a.id), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)

    private fun schedule(ctx: Context, a: Alarm) {
        val am = ctx.getSystemService(AlarmManager::class.java)
        val at = next(a)
        try {
            if (canExact(ctx)) {
                val show = PendingIntent.getActivity(ctx, 0, Intent(ctx, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
                am.setAlarmClock(AlarmManager.AlarmClockInfo(at, show), pending(ctx, a))
            } else {
                am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pending(ctx, a)) // may be a few minutes late
            }
            Log.i("vhmon", "alarm ${a.id} at ${a.time}${if (a.daily) " daily" else ""} (exact=${canExact(ctx)})")
        } catch (e: SecurityException) {
            Log.w("vhmon", "alarm not scheduled: ${e.message}")
        }
    }

    private fun cancel(ctx: Context, a: Alarm) = ctx.getSystemService(AlarmManager::class.java).cancel(pending(ctx, a))
}

/** An alarm went off: hand it to the running service (which rings and tells the web). */
class AlarmReceiver : BroadcastReceiver() {
    override fun onReceive(ctx: Context, intent: Intent) {
        val id = intent.getStringExtra("id") ?: return
        Log.i("vhmon", "alarm $id fired")
        val s = Vhmon.streamer
        if (s != null) s.alarmFired(id)
        else runCatching { VhmonService.start(ctx, VhmonService.ACTION_ALARM, id) } // alarm-clock alarms may start a service
            .onFailure { Log.w("vhmon", "could not start service for alarm: ${it.message}") }
    }
}
