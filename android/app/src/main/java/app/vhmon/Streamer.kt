package app.vhmon

import android.content.Context
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraManager
import android.hardware.camera2.CameraMetadata
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import android.util.Log
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import org.webrtc.AudioSource
import org.webrtc.AudioTrack
import org.webrtc.DataChannel
import org.webrtc.DefaultVideoDecoderFactory
import org.webrtc.DefaultVideoEncoderFactory
import org.webrtc.EglBase
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RtpReceiver
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import org.webrtc.SurfaceTextureHelper
import org.webrtc.VideoSink
import org.webrtc.VideoSource
import org.webrtc.VideoTrack
import org.webrtc.audio.JavaAudioDeviceModule
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

/**
 * The camera side of the protocol in README.md. It stays connected to the server all the time
 * (standby, camera off) and turns the camera on when started on the phone or, with full control,
 * from the web. Answers each viewer's offer with video + audio and plays talk-back.
 *
 * All state lives on one thread ([exec]). WebRTC and OkHttp callbacks only post to it,
 * which also avoids libwebrtc's deadlock when a PeerConnection is closed from its own callback.
 */
class Streamer(private val ctx: Context, private var device: Device, private val egl: EglBase) {
    interface Listener {
        fun onState(text: String, kind: Kind) {}
        fun onViewers(watching: Int) {}
        fun onHealth(line: String) {}
        /** Camera on/off, consent, torch… changed. */
        fun onCameraState(state: JSONObject) {}
        /** The server refused us (pairing revoked / camera deleted / opened elsewhere). */
        fun onFatal(text: String) {}
    }
    enum class Kind { NEUTRAL, OK, BAD }

    private companion object {
        const val TAG = "vhmon"
        const val HOT_OFF_C = 45.0 // battery temperature that turns the camera off (see checkHeat)
        const val COOL_C = 40.0
        const val AUTO_OFF_MS = 2 * 60_000L // camera started from the web turns off 2 min after the last viewer leaves
        @Volatile var webrtcReady = false
        fun bitrateFor(q: String) = if (q == "720p") 1_200_000 else 600_000
    }

    private class Peer(val pc: PeerConnection) {
        var remoteSet = false
        var connected = false
        val pending = mutableListOf<IceCandidate>()
    }

    private val exec = Executors.newSingleThreadScheduledExecutor { Thread(it, "vhmon-streamer") }
    private val api = Api(device.server)
    val health = Health(ctx)
    private val listeners = CopyOnWriteArraySet<Listener>()
    private val audio = ctx.getSystemService(Context.AUDIO_SERVICE) as AudioManager
    private val actions = PhoneActions(ctx) { post { sendState() } }
    private val announcer = Announcer(ctx) { post { sendState() } }
    private val watcher = Watcher { kind, msg -> post { sendAlert(kind, msg) } }
    private var watching = false
    private var watchPaused = false // the web stopped the camera while the policy says watch; "camera on" resumes
    // Heat protection: at 45°C the phone turns its camera, mic, lights and watching off by itself (an app can't power
    // the phone off). The web can turn the camera back on; watching resumes by itself once the phone is down to 40°C.
    private var hotStop = false   // camera is off because of heat
    private var hotEpisode = false // already stopped once in this hot spell (don't fight the user if they turn it back on)
    private var hotWasWatching = false
    private val pendingAlerts = mutableListOf<JSONObject>() // raised while offline; sent on reconnect

    private var factory: PeerConnectionFactory? = null
    private var adm: JavaAudioDeviceModule? = null

    // Media: only while the camera is on.
    private var camera: TorchCamera? = null
    private var surfaceHelper: SurfaceTextureHelper? = null
    private var videoSource: VideoSource? = null
    private var audioSource: AudioSource? = null
    private var videoTrack: VideoTrack? = null
    private var audioTrack: AudioTrack? = null
    private val previews = mutableSetOf<VideoSink>()
    private var streaming = false
    private var startedBy: String? = null // "phone" | "remote"
    // What the viewer chose (camera, quality, zoom, lights, on/off) survives app restarts and reboots.
    private val view by lazy { ctx.getSharedPreferences("vhmon-view", Context.MODE_PRIVATE) }
    private var back = true
    // Lights from the web: back LED, and front (front LED if the phone has one, else the screen as a light).
    private var backLight = false
    private var frontLight = false
    private var lightActual: Boolean? = null // what the open camera reports for its own flash
    private var lightError: String? = null
    private var quality = "480p"
    private var autoOff: ScheduledFuture<*>? = null

    private var ws: WebSocket? = null
    private var online = false
    private var wsRetry = 0
    private var stopped = false
    private var statusTask: ScheduledFuture<*>? = null
    private val peers = HashMap<String, Peer>() // viewerId -> peer
    private val viewersWaiting = mutableSetOf<String>() // on the socket, maybe not watching yet

