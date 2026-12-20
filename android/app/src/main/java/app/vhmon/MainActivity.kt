package app.vhmon

import android.Manifest
import android.app.Activity
import android.content.pm.PackageManager
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.widget.Button
import android.widget.EditText
import android.widget.TextView
import android.widget.Toast
import org.webrtc.EglBase
import org.webrtc.RendererCommon
import org.webrtc.SurfaceViewRenderer
import org.webrtc.VideoTrack
import kotlin.concurrent.thread

/**
 * Bare vhmon (BRIEF step 3): pair, stream, play talk-back. No viewing UI beyond a local preview.
 * Streaming lives in this Activity for now, so the app must stay open. The foreground service
 * that survives screen-off and battery savers is step 4.
 */
class MainActivity : Activity(), Streamer.Listener {
    private val main = Handler(Looper.getMainLooper())
    private val egl: EglBase by lazy { EglBase.create() }
    private var device: Device? = null
    private var streamer: Streamer? = null
    private var track: VideoTrack? = null
    private var dimmed = false
    private val dimLater = Runnable { setDimmed(true) }

    private val preview by lazy { findViewById<SurfaceViewRenderer>(R.id.preview) }
    private fun tv(id: Int) = findViewById<TextView>(id)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        preview.init(egl.eglBaseContext, null)
        preview.setScalingType(RendererCommon.ScalingType.SCALE_ASPECT_FIT)

        findViewById<EditText>(R.id.serverInput).setText(Device.lastServer(this) ?: BuildConfig.DEFAULT_SERVER)
        findViewById<Button>(R.id.pairBtn).setOnClickListener { pair() }
        findViewById<Button>(R.id.startBtn).setOnClickListener { if (streamer == null) startStreaming() else stopStreaming() }
        findViewById<Button>(R.id.flipBtn).setOnClickListener { streamer?.flipCamera() }
        findViewById<Button>(R.id.unpairBtn).setOnClickListener {
            stopStreaming()
            Device.clear(this); device = null
            showScreen()
        }
        device = Device.load(this)
        showScreen()
    }

    override fun onDestroy() {
        stopStreaming()
        preview.release()
        egl.release()
        super.onDestroy()
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        // Leaving the app would cut the camera (Android blocks background camera use until step 4's service).
        if (streamer != null) Toast.makeText(this, "Tap Stop first. The camera only works while this app is open.", Toast.LENGTH_LONG).show()
        else @Suppress("DEPRECATION") super.onBackPressed()
    }

    // ---------------------------------------------------------------- pairing

    private fun showScreen() {
        val d = device
        findViewById<View>(R.id.pairView).visibility = if (d == null) View.VISIBLE else View.GONE
        findViewById<View>(R.id.camView).visibility = if (d == null) View.GONE else View.VISIBLE
        if (d != null) { tv(R.id.camName).text = d.name; onState("Paired", Streamer.Kind.NEUTRAL) }
    }

    private fun pair() {
        val code = findViewById<EditText>(R.id.codeInput).text.toString().trim()
        val server = findViewById<EditText>(R.id.serverInput).text.toString().trim()
        val err = tv(R.id.pairError)
        if (!Regex("\\d{6}").matches(code)) { err.text = "Enter the 6-digit code from the viewer."; return }
        val btn = findViewById<Button>(R.id.pairBtn).apply { isEnabled = false; text = "Pairing…" }
        thread {
            val result = runCatching { Api(server).pair(code) }
            runOnUiThread {
                btn.isEnabled = true; btn.text = "Pair"
                result.onSuccess { d ->
                    Device.rememberServer(this, server)
                    d.save(this); device = d; err.text = ""
                    showScreen()
                }.onFailure { err.text = it.message ?: "Pairing failed" }
            }
        }
    }

    // ---------------------------------------------------------------- streaming

    private fun startStreaming() {
        val need = arrayOf(Manifest.permission.CAMERA, Manifest.permission.RECORD_AUDIO)
            .filter { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }
        if (need.isNotEmpty()) return requestPermissions(need.toTypedArray(), 1)
        val d = device ?: return
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        streamer = Streamer(applicationContext, d, egl, this).also { it.start() }
        findViewById<Button>(R.id.startBtn).text = "Stop"
        tv(R.id.liveBanner).visibility = View.VISIBLE
        scheduleDim()
    }

    private fun stopStreaming() {
        val s = streamer ?: return
        track?.removeSink(preview); track = null // before the streamer disposes the track
        streamer = null
        s.stop()
        preview.clearImage()
        main.removeCallbacks(dimLater); setDimmed(false)
        window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        findViewById<Button>(R.id.startBtn).text = "Start camera"
        tv(R.id.liveBanner).visibility = View.GONE
        tv(R.id.stats).text = ""
        onState("Paired", Streamer.Kind.NEUTRAL)
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, results: IntArray) {
        if (results.isNotEmpty() && results.all { it == PackageManager.PERMISSION_GRANTED }) startStreaming()
        else Toast.makeText(this, "vhmon needs the camera and microphone to stream.", Toast.LENGTH_LONG).show()
    }

    // ---------------------------------------------------------------- dimming
    // A bright screen all night heats the phone and skews the overnight test. Dim after 30 s; tap to wake.

    private fun scheduleDim() { main.removeCallbacks(dimLater); if (streamer != null) main.postDelayed(dimLater, 30_000) }

    private fun setDimmed(on: Boolean) {
        if (dimmed == on) return
        dimmed = on
        window.attributes = window.attributes.apply {
            screenBrightness = if (on) 0.01f else WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE
        }
        findViewById<View>(R.id.dimHint).visibility = if (on) View.VISIBLE else View.GONE
        // Stop drawing the preview while dimmed: saves GPU work and heat.
        track?.let { if (on) it.removeSink(preview) else it.addSink(preview) }
    }

    override fun dispatchTouchEvent(ev: MotionEvent): Boolean {
        if (streamer != null && ev.action == MotionEvent.ACTION_DOWN) {
            val wasDimmed = dimmed
            setDimmed(false); scheduleDim()
            if (wasDimmed) return true // first tap only wakes the screen
        }
        return super.dispatchTouchEvent(ev)
    }

    // ---------------------------------------------------------------- Streamer.Listener (any thread)

    override fun onState(text: String, kind: Streamer.Kind) = runOnUiThread {
        tv(R.id.statePill).apply {
            this.text = text
            setTextColor(getColor(when (kind) { Streamer.Kind.OK -> R.color.accent; Streamer.Kind.BAD -> R.color.danger; else -> R.color.fg }))
        }
    }

    override fun onViewers(watching: Int) = runOnUiThread {
        tv(R.id.liveBanner).text = "● STREAMING · $watching watching"
    }

    override fun onHealth(line: String) = runOnUiThread { tv(R.id.stats).text = line }

    override fun onVideoTrack(track: VideoTrack) = runOnUiThread {
        if (streamer == null) return@runOnUiThread // stopped before the camera came up
        this.track = track
        if (!dimmed) track.addSink(preview)
    }

    override fun onFatal(text: String) = runOnUiThread {
        stopStreaming()
        onState(text, Streamer.Kind.BAD)
    }
}
