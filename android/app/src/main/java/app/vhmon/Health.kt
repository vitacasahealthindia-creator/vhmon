package app.vhmon

import android.app.ActivityManager
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.BatteryManager
import android.os.Build
import android.os.Debug
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import org.json.JSONObject
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * Overnight-test numbers (BRIEF risk 1 and 2): heat, memory, battery, and connection drops.
 * Shown on screen, sent to viewers as `status`, and appended once a minute to
 * Android/data/in.vitacasahealth.vhmon/files/health.csv. No video, audio or images are stored.
 */
class Health(private val ctx: Context) {
    private val startedAt = SystemClock.elapsedRealtime()
    @Volatile var wsDrops = 0
    @Volatile var peerFails = 0
    private var maxTempC = 0f
    private var maxPssMb = 0
    private val csv: File? = ctx.getExternalFilesDir(null)?.let { File(it, "health.csv") }

    fun snapshot(viewers: Int, online: Boolean): JSONObject {
        val b = ctx.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        val tempC = (b?.getIntExtra(BatteryManager.EXTRA_TEMPERATURE, 0) ?: 0) / 10f
        val level = b?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
        val scale = b?.getIntExtra(BatteryManager.EXTRA_SCALE, 100) ?: 100
        val charging = (b?.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) ?: 0) != 0
        val pssMb = (Debug.getPss() / 1024).toInt()
        val mi = ActivityManager.MemoryInfo().also { (ctx.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager).getMemoryInfo(it) }
        val thermal = if (Build.VERSION.SDK_INT >= 29) (ctx.getSystemService(Context.POWER_SERVICE) as PowerManager).currentThermalStatus else -1
        maxTempC = maxOf(maxTempC, tempC)
        maxPssMb = maxOf(maxPssMb, pssMb)
        return JSONObject()
            .put("device", "${Build.MANUFACTURER} ${Build.MODEL} · Android ${Build.VERSION.RELEASE}")
            .put("app", BuildConfig.VERSION_NAME)
            .put("tempC", tempC).put("maxTempC", maxTempC)
            .put("battery", if (level >= 0) level * 100 / scale else -1).put("charging", charging)
            .put("pssMb", pssMb).put("maxPssMb", maxPssMb)
            .put("availMb", mi.availMem / 1_048_576).put("lowMemory", mi.lowMemory)
            .put("thermal", thermal) // 0 none … 3 severe … 6 shutdown (Android 10+), -1 unknown
            .put("uptimeMin", (SystemClock.elapsedRealtime() - startedAt) / 60_000)
            .put("wsDrops", wsDrops).put("peerFails", peerFails)
            .put("viewers", viewers).put("online", online)
    }

    fun line(s: JSONObject): String {
        val up = s.getLong("uptimeMin")
        return "%.1f°C (max %.1f) · %d%%%s · %d MB (max %d), free %d MB\nup %dh%02dm · drops %d · fails %d · thermal %d".format(
            s.getDouble("tempC"), s.getDouble("maxTempC"), s.getInt("battery"), if (s.getBoolean("charging")) " ⚡" else "",
            s.getInt("pssMb"), s.getInt("maxPssMb"), s.getLong("availMb"),
            up / 60, up % 60, s.getInt("wsDrops"), s.getInt("peerFails"), s.getInt("thermal"),
        )
    }

    fun appendCsv(s: JSONObject) {
        val f = csv ?: return
        runCatching {
            if (f.length() > 2_000_000) f.renameTo(File(f.parentFile, "health.old.csv"))
            if (!f.exists()) f.writeText("time,tempC,battery,charging,pssMb,availMb,lowMemory,thermal,online,viewers,wsDrops,peerFails\n")
            val t = SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.US).format(Date())
            f.appendText(listOf(t, s["tempC"], s["battery"], s["charging"], s["pssMb"], s["availMb"], s["lowMemory"],
                s["thermal"], s["online"], s["viewers"], s["wsDrops"], s["peerFails"]).joinToString(",") + "\n")
        }.onFailure { Log.w("vhmon", "health.csv: ${it.message}") }
    }
}