    @Volatile var lastState: JSONObject? = null; private set
    @Volatile var lastHealth: String = ""; private set
    @Volatile var lastStatus: Pair<String, Kind> = "Starting…" to Kind.NEUTRAL; private set
    @Volatile var viewerCount = 0; private set

    fun addListener(l: Listener) { listeners.add(l) }
    fun removeListener(l: Listener) { listeners.remove(l) }
    private fun each(f: (Listener) -> Unit) = listeners.forEach { runCatching { f(it) } }

    /** Run on the streamer thread. Late callbacks after stop() are dropped instead of crashing. */
    private fun post(task: () -> Unit) {
        if (!exec.isShutdown) runCatching { exec.execute(task) }
    }

    // ---------------------------------------------------------------- lifecycle

    /** Connect and wait in standby (camera off). */
    fun start() = post {
        try {
            if (!webrtcReady) {
                PeerConnectionFactory.initialize(PeerConnectionFactory.InitializationOptions.builder(ctx.applicationContext).createInitializationOptions())
                webrtcReady = true
            }
            adm = JavaAudioDeviceModule.builder(ctx)
                .setUseHardwareAcousticEchoCanceler(true)
                .setUseHardwareNoiseSuppressor(false) // keep quiet sounds: breathing, a whimper
                .setSamplesReadyCallback { s -> watcher.onWebRtcSamples(s.data) } // watching while someone views live
                .createAudioDeviceModule()
            factory = PeerConnectionFactory.builder()
                .setAudioDeviceModule(adm)
                .setVideoEncoderFactory(DefaultVideoEncoderFactory(egl.eglBaseContext, true, false))
                .setVideoDecoderFactory(DefaultVideoDecoderFactory(egl.eglBaseContext))
                .createPeerConnectionFactory()
            applySettings(device.settings)
            loadView()
            Alarms.rescheduleAll(ctx)
            runCatching { cm.registerTorchCallback(torchCb, null) }
            ScreenLight.onLit = { lit -> post { if (screenLit != lit) { screenLit = lit; Log.i(TAG, "screen light lit=$lit"); sendState() } } }
            statusTask = exec.scheduleWithFixedDelay({ reportHealth(); applyWatch(); if (watching) watcher.tick() }, 5, 60, TimeUnit.SECONDS)
            if (backLight || frontLight) applyLights()
            // The camera was on when the app last stopped (and not switched off from the web): turn it back on.
            if (view.getBoolean("camOn", false) && !watcher.shouldWatch()) startMedia("remote")
            sendState()
            connectWs()
        } catch (t: Throwable) {
            Log.e(TAG, "start failed", t)
            fatal("Could not start: ${t.message}")
        }
    }

    /** Disconnects and releases everything. Safe to call more than once. */
    fun stop() = post {
        if (stopped) return@post
        stopped = true
        statusTask?.cancel(false)
        runCatching { cm.unregisterTorchCallback(torchCb) }
        ScreenLight.onLit = null
        watcher.stopOwnMic()
        ws?.close(1000, "stopped"); ws = null
        stopMedia()
        actions.release()
        announcer.release()
        backLight = false; frontLight = false; applyLights()
        factory?.dispose(); factory = null
        adm?.release(); adm = null
        exec.shutdown() // delayed tasks still run, see `stopped` checks; new posts are dropped
    }

    /** Only used by the notification's "Camera off" button; the camera is started from the web. */
    fun setCamera(on: Boolean) = post { setCameraRemote(on) }

    /** Camera on/off from the web. In watch mode, off pauses watching until it's turned on again. */
    private fun setCameraRemote(on: Boolean) {
        if (on) {
            hotStop = false
            watchPaused = false
            if (watcher.shouldWatch()) applyWatch() else startMedia("remote")
        } else {
            if (watching || watcher.shouldWatch()) { watchPaused = true; applyWatch() }
            stopMedia()
        }
        saveCamWanted(on && streaming && startedBy != "watch"); saveView()
        sendState()
    }

    /** The patient pressed "I need help" (screen button or notification). */
    fun helpPressed() = post {
        if (!watcher.helpButtonEnabled()) return@post
        watcher.helpPressed()
        actions.vibrate()
        announcer.announce("Help has been requested. Someone has been told.", speak = true)
    }

    // ---------------------------------------------------------------- watching (policy from the web)

    /** Start/stop on-device watching to match the policy and its hours. */
    private fun applyWatch() {
        if (stopped || factory == null) return
        val want = watcher.shouldWatch() && !watchPaused
        if (want && !watching) {
            watching = true
            watcher.reset()
            if (!streaming) startMedia("watch") else { startedBy = "watch"; autoOff?.cancel(false); videoTrack?.addSink(watcher) }
            if (peers.isEmpty()) watcher.startOwnMic()
            Log.i(TAG, "watching on")
        } else if (!want && watching) {
            watching = false
            watcher.stopOwnMic()
            videoTrack?.removeSink(watcher)
            if (startedBy == "watch") stopMedia() // on demand again: camera off until switched on from the web
            Log.i(TAG, "watching off")
        }
        sendState()
    }

