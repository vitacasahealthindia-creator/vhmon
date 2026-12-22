package app.vhmon

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.app.NotificationManager
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import org.json.JSONObject
import org.webrtc.RendererCommon
import org.webrtc.SurfaceViewRenderer
import kotlin.concurrent.thread

/**
 * vhmon's only screen, in three steps: set up (all permissions up front) → pair (with the
 * full-control question) → status. Streaming itself runs in [VhmonService], so it keeps going
 * with the screen off or the app closed.
 */
class MainActivity : Activity(), Streamer.Listener {
    private val main = Handler(Looper.getMainLooper())
    private var device: Device? = null
    private var attached: Streamer? = null
    private var visible = false
    private var streaming = false
    private var previewOn = false
    private var flowStep = 0 // "Allow all" walks through the settings screens one by one

    private val preview by lazy { findViewById<SurfaceViewRenderer>(R.id.preview) }
    private fun tv(id: Int) = findViewById<TextView>(id)
    private fun btn(id: Int) = findViewById<Button>(id)

    // ---------------------------------------------------------------- permissions

    private inner class Perm(val title: String, val why: String, val required: Boolean, val granted: () -> Boolean, val ask: () -> Unit)

    private fun has(p: String) = checkSelfPermission(p) == PackageManager.PERMISSION_GRANTED
    private val nm by lazy { getSystemService(NotificationManager::class.java) }
    private val pm by lazy { getSystemService(PowerManager::class.java) }

