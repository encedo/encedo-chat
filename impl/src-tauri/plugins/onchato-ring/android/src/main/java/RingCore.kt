package com.encedo.onchato.ring

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.core.app.NotificationCompat
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import org.json.JSONArray
import org.json.JSONObject
import java.nio.ByteBuffer
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/*
 * The phone's half of the ring (SPEC 7.6), shared by the plugin, the start-up
 * provider and the messaging service - three entry points into one process.
 *
 * What lives on the device, in SharedPreferences "onchato-ring":
 * - "on": the device switch. Off by default; while off nothing here touches Firebase.
 * - "fcm": the Firebase client config the page handed over at "enable" (the
 *   network profile's ring.fcm: public values, what google-services.json
 *   would hold). Needed to start Firebase again when a push wakes the process.
 * - "keys": the ring keys of every profile on the phone, by slot, sealed with
 *   an AES key in AndroidKeyStore (no user authentication: a ring arrives with
 *   nobody there to authenticate). Keys only - no name, no profile.
 * - "seen": the nonces of the last notes, so a replay inside the window is dropped.
 * - "recent": the notes of the rings shown in the last 24 h, with the time
 *   each arrived, so the page can say WHO rang once a profile is open (the
 *   note opens only under that contact's ring key, which lives in the sealed
 *   profile, not here). The page forgets the ones it recognised.
 * - "diag": what happened to the last pushes (a UTC time and a state), for the
 *   page's diary; drained by the plugin's "log". Never the token, the note, or
 *   which key opened it.
 *
 * Code is ASCII (the repo's rule).
 */
object RingCore {
    private const val PREFS = "onchato-ring"
    private const val KEY_ALIAS = "onchato-ring-keys"
    private const val NOTE_AAD = "onchato-ring-note-v1"
    private const val NOTE_LEN = 12 + 8 + 16
    private const val MAX_AGE_MS = 120_000L
    private const val SEEN_MAX = 64
    private const val DIAG_MAX = 40
    private const val RECENT_MAX = 16
    private const val RECENT_MS = 24 * 3600_000L
    const val CHANNEL = "onchato-ring"

    private fun prefs(ctx: Context) = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    fun isOn(ctx: Context): Boolean = prefs(ctx).getBoolean("on", false)

    /** Start Firebase with the stored client config, once per process. Null when the ring is off. */
    fun start(ctx: Context): FirebaseApp? {
        if (!isOn(ctx)) return null
        FirebaseApp.getApps(ctx).firstOrNull { it.name == FirebaseApp.DEFAULT_APP_NAME }?.let { return it }
        val raw = prefs(ctx).getString("fcm", null) ?: return null
        val c = JSONObject(raw)
        val opts = FirebaseOptions.Builder()
            .setProjectId(c.getString("projectId"))
            .setApiKey(c.getString("apiKey"))
            .setGcmSenderId(c.getString("senderId"))
            .setApplicationId(c.getString("androidAppId"))
            .build()
        return FirebaseApp.initializeApp(ctx.applicationContext, opts)
    }

    fun turnOn(ctx: Context, fcm: JSONObject) {
        prefs(ctx).edit().putString("fcm", fcm.toString()).putBoolean("on", true).apply()
    }

    /** The switch off: no keys, no seen set, no config. Firebase's own state is the plugin's to delete. */
    fun turnOff(ctx: Context) {
        prefs(ctx).edit().clear().apply()
        try { keyStore().deleteEntry(KEY_ALIAS) } catch (_: Exception) {}
    }

    // ---- ring keys -------------------------------------------------------

    private fun keyStore(): KeyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    private fun sealKey(): SecretKey {
        val ks = keyStore()
        (ks.getKey(KEY_ALIAS, null) as? SecretKey)?.let { return it }
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        gen.init(
            KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build()
        )
        return gen.generateKey()
    }

    private fun readSlots(ctx: Context): JSONObject {
        val raw = prefs(ctx).getString("keys", null) ?: return JSONObject()
        return try {
            val blob = Base64.decode(raw, Base64.NO_WRAP)
            val c = Cipher.getInstance("AES/GCM/NoPadding")
            c.init(Cipher.DECRYPT_MODE, sealKey(), GCMParameterSpec(128, blob, 0, 12))
            JSONObject(String(c.doFinal(blob, 12, blob.size - 12), Charsets.UTF_8))
        } catch (e: Exception) {
            JSONObject() // a key the keystore lost (backup restore, reset): no ring opens until a profile writes again
        }
    }