    private fun sendAlert(kind: String, message: String) {
        val m = JSONObject().put("type", "alert").put("kind", kind).put("message", message)
        if (online) send(m) else { pendingAlerts += m; while (pendingAlerts.size > 20) pendingAlerts.removeAt(0) }
    }

    fun addPreview(sink: VideoSink) = post { previews.add(sink); videoTrack?.addSink(sink) }
    fun removePreview(sink: VideoSink) = post { previews.remove(sink); videoTrack?.removeSink(sink) }

    // ---------------------------------------------------------------- camera

    private fun startMedia(by: String) {
        val f = factory ?: return
        if (streaming) { if (by == "phone") startedBy = "phone"; autoOff?.cancel(false); sendState(); return }
        try {
            setLed(if (back) ledBack else ledFront, false) // the camera about to open takes over its own flash
            setupAudioRouting()
            val helper = SurfaceTextureHelper.create("vhmon-capture", egl.eglBaseContext).also { surfaceHelper = it }
            val src = f.createVideoSource(false).also { videoSource = it }
            val cam = TorchCamera(ctx, back, lightFor(back),
                onError = { msg -> post { Log.w(TAG, msg); setStatus(msg, Kind.BAD); stopMedia() } },
                onTorchActual = { lit -> post { lightActual = lit; sendState() } },
                onOpened = { post { camera?.let { view.edit().putFloat("maxZoom", it.maxZoom).apply() }; sendState() } },
                zoom = savedZoom(back))
            camera = cam
            cam.initialize(helper, ctx, src.capturerObserver)
            val (w, h) = size(quality)
            cam.startCapture(w, h, 15)
            videoTrack = f.createVideoTrack("video", src).also { t -> previews.forEach { t.addSink(it) }; if (watching) t.addSink(watcher) }
            val ac = MediaConstraints().apply {
                mandatory.add(MediaConstraints.KeyValuePair("googEchoCancellation", "true"))
                mandatory.add(MediaConstraints.KeyValuePair("googNoiseSuppression", "false"))
                mandatory.add(MediaConstraints.KeyValuePair("googAutoGainControl", "true"))
            }
            audioSource = f.createAudioSource(ac)
            audioTrack = f.createAudioTrack("audio", audioSource)
            streaming = true; startedBy = by
            // Silent on purpose: no beep when the camera starts or a viewer joins (it would wake a sleeping baby,
            // patient or pet). The phone's notification shows "● Streaming" while anyone can see.
            Log.i(TAG, "camera on (by $by)")
            if (by == "remote") scheduleAutoOff()
            sendState(); reportHealth()
        } catch (t: Throwable) {
            Log.e(TAG, "camera start failed", t)
            stopMedia()
            setStatus("Camera failed: ${t.message}", Kind.BAD)
        }
    }

    private fun stopMedia() {
        autoOff?.cancel(false); autoOff = null
        peers.keys.toList().forEach { dropPeer(it) }
        videoTrack?.let { t -> previews.forEach { t.removeSink(it) }; t.removeSink(watcher) }
        runCatching { camera?.stopCapture() }
        camera?.dispose(); camera = null
        videoTrack?.dispose(); videoTrack = null
        audioTrack?.dispose(); audioTrack = null
        videoSource?.dispose(); videoSource = null
        audioSource?.dispose(); audioSource = null
        surfaceHelper?.dispose(); surfaceHelper = null
        val was = streaming
        streaming = false; startedBy = null; lightActual = null
        if (was) { resetAudioRouting(); Log.i(TAG, "camera off") }
        if (!stopped) applyLights() // keep the lights on without video
        if (!stopped) { sendState(); updateViewers() }
    }

    private fun flip() {
        back = !back
        camera?.flip(lightFor(back), savedZoom(back))
        saveView()
        sendState()
        // The side that just closed can now use its LED in torch mode again.
        exec.schedule({ if (!stopped) applyLights() }, 1200, TimeUnit.MILLISECONDS)
    }

