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
    /** Language codes with a usable text-to-speech voice on this phone, from any installed engine. */
    @Volatile var voices: List<String> = emptyList(); private set
    private val main = Handler(Looper.getMainLooper())
    private val audio = ctx.getSystemService(Context.AUDIO_SERVICE) as AudioManager
    // Every installed speech engine (e.g. Samsung's default has no Hindi, Google's does). Default engine first.
    private val engines = mutableListOf<Pair<String, TextToSpeech>>()
    private var pending = 0
    private val queue = mutableListOf<Pair<String, String?>>()
    private val defaultLocale: Locale by lazy { Locale.getDefault() }
    private var savedVolume = -1
    private val progress = object : UtteranceProgressListener() {
        override fun onStart(id: String?) {}
        override fun onDone(id: String?) { if (id == "last") main.post { restoreVolume() } }
        @Deprecated("Deprecated in Java") override fun onError(id: String?) { main.post { restoreVolume() } }
    }

    init {
        ctx.getSystemService(NotificationManager::class.java).createNotificationChannel(
            NotificationChannel(CHANNEL, "Reminders", NotificationManager.IMPORTANCE_HIGH).apply {
                description = "Messages and reminders sent from the web"
                setSound(null, null) // we play our own chime + speech
            })
        main.post {
            lateinit var first: TextToSpeech
            pending = 1
            first = TextToSpeech(ctx) { status ->
                if (status == TextToSpeech.SUCCESS) {
                    val default = first.defaultEngine ?: "default"
                    ready(default, first)
                    // Open the other engines too, so a language the default lacks can still be spoken.
                    for (e in first.engines.map { it.name }.filter { it != default }) {
                        pending++
                        lateinit var other: TextToSpeech
                        other = TextToSpeech(ctx, { st -> if (st == TextToSpeech.SUCCESS) ready(e, other); done() }, e)
                    }
                } else Log.w("vhmon", "text-to-speech unavailable (status $status)")
                done()
            }
        }
    }

    private fun ready(name: String, t: TextToSpeech) {
        t.setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ALARM)
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
        t.setOnUtteranceProgressListener(progress)
        engines += name to t
        voices = LANGS.filter { l -> engines.any { it.second.isLanguageAvailable(Locale.forLanguageTag(l)) >= TextToSpeech.LANG_AVAILABLE } }
    }

    private fun done() {
        if (--pending > 0) return
        Log.i("vhmon", "tts engines: ${engines.map { it.first }} voices: $voices")
        onVoices()
        queue.toList().also { queue.clear() }.forEach { (t, l) -> speakNow(t, l) }
    }

    /** Show [text] full screen and, if [speak], read it aloud twice in [lang] (e.g. "hi"; null = phone's language). */
    fun announce(text: String, speak: Boolean, lang: String? = null) = main.post {
        show(text)
        if (speak) { if (pending == 0 && engines.isNotEmpty()) speakNow(text, lang) else queue += text to lang }
    }

    private fun speakNow(text: String, lang: String?) {
        if (engines.isEmpty()) return
        // The first engine (default first) that has the chosen language; else the phone's language, else English.
        val wanted = listOfNotNull(lang?.let { Locale.forLanguageTag(it) }, defaultLocale, Locale.ENGLISH)
        val (engine, locale) = wanted.firstNotNullOfOrNull { loc ->
            engines.firstOrNull { it.second.isLanguageAvailable(loc) >= TextToSpeech.LANG_AVAILABLE }?.let { it to loc }
        } ?: (engines.first() to Locale.ENGLISH)
        val t = engine.second
        t.language = locale
        if (lang != null && locale.language != Locale.forLanguageTag(lang).language) Log.w("vhmon", "no $lang voice on this phone; using $locale")
        else Log.i("vhmon", "speaking $locale with ${engine.first}")
        if (savedVolume < 0) savedVolume = audio.getStreamVolume(AudioManager.STREAM_ALARM)
        audio.setStreamVolume(AudioManager.STREAM_ALARM, (audio.getStreamMaxVolume(AudioManager.STREAM_ALARM) * 0.85).toInt(), 0)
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

    fun release() = main.post { engines.forEach { it.second.shutdown() }; engines.clear(); restoreVolume() }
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
