package app.vhmon

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Matrix
import android.graphics.SurfaceTexture
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraDevice
import android.hardware.camera2.CameraManager
import android.hardware.camera2.CameraMetadata
import android.hardware.camera2.CaptureRequest
import android.hardware.display.DisplayManager
import android.os.Handler
import android.util.Log
import android.util.Range
import android.view.Display
import android.view.Surface
import org.webrtc.CapturerObserver
import org.webrtc.SurfaceTextureHelper
import org.webrtc.TextureBufferImpl
import org.webrtc.VideoCapturer
import org.webrtc.VideoFrame
import kotlin.math.abs

/**
 * Camera2 capturer that, unlike org.webrtc.Camera2Capturer, can turn the flashlight on while
 * streaming (night light), flip cameras and change resolution. Frame rotation follows
 * org.webrtc.Camera2Session so video looks the same as before.
 *
 * All camera work runs on the SurfaceTextureHelper's thread.
 */
class TorchCamera(
    private val ctx: Context, back: Boolean, torch: Boolean,
    private val onError: (String) -> Unit,
    /** What the camera actually did with its flash (from capture results): true = lit. Null = it doesn't say. */
    private val onTorchActual: (Boolean?) -> Unit = {},
) : VideoCapturer {
    private companion object { const val TAG = "vhmon-cam" }

    private val manager = ctx.getSystemService(Context.CAMERA_SERVICE) as CameraManager
    private lateinit var helper: SurfaceTextureHelper
    private lateinit var observer: CapturerObserver
    private lateinit var handler: Handler

    @Volatile var back = back; private set
    @Volatile var torch = torch; private set
    @Volatile var hasTorch = false; private set
    private var width = 640; private var height = 480; private var fps = 15
    private var device: CameraDevice? = null
    private var session: CameraCaptureSession? = null
    private var surface: Surface? = null
    private var cameraId: String? = null
    private var sensorOrientation = 0
    private var running = false
    private var firstFrame = true

    override fun initialize(h: SurfaceTextureHelper, c: Context, o: CapturerObserver) {
        helper = h; observer = o; handler = h.handler
    }
    override fun isScreencast() = false

    override fun startCapture(w: Int, h: Int, f: Int) = post {
        width = w; height = h; fps = f; running = true; firstFrame = true
        open()
    }

    override fun stopCapture() {
        // Blocking like WebRTC's capturers: when this returns the camera is released.
        val done = java.util.concurrent.CountDownLatch(1)
        post { running = false; close(); observer.onCapturerStopped(); done.countDown() }
        done.await(3, java.util.concurrent.TimeUnit.SECONDS)
    }

    override fun changeCaptureFormat(w: Int, h: Int, f: Int) = post {
        width = w; height = h; fps = f
        if (running) { close(); open() }
    }

    override fun dispose() { /* nothing beyond stopCapture */ }

    /** Switch to the other camera; [torchOnNewSide] = whether that camera's LED should be on. */
    fun flip(torchOnNewSide: Boolean) = post { back = !back; torch = torchOnNewSide; if (running) { close(); open() } }

    fun setTorch(on: Boolean) = post { torch = on; if (running) repeat() }

    // ------------------------------------------------------------------------------------------

    private fun post(r: () -> Unit) { handler.post(r) }

    private fun pickCamera(): String? {
        val want = if (back) CameraMetadata.LENS_FACING_BACK else CameraMetadata.LENS_FACING_FRONT
        return manager.cameraIdList.firstOrNull { manager.getCameraCharacteristics(it).get(CameraCharacteristics.LENS_FACING) == want }
            ?: manager.cameraIdList.firstOrNull()
    }

    @SuppressLint("MissingPermission") // checked by the setup screen before the camera can start
    private fun open() {
        val id = pickCamera() ?: return onError("No camera found")
        cameraId = id
        val ch = manager.getCameraCharacteristics(id)
        back = ch.get(CameraCharacteristics.LENS_FACING) != CameraMetadata.LENS_FACING_FRONT
        sensorOrientation = ch.get(CameraCharacteristics.SENSOR_ORIENTATION) ?: 0
        hasTorch = ch.get(CameraCharacteristics.FLASH_INFO_AVAILABLE) == true
        val sizes = ch.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP)?.getOutputSizes(SurfaceTexture::class.java).orEmpty()
        val size = sizes.minByOrNull { abs(it.width - width) + abs(it.height - height) }
        val w = size?.width ?: width; val h = size?.height ?: height
        helper.setTextureSize(w, h)
        val fpsRange = pickFps(ch)
        try {
            manager.openCamera(id, object : CameraDevice.StateCallback() {
                override fun onOpened(d: CameraDevice) {
                    if (!running) { d.close(); return }
                    device = d
                    val s = Surface(helper.surfaceTexture).also { surface = it }
                    @Suppress("DEPRECATION")
                    d.createCaptureSession(listOf(s), object : CameraCaptureSession.StateCallback() {
                        override fun onConfigured(cs: CameraCaptureSession) {
                            if (device !== d) { cs.close(); return }
                            session = cs
                            repeat(fpsRange)
                            helper.startListening(::onFrame)
                            Log.i(TAG, "camera $id ${if (back) "back" else "front"} ${w}x$h @${fpsRange} hasFlash=$hasTorch")
                        }
                        override fun onConfigureFailed(cs: CameraCaptureSession) { fail("Camera session failed") }
                    }, handler)
                }
                override fun onDisconnected(d: CameraDevice) { if (device === d) fail("Camera disconnected (another app took it?)") }
                override fun onError(d: CameraDevice, error: Int) { if (device === d || device == null) fail("Camera error $error") }
            }, handler)
        } catch (e: Exception) {
            fail("Could not open camera: ${e.message}")
        }
    }

    private var currentFps: Range<Int>? = null
    private fun repeat(range: Range<Int>? = currentFps) {
        val d = device ?: return; val cs = session ?: return; val s = surface ?: return
        currentFps = range
        try {
            val req = d.createCaptureRequest(CameraDevice.TEMPLATE_RECORD).apply {
                addTarget(s)
                range?.let { set(CaptureRequest.CONTROL_AE_TARGET_FPS_RANGE, it) }
                set(CaptureRequest.CONTROL_AE_MODE, CaptureRequest.CONTROL_AE_MODE_ON)
                set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_VIDEO)
                set(CaptureRequest.FLASH_MODE, if (torch && hasTorch) CaptureRequest.FLASH_MODE_TORCH else CaptureRequest.FLASH_MODE_OFF)
            }.build()
            Log.i(TAG, "request: camera ${cameraId} ${if (back) "back" else "front"} flash=${if (torch && hasTorch) "TORCH" else "OFF"} (asked=$torch, hasFlash=$hasTorch)")
            cs.setRepeatingRequest(req, results, handler)
        } catch (e: Exception) {
            fail("Camera request failed: ${e.message}")
        }
    }

    // Read the flash state the camera reports, and pass on changes only.
    private var lastActual: Boolean? = null
    private var reported = false
    private val results = object : CameraCaptureSession.CaptureCallback() {
        override fun onCaptureCompleted(s: CameraCaptureSession, r: android.hardware.camera2.CaptureRequest, res: android.hardware.camera2.TotalCaptureResult) {
            val st = res.get(android.hardware.camera2.CaptureResult.FLASH_STATE)
            val mode = res.get(android.hardware.camera2.CaptureResult.FLASH_MODE)
            val lit = if (st == null) null else st == android.hardware.camera2.CameraMetadata.FLASH_STATE_FIRED || st == android.hardware.camera2.CameraMetadata.FLASH_STATE_PARTIAL
            if (!reported || lit != lastActual) {
                reported = true; lastActual = lit
                Log.i(TAG, "result: flashMode=$mode flashState=$st → lit=$lit")
                onTorchActual(lit)
            }
        }
    }

    /** Prefer a range that tops out at our fps (steady, cool); some old phones report fps × 1000. */
    private fun pickFps(ch: CameraCharacteristics): Range<Int>? {
        val ranges = ch.get(CameraCharacteristics.CONTROL_AE_AVAILABLE_TARGET_FPS_RANGES)?.toList().orEmpty()
        if (ranges.isEmpty()) return null
        val k = if (ranges.any { it.upper > 1000 }) 1000 else 1
        return ranges.minByOrNull { r -> abs(r.upper / k - fps) * 10 + abs(r.lower / k - fps) }
    }

    private fun onFrame(frame: VideoFrame) {
        if (!running) return
        if (firstFrame) { firstFrame = false; observer.onCapturerStarted(true) }
        // Undo the mirror/rotation the OS applies to the texture, then tag the frame with the real rotation.
        val buf = frame.buffer as TextureBufferImpl
        val m = Matrix().apply {
            preTranslate(0.5f, 0.5f)
            if (!back) preScale(-1f, 1f)
            preRotate(-sensorOrientation.toFloat())
            preTranslate(-0.5f, -0.5f)
        }
        val out = VideoFrame(buf.applyTransformMatrix(m, buf.width, buf.height), frameRotation(), frame.timestampNs)
        observer.onFrameCaptured(out)
        out.release()
    }

    private fun frameRotation(): Int {
        val display = (ctx.getSystemService(Context.DISPLAY_SERVICE) as DisplayManager).getDisplay(Display.DEFAULT_DISPLAY)
        var r = when (display?.rotation) { Surface.ROTATION_90 -> 90; Surface.ROTATION_180 -> 180; Surface.ROTATION_270 -> 270; else -> 0 }
        if (back) r = 360 - r
        return (sensorOrientation + r) % 360
    }

    private fun close() {
        helper.stopListening()
        runCatching { session?.close() }; session = null
        runCatching { device?.close() }; device = null
        surface?.release(); surface = null
    }

    private fun fail(msg: String) {
        Log.w(TAG, msg)
        close()
        if (running) onError(msg)
    }
}
