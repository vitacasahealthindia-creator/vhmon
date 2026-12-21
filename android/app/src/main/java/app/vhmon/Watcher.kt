package app.vhmon

import android.annotation.SuppressLint
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.SystemClock
import android.util.Log
import org.json.JSONObject
import org.webrtc.VideoFrame
import org.webrtc.VideoSink
import java.util.Calendar
import kotlin.math.abs
import kotlin.math.log10
import kotlin.math.sqrt

/**
 * On-device watching (BRIEF: all analysis on the phone). Follows the camera's watch policy from the web:
 * loud noise, movement, no movement for a while. Raises alerts through [raise]; nothing else leaves the phone.
 *
 * Audio: its own AudioRecord while nobody is watching live; while WebRTC owns the mic (a viewer is
 * connected), [onWebRtcSamples] is fed from the audio module instead, since Android lets only one app
 * part record at a time.
 */
class Watcher(private val raise: (kind: String, message: String) -> Unit) : VideoSink {
    private companion object { const val TAG = "vhmon-watch" }

    @Volatile var policy: JSONObject = JSONObject(); private set
    private val det get() = policy.optJSONObject("detectors") ?: JSONObject()
    private fun on(name: String) = det.optJSONObject(name)?.optBoolean("on") == true

    fun setPolicy(p: JSONObject) { policy = p; Log.i(TAG, "policy: mode=${p.optString("mode")} ${det}") }

    /** "watch" mode and inside the schedule (phone's local time). */
    fun shouldWatch(): Boolean {
        if (policy.optString("mode") != "watch") return false
        val s = policy.optJSONObject("schedule") ?: return true
        if (s.optBoolean("always", true)) return true
        val now = Calendar.getInstance().let { it.get(Calendar.HOUR_OF_DAY) * 60 + it.get(Calendar.MINUTE) }
        fun mins(t: String) = t.split(":").let { it[0].toInt() * 60 + it[1].toInt() }
        val from = runCatching { mins(s.getString("from")) }.getOrDefault(21 * 60)
        val to = runCatching { mins(s.getString("to")) }.getOrDefault(7 * 60)
        return if (from <= to) now in from until to else now >= from || now < to // e.g. 21:00–07:00 wraps midnight
    }

    fun helpButtonEnabled() = on("helpButton")

    // ---------------------------------------------------------------- alerts + cooldown

    private val last = HashMap<String, Long>()
    private fun alert(kind: String, message: String, cooldownMs: Long = policy.optInt("cooldownMin", 5) * 60_000L) {
        val now = SystemClock.elapsedRealtime()
        if (now - (last[kind] ?: -cooldownMs) < cooldownMs) return
        last[kind] = now
        Log.i(TAG, "ALERT $kind: $message")
        raise(kind, message)
    }

    fun helpPressed() = alert("help", "Help button pressed on the phone", cooldownMs = 20_000)

    // ---------------------------------------------------------------- sound

    private var recorder: AudioRecord? = null
    private var audioThread: Thread? = null
    @Volatile private var loudSince = 0L
    @Volatile private var quietCount = 0

    /** dBFS level that counts as loud, by sensitivity (quiet room ≈ -60, talking ≈ -30, shouting/crying ≈ -15). */
    private fun noiseThreshold() = when (det.optJSONObject("noise")?.optString("sensitivity")) { "high" -> -35.0; "low" -> -15.0; else -> -25.0 }

    private fun onLevel(db: Double) {
        if (!on("noise")) { loudSince = 0; return }
        val now = SystemClock.elapsedRealtime()
        val need = (det.optJSONObject("noise")?.optInt("seconds", 3) ?: 3) * 1000L
        if (db >= noiseThreshold()) { if (loudSince == 0L) loudSince = now; quietCount = 0 }
        else if (++quietCount > 5) loudSince = 0 // short pauses (< 0.5 s) don't reset a long cry
        if (loudSince != 0L && now - loudSince >= need) {
            alert("noise", "Loud noise for ${need / 1000} s or more")
            loudSince = 0
        }
    }

