package app.cineharbor.android

import app.cineharbor.android.Rules.DownloadEnd
import app.cineharbor.android.Rules.UpdateTap
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** The app's own update: the page's Update button, the quiet download, and Android's answer to an install. */
class UpdateTest {
    private val now = 1_000_000_000L
    private val second = 1000L
    private val minute = 60_000L

    @Test
    fun `an update tapped during the quiet download installs when the download ends`() {
        // The tap is remembered, not lost (the download it would start is already running).
        assertEquals(UpdateTap.AFTER_DOWNLOAD, Rules.updateTap(hasReady = false, downloading = true, hasLatest = true))
        // The download ends with a checked file: the remembered tap installs it.
        assertEquals(DownloadEnd.INSTALL, Rules.downloadEnded(tapWaiting = true, downloading = false, hasReady = true))
    }

    @Test
    fun `an update tapped with the file ready installs at once`() {
        assertEquals(UpdateTap.INSTALL, Rules.updateTap(hasReady = true, downloading = false, hasLatest = true))
        // A download of a still newer app may be running; the file on the phone is installed meanwhile.
        assertEquals(UpdateTap.INSTALL, Rules.updateTap(hasReady = true, downloading = true, hasLatest = true))
    }

    @Test
    fun `an update tapped before its download started downloads it and then installs`() {
        assertEquals(UpdateTap.DOWNLOAD_THEN_INSTALL, Rules.updateTap(hasReady = false, downloading = false, hasLatest = true))
    }

    @Test
    fun `an update tapped before any check looks for one`() {
        assertEquals(UpdateTap.CHECK, Rules.updateTap(hasReady = false, downloading = false, hasLatest = false))
    }

    @Test
    fun `a download that fails forgets the waiting tap`() {
        assertEquals(DownloadEnd.FORGET, Rules.downloadEnded(tapWaiting = true, downloading = false, hasReady = false))
    }

    @Test
    fun `a waiting tap is kept while a download still runs`() {
        // A tap's own download call that found another download running ends at once: the tap waits for that one.
        assertEquals(DownloadEnd.NOTHING, Rules.downloadEnded(tapWaiting = true, downloading = true, hasReady = false))
        // A quiet download with no tap waiting installs nothing.
        assertEquals(DownloadEnd.NOTHING, Rules.downloadEnded(tapWaiting = false, downloading = false, hasReady = true))
    }

    @Test
    fun `an install whose answer never came does not block a tap two minutes later`() {
        assertFalse(Rules.installBusy(startedAt = now, now = now + 2 * minute))
        assertFalse(Rules.installBusy(startedAt = now, now = now + 3 * 60 * minute))
        // No install started: never busy.
        assertFalse(Rules.installBusy(startedAt = 0L, now = now))
    }

    @Test
    fun `a second tap during an install that just started does nothing`() {
        assertTrue(Rules.installBusy(startedAt = now, now = now + second))
        assertTrue(Rules.installBusy(startedAt = now, now = now + 2 * minute - 1))
    }

    @Test
    fun `an install answer that reaches a new screen never pops Android's question up by itself`() {
        // The screen that started the install is gone, and with it whether the install was tapped or automatic:
        // it waits for the Update button, as an automatic one does.
        assertFalse(Rules.popConfirm(tapped = true, answerInNewActivity = true))
        assertTrue(Rules.popConfirm(tapped = true, answerInNewActivity = false))
        assertFalse(Rules.popConfirm(tapped = false, answerInNewActivity = false))
    }

    @Test
    fun `two downloads at once write to two files of their own`() {
        // After a recreation the old activity's download can still run when the new one starts its own. They
        // used to write into the same download.tmp: one could rename a checked file that the other was still
        // writing into.
        val dir = java.nio.file.Files.createTempDirectory("updates").toFile()
        try {
            val a = Rules.downloadFile(dir, 10700)
            val b = Rules.downloadFile(dir, 10700)
            assertFalse(a.path == b.path)
            assertEquals(dir, a.parentFile)
            assertEquals(dir, b.parentFile)
            // Never the kept file's own name, which the download is renamed to once checked.
            assertFalse(a.name == "cineharbor-10700.apk")
        } finally {
            dir.deleteRecursively()
        }
    }