    private val cm by lazy { ctx.getSystemService(Context.CAMERA_SERVICE) as CameraManager }
    private fun ledFacing(facing: Int) = runCatching {
        cm.cameraIdList.firstOrNull { val c = cm.getCameraCharacteristics(it)
            c.get(CameraCharacteristics.LENS_FACING) == facing && c.get(CameraCharacteristics.FLASH_INFO_AVAILABLE) == true }
    }.getOrNull()
    // What each LED is really doing, as Android reports it (only while its camera isn't open; then the camera's
    // own capture results say, see lightActual). The web shows a light as on only when it really is.
    private val torchOn = mutableMapOf<String, Boolean>()
    private var screenLit = false
    private val torchCb = object : CameraManager.TorchCallback() {
        override fun onTorchModeChanged(id: String, enabled: Boolean) { post { if (torchOn[id] != enabled) { torchOn[id] = enabled; sendState() } } }
        override fun onTorchModeUnavailable(id: String) { post { if (torchOn.remove(id) != null) sendState() } }
    }
    private fun ledLit(id: String?, isBack: Boolean): Boolean = when {
        id == null -> false
        streaming && back == isBack -> lightActual == true
        else -> torchOn[id] == true
    }
    // What this phone allows, learned the first time it tries (and remembered): can an LED light while the camera on
    // the OTHER side streams? Galaxy S9+: no back LED while the front camera is open (MAX_CAMERAS_IN_USE).
    // null = not tried yet. The web uses it to offer "switch to the back camera" instead of a light that won't come on.
    private fun zoomKey(isBack: Boolean) = if (isBack) "zoomBack" else "zoomFront"
    private fun savedZoom(isBack: Boolean) = view.getFloat(zoomKey(isBack), 1f)
    private fun saveView() = view.edit()
        .putBoolean("back", back).putString("quality", quality)
        .putBoolean("backLight", backLight).putBoolean("frontLight", frontLight)
        .putBoolean("watchPaused", watchPaused).apply()
    private fun saveCamWanted(on: Boolean) = view.edit().putBoolean("camOn", on).apply()
    private fun loadView() {
        back = view.getBoolean("back", true)
        quality = view.getString("quality", "480p").takeIf { it == "480p" || it == "720p" } ?: "480p"
        backLight = view.getBoolean("backLight", false)
        frontLight = view.getBoolean("frontLight", false)
        watchPaused = view.getBoolean("watchPaused", false)
    }

    private val caps by lazy { ctx.getSharedPreferences("vhmon-lightcaps", Context.MODE_PRIVATE) }
    private fun capOf(key: String): Boolean? = if (caps.contains(key)) caps.getBoolean(key, true) else null
    private fun learnCap(key: String, ok: Boolean) { if (capOf(key) != ok) { caps.edit().putBoolean(key, ok).apply(); Log.i(TAG, "light capability $key=$ok") } }
    private fun backLit() = ledLit(ledBack, true)
    private fun frontLit() = if (ledFront != null) ledLit(ledFront, false) else screenLit
    private val ledBack by lazy { ledFacing(CameraMetadata.LENS_FACING_BACK) }
    private val ledFront by lazy { ledFacing(CameraMetadata.LENS_FACING_FRONT) }

    /** Should the camera facing [isBack] have its LED on? (Front without an LED uses the screen instead.) */
    private fun lightFor(isBack: Boolean) = if (isBack) backLight else frontLight && ledFront != null

    /** Torch mode for a camera's LED (no open camera needed). False if the phone refused. */
    private fun setLed(id: String?, on: Boolean): Boolean {
        if (id == null) return false
        return runCatching { cm.setTorchMode(id, on) }
            .onSuccess { Log.i(TAG, "torch mode $id → $on") }
            .onFailure { Log.w(TAG, "torch mode $id → $on failed: ${it.message}") } // e.g. busy while another camera streams
            .isSuccess
    }

    /** Put every light in the state the web asked for, whichever camera is streaming. */
    private fun applyLights() {
        val open = if (streaming && camera != null) back else null // which side's camera is open (it controls its own LED)
        Log.i(TAG, "lights: back=$backLight front=$frontLight open=${open?.let { if (it) "back" else "front" } ?: "none"} ledBack=$ledBack ledFront=$ledFront")
        camera?.setTorch(lightFor(back))
        // If the phone refuses a light (e.g. Galaxy S9+: no back LED while the front camera streams), don't pretend
        // it's on: switch the request off and tell the web why.
        if (open != true) {
            val ok = setLed(ledBack, backLight)
            if (backLight && open == false && ledBack != null) learnCap("backWithFrontCam", ok)
            if (!ok && backLight) { backLight = false; lightError = if (open == false) "back-busy" else "back-failed" }
        }
        if (open != false && ledFront != null) {
            val ok = setLed(ledFront, frontLight)
            if (frontLight && open == true) learnCap("frontWithBackCam", ok)
            if (!ok && frontLight) { frontLight = false; lightError = if (open == true) "front-busy" else "front-failed" }
        }
        if (ledFront == null && ScreenLight.on != frontLight) ScreenLight.set(ctx, frontLight)
    }

    private fun setLight(isBack: Boolean, on: Boolean) {
        lightError = null
        if (isBack) backLight = on else frontLight = on
        saveView()
        applyLights()
        sendState()
    }

    private fun setQuality(q: String) {
        quality = q
        saveView()
        val (w, h) = size(q)
        camera?.changeCaptureFormat(w, h, 15)
        peers.values.forEach { capVideoBitrate(it.pc) }
        sendState()
    }

