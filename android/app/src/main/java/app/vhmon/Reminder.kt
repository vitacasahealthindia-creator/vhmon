package app.vhmon

import android.app.Activity
import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.AudioManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.util.Log
import android.util.TypedValue
import android.view.Gravity
import android.view.WindowManager
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import java.util.Locale

/**
 * Reminders from the web ("Take vitamin D"): shown full screen in big text, even on the lock
 * screen, and read aloud after a chime. Speech uses the alarm stream so it's heard on silent.
 */
class Announcer(private val ctx: Context, private val onVoices: () -> Unit = {}) {
    companion object {
        private const val CHANNEL = "vhmon-reminders"
        private const val NOTIF_ID = 2
        /** Languages the web offers; [voices] says which of them this phone can speak. */
        val LANGS = listOf("en", "hi", "mr", "bn", "gu", "pa", "ta", "te", "kn", "ml", "ur")
    }
    /** Language codes with a usable text-to-speech voice on this phone (filled once TTS is ready). */
    @Volatile var voices: List<String> = emptyList(); private set
    private val main = Handler(Looper.getMainLooper())
    private val audio = ctx.getSystemService(Context.AUDIO_SERVICE) as AudioManager
    private var tts: TextToSpeech? = null
    private var ttsReady = false
    private val queue = mutableListOf<Pair<String, String?>>()
    private val defaultLocale: Locale by lazy { Locale.getDefault() }
    private var savedVolume = -1

    init {
        ctx.getSystemService(NotificationManager::class.java).createNotificationChannel(
            NotificationChannel(CHANNEL, "Reminders", NotificationManager.IMPORTANCE_HIGH).apply {
                description = "Messages and reminders sent from the web"
                setSound(null, null) // we play our own chime + speech
            })
        main.post {
            tts = TextToSpeech(ctx) { status ->
                ttsReady = status == TextToSpeech.SUCCESS
                if (ttsReady) {
                    tts?.setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ALARM)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
                    voices = LANGS.filter { (tts?.isLanguageAvailable(Locale.forLanguageTag(it)) ?: -1) >= TextToSpeech.LANG_AVAILABLE }
                    Log.i("vhmon", "tts voices: $voices")
                    onVoices()
                    tts?.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                        override fun onStart(id: String?) {}
                        override fun onDone(id: String?) { if (id == "last") main.post { restoreVolume() } }
                        @Deprecated("Deprecated in Java") override fun onError(id: String?) { main.post { restoreVolume() } }
                    })
                    queue.toList().also { queue.clear() }.forEach { (t, l) -> speakNow(t, l) }
                } else Log.w("vhmon", "text-to-speech unavailable (status $status)")
            }
        }
    }

    /** Show [text] full screen and, if [speak], read it aloud twice in [lang] (e.g. "hi"; null = phone's language). */
    fun announce(text: String, speak: Boolean, lang: String? = null) = main.post {
        show(text)
        if (speak) { if (ttsReady) speakNow(text, lang) else queue += text to lang }
    }

    private fun speakNow(text: String, lang: String?) {
        val t0 = tts ?: return
        // The chosen voice if this phone has it, else the phone's own language, else English.
        val want = lang?.let { Locale.forLanguageTag(it) }
        t0.language = listOfNotNull(want, defaultLocale, Locale.ENGLISH).first { t0.isLanguageAvailable(it) >= TextToSpeech.LANG_AVAILABLE }
        if (want != null && t0.isLanguageAvailable(want) < TextToSpeech.LANG_AVAILABLE) Log.w("vhmon", "no $lang voice on this phone; using ${t0.voice?.locale}")
        if (savedVolume < 0) savedVolume = audio.getStreamVolume(AudioManager.STREAM_ALARM)
        audio.setStreamVolume(AudioManager.STREAM_ALARM, (audio.getStreamMaxVolume(AudioManager.STREAM_ALARM) * 0.85).toInt(), 0)
        val t = tts ?: return
        t.speak(text, TextToSpeech.QUEUE_ADD, null, "first")
        t.playSilentUtterance(1500, TextToSpeech.QUEUE_ADD, "pause")
        t.speak(text, TextToSpeech.QUEUE_ADD, null, "last")
    }

    private fun restoreVolume() {
        if (savedVolume >= 0) audio.setStreamVolume(AudioManager.STREAM_ALARM, savedVolume, 0)
        savedVolume = -1
    }

    /** A full-screen-intent notification opens the reminder screen even when the phone is locked. */
    private fun show(text: String) {
        // Only turn the screen off afterwards if it was off when the message came (never lock a phone in use).
        val wasOff = !(ctx.getSystemService(android.os.PowerManager::class.java)).isInteractive
        val open = Intent(ctx, ReminderActivity::class.java).putExtra("text", text).putExtra("screenOff", wasOff)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        val pi = PendingIntent.getActivity(ctx, 3, open, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val n = Notification.Builder(ctx, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_vhmon)
            .setContentTitle("Reminder")
            .setContentText(text)
            .setStyle(Notification.BigTextStyle().bigText(text))
            .setCategory(Notification.CATEGORY_REMINDER)
            .setContentIntent(pi)
            .setFullScreenIntent(pi, true)
            .setAutoCancel(true)
            .setTimeoutAfter(ReminderActivity.SHOW_MS) // the pop-up disappears too
            .build()
        ctx.getSystemService(NotificationManager::class.java).notify(NOTIF_ID, n)
        // Screen already on and unlocked? Open it directly too.
        if (!(ctx.getSystemService(KeyguardManager::class.java)).isKeyguardLocked) runCatching { ctx.startActivity(open) }
    }

    fun release() = main.post { tts?.shutdown(); tts = null; restoreVolume() }
}

