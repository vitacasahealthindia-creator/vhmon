package app.vhmon

import android.app.NotificationManager
import android.content.Context
import android.media.AudioAttributes
import android.media.AudioManager
import android.media.MediaPlayer
import android.media.RingtoneManager
import android.media.ToneGenerator
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.VibrationAttributes
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.util.Log

/** Remote actions on the phone itself: ring (loud, even on silent), vibrate, talk-back volume, chime. */
class PhoneActions(private val ctx: Context, private val onRingChanged: (Boolean) -> Unit) {
    private val audio = ctx.getSystemService(Context.AUDIO_SERVICE) as AudioManager
    private val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    private val main = Handler(Looper.getMainLooper())
    private var player: MediaPlayer? = null
    private var savedAlarmVolume = -1
    private var savedFilter = -1
    private val autoStop = Runnable { ring(false) }

    val ringing get() = player != null

    /** Loud alarm sound for up to 60 s. With Do Not Disturb access it also rings in "total silence". */
    fun ring(on: Boolean) { main.post { ringNow(on) } }

    private fun ringNow(on: Boolean) {
        if (on == ringing) return
        if (on) {
            try {
                if (nm.isNotificationPolicyAccessGranted && nm.currentInterruptionFilter == NotificationManager.INTERRUPTION_FILTER_NONE) {
                    savedFilter = nm.currentInterruptionFilter
                    nm.setInterruptionFilter(NotificationManager.INTERRUPTION_FILTER_ALARMS)
                }
                savedAlarmVolume = audio.getStreamVolume(AudioManager.STREAM_ALARM)
                audio.setStreamVolume(AudioManager.STREAM_ALARM, audio.getStreamMaxVolume(AudioManager.STREAM_ALARM), 0)
                val uri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM) ?: RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
                player = MediaPlayer().apply {
                    setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ALARM).setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build())
                    setDataSource(ctx, uri)
                    isLooping = true
                    prepare(); start()
                }
                main.postDelayed(autoStop, 60_000)
            } catch (e: Exception) {
                Log.w("vhmon", "ring failed: ${e.message}")
                player?.release(); player = null
                restore()
            }
        } else {
            main.removeCallbacks(autoStop)
            player?.runCatching { stop(); release() }; player = null
            restore()
        }
        onRingChanged(ringing)
    }


    @android.annotation.SuppressLint("WrongConstant") // savedFilter came from currentInterruptionFilter
    private fun restore() {
        if (savedAlarmVolume >= 0) audio.setStreamVolume(AudioManager.STREAM_ALARM, savedAlarmVolume, 0)
        savedAlarmVolume = -1
        if (savedFilter >= 0 && nm.isNotificationPolicyAccessGranted) nm.setInterruptionFilter(savedFilter)
        savedFilter = -1
    }

    fun vibrate() {
        val v: Vibrator = if (Build.VERSION.SDK_INT >= 31) (ctx.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as VibratorManager).defaultVibrator
        else @Suppress("DEPRECATION") (ctx.getSystemService(Context.VIBRATOR_SERVICE) as Vibrator)
        val effect = VibrationEffect.createWaveform(longArrayOf(0, 700, 300, 700, 300, 700), -1)
        // Alarm usage so it vibrates even when the phone is on silent.
        if (Build.VERSION.SDK_INT >= 33) v.vibrate(effect, VibrationAttributes.createForUsage(VibrationAttributes.USAGE_ALARM))
        else @Suppress("DEPRECATION") v.vibrate(effect, AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ALARM).build())
    }

    /** Talk-back loudness (the voice-call stream WebRTC plays on), 0–100 %. */
    var volume: Int
        get() = audio.getStreamVolume(AudioManager.STREAM_VOICE_CALL) * 100 / audio.getStreamMaxVolume(AudioManager.STREAM_VOICE_CALL).coerceAtLeast(1)
        set(pct) {
            val max = audio.getStreamMaxVolume(AudioManager.STREAM_VOICE_CALL)
            audio.setStreamVolume(AudioManager.STREAM_VOICE_CALL, (pct.coerceIn(0, 100) * max + 50) / 100, 0)
        }

    /** Audible cue so people in the room know video started or someone is watching (privacy). */
    fun chime(soft: Boolean) { runCatching {
        val tg = ToneGenerator(AudioManager.STREAM_VOICE_CALL, if (soft) 45 else 80)
        tg.startTone(ToneGenerator.TONE_PROP_BEEP2, 400)
        main.postDelayed({ tg.release() }, 1000)
    } }

    fun release() { ring(false) }
}
