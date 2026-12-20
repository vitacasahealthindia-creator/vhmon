package app.vhmon

import android.content.Context
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.media.ToneGenerator
import android.os.Build
import android.util.Log
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import org.webrtc.AudioSource
import org.webrtc.AudioTrack
import org.webrtc.Camera1Enumerator
import org.webrtc.Camera2Enumerator
import org.webrtc.CameraEnumerator
import org.webrtc.CameraVideoCapturer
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
import org.webrtc.VideoSource
import org.webrtc.VideoTrack
import org.webrtc.audio.JavaAudioDeviceModule
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

/**
 * The camera side of the protocol in README.md, the same as web/camera.js:
 * connect to /ws as `camera`, answer each viewer's offer with our video + audio, and play
 * the viewer's talk-back audio through the speaker.
 *
 * All state lives on one thread ([exec]). WebRTC and OkHttp callbacks only post to it,
 * which also avoids libwebrtc's deadlock when a PeerConnection is closed from its own callback.
 */
class Streamer(
    private val ctx: Context,
    private val device: Device,
    private val egl: EglBase,
    private val ui: Listener,
) {
    interface Listener {
        fun onState(text: String, kind: Kind)
        fun onViewers(watching: Int)
        fun onHealth(line: String)
        /** Called once the camera runs. Remove your sink before calling [stop]. */
        fun onVideoTrack(track: VideoTrack)
        /** The server refused us (pairing revoked / opened elsewhere). Streaming has stopped. */
        fun onFatal(text: String)
    }
    enum class Kind { NEUTRAL, OK, BAD }

    private companion object {
        const val TAG = "vhmon"
        const val MAX_VIDEO_BPS = 600_000 // same cap as web/camera.js: keeps relayed sessions cheap
        const val WIDTH = 640; const val HEIGHT = 480; const val FPS = 15
        @Volatile var webrtcReady = false
    }

    private class Peer(val pc: PeerConnection) {
        var remoteSet = false
        var connected = false
        val pending = mutableListOf<IceCandidate>()
    }

    private val exec = Executors.newSingleThreadScheduledExecutor { Thread(it, "vhmon-streamer") }
    private val api = Api(device.server)
    val health = Health(ctx)
    private val audio = ctx.getSystemService(Context.AUDIO_SERVICE) as AudioManager

    private var factory: PeerConnectionFactory? = null
    private var adm: JavaAudioDeviceModule? = null
    private var capturer: CameraVideoCapturer? = null
    private var surfaceHelper: SurfaceTextureHelper? = null
    private var videoSource: VideoSource? = null
    private var audioSource: AudioSource? = null
    private var videoTrack: VideoTrack? = null
    private var audioTrack: AudioTrack? = null

    private var ws: WebSocket? = null
    private var online = false
    private var wsRetry = 0
    private var stopped = false
    private var statusTask: ScheduledFuture<*>? = null
    private val peers = HashMap<String, Peer>() // viewerId -> peer

    /** Run on the streamer thread. Late callbacks after stop() are dropped instead of crashing. */
    private fun post(task: () -> Unit) {
        if (!exec.isShutdown) runCatching { exec.execute(task) }
    }

    // ---------------------------------------------------------------- lifecycle

    fun start() = post {
        try {
            if (!webrtcReady) {
                PeerConnectionFactory.initialize(PeerConnectionFactory.InitializationOptions.builder(ctx.applicationContext).createInitializationOptions())
                webrtcReady = true
            }
            setupAudioRouting()
            adm = JavaAudioDeviceModule.builder(ctx)
                .setUseHardwareAcousticEchoCanceler(true)
                .setUseHardwareNoiseSuppressor(false) // keep quiet sounds: breathing, a whimper
                .createAudioDeviceModule()
            val f = PeerConnectionFactory.builder()
                .setAudioDeviceModule(adm)
                .setVideoEncoderFactory(DefaultVideoEncoderFactory(egl.eglBaseContext, true, false))
                .setVideoDecoderFactory(DefaultVideoDecoderFactory(egl.eglBaseContext))
                .createPeerConnectionFactory()
            factory = f

            val cap = createCapturer() ?: return@post fatal("No camera found")
            capturer = cap
            surfaceHelper = SurfaceTextureHelper.create("vhmon-capture", egl.eglBaseContext)
            videoSource = f.createVideoSource(false).also { cap.initialize(surfaceHelper, ctx, it.capturerObserver) }
            cap.startCapture(WIDTH, HEIGHT, FPS)
            videoTrack = f.createVideoTrack("video", videoSource).also { ui.onVideoTrack(it) }

            val ac = MediaConstraints().apply {
                mandatory.add(MediaConstraints.KeyValuePair("googEchoCancellation", "true"))
                mandatory.add(MediaConstraints.KeyValuePair("googNoiseSuppression", "false"))
                mandatory.add(MediaConstraints.KeyValuePair("googAutoGainControl", "true"))
            }
            audioSource = f.createAudioSource(ac)
            audioTrack = f.createAudioTrack("audio", audioSource)

            statusTask = exec.scheduleWithFixedDelay({ reportHealth() }, 5, 60, TimeUnit.SECONDS)
            connectWs()
        } catch (t: Throwable) {
            Log.e(TAG, "start failed", t)
            fatal("Could not start: ${t.message}")
        }
    }

    /** Stops everything and releases the camera. Safe to call more than once. */
    fun stop() {
        post {
            if (stopped) return@post
            stopped = true
            statusTask?.cancel(false)
            ws?.close(1000, "stopped"); ws = null
            peers.keys.toList().forEach { dropPeer(it) }
            runCatching { capturer?.stopCapture() }
            capturer?.dispose(); capturer = null
            videoTrack?.dispose(); videoTrack = null
            audioTrack?.dispose(); audioTrack = null
            videoSource?.dispose(); videoSource = null
            audioSource?.dispose(); audioSource = null
            surfaceHelper?.dispose(); surfaceHelper = null
            factory?.dispose(); factory = null
            adm?.release(); adm = null
            resetAudioRouting()
            exec.shutdown() // delayed tasks still run, see `stopped` checks; new posts are dropped
        }
    }

    fun flipCamera() = post { capturer?.switchCamera(null) }

    // ---------------------------------------------------------------- camera + audio

    private fun createCapturer(): CameraVideoCapturer? {
        // Camera2 per the brief; some old phones only have a "legacy" Camera2 that misbehaves, so fall back to Camera1.
        val e: CameraEnumerator = if (Camera2Enumerator.isSupported(ctx)) Camera2Enumerator(ctx) else Camera1Enumerator(true)
        val names = e.deviceNames
        val name = names.firstOrNull { e.isBackFacing(it) } ?: names.firstOrNull() ?: return null
        return e.createCapturer(name, null)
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
        // Loud enough to hear across a room.
        val max = audio.getStreamMaxVolume(AudioManager.STREAM_VOICE_CALL)
        audio.setStreamVolume(AudioManager.STREAM_VOICE_CALL, (max * 0.8).toInt().coerceAtLeast(1), 0)
    }

    @Suppress("DEPRECATION")
    private fun resetAudioRouting() {
        if (Build.VERSION.SDK_INT >= 31) audio.clearCommunicationDevice() else audio.isSpeakerphoneOn = false
        audio.mode = AudioManager.MODE_NORMAL
    }

    /** Audible cue so people in the room know someone started watching (privacy). */
    private fun chime() {
        runCatching {
            val tg = ToneGenerator(AudioManager.STREAM_VOICE_CALL, 70)
            tg.startTone(ToneGenerator.TONE_PROP_BEEP2, 400)
            exec.schedule({ tg.release() }, 1, TimeUnit.SECONDS)
        }
    }

    // ---------------------------------------------------------------- signaling

    private fun connectWs() {
        if (stopped) return
        ui.onState(if (wsRetry == 0) "Connecting…" else "Reconnecting…", Kind.NEUTRAL)
        val req = okhttp3.Request.Builder().url(api.wsUrl(device)).build()
        ws = Api.http.newWebSocket(req, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) = post {
                if (ws !== webSocket) return@post
                wsRetry = 0; online = true
                ui.onState("Online", Kind.OK)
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
        peers.keys.toList().forEach { dropPeer(it) }
        when (code) {
            4401 -> return fatal("Pairing revoked. Pair this phone again.")
            4409 -> return fatal("This camera was opened on another phone.")
        }
        if (wasOnline) health.wsDrops++ // count lost connections, not failed retries
        val delay = minOf(1000L shl minOf(wsRetry++, 4), 15_000L) // 1, 2, 4, 8, 15 s
        ui.onState("Reconnecting…", Kind.NEUTRAL)
        exec.schedule({ connectWs() }, delay, TimeUnit.MILLISECONDS)
    }

    private fun send(msg: JSONObject) { ws?.send(msg.toString()) }

    private fun onMessage(msg: JSONObject) {
        when (msg.optString("type")) {
            "viewer-joined" -> reportHealth() // let the new viewer see phone health right away
            "viewer-left" -> dropPeer(msg.getString("viewerId"))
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

    // ---------------------------------------------------------------- peers

    /** The viewer always offers (video recvonly, audio sendrecv). We answer and attach our tracks. */
    private fun onOffer(viewerId: String, sdp: String) {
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
        if (stopped) return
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
                    PeerConnection.PeerConnectionState.CONNECTED -> if (!peer.connected) { peer.connected = true; chime() }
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
        p.encodings.forEach { it.maxBitrateBps = MAX_VIDEO_BPS }
        sender.parameters = p
    }

    private fun dropPeer(viewerId: String) {
        pendingOffers.remove(viewerId)
        earlyCandidates.remove(viewerId)
        peers.remove(viewerId)?.pc?.dispose()
        updateViewers()
    }

    private fun updateViewers() = ui.onViewers(peers.values.count { it.connected })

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
        val s = health.snapshot(peers.values.count { it.connected }, online)
        ui.onHealth(health.line(s))
        health.appendCsv(s)
        Log.i(TAG, "health $s")
        send(JSONObject().put("type", "status").put("info", s))
    }

    private fun fatal(text: String) {
        ui.onState(text, Kind.BAD)
        ui.onFatal(text)
    }
}