/**
 * The big-text reminder screen. Shows over the lock screen, turns the screen on, and closes itself
 * after [SHOW_MS] so a locked phone goes dark again (Android turns the lock screen off within seconds).
 */
class ReminderActivity : Activity() {
    companion object { const val SHOW_MS = 30_000L }
    private val close = Runnable { dismiss(auto = true) }
    private var screenOffAfter = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (Build.VERSION.SDK_INT >= 27) { setShowWhenLocked(true); setTurnScreenOn(true) }
        else @Suppress("DEPRECATION") window.addFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        render(intent)
    }

    override fun onNewIntent(intent: Intent) { super.onNewIntent(intent); render(intent) }

    override fun onDestroy() { window.decorView.removeCallbacks(close); super.onDestroy() }

    private fun dismiss(auto: Boolean = false) {
        window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        getSystemService(NotificationManager::class.java).cancel(2)
        finish()
        if (auto && screenOffAfter) ScreenOff.now(this)
    }

    private fun render(i: Intent) {
        // A new message restarts the 30 s.
        screenOffAfter = screenOffAfter || i.getBooleanExtra("screenOff", false)
        window.decorView.removeCallbacks(close)
        window.decorView.postDelayed(close, SHOW_MS)
        val pad = (24 * resources.displayMetrics.density).toInt()
        setContentView(LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL; gravity = Gravity.CENTER; setPadding(pad, pad, pad, pad)
            setBackgroundColor(getColor(R.color.bg))
            addView(TextView(context).apply { text = "⏰ Reminder"; setTextColor(getColor(R.color.muted)); setTextSize(TypedValue.COMPLEX_UNIT_SP, 20f); gravity = Gravity.CENTER })
            addView(TextView(context).apply {
                text = i.getStringExtra("text") ?: ""
                setTextColor(getColor(R.color.fg)); setTextSize(TypedValue.COMPLEX_UNIT_SP, 40f); gravity = Gravity.CENTER
                setPadding(0, pad, 0, pad)
            })
            addView(Button(context).apply {
                text = "OK"; isAllCaps = false; setTextSize(TypedValue.COMPLEX_UNIT_SP, 22f)
                setOnClickListener { dismiss() }
            }, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, (72 * resources.displayMetrics.density).toInt()))
        })
    }
}
