package com.encedo.onchato.ring

import android.content.ContentProvider
import android.content.ContentValues
import android.database.Cursor
import android.net.Uri
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

/*
 * A push arrives (SPEC 7.6). The process may have been dead a second ago and
 * no profile is unlocked: everything here is native, no webview. A note that
 * opens under a ring key on the phone, inside the window, for the first time,
 * shows "Someone is ringing"; anything else is dropped without a word.
 *
 * Code is ASCII (the repo's rule).
 */
class RingMessagingService : FirebaseMessagingService() {
    override fun onMessageReceived(msg: RemoteMessage) {
        if (!RingCore.isOn(this)) return
        val note = msg.data["n"] ?: return
        if (RingCore.noteIsLive(this, note, System.currentTimeMillis())) RingCore.showRing(this)
    }

    // A new token makes every capability sealed for the old one useless. The
    // page compares the token's hash with each grant at the next sign-in and
    // re-grants (lib/ringbook.ts grantDue); nothing to do here.
    override fun onNewToken(token: String) {}
}

/*
 * Starts Firebase when the process starts - before a push is delivered to the
 * service above - but only with the ring on. It replaces Firebase's own
 * start-up provider, which the manifest removes: that one would start Firebase
 * on every launch, whatever the person chose.
 */
class RingInitProvider : ContentProvider() {
    override fun onCreate(): Boolean {
        context?.let { try { RingCore.start(it) } catch (_: Exception) {} }
        return true
    }
    override fun query(u: Uri, p: Array<String>?, s: String?, a: Array<String>?, o: String?): Cursor? = null
    override fun getType(u: Uri): String? = null
    override fun insert(u: Uri, v: ContentValues?): Uri? = null
    override fun delete(u: Uri, s: String?, a: Array<String>?): Int = 0
    override fun update(u: Uri, v: ContentValues?, s: String?, a: Array<String>?): Int = 0
}