    private fun setZoom(z: Float) {
        val cam = camera
        if (cam == null) { view.edit().putFloat(zoomKey(back), z.coerceIn(1f, view.getFloat("maxZoom", 8f))).apply(); sendState(); return }
        cam.setZoom(z) { post { view.edit().putFloat(zoomKey(cam.back), cam.zoom).apply(); sendState() } }
    }

    private fun size(q: String) = if (q == "720p") 1280 to 720 else 640 to 480

    private fun scheduleAutoOff() {
        autoOff?.cancel(false); autoOff = null
        if (!streaming || startedBy != "remote" || watching || viewersWaiting.isNotEmpty()) return
        autoOff = exec.schedule({
            if (streaming && startedBy == "remote" && !watching && viewersWaiting.isEmpty()) { Log.i(TAG, "auto-off: nobody watching"); saveCamWanted(false); stopMedia() }
        }, AUTO_OFF_MS, TimeUnit.MILLISECONDS)
    }

    /** Talk-back must come out of the loudspeaker, not the earpiece. */
    @Suppress("DEPRECATION")
    private fun setupAudioRouting() {
        audio.mode = AudioManager.MODE_IN_COMMUNICATION
        if (Build.VERSION.SDK_INT >= 31) {
            audio.availableCommunicationDevices.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER }
                ?.let { audio.setCommunicationDevice(it) }
        } else {
            audio.isSpeakerphoneOn = true
        }
    }

    @Suppress("DEPRECATION")
    private fun resetAudioRouting() {
        if (Build.VERSION.SDK_INT >= 31) audio.clearCommunicationDevice() else audio.isSpeakerphoneOn = false
        audio.mode = AudioManager.MODE_NORMAL
    }

    // ---------------------------------------------------------------- settings from the account

    private fun applySettings(json: String) {
        if (json == Device.appliedSettings(ctx)) return // keep a volume the user changed since
        val s = runCatching { JSONObject(json) }.getOrNull() ?: return
        if (s.has("talkVolume")) actions.volume = s.optInt("talkVolume", 80)
        Device.setAppliedSettings(ctx, json)
    }

    // ---------------------------------------------------------------- remote commands

    private fun onCommand(name: String, value: Any?) {
        Log.i(TAG, "command $name=$value")
        when (name) {
            "camera" -> setCameraRemote(value == true)
            "flip" -> flip()
            "torch" -> setLight(isBack = true, on = value == true)
            "frontLight" -> setLight(isBack = false, on = value == true)
            "ring" -> actions.ring(value == true)
            "vibrate" -> actions.vibrate()
            "locate" -> health.locateNow { post { reportHealth() } }
            "volume" -> { (value as? Number)?.let { actions.volume = it.toInt() }; sendState() }
            "quality" -> if (value == "480p" || value == "720p") setQuality(value as String)
            "zoom" -> (value as? Number)?.let { z -> setZoom(z.toFloat()) }
            "alarm-add" -> (value as? JSONObject)?.let { Alarms.add(ctx, it.optString("time"), it.optString("label"), it.optBoolean("daily"), it.optString("mode", "speak"), it.optString("lang").ifEmpty { null }); sendState() }
            "say" -> (value as? JSONObject)?.let { v ->
                v.optString("text").trim().takeIf { it.isNotEmpty() }?.let {
                    actions.chime(soft = false); announcer.announce(it.take(200), speak = true, lang = v.optString("lang").ifEmpty { null })
                }
            }
            "alarm-remove" -> (value as? String)?.let { Alarms.remove(ctx, it); sendState() }
        }
    }

    /** An alarm set from the web went off: ring (up to 60 s, the web can stop it) and update the list. */
    fun alarmFired(id: String) = post {
        val a = Alarms.fired(ctx, id) ?: return@post
        Log.i(TAG, "reminder ${a.mode}: ${a.time} ${a.label}")
        if (a.mode == "ring") actions.ring(true) else actions.chime(soft = false)
        if (a.label.isNotEmpty() || a.mode == "speak") announcer.announce(a.label.ifEmpty { "Reminder" }, speak = a.mode == "speak", lang = a.lang)
        sendState()
    }

    private fun stateJson() = JSONObject()
        .put("streaming", streaming).put("fullControl", device.fullControl)
        .put("torch", backLight).put("hasTorch", ledBack != null).put("frontLight", frontLight).put("frontLed", ledFront != null)
        .put("backLit", backLit()).put("frontLit", frontLit())
        .put("backWithFrontCam", capOf("backWithFrontCam") ?: JSONObject.NULL)
        .put("frontWithBackCam", if (ledFront == null) true else (capOf("frontWithBackCam") ?: JSONObject.NULL)) // the screen light always works
        .put("openSide", if (streaming) (if (back) "back" else "front") else JSONObject.NULL)
        .put("lightActual", lightActual ?: JSONObject.NULL).put("lightError", lightError ?: JSONObject.NULL)
        .put("ringing", actions.ringing)
        .put("facing", if (back) "back" else "front").put("volume", actions.volume)
        .put("quality", quality).put("zoom", (camera?.zoom ?: savedZoom(back)).toDouble()).put("maxZoom", (camera?.maxZoom ?: view.getFloat("maxZoom", 1f)).toDouble()).put("startedBy", startedBy ?: JSONObject.NULL)
        .put("name", device.name).put("personaIcon", device.personaIcon).put("personaName", device.personaName)
        .put("alarms", Alarms.toJson(ctx)).put("canAlarm", true).put("alarmsReady", alarmsReady()).put("tz", java.util.TimeZone.getDefault().id)
        .put("voices", org.json.JSONArray(announcer.voices))
        .put("hotStop", hotStop)
        .put("watching", watching).put("watchPaused", watchPaused && watcher.shouldWatch()).put("helpButton", watcher.helpButtonEnabled())

    private fun sendState() {
        if (stopped) return
        val s = stateJson()
        lastState = s
        each { it.onCameraState(s) }
        send(JSONObject().put("type", "state").put("state", s))
    }

    private fun setStatus(text: String, kind: Kind) { lastStatus = text to kind; each { it.onState(text, kind) } }

    // ---------------------------------------------------------------- signaling

    private fun connectWs() {
        if (stopped) return
        setStatus(if (wsRetry == 0) "Connecting…" else "Reconnecting…", Kind.NEUTRAL)
        val req = okhttp3.Request.Builder().url(api.wsUrl(device)).build()
        ws = Api.http.newWebSocket(req, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) = post {
                if (ws !== webSocket) return@post
                wsRetry = 0; online = true
                setStatus("Online", Kind.OK)
                pendingAlerts.forEach { send(it.put("late", true)) }; pendingAlerts.clear()
                sendState()
                reportHealth()
            }
            override fun onMessage(webSocket: WebSocket, text: String) = post {
                if (ws === webSocket) runCatching { onMessage(JSONObject(text)) }.onFailure { Log.w(TAG, "bad message", it) }
            }
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(1000, null)
                post { onWsClosed(webSocket, code) }
            }
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = post {
                Log.w(TAG, "ws failure: ${t.message}")
                onWsClosed(webSocket, null)
            }
        })
    }

    private fun onWsClosed(socket: WebSocket, code: Int?) {
        if (ws !== socket || stopped) return
        val wasOnline = online
        ws = null; online = false
        viewersWaiting.clear()
        peers.keys.toList().forEach { dropPeer(it) }
        when (code) {
            4401 -> return fatal("Pairing revoked or camera deleted. Pair this phone again.")
            4409 -> return fatal("This camera was opened on another phone.")
        }
        if (wasOnline) health.wsDrops++ // count lost connections, not failed retries
        val delay = minOf(1000L shl minOf(wsRetry++, 4), 15_000L) // 1, 2, 4, 8, 15 s
        setStatus("Reconnecting…", Kind.NEUTRAL)
        exec.schedule({ connectWs() }, delay, TimeUnit.MILLISECONDS)
    }

    private fun send(msg: JSONObject) { ws?.send(msg.toString()) }

    private fun onMessage(msg: JSONObject) {
        when (msg.optString("type")) {
            "config" -> onConfig(msg)
            "viewer-joined" -> { viewersWaiting.add(msg.getString("viewerId")); autoOff?.cancel(false); reportHealth(); sendState() }
            "viewer-left" -> { val id = msg.getString("viewerId"); viewersWaiting.remove(id); dropPeer(id); scheduleAutoOff() }
            "command" -> onCommand(msg.optString("name"), msg.opt("value").takeIf { it != JSONObject.NULL })
            "signal" -> {
                val from = msg.getString("from")
                val d = msg.getJSONObject("data")
                when {
                    d.has("sdp") -> d.getJSONObject("sdp").takeIf { it.optString("type") == "offer" }
                        ?.let { onOffer(from, it.getString("sdp")) }
                    d.has("candidate") -> onRemoteCandidate(from, d.getJSONObject("candidate"))
                }
            }
        }
    }

    /** Name, persona and settings from the account (sent on connect and after edits in the web app). */
    /**
     * After a reinstall (or on a replacement phone) the reminders come back from the account's copy — once per install.
     * Until then the phone reports alarmsReady=false so the server doesn't overwrite its copy with an empty list.
     */
    private fun alarmsReady() = view.getBoolean("alarmsRestoreChecked", false) || Alarms.list(ctx).isNotEmpty()
    private fun restoreAlarms(backup: org.json.JSONArray?) {
        if (view.getBoolean("alarmsRestoreChecked", false)) return
        if (Alarms.list(ctx).isEmpty() && backup != null) {
            for (i in 0 until backup.length()) backup.optJSONObject(i)?.let { a ->
                Alarms.add(ctx, a.optString("time"), a.optString("label"), a.optBoolean("daily"), a.optString("mode", "speak"), a.optString("lang").ifEmpty { null })
            }
            if (backup.length() > 0) Log.i(TAG, "restored ${backup.length()} reminders from the account")
        }
        view.edit().putBoolean("alarmsRestoreChecked", true).apply()
        sendState()
    }

    private fun onConfig(m: JSONObject) {
        val persona = m.optJSONObject("persona") ?: JSONObject()
        val settings = (m.optJSONObject("settings") ?: JSONObject()).toString()
        device = device.copy(name = m.optString("name", device.name), personaIcon = persona.optString("icon", device.personaIcon),
            personaName = persona.optString("name", device.personaName), settings = settings).also { it.save(ctx) }
        applySettings(settings)
        restoreAlarms(m.optJSONObject("settings")?.optJSONArray("alarmsBackup"))
        m.optJSONObject("policy")?.let {
            watcher.setPolicy(it)
            // Saving a changed policy resumes watching; the same policy sent again on reconnect keeps a pause.
            val p = it.toString()
            if (p != view.getString("policy", null)) { view.edit().putString("policy", p).apply(); if (watchPaused) { watchPaused = false; saveView() } }
            applyWatch()
        }
        sendState()
    }

    // ---------------------------------------------------------------- peers

    /** The viewer always offers (video recvonly, audio sendrecv). We answer and attach our tracks. */
    private fun onOffer(viewerId: String, sdp: String) {
        if (!streaming) { Log.i(TAG, "offer while camera is off: ignored"); sendState(); return }
        dropPeer(viewerId) // a new offer means the viewer rebuilt its connection
        val token = Any()
        pendingOffers[viewerId] = token
        api.iceServers(device) { ice -> post { if (pendingOffers[viewerId] === token) createPeer(viewerId, sdp, ice) } }
    }
    // Candidates that arrive while we're still fetching ICE servers for that viewer.
    private val pendingOffers = HashMap<String, Any>()
    private val earlyCandidates = HashMap<String, MutableList<IceCandidate>>()

    private fun createPeer(viewerId: String, offerSdp: String, ice: List<PeerConnection.IceServer>) {
        pendingOffers.remove(viewerId)
        val f = factory ?: return
        if (stopped || !streaming) return
        val cfg = PeerConnection.RTCConfiguration(ice).apply {
            sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
            bundlePolicy = PeerConnection.BundlePolicy.MAXBUNDLE
            rtcpMuxPolicy = PeerConnection.RtcpMuxPolicy.REQUIRE
            continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_CONTINUALLY // survives network changes better
        }
        lateinit var peer: Peer
        val pc = f.createPeerConnection(cfg, object : PeerConnection.Observer {
            override fun onIceCandidate(c: IceCandidate) = post {
                if (peers[viewerId] === peer) send(signal(viewerId, JSONObject().put("candidate",
                    JSONObject().put("candidate", c.sdp).put("sdpMid", c.sdpMid).put("sdpMLineIndex", c.sdpMLineIndex))))
            }
            override fun onConnectionChange(s: PeerConnection.PeerConnectionState) = post {
                if (peers[viewerId] !== peer) return@post
                Log.i(TAG, "viewer ${viewerId.take(8)}: $s")
                when (s) {
                    PeerConnection.PeerConnectionState.CONNECTED -> if (!peer.connected) { peer.connected = true } // silent (see startMedia)
                    PeerConnection.PeerConnectionState.FAILED -> { health.peerFails++; dropPeer(viewerId) }
                    PeerConnection.PeerConnectionState.CLOSED -> dropPeer(viewerId)
                    else -> {}
                }
                updateViewers()
            }
            // Talk-back: libwebrtc plays remote audio tracks through the audio device module automatically.
            override fun onAddTrack(r: RtpReceiver, s: Array<out MediaStream>) {}
            override fun onSignalingChange(s: PeerConnection.SignalingState) {}
            override fun onIceConnectionChange(s: PeerConnection.IceConnectionState) {}
            override fun onIceConnectionReceivingChange(b: Boolean) {}
            override fun onIceGatheringChange(s: PeerConnection.IceGatheringState) {}
            override fun onIceCandidatesRemoved(c: Array<out IceCandidate>) {}
            override fun onAddStream(s: MediaStream) {}
            override fun onRemoveStream(s: MediaStream) {}
            override fun onDataChannel(d: DataChannel) {}
            override fun onRenegotiationNeeded() {}
        }) ?: return
        peer = Peer(pc)
        peers[viewerId] = peer
        watcher.stopOwnMic() // WebRTC takes the microphone; watching continues on its samples
        earlyCandidates.remove(viewerId)?.let { peer.pending.addAll(it) }

        pc.setRemoteDescription(sdpObserver(viewerId, peer, "setRemote") {
            peer.remoteSet = true
            // Reuses the offer's transceivers: video becomes sendonly, audio sendrecv.
            videoTrack?.let { pc.addTrack(it, listOf("vhmon")) }
            audioTrack?.let { pc.addTrack(it, listOf("vhmon")) }
            peer.pending.forEach { pc.addIceCandidate(it) }; peer.pending.clear()
            pc.createAnswer(sdpObserver(viewerId, peer, "createAnswer") { answer ->
                pc.setLocalDescription(sdpObserver(viewerId, peer, "setLocal") {
                    send(signal(viewerId, JSONObject().put("sdp", JSONObject().put("type", "answer").put("sdp", answer!!.description))))
                    capVideoBitrate(pc)
                }, answer)
            }, MediaConstraints())
        }, SessionDescription(SessionDescription.Type.OFFER, offerSdp))
    }

    private fun onRemoteCandidate(viewerId: String, c: JSONObject) {
        val sdp = c.optString("candidate")
        if (sdp.isEmpty()) return // end-of-candidates marker
        val cand = IceCandidate(c.optString("sdpMid", ""), c.optInt("sdpMLineIndex", 0), sdp)
        val peer = peers[viewerId]
        when {
            peer == null -> if (pendingOffers.containsKey(viewerId)) earlyCandidates.getOrPut(viewerId) { mutableListOf() }.add(cand)
            !peer.remoteSet -> peer.pending.add(cand)
            else -> peer.pc.addIceCandidate(cand)
        }
    }

    private fun capVideoBitrate(pc: PeerConnection) {
        val sender = pc.senders.firstOrNull { it.track()?.kind() == "video" } ?: return
        val p = sender.parameters
        p.encodings.forEach { it.maxBitrateBps = bitrateFor(quality) }
        sender.parameters = p
    }

    private fun dropPeer(viewerId: String) {
        pendingOffers.remove(viewerId)
        earlyCandidates.remove(viewerId)
        peers.remove(viewerId)?.pc?.dispose()
        if (peers.isEmpty() && watching) exec.schedule({ if (peers.isEmpty() && watching && !stopped) watcher.startOwnMic() }, 1, TimeUnit.SECONDS)
        updateViewers()
    }

    private fun updateViewers() { viewerCount = peers.values.count { it.connected }; each { it.onViewers(viewerCount) } }

    private fun signal(to: String, data: JSONObject) = JSONObject().put("type", "signal").put("to", to).put("data", data)

    private fun sdpObserver(viewerId: String, peer: Peer, what: String, ok: (SessionDescription?) -> Unit) = object : SdpObserver {
        override fun onCreateSuccess(d: SessionDescription) = post { if (peers[viewerId] === peer) ok(d) }
        override fun onSetSuccess() = post { if (peers[viewerId] === peer) ok(null) }
        override fun onCreateFailure(e: String) = fail(e)
        override fun onSetFailure(e: String) = fail(e)
        private fun fail(e: String) = post {
            Log.w(TAG, "$what failed for ${viewerId.take(8)}: $e")
            if (peers[viewerId] === peer) { health.peerFails++; dropPeer(viewerId) }
        }
    }

    // ---------------------------------------------------------------- health

    private fun reportHealth() {
        if (stopped) return
        val s = health.snapshot(peers.values.count { it.connected }, online, streaming)
        checkHeat(s.getDouble("tempC"), s.getInt("thermal"))
        lastHealth = health.line(s)
        each { it.onHealth(lastHealth) }
        health.appendCsv(s)
        Log.i(TAG, "health $s")
        send(JSONObject().put("type", "status").put("info", s))
    }

    private fun checkHeat(tempC: Double, thermal: Int) {
        val tooHot = tempC >= HOT_OFF_C || thermal >= 4 // 4 = THERMAL_STATUS_CRITICAL
        if (tooHot && !hotEpisode && (streaming || watching)) {
            hotEpisode = true; hotStop = true; hotWasWatching = watching
            Log.w(TAG, "too hot (${tempC}°C, thermal $thermal): camera, mic and lights off")
            backLight = false; frontLight = false; applyLights()
            actions.ring(false)
            setCameraRemote(false) // pauses watching too
            sendAlert("hot", "Phone is ${"%.0f".format(tempC)}°C — camera turned off to cool down")
            sendState()
        } else if (hotEpisode && tempC <= COOL_C && thermal < 3) {
            hotEpisode = false
            if (hotStop) {
                hotStop = false
                Log.i(TAG, "cooled to ${tempC}°C")
                if (hotWasWatching) { watchPaused = false; saveView(); applyWatch() } // keep watching the patient
                sendState()
            }
        }
    }

    private fun fatal(text: String) {
        setStatus(text, Kind.BAD)
        each { it.onFatal(text) }
    }
}