    // ---------- Android's answer to an install: only the app's own (C1) ----------

    private val session = 1_234_567

    @Test
    fun `an install answer from another app while no install of ours waits is ignored`() {
        // The activity is exported: any app can send it an "install status" with an Intent of its choosing.
        assertFalse(Rules.installAnswerOurs(pendingSession = 0, startedAt = 0L, answerSession = session))
        assertFalse(Rules.installAnswerOurs(pendingSession = session, startedAt = 0L, answerSession = session))
    }

    @Test
    fun `an install answer for another session than the one committed is ignored`() {
        assertFalse(Rules.installAnswerOurs(pendingSession = session, startedAt = now, answerSession = session + 1))
        // No session in the answer at all: a forged one.
        assertFalse(Rules.installAnswerOurs(pendingSession = session, startedAt = now, answerSession = 0))
        // An install whose session is not made yet has no answer to take.
        assertFalse(Rules.installAnswerOurs(pendingSession = 0, startedAt = now, answerSession = 0))
    }

    @Test
    fun `the answer for the install the app committed is taken, also after its two minutes`() {
        // The next real update, tapped or silent: Android answers for the session the app committed.
        assertTrue(Rules.installAnswerOurs(pendingSession = session, startedAt = now, answerSession = session))
        // Late, but no other install started meanwhile: still this install's answer.
        assertTrue(Rules.installAnswerOurs(pendingSession = session, startedAt = now - 5 * minute, answerSession = session))
    }

    @Test
    fun `an install answer that starts a new screen is not acted on`() {
        // That screen committed nothing (onCreate hands it the answer before anything else, so its session and its
        // start time are both 0): it cannot tell the app's own answer from a forged one, and acts on none.
        assertFalse(Rules.installAnswerOurs(pendingSession = 0, startedAt = 0L, answerSession = session))
    }

    @Test
    fun `only the system's own install confirmation is started`() {
        val installer = Rules.Handler("com.android.packageinstaller/.InstallStart", system = true)
        val other = Rules.Handler("com.example.other/.Fake", system = false)
        // The next real update tapped: Android 10 and newer ask with CONFIRM_INSTALL, older ones with CONFIRM_PERMISSIONS.
        assertEquals(installer.name, Rules.confirmTarget("android.content.pm.action.CONFIRM_INSTALL", listOf(installer), named = null))
        assertEquals(installer.name, Rules.confirmTarget("android.content.pm.action.CONFIRM_PERMISSIONS", listOf(installer), named = null))
        // Another app that also takes that action is never started, nor offered in a chooser.
        assertEquals(installer.name, Rules.confirmTarget("android.content.pm.action.CONFIRM_INSTALL", listOf(other, installer), named = null))
        assertEquals(null, Rules.confirmTarget("android.content.pm.action.CONFIRM_INSTALL", listOf(other), named = null))
        // Any other Intent, even one a system app handles (an APK to view, a web page), is not started.
        assertEquals(null, Rules.confirmTarget("android.intent.action.VIEW", listOf(installer), named = null))
        assertEquals(null, Rules.confirmTarget(null, listOf(installer), named = null))
        assertEquals(null, Rules.confirmTarget("android.content.pm.action.CONFIRM_INSTALL", emptyList(), named = null))
    }

    // ---------- Android's install question, started clean (E4) ----------
    //
    // The answer's Intent is only read. What is started is a new Intent the app makes: the question's action, the
    // system installer's package and the session the app committed, nothing else. Each honest answer is tested next
    // to the forged one it refuses.

    private val confirmInstall = "android.content.pm.action.CONFIRM_INSTALL"
    private val confirmPermissions = "android.content.pm.action.CONFIRM_PERMISSIONS"
    private val systemInstaller = Rules.Handler("com.android.packageinstaller/com.android.packageinstaller.InstallStart", system = true)

