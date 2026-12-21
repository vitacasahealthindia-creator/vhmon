package app.vhmon

import android.content.Context
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import org.json.JSONArray
import org.json.JSONObject
import org.webrtc.PeerConnection
import java.io.IOException
import java.util.concurrent.TimeUnit

/**
 * A paired camera: what /api/pair returned, plus which server it belongs to.
 * [fullControl] is the consent given on this phone; the phone is the source of truth for it.
 */
data class Device(
    val server: String, val cameraId: String, val name: String, val deviceToken: String,
    val fullControl: Boolean = true, val personaIcon: String = "📷", val personaName: String = "",
    val settings: String = "{}", // JSON from the account (talkVolume, chime, nightLight)
) {
    fun save(ctx: Context) = prefs(ctx).edit()
        .putString("server", server).putString("cameraId", cameraId)
        .putString("name", name).putString("deviceToken", deviceToken)
        .putBoolean("fullControl", fullControl).putString("personaIcon", personaIcon)
        .putString("personaName", personaName).putString("settings", settings).apply()

    companion object {
        private fun prefs(ctx: Context) = ctx.getSharedPreferences("vhmon", Context.MODE_PRIVATE)
        fun load(ctx: Context): Device? {
            val p = prefs(ctx)
            return Device(
                p.getString("server", null) ?: return null,
                p.getString("cameraId", null) ?: return null,
                p.getString("name", null) ?: "Camera",
                p.getString("deviceToken", null) ?: return null,
                true, // always on; older installs that stored false are upgraded
                p.getString("personaIcon", null) ?: "📷",
                p.getString("personaName", null) ?: "",
                p.getString("settings", null) ?: "{}",
            )
        }
        fun clear(ctx: Context) = prefs(ctx).edit().clear().apply()
        fun lastServer(ctx: Context) = prefs(ctx).getString("lastServer", null)
        /** Settings already applied to the phone (so a reconnect doesn't reset a volume changed remotely). */
        fun appliedSettings(ctx: Context) = prefs(ctx).getString("appliedSettings", null)
        fun setAppliedSettings(ctx: Context, s: String) = prefs(ctx).edit().putString("appliedSettings", s).apply()
        fun setupDone(ctx: Context) = prefs(ctx).getBoolean("setupDone", false)
        fun setSetupDone(ctx: Context) = prefs(ctx).edit().putBoolean("setupDone", true).apply()
        fun rememberServer(ctx: Context, s: String) = prefs(ctx).edit().putString("lastServer", s).apply()
    }
}

/** Talks to the vhmon server: pairing, ICE servers, and the signaling WebSocket URL. */
class Api(server: String) {
    private val base = server.trim().trimEnd('/')

    companion object {
        /** One client for HTTP and the WebSocket. Pings every 20 s so a dead network is noticed fast. */
        val http: OkHttpClient = OkHttpClient.Builder()
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(20, TimeUnit.SECONDS)
            .pingInterval(20, TimeUnit.SECONDS)
            .build()
        private val JSON = "application/json".toMediaType()
        private val FALLBACK_STUN = listOf(PeerConnection.IceServer.builder("stun:stun.l.google.com:19302").createIceServer())
    }

    /** Blocking: call off the main thread. Throws IOException with a message fit for the user. */
    fun pair(code: String): Device {
        // Full control is always on for vhmon cameras (decided 2026-12-21); the phone always shows when it streams.
        val req = Request.Builder().url("$base/api/pair")
            .post(JSONObject().put("code", code).put("fullControl", true).toString().toRequestBody(JSON)).build()
        http.newCall(req).execute().use { r ->
            val body = JSONObject(r.body?.string().orEmpty().ifEmpty { "{}" })
            if (!r.isSuccessful) throw IOException(body.optString("error", "Pairing failed (${r.code})"))
            val persona = body.optJSONObject("persona") ?: JSONObject()
            return Device(
                base, body.getString("cameraId"), body.optString("name", "Camera"), body.getString("deviceToken"),
                true, persona.optString("icon", "📷"), persona.optString("name", ""),
                (body.optJSONObject("settings") ?: JSONObject()).toString(),
            )
        }
    }

    /** Fresh ICE servers (Cloudflare TURN when the server has it). Falls back to STUN on any error. */
    fun iceServers(d: Device, done: (List<PeerConnection.IceServer>) -> Unit) {
        val url = "$base/api/ice".toHttpUrl().newBuilder().addQueryParameter("cameraId", d.cameraId).build()
        val req = Request.Builder().url(url).header("x-token", d.deviceToken).build()
        http.newCall(req).enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) = done(FALLBACK_STUN)
            override fun onResponse(call: Call, response: Response) {
                val list = response.use { r ->
                    if (!r.isSuccessful) null
                    else runCatching { parseIce(JSONObject(r.body!!.string()).getJSONArray("iceServers")) }.getOrNull()
                }
                done(list?.takeIf { it.isNotEmpty() } ?: FALLBACK_STUN)
            }
        })
    }

    /** OkHttp accepts http(s) URLs for WebSockets and upgrades them (https -> wss). */
    fun wsUrl(d: Device): String = "$base/ws".toHttpUrl().newBuilder()
        .addQueryParameter("role", "camera")
        .addQueryParameter("cameraId", d.cameraId)
        .addQueryParameter("token", d.deviceToken)
        .build().toString()

    private fun parseIce(arr: JSONArray): List<PeerConnection.IceServer> = (0 until arr.length()).map { i ->
        val s = arr.getJSONObject(i)
        val urls = when (val u = s.get("urls")) {
            is JSONArray -> (0 until u.length()).map { u.getString(it) }
            else -> listOf(u.toString())
        }
        PeerConnection.IceServer.builder(urls)
            .setUsername(s.optString("username", ""))
            .setPassword(s.optString("credential", ""))
            .createIceServer()
    }
}
