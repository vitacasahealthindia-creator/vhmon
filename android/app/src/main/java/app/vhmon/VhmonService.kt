package app.vhmon

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import org.json.JSONObject
import org.webrtc.EglBase

/** One streamer per process, shared by the service (owner) and the screen (viewer of its state). */
object Vhmon {
    val egl: EglBase by lazy { EglBase.create() }
    @android.annotation.SuppressLint("StaticFieldLeak") // holds only the application context
    @Volatile var streamer: Streamer? = null
}

/**
 * Keeps vhmon connected with the screen off (BRIEF §2): signaling stays open in standby with the
 * camera off, and the camera starts on the phone or from the web. Foreground service of type
 * camera|microphone (+location when allowed), started from the screen while the app is in front,
 * so Android 11+ lets it use the camera later from the background.
 */
class VhmonService : Service(), Streamer.Listener {
    companion object {
        private const val TAG = "vhmon"
        private const val CHANNEL = "vhmon"
        private const val NOTIF_ID = 1
        const val ACTION_CAMERA_OFF = "app.vhmon.CAMERA_OFF"
        const val ACTION_ALARM = "app.vhmon.ALARM"
        const val ACTION_HELP = "app.vhmon.HELP"

        fun start(ctx: Context, action: String? = null, alarmId: String? = null) {
            val i = Intent(ctx, VhmonService::class.java).setAction(action).putExtra("id", alarmId)
            if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(i) else ctx.startService(i)
        }
        fun stop(ctx: Context) { ctx.stopService(Intent(ctx, VhmonService::class.java)) }
    }

    private var wakeLock: PowerManager.WakeLock? = null
    private var streaming = false
    private var watchMode = false
    private var helpButton = false
    private var watching = 0
    private var status = "Connecting…"

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CHANNEL, "vhmon camera", NotificationManager.IMPORTANCE_LOW).apply {
            description = "Shows when vhmon is ready or streaming"
            setShowBadge(false)
        })
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_CAMERA_OFF) { Vhmon.streamer?.setCamera(false); return START_STICKY }
        if (intent?.action == ACTION_HELP) { Vhmon.streamer?.helpPressed(); return START_STICKY }
        val device = Device.load(this) ?: run { stopSelf(); return START_NOT_STICKY }
        if (!goForeground()) { StartReceiver.askToStart(this); stopSelf(); return START_NOT_STICKY }
        StartReceiver.clearAsk(this)
        if (Vhmon.streamer == null) {
            // Phones are plugged in; a partial wake lock keeps the socket alive with the screen off.
            // No timeout on purpose: a plugged-in 24x7 monitor must keep its socket alive; released in onDestroy.
            @android.annotation.SuppressLint("WakelockTimeout")
            wakeLock = (getSystemService(Context.POWER_SERVICE) as PowerManager)
                .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "vhmon:service").apply { setReferenceCounted(false); acquire() }
            Vhmon.streamer = Streamer(applicationContext, device, Vhmon.egl).also { it.addListener(this); it.start() }
            Log.i(TAG, "service started")
        }
        if (intent?.action == ACTION_ALARM) intent.getStringExtra("id")?.let { Vhmon.streamer?.alarmFired(it) }
        return START_STICKY
    }

    override fun onDestroy() {
        Vhmon.streamer?.let { it.removeListener(this); it.stop() }
        Vhmon.streamer = null
        wakeLock?.let { if (it.isHeld) it.release() }
        Log.i(TAG, "service stopped")
        super.onDestroy()
    }

    /** Returns false if Android refuses (e.g. restarted from the background on Android 14 without permissions). */
    private fun goForeground(): Boolean = try {
        val n = notification()
        if (Build.VERSION.SDK_INT >= 30) {
            var types = ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
            if (granted(Manifest.permission.ACCESS_COARSE_LOCATION) || granted(Manifest.permission.ACCESS_FINE_LOCATION)) {
                types = types or ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION
            }
            startForeground(NOTIF_ID, n, types)
        } else {
            startForeground(NOTIF_ID, n)
        }
        true
    } catch (e: Exception) {
        Log.e(TAG, "cannot start foreground service: ${e.message}")
        false
    }

    private fun granted(p: String) = checkSelfPermission(p) == PackageManager.PERMISSION_GRANTED

    private fun notification(): Notification {
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        val b = Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_vhmon)
            .setContentIntent(open)
            .setOngoing(true)
            .setCategory(Notification.CATEGORY_SERVICE)
        if (watchMode) {
            b.setContentTitle(if (watching > 0) "👁 Watching · ● $watching viewing live" else "👁 Watching")
                .setContentText("Camera and microphone are on and analysed on this phone. Nothing is sent unless an alert fires.")
        } else if (streaming) {
            b.setContentTitle("● Streaming · $watching watching")
                .setContentText("The camera and microphone are on.")
                .addAction(Notification.Action.Builder(null, "Camera off",
                    PendingIntent.getService(this, 1, Intent(this, VhmonService::class.java).setAction(ACTION_CAMERA_OFF), PendingIntent.FLAG_IMMUTABLE)).build())
        } else {
            b.setContentTitle("vhmon ready · camera off").setContentText(status)
        }
        if (helpButton) b.addAction(Notification.Action.Builder(null, "🆘 I need help",
            PendingIntent.getService(this, 4, Intent(this, VhmonService::class.java).setAction(ACTION_HELP), PendingIntent.FLAG_IMMUTABLE)).build())
        return b.build()
    }

    private fun refresh() { getSystemService(NotificationManager::class.java).notify(NOTIF_ID, notification()) }

    // Streamer.Listener (streamer thread)
    override fun onCameraState(state: JSONObject) {
        val s = state.optBoolean("streaming"); val w = state.optBoolean("watching"); val h = state.optBoolean("helpButton")
        if (s != streaming || w != watchMode || h != helpButton) { streaming = s; watchMode = w; helpButton = h; refresh() }
    }
    override fun onViewers(watching: Int) { if (watching != this.watching) { this.watching = watching; refresh() } }
    override fun onState(text: String, kind: Streamer.Kind) { if (text != status) { status = text; if (!streaming) refresh() } }
    override fun onFatal(text: String) { status = text; refresh(); stopSelf() }
}