    @Test
    fun `a tapped update on Android 10 and later opens Android's question in the system installer`() {
        // Android's own answer: CONFIRM_INSTALL, no component, no selector, the session the app committed.
        assertEquals("com.android.packageinstaller", Rules.confirmPackage(confirmInstall, hasComponent = false, hasSelector = false, confirmSession = session, committedSession = session, handlers = listOf(systemInstaller), named = null))
        // The same answer forged to name an activity of its choosing: the app would have started that one.
        assertEquals(null, Rules.confirmPackage(confirmInstall, hasComponent = true, hasSelector = false, confirmSession = session, committedSession = session, handlers = listOf(systemInstaller), named = null))
    }

    @Test
    fun `a tapped update on Android 7 to 9 opens Android's question in the system installer`() {
        assertEquals("com.android.packageinstaller", Rules.confirmPackage(confirmPermissions, hasComponent = false, hasSelector = false, confirmSession = session, committedSession = session, handlers = listOf(systemInstaller), named = null))
        // Forged with a selector, which Android resolves in place of the Intent's own action.
        assertEquals(null, Rules.confirmPackage(confirmPermissions, hasComponent = false, hasSelector = true, confirmSession = session, committedSession = session, handlers = listOf(systemInstaller), named = null))
    }

    @Test
    fun `a question for another session than the one the app committed is not started`() {
        // Honest: the question names the session the app committed.
        assertEquals("com.android.packageinstaller", Rules.confirmPackage(confirmInstall, hasComponent = false, hasSelector = false, confirmSession = session, committedSession = session, handlers = listOf(systemInstaller), named = null))
        // Forged: another session (the question would install something else), none named, or none committed.
        assertEquals(null, Rules.confirmPackage(confirmInstall, hasComponent = false, hasSelector = false, confirmSession = session + 1, committedSession = session, handlers = listOf(systemInstaller), named = null))
        assertEquals(null, Rules.confirmPackage(confirmInstall, hasComponent = false, hasSelector = false, confirmSession = 0, committedSession = session, handlers = listOf(systemInstaller), named = null))
        assertEquals(null, Rules.confirmPackage(confirmInstall, hasComponent = false, hasSelector = false, confirmSession = 0, committedSession = 0, handlers = listOf(systemInstaller), named = null))
    }

    @Test
    fun `a clean question is still started only in a system app and only for Android's install action`() {
        val other = Rules.Handler("com.example.other/com.example.other.Fake", system = false)
        assertEquals("com.android.packageinstaller", Rules.confirmPackage(confirmInstall, hasComponent = false, hasSelector = false, confirmSession = session, committedSession = session, handlers = listOf(other, systemInstaller), named = null))
        assertEquals(null, Rules.confirmPackage(confirmInstall, hasComponent = false, hasSelector = false, confirmSession = session, committedSession = session, handlers = listOf(other), named = null))
        assertEquals(null, Rules.confirmPackage("android.intent.action.VIEW", hasComponent = false, hasSelector = false, confirmSession = session, committedSession = session, handlers = listOf(systemInstaller), named = null))
    }

    // ---------- the answer that ends an install the owner was asked about (E6) ----------
    //
    // Android's question ends the install's waiting (installStartedAt 0: a tap after it starts a new install), so
    // the session's own final answer used to be logged as "not for an install waiting here", without Android's
    // message. The app now remembers the session asked about until its final answer came.

    @Test
    fun `the owner's Cancel on Android's question is logged as the install's own answer`() {
        // Once the question is up the install no longer waits: the plain rule alone would ignore the Cancel.
        assertFalse(Rules.installAnswerOurs(pendingSession = session, startedAt = 0L, answerSession = session))
        assertTrue(Rules.finalAfterQuestion(askedSession = session, answerSession = session, final = true))
        // The same Cancel forged for another session, or for none, is not the install's.
        assertFalse(Rules.finalAfterQuestion(askedSession = session, answerSession = session + 1, final = true))
        assertFalse(Rules.finalAfterQuestion(askedSession = session, answerSession = 0, final = true))
    }