    /** Replace one profile's ring keys; an empty list removes the slot. */
    fun setSlot(ctx: Context, slot: String, keys: List<String>) {
        val all = readSlots(ctx)
        if (keys.isEmpty()) all.remove(slot) else all.put(slot, JSONArray(keys))
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.ENCRYPT_MODE, sealKey())
        val ct = c.doFinal(all.toString().toByteArray(Charsets.UTF_8))
        val blob = c.iv + ct
        prefs(ctx).edit().putString("keys", Base64.encodeToString(blob, Base64.NO_WRAP)).apply()
    }

    private fun allKeys(ctx: Context): List<ByteArray> {
        val all = readSlots(ctx)
        val out = mutableListOf<ByteArray>()
        for (slot in all.keys()) {
            val arr = all.optJSONArray(slot) ?: continue
            for (i in 0 until arr.length()) {
                try {
                    val k = Base64.decode(arr.getString(i), Base64.NO_WRAP)
                    if (k.size == 32) out.add(k)
                } catch (_: Exception) {}
            }
        }
        return out
    }

    // ---- the note --------------------------------------------------------

    /**
     * Does this note open under a ring key on the phone, inside the window,
     * for the first time? The same construction as impl/lib/ring.ts openNote,
     * pinned by docs/kat/ring.json: nonce(12) | AES-256-GCM(rk, nonce, ts u64be,
     * aad "onchato-ring-note-v1").
     */
    fun noteIsLive(ctx: Context, noteB64: String, nowMs: Long): Boolean = noteVerdict(ctx, noteB64, nowMs) == "ok"

    /** The same check, saying why a note is refused: "ok", "malformed", "stale (N s)", "replay", "no key opened it (N keys)". */
    fun noteVerdict(ctx: Context, noteB64: String, nowMs: Long): String {
        val note = try { Base64.decode(noteB64, Base64.DEFAULT) } catch (e: Exception) { return "malformed" }
        if (note.size != NOTE_LEN) return "malformed"
        val nonceB64 = Base64.encodeToString(note, 0, 12, Base64.NO_WRAP)
        val keys = allKeys(ctx)
        for (rk in keys) {
            val ts = try {
                val c = Cipher.getInstance("AES/GCM/NoPadding")
                c.init(Cipher.DECRYPT_MODE, SecretKeySpec(rk, "AES"), GCMParameterSpec(128, note, 0, 12))
                c.updateAAD(NOTE_AAD.toByteArray(Charsets.US_ASCII))
                ByteBuffer.wrap(c.doFinal(note, 12, note.size - 12)).long
            } catch (e: Exception) { continue }
            val age = nowMs - ts
            if (Math.abs(age) > MAX_AGE_MS) return "stale (" + (age / 1000) + " s)"
            return if (remember(ctx, nonceB64)) "ok" else "replay"
        }
        return "no key opened it (" + keys.size + " keys)"
    }

    // ---- who rang ----------------------------------------------------------

    /** A shown ring's note, kept for the page (see "recent" above). */
    @Synchronized
    fun keepRing(ctx: Context, noteB64: String, atMs: Long) {
        val note = try { Base64.decode(noteB64, Base64.DEFAULT) } catch (e: Exception) { return }
        if (note.size != NOTE_LEN) return
        val all = recentRings(ctx, atMs)
        all.put(JSONObject()
            .put("id", Base64.encodeToString(note, 0, 12, Base64.NO_WRAP))
            .put("note", Base64.encodeToString(note, Base64.NO_WRAP))
            .put("at", atMs))
        val keep = JSONArray()
        for (i in maxOf(0, all.length() - RECENT_MAX) until all.length()) keep.put(all.getJSONObject(i))
        prefs(ctx).edit().putString("recent", keep.toString()).apply()
    }

    /** The kept notes younger than 24 h, oldest first: [{ id, note, at }]. */
    @Synchronized
    fun recentRings(ctx: Context, nowMs: Long): JSONArray {
        val all = try { JSONArray(prefs(ctx).getString("recent", "[]")) } catch (e: Exception) { JSONArray() }
        val out = JSONArray()
        for (i in 0 until all.length()) {
            val r = all.optJSONObject(i) ?: continue
            if (nowMs - r.optLong("at", 0L) in 0..RECENT_MS) out.put(r)
        }
        return out
    }

    /** The page recognised these: drop them. */
    @Synchronized
    fun forgetRings(ctx: Context, ids: List<String>) {
        val all = recentRings(ctx, System.currentTimeMillis())
        val keep = JSONArray()
        for (i in 0 until all.length()) { val r = all.getJSONObject(i); if (r.optString("id") !in ids) keep.put(r) }
        prefs(ctx).edit().putString("recent", keep.toString()).apply()
    }

    // ---- the diary -------------------------------------------------------

    /**
     * One line about a push for the page's diary (web/src/app.ts drains it
     * through the plugin's "log" into lib/diag.ts). Only while the ring is on:
     * the switch off clears it with everything else.
     */
    @Synchronized
    fun diag(ctx: Context, what: String) {
        if (!isOn(ctx)) return
        val p = prefs(ctx)
        val all = try { JSONArray(p.getString("diag", "[]")) } catch (e: Exception) { JSONArray() }
        val fmt = java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", java.util.Locale.US)
        fmt.timeZone = java.util.TimeZone.getTimeZone("UTC")
        all.put(fmt.format(java.util.Date()) + " " + what)
        val keep = JSONArray()
        for (i in maxOf(0, all.length() - DIAG_MAX) until all.length()) keep.put(all.getString(i))
        p.edit().putString("diag", keep.toString()).apply()
    }

    /** The lines so far, oldest first; the record is emptied. */
    @Synchronized
    fun drainDiag(ctx: Context): List<String> {
        val p = prefs(ctx)
        val all = try { JSONArray(p.getString("diag", "[]")) } catch (e: Exception) { JSONArray() }
        p.edit().remove("diag").apply()
        return (0 until all.length()).map { all.getString(it) }
    }

    /** True the first time a nonce is seen. */
    @Synchronized
    private fun remember(ctx: Context, nonce: String): Boolean {
        val p = prefs(ctx)
        val seen = JSONArray(p.getString("seen", "[]"))
        for (i in 0 until seen.length()) if (seen.getString(i) == nonce) return false
        seen.put(nonce)
        val keep = JSONArray()
        val from = maxOf(0, seen.length() - SEEN_MAX)
        for (i in from until seen.length()) keep.put(seen.getString(i))
        p.edit().putString("seen", keep.toString()).apply()
        return true
    }

    // ---- the notification ------------------------------------------------

    /** "Someone is ringing", the same words whoever rang. A tap opens the app. */
    fun showRing(ctx: Context): Boolean {
        val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (nm.getNotificationChannel(CHANNEL) == null) {
            nm.createNotificationChannel(
                NotificationChannel(CHANNEL, ctx.getString(R.string.onchato_ring_channel), NotificationManager.IMPORTANCE_HIGH)
            )
        }
        val launch = ctx.packageManager.getLaunchIntentForPackage(ctx.packageName)
            ?.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        val tap = launch?.let {
            PendingIntent.getActivity(ctx, 0, it, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        }
        // The app's status-bar mark (src-tauri/android/patch.mjs installs it);
        // the launcher icon if a build ever lacks it.
        val icon = ctx.resources.getIdentifier("ic_stat_onchato", "drawable", ctx.packageName)
            .takeIf { it != 0 } ?: ctx.applicationInfo.icon
        val n = NotificationCompat.Builder(ctx, CHANNEL)
            .setSmallIcon(icon)
            .setContentTitle(ctx.getString(R.string.onchato_ring_title))
            .setContentText(ctx.getString(R.string.onchato_ring_body))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setAutoCancel(true)
            .setTimeoutAfter(MAX_AGE_MS * 5)
            .apply { if (tap != null) setContentIntent(tap) }
            .build()
        // One id: a second ring replaces the first instead of stacking.
        nm.notify(0x7269, n)
        // Posted is not seen: with notifications off for the app the system drops it silently.
        return nm.areNotificationsEnabled()
    }
}