    /** 16-bit PCM from WebRTC's microphone while a viewer is connected. */
    fun onWebRtcSamples(pcm: ByteArray) {
        if (audioThread != null) return
        var sum = 0.0; var n = 0
        var i = 0
        while (i + 1 < pcm.size) { val v = (pcm[i].toInt() and 0xff) or (pcm[i + 1].toInt() shl 8); sum += v.toDouble() * v; n++; i += 2 }
        if (n > 0) onLevel(20 * log10(sqrt(sum / n) / 32768.0 + 1e-9))
    }

    @SuppressLint("MissingPermission") // granted in setup before anything can start watching
    fun startOwnMic() {
        if (audioThread != null || !on("noise")) return
        val rate = 16000
        val size = maxOf(AudioRecord.getMinBufferSize(rate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT), rate / 5)
        val rec = runCatching { AudioRecord(MediaRecorder.AudioSource.MIC, rate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, size * 2) }.getOrNull()
        if (rec == null || rec.state != AudioRecord.STATE_INITIALIZED) { rec?.release(); Log.w(TAG, "mic not available"); return }
        recorder = rec
        rec.startRecording()
        audioThread = Thread({
            val buf = ShortArray(rate / 10) // 100 ms
            while (audioThread === Thread.currentThread()) {
                val n = rec.read(buf, 0, buf.size)
                if (n <= 0) continue
                var sum = 0.0
                for (k in 0 until n) sum += buf[k].toDouble() * buf[k]
                onLevel(20 * log10(sqrt(sum / n) / 32768.0 + 1e-9))
            }
        }, "vhmon-watch-mic").also { it.start() }
        Log.i(TAG, "own mic on")
    }

    fun stopOwnMic() {
        val t = audioThread ?: return
        audioThread = null
        t.join(500)
        recorder?.runCatching { stop(); release() }; recorder = null
        Log.i(TAG, "own mic off")
    }

    // ---------------------------------------------------------------- movement (tiny-frame differencing)

    private var prev: ByteArray? = null
    private var lastFrameAt = 0L
    @Volatile var lastMotionAt = SystemClock.elapsedRealtime(); private set
    private var stillAlerted = false

    /** Frames from the camera (any thread). Looks at a 64×48 grey copy twice a second. */
    override fun onFrame(frame: VideoFrame) {
        if (!on("motion") && !on("inactivity")) return
        val now = SystemClock.elapsedRealtime()
        if (now - lastFrameAt < 500) return
        lastFrameAt = now
        val small = frame.buffer.cropAndScale(0, 0, frame.buffer.width, frame.buffer.height, 64, 48)
        val i420 = small.toI420()
        small.release()
        if (i420 == null) return
        val y = ByteArray(64 * 48)
        val plane = i420.dataY; val stride = i420.strideY
        for (r in 0 until 48) { plane.position(r * stride); plane.get(y, r * 64, 64) }
        i420.release()
        val p = prev; prev = y
        if (p == null) return
        var changed = 0
        for (k in y.indices) if (abs((y[k].toInt() and 0xff) - (p[k].toInt() and 0xff)) > 25) changed++
        val moving = changed > y.size * 0.02 // >2% of the picture changed clearly
        if (moving) {
            lastMotionAt = now
            stillAlerted = false
            if (on("motion")) alert("motion", "Movement in the room")
        }
    }

    /** Called about once a minute while watching. */
    fun tick() {
        if (!on("inactivity")) return
        val mins = det.optJSONObject("inactivity")?.optInt("minutes", 120) ?: 120
        val still = (SystemClock.elapsedRealtime() - lastMotionAt) / 60_000
        if (!stillAlerted && still >= mins) {
            stillAlerted = true
            alert("inactivity", "No movement for $still minutes", cooldownMs = 0)
        }
    }

    /** Watching just started: don't count the time the camera was off as "no movement". */
    fun reset() { prev = null; lastMotionAt = SystemClock.elapsedRealtime(); stillAlerted = false; loudSince = 0 }
}