    @Test
    fun `a failure after Android's question is the install's own answer, and a second question is not`() {
        // A failure (another signer, no room) is a final answer, as the Cancel is.
        assertTrue(Rules.finalAfterQuestion(askedSession = session, answerSession = session, final = true))
        // Another "Android wants a tap" for the session already asked about is not taken: it would show the
        // question again, which no honest answer asks.
        assertFalse(Rules.finalAfterQuestion(askedSession = session, answerSession = session, final = false))
    }

    @Test
    fun `a final answer for a session nobody was asked about is not the install's`() {
        // No question was shown (asked 0), or its final answer already came and was logged (cleared to 0).
        assertFalse(Rules.finalAfterQuestion(askedSession = 0, answerSession = session, final = true))
        assertFalse(Rules.finalAfterQuestion(askedSession = 0, answerSession = 0, final = true))
    }

    @Test
    fun `a silent update's answer is taken while the install waits, and a forged one is not`() {
        // Android 12+, the app installed itself last time: no question, the answer is a success or a failure.
        assertTrue(Rules.installAnswerOurs(pendingSession = session, startedAt = now, answerSession = session))
        assertFalse(Rules.installAnswerOurs(pendingSession = session, startedAt = now, answerSession = session + 1))
    }

    @Test
    fun `an answer that reaches a recreated screen is only logged, and the next tap installs`() {
        // The new screen committed nothing and was asked nothing: neither rule takes the answer.
        assertFalse(Rules.installAnswerOurs(pendingSession = 0, startedAt = 0L, answerSession = session))
        assertFalse(Rules.finalAfterQuestion(askedSession = 0, answerSession = session, final = true))
        // Nothing waits there, so the next tap on Update starts a new install at once.
        assertFalse(Rules.installBusy(startedAt = 0L, now = now))
    }

    @Test
    fun `an install whose start time lies ahead of the clock does not block a new one`() {
        // A start time later than now cannot be a waiting install (a clock that was set back, a value from before
        // the phone restarted): it must not hold the Update button for two minutes or more.
        assertFalse(Rules.installBusy(now + second, now))
        assertFalse(Rules.installBusy(now + 10 * minute, now))
        assertTrue(Rules.installBusy(now, now))
    }

    // ---------- only Android can answer (I1) ----------
    //
    // An app on the phone that learns the session's number could make an answer of the right shape. Each install
    // now makes a random mark (kept in memory only) and puts it into the Intent of the PendingIntent it gives
    // Android, next to its own session extra. Android's answer comes back through that PendingIntent, so it carries
    // the mark; nobody else can read it. The mark is read first, and nothing else of an answer without it is read.
    // Each honest answer is tested next to the forged one it refuses.

    // PackageInstaller's status codes, as Android sends them.
    private val pendingUserAction = -1
    private val success = 0
    private val failure = 1
    private val aborted = 3

    /** The mark of the install waiting here (made up; a real one comes from Rules.newInstallToken). */
    private val mark = "5d0c8a1e9f2b4c7d3e6a1b0c9d8e7f6a"
    private val androidQuestion = Rules.Question(confirmInstall, hasComponent = false, hasSelector = false, session = session, named = "com.android.packageinstaller")

    /** An install answer as the activity reads it. [reads]: what was read of it, in order. */
    private class Answer(
        val token: String?,
        val status: Int = 0,
        val session: Int = 0,
        val message: String? = null,
        val question: Rules.Question? = null,
    ) : Rules.AnswerReads {
        val reads = ArrayList<String>()
        override fun token(): String? = token.also { reads += "token" }
        override fun status(): Int = status.also { reads += "status" }
        override fun session(): Int = session.also { reads += "session" }
        override fun message(): String? = message.also { reads += "message" }
        override fun question(): Rules.Question? = question.also { reads += "question" }
    }

    /** An answer whose extras Android cannot read: [failing] throws as a forged parcel makes Android throw. */
    private class Unreadable(val failing: String, val error: Exception) : Rules.AnswerReads {
        private val mark = "5d0c8a1e9f2b4c7d3e6a1b0c9d8e7f6a"
        private fun read(name: String) { if (name == failing) throw error }
        override fun token(): String? { read("token"); return mark }
        override fun status(): Int { read("status"); return -1 }
        override fun session(): Int { read("session"); return 1_234_567 }
        override fun message(): String? { read("message"); return null }
        override fun question(): Rules.Question? { read("question"); return null }
    }

