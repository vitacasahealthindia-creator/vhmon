package app.vhmon

import android.Manifest
import android.annotation.SuppressLint
import android.app.ActivityManager
import android.content.pm.PackageManager
import android.location.Location
import android.location.LocationManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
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
 * Location (if allowed during setup) is only sent live to the owner; the server doesn't store it.
 */
class Health(private val ctx: Context) {
    private val startedAt = SystemClock.elapsedRealtime()
    @Volatile var wsDrops = 0
    @Volatile var peerFails = 0
    private var maxTempC = 0f
    private var maxPssMb = 0
    private val csv: File? = ctx.getExternalFilesDir(null)?.let { File(it, "health.csv") }

    fun snapshot(viewers: Int, online: Boolean, streaming: Boolean = false): JSONObject {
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
            .put("viewers", viewers).put("online", online).put("streaming", streaming)
            .put("network", network())
            .also { o -> location()?.let { o.put("location", it) } }
    }

    private fun network(): String {
        val cm = ctx.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        val caps = cm.getNetworkCapabilities(cm.activeNetwork) ?: return "none"
        return when {
            caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "mobile"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
            else -> "other"
        }
    }

    private var lastFixRequest = 0L
    @Volatile private var freshFix: Location? = null

    /**
     * The web asked "where is it?": get one fresh fix now from GPS and network, and call [done] as soon as
     * the first arrives (or after 25 s, with whatever is known). GPS is switched off again right after.
     */
    @SuppressLint("MissingPermission")
    fun locateNow(done: () -> Unit) {
        val fine = ctx.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
        val coarse = ctx.checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED
        if (!fine && !coarse) return done()
        val lm = ctx.getSystemService(Context.LOCATION_SERVICE) as LocationManager
        val providers = lm.getProviders(true).filter { it == LocationManager.GPS_PROVIDER || it == LocationManager.NETWORK_PROVIDER }
        if (providers.isEmpty()) return done()
        val main = android.os.Handler(android.os.Looper.getMainLooper())
        var reported = 0
        val got = { l: Location? ->
            main.post {
                if (l != null && (freshFix == null || l.elapsedRealtimeNanos >= freshFix!!.elapsedRealtimeNanos)) freshFix = l
                reported++
                // Report the first fix right away, then again if the more precise one (GPS) comes in.
                if (l != null || reported >= providers.size) done()
            }
        }
        for (p in providers) runCatching {
            if (Build.VERSION.SDK_INT >= 30) {
                val cancel = android.os.CancellationSignal()
                main.postDelayed({ cancel.cancel() }, 25_000)
                lm.getCurrentLocation(p, cancel, ctx.mainExecutor) { got(it) }
            } else {
                val listener = object : android.location.LocationListener {
                    override fun onLocationChanged(l: Location) { lm.removeUpdates(this); got(l) }
                    @Deprecated("Deprecated in Java") override fun onStatusChanged(p: String?, s: Int, e: android.os.Bundle?) {}
                    override fun onProviderEnabled(p: String) {}
                    override fun onProviderDisabled(p: String) {}
                }
                @Suppress("DEPRECATION") lm.requestSingleUpdate(p, listener, android.os.Looper.getMainLooper())
                main.postDelayed({ lm.removeUpdates(listener) }, 25_000)
            }
        }
        main.postDelayed({ if (reported == 0) done() }, 25_000)
    }

    /** Newest known position; asks for a fresh network fix at most every 10 minutes (cheap, no GPS warm-up). */
    @SuppressLint("MissingPermission")
    private fun location(): JSONObject? {
        val fine = ctx.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
        val coarse = ctx.checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED
        if (!fine && !coarse) return null
        val lm = ctx.getSystemService(Context.LOCATION_SERVICE) as LocationManager
        val providers = lm.getProviders(true)
        if (SystemClock.elapsedRealtime() - lastFixRequest > 10 * 60_000L) {
            lastFixRequest = SystemClock.elapsedRealtime()
            // Ask network (cheap, works indoors) and GPS (works without Google services) for one fresh fix each.
            // Never "passive": it never fetches. On Android 8–10 the request is cancelled after 60 s so an
            // indoor GPS that can't get a fix doesn't stay on.
            for (p in listOf(LocationManager.NETWORK_PROVIDER, LocationManager.GPS_PROVIDER).filter { it in providers }) runCatching {
                if (Build.VERSION.SDK_INT >= 30) lm.getCurrentLocation(p, null, ctx.mainExecutor) { }
                else {
                    val listener = object : android.location.LocationListener {
                        override fun onLocationChanged(l: Location) { lm.removeUpdates(this) }
                        @Deprecated("Deprecated in Java") override fun onStatusChanged(p: String?, s: Int, e: android.os.Bundle?) {}
                        override fun onProviderEnabled(p: String) {}
                        override fun onProviderDisabled(p: String) {}
                    }
                    @Suppress("DEPRECATION") lm.requestSingleUpdate(p, listener, android.os.Looper.getMainLooper())
                    android.os.Handler(android.os.Looper.getMainLooper()).postDelayed({ lm.removeUpdates(listener) }, 60_000)
                }
            }
        }
        val best: Location = (providers.mapNotNull { runCatching { lm.getLastKnownLocation(it) }.getOrNull() } + listOfNotNull(freshFix))
            .maxByOrNull { it.elapsedRealtimeNanos } ?: return null
        val ageMin = (SystemClock.elapsedRealtimeNanos() - best.elapsedRealtimeNanos) / 60_000_000_000L
        return JSONObject().put("lat", "%.5f".format(Locale.US, best.latitude).toDouble())
            .put("lng", "%.5f".format(Locale.US, best.longitude).toDouble())
            .put("accuracyM", best.accuracy.toInt()).put("ageMin", ageMin).put("at", best.time)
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
            val header = "time,tempC,battery,charging,pssMb,availMb,lowMemory,thermal,online,viewers,wsDrops,peerFails,streaming"
            // Start a new file when it gets big or its columns changed (older vhmon versions).
            if (f.exists() && (f.length() > 2_000_000 || f.bufferedReader().use { it.readLine() } != header)) f.renameTo(File(f.parentFile, "health.old.csv"))
            if (!f.exists()) f.writeText(header + "\n")
            val t = SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.US).format(Date())
            f.appendText(listOf(t, s["tempC"], s["battery"], s["charging"], s["pssMb"], s["availMb"], s["lowMemory"],
                s["thermal"], s["online"], s["viewers"], s["wsDrops"], s["peerFails"], s.optBoolean("streaming")).joinToString(",") + "\n")
        }.onFailure { Log.w("vhmon", "health.csv: ${it.message}") }
    }
}