    private val perms by lazy {
        listOfNotNull(
            Perm("Camera and microphone", "To stream video and sound to your account.", true,
                { has(Manifest.permission.CAMERA) && has(Manifest.permission.RECORD_AUDIO) },
                { requestPermissions(arrayOf(Manifest.permission.CAMERA, Manifest.permission.RECORD_AUDIO), 1) }),
            if (Build.VERSION.SDK_INT >= 33) Perm("Notifications", "Shows when vhmon is ready or streaming, so people nearby know.", true,
                { has(Manifest.permission.POST_NOTIFICATIONS) },
                { requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 2) }) else null,
            Perm("Location", "Lets you see where this phone is from the web. Optional.", false,
                { has(Manifest.permission.ACCESS_COARSE_LOCATION) || has(Manifest.permission.ACCESS_FINE_LOCATION) },
                { requestPermissions(arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION), 3) }),
            Perm("Ring even on silent", "Do Not Disturb access, so “Ring” from the web is heard. Optional.", false,
                { nm.isNotificationPolicyAccessGranted },
                { startActivity(Intent(Settings.ACTION_NOTIFICATION_POLICY_ACCESS_SETTINGS)) }),
            Perm("Keep running in the background", "Stops battery saving from closing vhmon at night. Recommended.", false,
                { pm.isIgnoringBatteryOptimizations(packageName) },
                { askBattery() }),
            if (Build.VERSION.SDK_INT >= 31) Perm("Alarms", "So alarms set from the web ring on time. Recommended.", false,
                { Alarms.canExact(this) },
                { startActivity(Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM, Uri.parse("package:$packageName"))) }) else null,
            Perm("Turn the screen off after messages", "Screen goes dark 30 s after a message or reminder. Optional.", false,
                { ScreenOff.allowed(this) },
                { startActivity(ScreenOff.requestIntent(this)) }),
            Perm("Flashlight and vibration", "No permission needed.", false, { true }, {}),
        )
    }

    @android.annotation.SuppressLint("BatteryLife") // a 24x7 monitor is the case this exemption exists for
    private fun askBattery() {
        runCatching { startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName"))) }
            .onFailure { startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)) }
    }

    private fun requiredGranted() = perms.filter { it.required }.all { it.granted() }

    private fun renderPerms() {
        val list = findViewById<LinearLayout>(R.id.permList)
        list.removeAllViews()
        for (p in perms) {
            val row = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; setPadding(0, 16, 0, 16) }
            val label = TextView(this).apply {
                text = "${p.title}\n${p.why}"
                setTextColor(getColor(R.color.fg)); textSize = 14f
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            }
            val ok = p.granted()
            val b = Button(this).apply {
                text = if (ok) "✓" else "Allow"
                isEnabled = !ok
                isAllCaps = false
                setOnClickListener { p.ask() }
            }
            row.addView(label); row.addView(b)
            list.addView(row)
        }
        btn(R.id.setupDoneBtn).isEnabled = requiredGranted()
        tv(R.id.setupHint).text = if (requiredGranted()) "You can change these later in Android Settings → Apps → vhmon."
            else "${if (Build.VERSION.SDK_INT >= 33) "Camera, microphone and notifications" else "Camera and microphone"} are needed to continue."
    }

    // ---------------------------------------------------------------- lifecycle

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        preview.init(Vhmon.egl.eglBaseContext, null)
        preview.setScalingType(RendererCommon.ScalingType.SCALE_ASPECT_FIT)

        btn(R.id.allowAllBtn).setOnClickListener {
            val runtime = mutableListOf(Manifest.permission.CAMERA, Manifest.permission.RECORD_AUDIO,
                Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION)
            if (Build.VERSION.SDK_INT >= 33) runtime += Manifest.permission.POST_NOTIFICATIONS
            flowStep = 1
            requestPermissions(runtime.filterNot(::has).toTypedArray().ifEmpty { arrayOf(Manifest.permission.CAMERA) }, 10)
        }
        btn(R.id.setupDoneBtn).setOnClickListener { Device.setSetupDone(this); showScreen() }

        findViewById<EditText>(R.id.serverInput).setText(Device.lastServer(this) ?: BuildConfig.DEFAULT_SERVER)
        btn(R.id.pairBtn).setOnClickListener { pairWithCode() }

        btn(R.id.helpBtn).setOnClickListener {
            Vhmon.streamer?.helpPressed()
            android.widget.Toast.makeText(this, "Help requested. Someone has been told.", android.widget.Toast.LENGTH_LONG).show()
        }
        btn(R.id.unpairBtn).setOnClickListener {
            AlertDialog.Builder(this).setTitle("Unpair this phone?")
                .setMessage("It will leave the account. To use it again you need a new code from the web app.")
                .setPositiveButton("Unpair") { _, _ -> detach(); VhmonService.stop(this); Device.clear(this); Device.setSetupDone(this); ScreenOff.release(this); device = null; showScreen() }
                .setNegativeButton("Cancel", null).show()
        }
    }

    override fun onStart() {
        super.onStart()
        visible = true
        showScreen()
    }

    override fun onResume() {
        super.onResume()
        if (!findViewById<View>(R.id.setupView).isShown) return
        renderPerms()
        // "Allow all": after the permission prompts, open Do Not Disturb access, then the battery prompt.
        when (flowStep) {
            2 -> { flowStep = 3; if (!nm.isNotificationPolicyAccessGranted) { startActivity(Intent(Settings.ACTION_NOTIFICATION_POLICY_ACCESS_SETTINGS)); return } }
        }
        if (flowStep == 3) { flowStep = 4; if (!pm.isIgnoringBatteryOptimizations(packageName)) { askBattery(); return } }
        if (flowStep == 4) { flowStep = 0; if (!ScreenOff.allowed(this)) startActivity(ScreenOff.requestIntent(this)) }
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, results: IntArray) {
        if (requestCode == 10 && flowStep == 1) flowStep = 2 // onResume continues the walk-through
        renderPerms()
    }

    override fun onStop() {
        visible = false
        detach()
        super.onStop()
    }

    override fun onDestroy() {
        preview.release()
        super.onDestroy()
    }

    // ---------------------------------------------------------------- screens

    private fun show(id: Int) {
        for (v in listOf(R.id.setupView, R.id.pairView, R.id.camView)) findViewById<View>(v).visibility = if (v == id) View.VISIBLE else View.GONE
    }

    private fun showScreen() {
        device = Device.load(this)
        val d = device
        when {
            !requiredGranted() || !Device.setupDone(this) -> { show(R.id.setupView); renderPerms() }
            d == null -> show(R.id.pairView)
            else -> {
                show(R.id.camView)
                tv(R.id.camName).text = "${d.personaIcon} ${d.name}"
                // The service owns streaming; starting it here (app in front) is what Android 11+ requires.
                if (Vhmon.streamer == null) VhmonService.start(this)
                attachSoon()
            }
        }
    }

    /** The service creates the streamer a moment after it starts. */
    private fun attachSoon(tries: Int = 20) {
        val s = Vhmon.streamer
        if (s != null) return attach(s)
        if (tries > 0 && visible) main.postDelayed({ attachSoon(tries - 1) }, 200)
    }

    private fun attach(s: Streamer) {
        if (attached === s) return
        detach()
        attached = s
        s.addListener(this)
        onState(s.lastStatus.first, s.lastStatus.second)
        onHealth(s.lastHealth)
        onViewers(s.viewerCount)
        s.lastState?.let { onCameraState(it) } ?: render(JSONObject())
    }

    private fun detach() {
        attached?.let { it.removeListener(this); if (previewOn) it.removePreview(preview) }
        previewOn = false
        attached = null
    }

    private fun showOff(text: String) {
        streaming = false
        onState("Off", Streamer.Kind.BAD)
        tv(R.id.coverText).apply { visibility = View.VISIBLE; this.text = text }
        tv(R.id.liveBanner).visibility = View.GONE
        tv(R.id.stats).text = ""
    }

    private fun render(state: JSONObject) {
        streaming = state.optBoolean("streaming")
        state.optString("name").takeIf { it.isNotEmpty() }?.let { tv(R.id.camName).text = "${state.optString("personaIcon", "📷")} $it" }
        tv(R.id.liveBanner).visibility = if (streaming) View.VISIBLE else View.GONE
        btn(R.id.helpBtn).visibility = if (state.optBoolean("helpButton")) View.VISIBLE else View.GONE
        if (state.optBoolean("watching")) tv(R.id.liveBanner).text = "👁 WATCHING · analysed on this phone"
        tv(R.id.coverText).apply {
            visibility = if (streaming) View.GONE else View.VISIBLE
            text = "Standby: camera off.\nYour web account can turn it on. This phone shows a notification while the camera is on (no sound)."
        }
        tv(R.id.footHint).text = "vhmon is always on and keeps running with the screen off. The camera is started and controlled from the web. Keep the phone plugged in."
        val s = attached
        if (s != null && streaming && !previewOn) { s.addPreview(preview); previewOn = true }
        if (s != null && !streaming && previewOn) { s.removePreview(preview); previewOn = false; preview.clearImage() }
    }


    // ---------------------------------------------------------------- pairing


    private fun pairWithCode() { // full control is always on; the pairing screen says so
        val code = findViewById<EditText>(R.id.codeInput).text.toString().trim()
        if (!Regex("\\d{6}").matches(code)) { tv(R.id.pairError).text = "Enter the 6-digit code from the web app."; return }
        pair(code)
    }

    private fun pair(code: String) {
        val server = findViewById<EditText>(R.id.serverInput).text.toString().trim()
        val err = tv(R.id.pairError)
        val b = btn(R.id.pairBtn).apply { isEnabled = false; text = "Pairing…" }
        thread {
            val result = runCatching { Api(server).pair(code) }
            runOnUiThread {
                b.isEnabled = true; b.text = "Pair"
                result.onSuccess { d ->
                    Device.rememberServer(this, server)
                    VhmonService.stop(this) // a previous pairing's service, if any
                    d.save(this); device = d; err.text = ""
                    Device.setAppliedSettings(this, "")
                    main.postDelayed({ showScreen() }, 300)
                }.onFailure { err.text = it.message ?: "Pairing failed" }
            }
        }
    }

    // ---------------------------------------------------------------- Streamer.Listener (any thread)

    override fun onState(text: String, kind: Streamer.Kind) = runOnUiThread {
        tv(R.id.statePill).apply {
            this.text = text
            setTextColor(getColor(when (kind) { Streamer.Kind.OK -> R.color.accent; Streamer.Kind.BAD -> R.color.danger; else -> R.color.fg }))
        }
    }

    override fun onViewers(watching: Int) = runOnUiThread { tv(R.id.liveBanner).text = "● STREAMING · $watching watching" }
    override fun onHealth(line: String) = runOnUiThread { tv(R.id.stats).text = line }
    override fun onCameraState(state: JSONObject) = runOnUiThread { if (attached != null) render(state) }
    override fun onFatal(text: String) = runOnUiThread { detach(); showOff(text) }
}