    @Test
    fun `an install answer without the install's mark is refused before anything else of it is read`() {
        // Forged: the right session and a clean question, but no mark, or another one.
        val none = Answer(token = null, status = pendingUserAction, session = session, question = androidQuestion)
        assertEquals(Rules.InstallAnswer.NotOurs, Rules.readInstallAnswer(mark, none))
        assertEquals(listOf("token"), none.reads)
        val other = Answer(token = "0".repeat(32), status = failure, session = session, message = "made up")
        assertEquals(Rules.InstallAnswer.NotOurs, Rules.readInstallAnswer(mark, other))
        assertEquals(listOf("token"), other.reads)
        // Android's own: the mark first, then the rest.
        val own = Answer(token = mark, status = pendingUserAction, session = session, question = androidQuestion)
        assertEquals(Rules.InstallAnswer.Read(pendingUserAction, session, null, androidQuestion), Rules.readInstallAnswer(mark, own))
        assertEquals("token", own.reads.first())
    }

    @Test
    fun `a silent update's answer carries the install's mark and is taken, and the same answer forged is not`() {
        // Android 12+, the app installed itself last time: a success for the session, through the app's PendingIntent.
        val own = Rules.readInstallAnswer(mark, Answer(token = mark, status = success, session = session))
        assertTrue(own is Rules.InstallAnswer.Read)
        assertTrue(Rules.installAnswerOurs(session, now, (own as Rules.InstallAnswer.Read).session))
        // The same success sent by another app that learned the session: not read, nothing changes.
        assertEquals(Rules.InstallAnswer.NotOurs, Rules.readInstallAnswer(mark, Answer(token = null, status = success, session = session)))
    }

    @Test
    fun `a tapped update's question on Android 10 to 15 opens, and the same question forged with the session does not`() {
        val own = Rules.readInstallAnswer(mark, Answer(token = mark, status = pendingUserAction, session = session, question = androidQuestion))
        val q = (own as Rules.InstallAnswer.Read).question!!
        assertTrue(Rules.installAnswerOurs(session, now, own.session))
        assertEquals("com.android.packageinstaller", Rules.confirmPackage(q.action, q.hasComponent, q.hasSelector, q.session, session, listOf(systemInstaller), named = q.named))
        // Forged: Android's very shape, the right session, a clean question; no mark.
        assertEquals(Rules.InstallAnswer.NotOurs, Rules.readInstallAnswer(mark, Answer(token = null, status = pendingUserAction, session = session, question = androidQuestion)))
    }

    @Test
    fun `a tapped update's question on Android 7 to 9 opens, and the same question forged with the session does not`() {
        val older = Rules.Question(confirmPermissions, hasComponent = false, hasSelector = false, session = session, named = "com.android.packageinstaller")
        val own = Rules.readInstallAnswer(mark, Answer(token = mark, status = pendingUserAction, session = session, question = older))
        val q = (own as Rules.InstallAnswer.Read).question!!
        assertEquals("com.android.packageinstaller", Rules.confirmPackage(q.action, q.hasComponent, q.hasSelector, q.session, session, listOf(systemInstaller), named = q.named))
        assertEquals(Rules.InstallAnswer.NotOurs, Rules.readInstallAnswer(mark, Answer(token = "", status = pendingUserAction, session = session, question = older)))
    }

    @Test
    fun `the owner's Cancel after Android's question is the install's own, and a forged Cancel before it changes nothing`() {
        // Android's question was taken: the waiting ended, the session asked about is remembered.
        val asked = session
        // A forged Cancel for that session (it used to clear the session asked about, so the real Cancel was then
        // logged as another app's): not read.
        assertEquals(Rules.InstallAnswer.NotOurs, Rules.readInstallAnswer(mark, Answer(token = null, status = aborted, session = session, message = "made up")))
        // The owner's own Cancel, through the app's PendingIntent: read, with Android's message, and logged as the install's.
        val own = Rules.readInstallAnswer(mark, Answer(token = mark, status = aborted, session = session, message = "User rejected permissions"))
        assertEquals(Rules.InstallAnswer.Read(aborted, session, "User rejected permissions", null), own)
        assertFalse(Rules.installAnswerOurs(session, 0L, session))
        assertTrue(Rules.finalAfterQuestion(asked, (own as Rules.InstallAnswer.Read).session, final = own.status != pendingUserAction))
    }

