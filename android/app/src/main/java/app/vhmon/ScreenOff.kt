package app.vhmon

import android.app.admin.DeviceAdminReceiver
import android.app.admin.DevicePolicyManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.util.Log

/** Optional "lock the screen" device-admin right, so a phone woken by a message goes dark again after 30 s. */
class AdminReceiver : DeviceAdminReceiver()

object ScreenOff {
    private fun dpm(ctx: Context) = ctx.getSystemService(DevicePolicyManager::class.java)
    fun component(ctx: Context) = ComponentName(ctx, AdminReceiver::class.java)
    fun allowed(ctx: Context) = dpm(ctx).isAdminActive(component(ctx))

    fun requestIntent(ctx: Context): Intent = Intent(DevicePolicyManager.ACTION_ADD_DEVICE_ADMIN)
        .putExtra(DevicePolicyManager.EXTRA_DEVICE_ADMIN, component(ctx))
        .putExtra(DevicePolicyManager.EXTRA_ADD_EXPLANATION,
            "vhmon uses this only to turn the screen off 30 seconds after showing a message or reminder. " +
            "It can't read or change anything else. Unpairing vhmon removes it.")

    /** Turn the screen off now, if allowed. */
    fun now(ctx: Context) {
        if (!allowed(ctx)) return
        runCatching { dpm(ctx).lockNow() }.onFailure { Log.w("vhmon", "lockNow: ${it.message}") }
    }

    /** Give the right back (on unpair) so vhmon can be uninstalled normally. */
    fun release(ctx: Context) { if (allowed(ctx)) runCatching { dpm(ctx).removeActiveAdmin(component(ctx)) } }
}
