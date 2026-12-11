package app.cineharbor.android

import app.cineharbor.android.Rules.Move
import app.cineharbor.android.Rules.Screen
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** A move between home and outside, or a shared link, that arrives while a native screen is up. */
class MoveTest {
    @Test
    fun `a move while the page is shown loads it in place`() {
        assertEquals(Move.LOAD_HERE, Rules.onMove(Screen.WEB, toLan = true, connecting = false))
        assertEquals(Move.LOAD_HERE, Rules.onMove(Screen.WEB, toLan = false, connecting = false))
    }

    @Test
    fun `a move while the not-answering screen is up shows the page again`() {
        assertEquals(Move.OPEN_PAGE, Rules.onMove(Screen.OFFLINE, toLan = true, connecting = false))
        assertEquals(Move.OPEN_PAGE, Rules.onMove(Screen.OFFLINE, toLan = false, connecting = false))
        // The waiting screen (CineHarbor starting again) gives way to the page the same way.
        assertEquals(Move.OPEN_PAGE, Rules.onMove(Screen.WAITING, toLan = true, connecting = false))
        assertEquals(Move.OPEN_PAGE, Rules.onMove(Screen.WAITING, toLan = false, connecting = false))
    }

    @Test
    fun `a move home while the sign-in screen is up opens the page at home`() {
        assertEquals(Move.OPEN_PAGE, Rules.onMove(Screen.SIGNIN, toLan = true, connecting = false))
    }

    @Test
    fun `a move to the remote address while the sign-in screen is up keeps the sign-in screen`() {
        assertEquals(Move.BASE_ONLY, Rules.onMove(Screen.SIGNIN, toLan = false, connecting = false))
    }

    @Test
    fun `a move while the app is choosing or the owner types an address changes nothing`() {
        for (s in listOf(Screen.BLANK, Screen.MESSAGE, Screen.SETUP)) {
            assertEquals(Move.NOTHING, Rules.onMove(s, toLan = true, connecting = false))
            assertEquals(Move.NOTHING, Rules.onMove(s, toLan = false, connecting = false))
        }
    }

    @Test
    fun `a move while a retry of the waiting screen is choosing changes nothing`() {
        // The waiting screen stays up while its retry looks (connecting): that look opens what it chooses, so
        // a move now would only be undone by it. The same for every screen while a look chooses.
        assertEquals(Move.NOTHING, Rules.onMove(Screen.WAITING, toLan = true, connecting = true))
        assertEquals(Move.NOTHING, Rules.onMove(Screen.WAITING, toLan = false, connecting = true))
        for (s in Screen.values()) {
            assertEquals("screen $s", Move.NOTHING, Rules.onMove(s, toLan = true, connecting = true))
            assertEquals("screen $s", Move.NOTHING, Rules.onMove(s, toLan = false, connecting = true))
        }
    }

    @Test
    fun `a shared link waits while a native screen is up`() {
        for (s in Screen.values().filter { it != Screen.WEB }) assertFalse("screen $s", Rules.shareNow(s))
    }

    @Test
    fun `a shared link opens at once while the page is shown`() {
        assertTrue(Rules.shareNow(Screen.WEB))
    }

    @Test
    fun `a shared text whose extras cannot be read is ignored and does not stop the app`() {
        // Any app can send the exported activity a share whose extras hold a class the app does not have: on Android 12
        // and older the first read of an extra opens the whole Bundle, and the throw used to stop the app.
        val a = Rules.readShared { throw RuntimeException("Parcelable encountered ClassNotFoundException") }
        assertEquals(Rules.Shared.Unreadable("RuntimeException"), a)
        assertEquals(Rules.Shared.Unreadable("IllegalStateException"), Rules.readShared { throw IllegalStateException("bad parcel") })
    }

    @Test
    fun `a shared text is read trimmed, and an empty one is nothing to search for`() {
        assertEquals(Rules.Shared.Text("https://www.imdb.com/title/tt0111161/"), Rules.readShared { "  https://www.imdb.com/title/tt0111161/ \n" })
        assertEquals(Rules.Shared.None, Rules.readShared { null })
        assertEquals(Rules.Shared.None, Rules.readShared { "   " })
    }
}