    @Test
    fun `a failure with Android's message ends the install, and a forged failure for the waiting session does not`() {
        // Forged: the waiting session, a failure. Not read: the install still waits for Android's real answer.
        assertEquals(Rules.InstallAnswer.NotOurs, Rules.readInstallAnswer(mark, Answer(token = null, status = failure, session = session)))
        assertTrue(Rules.installBusy(now, now + second))
        // Android's own failure (another signer, no room): read with its message and taken.
        val own = Rules.readInstallAnswer(mark, Answer(token = mark, status = failure, session = session, message = "INSTALL_FAILED_INSUFFICIENT_STORAGE"))
        assertEquals("INSTALL_FAILED_INSUFFICIENT_STORAGE", (own as Rules.InstallAnswer.Read).message)
        assertTrue(Rules.installAnswerOurs(session, now, own.session))
    }

    @Test
    fun `a clean forged question that came before Android's own does not make the owner's tap do nothing`() {
        // The checker's case: a forged, well-formed question for the waiting session used to end the waiting, and
        // Android's own question then was taken by no rule. Now the forged one is not read, and nothing changes.
        val startedAt = now
        assertEquals(Rules.InstallAnswer.NotOurs, Rules.readInstallAnswer(mark, Answer(token = null, status = pendingUserAction, session = session, question = androidQuestion)))
        val own = Rules.readInstallAnswer(mark, Answer(token = mark, status = pendingUserAction, session = session, question = androidQuestion))
        assertTrue(Rules.installAnswerOurs(session, startedAt, (own as Rules.InstallAnswer.Read).session))
    }

    @Test
    fun `an answer that reaches a recreated screen or a new process reads nothing, and the next tap installs with a new mark`() {
        // The mark lived in the activity that installed: a new one has none (as it has no session and no start time).
        val honest = Answer(token = mark, status = success, session = session)
        assertEquals(Rules.InstallAnswer.NoneWaiting, Rules.readInstallAnswer(null, honest))
        assertTrue(honest.reads.isEmpty())
        // Nothing waits there, so the next tap starts a new install, with a mark of its own.
        assertFalse(Rules.installBusy(startedAt = 0L, now = now))
        assertFalse(Rules.newInstallToken() == Rules.newInstallToken())
    }

    @Test
    fun `an install answer that reaches a screen with no install waiting is logged as that, without reading anything of it`() {
        // A silent update's success in the new process, an answer after a recreation: honest, but no mark is kept there.
        for (expected in listOf(null, "")) {
            val honest = Answer(token = mark, status = success, session = session)
            val a = Rules.readInstallAnswer(expected, honest)
            assertEquals(Rules.InstallAnswer.NoneWaiting, a)
            assertTrue(honest.reads.isEmpty())
            assertEquals("an install answer reached a screen with no install waiting — ignored", Rules.installAnswerIgnored(a))
        }
    }

    @Test
    fun `an install answer is logged as without the mark only when a mark was expected and it did not carry it`() {
        // The line to read first when Update does nothing: an install waits here, and the answer has no mark, or another.
        for (carried in listOf(null, "", "0".repeat(32))) {
            val a = Rules.readInstallAnswer(mark, Answer(token = carried, status = success, session = session))
            assertEquals(Rules.InstallAnswer.NotOurs, a)
            assertEquals("an install answer without the mark of an install waiting here — ignored", Rules.installAnswerIgnored(a))
        }
        // An answer that cannot be read says so, with the failure's class; the app's own answer is acted on, not logged here.
        assertEquals("an install answer that could not be read (RuntimeException) — ignored",
            Rules.installAnswerIgnored(Rules.readInstallAnswer(mark, Unreadable("token", RuntimeException("bad parcel")))))
        assertEquals(null, Rules.installAnswerIgnored(Rules.readInstallAnswer(mark, Answer(token = mark, status = success, session = session))))
    }

