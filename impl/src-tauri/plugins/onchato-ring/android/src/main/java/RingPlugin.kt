package com.encedo.onchato.ring

import android.app.Activity
import com.google.android.gms.common.ConnectionResult
import com.google.android.gms.common.GoogleApiAvailability
import com.google.android.gms.tasks.Tasks
import com.google.firebase.installations.FirebaseInstallations
import com.google.firebase.messaging.FirebaseMessaging
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import org.json.JSONObject
import java.util.concurrent.TimeUnit

/*
 * The page's handle on the ring (web/src/ringhost.ts):
 *
 * - status: { available, on, token? } - available = Google Play services are
 *   there (without them FCM cannot deliver); the token only while on.
 * - enable { fcm }: store the client config, start Firebase, fetch the token.
 * - disable: delete the token at Google (every capability sealed for it dies
 *   at once, SPEC 7.6), delete the Firebase installation, wipe the ring keys.
 * - keys { slot, keys }: one profile's ring keys, replacing its slot.
 * - log: what happened to the last pushes (RingCore.diag), drained.
 * - rings: the notes of the rings shown in the last 24 h ({ id, note, at }),
 *   for the page to say who rang; forget { ids }: the ones it recognised.
 *
 * Firebase calls block on a worker thread (Tasks.await), never on the main one.
 * Every rejection is a short code the page reads: unavailable, off, error: ...
 *
 * Code is ASCII (the repo's rule).
 */

@InvokeArg
class FcmConfig {
    lateinit var projectId: String
    lateinit var apiKey: String
    lateinit var senderId: String
    lateinit var androidAppId: String
}

@InvokeArg
class EnableArgs {
    lateinit var fcm: FcmConfig
}

@InvokeArg
class ForgetArgs {
    var ids: Array<String> = arrayOf()
}

@InvokeArg
class KeysArgs {
    lateinit var slot: String
    var keys: Array<String> = arrayOf()
}

@TauriPlugin
class RingPlugin(private val activity: Activity) : Plugin(activity) {
    private val ctx get() = activity.applicationContext

    private fun available(): Boolean =
        GoogleApiAvailability.getInstance().isGooglePlayServicesAvailable(ctx) == ConnectionResult.SUCCESS

    private fun background(invoke: Invoke, work: () -> Unit) {
        Thread {
            try { work() } catch (e: Exception) { invoke.reject("error: " + (e.message ?: e.javaClass.simpleName)) }
        }.start()
    }

    private fun token(): String =
        Tasks.await(FirebaseMessaging.getInstance().token, 30, TimeUnit.SECONDS)

    @Command
    fun status(invoke: Invoke) {
        val out = JSObject()
        out.put("available", try { available() } catch (_: Exception) { false })
        val on = RingCore.isOn(ctx)
        out.put("on", on)
        if (!on) { invoke.resolve(out); return }
        background(invoke) {
            RingCore.start(ctx)
            out.put("token", token())
            invoke.resolve(out)
        }
    }

    @Command
    fun enable(invoke: Invoke) {
        val args = invoke.parseArgs(EnableArgs::class.java)
        if (!available()) return invoke.reject("unavailable")
        val fcm = JSONObject()
            .put("projectId", args.fcm.projectId)
            .put("apiKey", args.fcm.apiKey)
            .put("senderId", args.fcm.senderId)
            .put("androidAppId", args.fcm.androidAppId)
        background(invoke) {
            RingCore.turnOn(ctx, fcm)
            RingCore.start(ctx)
            FirebaseMessaging.getInstance().isAutoInitEnabled = true
            val out = JSObject()
            out.put("token", token())
            invoke.resolve(out)
        }
    }

    @Command
    fun disable(invoke: Invoke) {
        background(invoke) {
            if (RingCore.start(ctx) != null) {
                val m = FirebaseMessaging.getInstance()
                m.isAutoInitEnabled = false
                try { Tasks.await(m.deleteToken(), 30, TimeUnit.SECONDS) } catch (_: Exception) {}
                try { Tasks.await(FirebaseInstallations.getInstance().delete(), 30, TimeUnit.SECONDS) } catch (_: Exception) {}
            }
            RingCore.turnOff(ctx)
            invoke.resolve(JSObject())
        }
    }

    @Command
    fun rings(invoke: Invoke) {
        val out = JSObject()
        out.put("rings", RingCore.recentRings(ctx, System.currentTimeMillis()))
        invoke.resolve(out)
    }

    @Command
    fun forget(invoke: Invoke) {
        val args = invoke.parseArgs(ForgetArgs::class.java)
        RingCore.forgetRings(ctx, args.ids.toList())
        invoke.resolve(JSObject())
    }

    @Command
    fun log(invoke: Invoke) {
        val out = JSObject()
        out.put("lines", org.json.JSONArray(RingCore.drainDiag(ctx)))
        invoke.resolve(out)
    }

    @Command
    fun keys(invoke: Invoke) {
        val args = invoke.parseArgs(KeysArgs::class.java)
        if (!Regex("^[A-Za-z0-9+/=]{8,64}$").matches(args.slot)) return invoke.reject("error: bad slot")
        if (!RingCore.isOn(ctx)) return invoke.reject("off")
        RingCore.setSlot(ctx, args.slot, args.keys.toList())
        invoke.resolve(JSObject())
    }
}