    @Test
    fun `an older install's late answer carries the older mark and is not the new install's`() {
        val newer = "a".repeat(32)
        assertEquals(Rules.InstallAnswer.NotOurs, Rules.readInstallAnswer(newer, Answer(token = mark, status = success, session = session - 1)))
    }

    @Test
    fun `a new install's mark is long, random and never empty`() {
        val marks = (1..50).map { Rules.newInstallToken() }
        assertEquals(50, marks.toSet().size)
        assertTrue(marks.all { it.length >= 32 })
    }

    @Test
    fun `a new install's mark is 32 hex characters`() {
        // 128 bits as 32 small hex digits: what the mark is said to be, and what the answer must carry exactly.
        val hex = Regex("^[0-9a-f]{32}$")
        repeat(200) { val m = Rules.newInstallToken(); assertTrue(m, hex.matches(m)) }
    }

    @Test
    fun `only exactly the install's mark is the install's`() {
        assertTrue(Rules.installTokenOk(mark, mark))
        assertFalse(Rules.installTokenOk(mark, mark.uppercase()))
        assertFalse(Rules.installTokenOk(mark, mark.dropLast(1)))
        assertFalse(Rules.installTokenOk(mark, mark + "0"))
        assertFalse(Rules.installTokenOk(mark, ""))
        assertFalse(Rules.installTokenOk(mark, null))
        // No install waits here (no mark): nothing is the install's, not even an empty one.
        assertFalse(Rules.installTokenOk(null, null))
        assertFalse(Rules.installTokenOk("", ""))
    }

    // ---------- an answer that cannot be read ends nothing (I2) ----------
    //
    // An app can send the exported activity an "install status" whose extras hold a class the app does not have, or
    // an EXTRA_INTENT that is not an Intent: reading them throws (on Android 12 and older a whole Bundle is read at the
    // first look into it), and a throw there stopped the app. Every read of an answer, the mark first, is inside one
    // try: an answer that cannot be read is one log line and is ignored, as a whole.

    @Test
    fun `an install answer whose extras cannot be read is ignored and does not stop the app`() {
        // The first read, the mark, already throws: a class the app does not have in the answer's extras.
        val a = Rules.readInstallAnswer(mark, Unreadable("token", RuntimeException("Parcelable encountered ClassNotFoundException")))
        assertTrue(a is Rules.InstallAnswer.Unreadable)
        assertEquals("RuntimeException", (a as Rules.InstallAnswer.Unreadable).why)
    }

    @Test
    fun `an install answer whose question cannot be read is ignored as a whole`() {
        // The mark is there (it cannot be told apart by a JVM test from one Android's own answer carries), and the
        // question is not an Intent, or its own extras cannot be read: nothing of the answer is used, not even its
        // status, so nothing changes.
        assertTrue(Rules.readInstallAnswer(mark, Unreadable("question", ClassCastException("not an Intent"))) is Rules.InstallAnswer.Unreadable)
        assertTrue(Rules.readInstallAnswer(mark, Unreadable("status", IllegalStateException("bad parcel"))) is Rules.InstallAnswer.Unreadable)
        assertTrue(Rules.readInstallAnswer(mark, Unreadable("session", IllegalArgumentException("bad parcel"))) is Rules.InstallAnswer.Unreadable)
        assertTrue(Rules.readInstallAnswer(mark, Unreadable("message", RuntimeException("bad parcel"))) is Rules.InstallAnswer.Unreadable)
    }

    @Test
    fun `a new screen reads nothing of an answer, so not even an unreadable one can stop it`() {
        // With no install waiting here nothing is read, so a parcel that would throw is never opened.
        assertEquals(Rules.InstallAnswer.NoneWaiting, Rules.readInstallAnswer(null, Unreadable("token", RuntimeException("bad parcel"))))
    }

    @Test
    fun `Android's own answers are read in full, as before`() {
        // The honest cases of I1, through the same reads: nothing of them is lost to the try.
        val own = Answer(token = mark, status = failure, session = session, message = "made up")
        assertEquals(Rules.InstallAnswer.Read(failure, session, "made up", null), Rules.readInstallAnswer(mark, own))
        assertEquals(listOf("token", "status", "session", "message", "question"), own.reads)
    }

    // ---------- the question opens in the installer Android named (I3) ----------
    //
    // E4 started the question in the first system app that takes its action. Android's own answer names its installer
    // (the package of the question's Intent); on a phone with two system apps for the action the first one listed may
    // not be it, and a tapped update could then never show the question. The named package is only read: the app still
    // starts its own clean Intent, in that package when a system app in it takes the action.

    private val vendorInstaller = Rules.Handler("com.vendor.installer/com.vendor.installer.Confirm", system = true)
    private val notSystem = Rules.Handler("com.example.fake/com.example.fake.Confirm", system = false)

    @Test
    fun `with two system apps that take the question the one Android named is started`() {
        // The checker's case: the vendor's installer is listed first, Android named its own.
        assertEquals("com.android.packageinstaller", Rules.confirmPackage(confirmInstall, false, false, session, session, listOf(vendorInstaller, systemInstaller), named = "com.android.packageinstaller"))
        // And the other way round: whichever system app Android named, in whatever order they are listed.
        assertEquals("com.vendor.installer", Rules.confirmPackage(confirmInstall, false, false, session, session, listOf(systemInstaller, vendorInstaller), named = "com.vendor.installer"))
        assertEquals("com.vendor.installer", Rules.confirmPackage(confirmPermissions, false, false, session, session, listOf(systemInstaller, vendorInstaller), named = "com.vendor.installer"))
    }

    @Test
    fun `a question that names an app that is not a system app opens in the first system installer`() {
        // That app also declares the action: it is never started, whatever the answer names.
        assertEquals("com.android.packageinstaller", Rules.confirmPackage(confirmInstall, false, false, session, session, listOf(notSystem, systemInstaller, vendorInstaller), named = "com.example.fake"))
        assertEquals(null, Rules.confirmPackage(confirmInstall, false, false, session, session, listOf(notSystem), named = "com.example.fake"))
    }

    @Test
    fun `a question that names no app opens in the first system installer`() {
        assertEquals("com.vendor.installer", Rules.confirmPackage(confirmInstall, false, false, session, session, listOf(vendorInstaller, systemInstaller), named = null))
        assertEquals("com.vendor.installer", Rules.confirmPackage(confirmInstall, false, false, session, session, listOf(vendorInstaller, systemInstaller), named = ""))
    }

    @Test
    fun `a question that names a system app that does not take it opens in the first system installer`() {
        assertEquals("com.vendor.installer", Rules.confirmPackage(confirmInstall, false, false, session, session, listOf(vendorInstaller, systemInstaller), named = "com.android.settings"))
    }

    @Test
    fun `the named installer does not let a forged question through`() {
        // The named package is one more thing only read: a component, a selector, another session or another action
        // still refuse the question, whatever it names.
        val both = listOf(vendorInstaller, systemInstaller)
        val named = "com.android.packageinstaller"
        assertEquals(null, Rules.confirmPackage(confirmInstall, true, false, session, session, both, named))
        assertEquals(null, Rules.confirmPackage(confirmInstall, false, true, session, session, both, named))
        assertEquals(null, Rules.confirmPackage(confirmInstall, false, false, session + 1, session, both, named))
        assertEquals(null, Rules.confirmPackage("android.intent.action.VIEW", false, false, session, session, both, named))
    }

    @Test
    fun `Android's own question names its installer, and the app reads it`() {
        // Read with the mark, as onInstallStatus does: the named package reaches the rule.
        val own = Rules.readInstallAnswer(mark, Answer(token = mark, status = pendingUserAction, session = session, question = androidQuestion))
        val q = (own as Rules.InstallAnswer.Read).question!!
        assertEquals("com.android.packageinstaller", q.named)
        assertEquals("com.android.packageinstaller", Rules.confirmPackage(q.action, q.hasComponent, q.hasSelector, q.session, session, listOf(vendorInstaller, systemInstaller), q.named))
    }
}
