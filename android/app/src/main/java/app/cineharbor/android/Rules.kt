package app.cineharbor.android

import java.net.URI

/**
 * The app's decisions, kept apart from the activity and the service so they can be tested on a computer
 * without a phone. Nothing here may come from android.* or org.json: in a plain JVM test those are empty
 * stubs that throw. So addresses are read with java.net.URI, times come in as numbers (no clock inside),
 * and answers come in as plain values. The code that acts stays in MainActivity and PlaybackService.
 */
object Rules {
    /** Which screen the activity shows now. Set on the main thread only, by the function that builds it. */
    enum class Screen { BLANK, MESSAGE, SETUP, WEB, OFFLINE, WAITING, SIGNIN }

    /**
     * The path and query of the page at [url], to open again on another address (a move between home and
     * outside). Only a page on [base]'s host keeps its place: anything else (the sign-in site, a blank page,
     * an address that cannot be read) starts again at "/".
     */
    fun pathOf(url: String?, base: String?): String {
        val u = parse(url) ?: return "/"
        val host = u.host ?: return "/"
        if (host != hostOf(base)) return "/"
        val path = u.rawPath.orEmpty().ifEmpty { "/" }
        return path + (u.rawQuery?.let { "?$it" } ?: "")
    }

    private fun parse(url: String?): URI? = try {
        if (url.isNullOrEmpty()) null else URI(url)
    } catch (e: Exception) {
        null
    }

    /** The host of an address, or null when it has none or cannot be read. */
    fun hostOf(url: String?): String? = parse(url)?.host

    /**
     * Is the page at [url] on the address in use, [base] (the same host)? Not when the WebView shows Cloudflare's
     * sign-in or its check pages, a blank page, or nothing yet (a load that has only just begun).
     */
    fun pageOnBase(url: String?, base: String?): Boolean {
        val page = hostOf(url) ?: return false
        return page.equals(hostOf(base) ?: return false, ignoreCase = true)
    }

    // ---------- which address: at start, at a re-check, after a failed load ----------

    /** What one look at `<address>/api/health` found. */
    enum class Probe {
        /** CineHarbor answered (200). */
        UP,
        /**
         * Something at that address answered, but not CineHarbor: the connection was refused or cut, or the
         * answer was not a 200. The address is on this network (at home with CineHarbor restarting, the Mac
         * refuses its port at once).
         */
        REFUSED,
        /** Nothing answered at all: a timeout, no route, an unknown name. The address is not on this network. */
        SILENT,
        /**
         * The connection was made, and no answer came in time: a machine at that address took it and is busy
         * (Core at home, busy). Not "restarting": a restart refuses or cuts the connection at once.
         */
        SLOW,
    }

    /**
     * Reads one look. [status]: the HTTP status, null when none came. [connected]: the connection itself was
     * made before it failed (so a machine at that address answered). [error]: the failure's messages. [body]:
     * the start of a 200's body (Rules.HEALTH_BODY_MAX characters and one more at most), null when none was read.
     * Only CineHarbor's own answer is "up": a 200 used to be enough, so any device at the home address on another
     * network (a router, a hotel's sign-in page) was opened as home, with the app's bridge.
     */
    fun probeResult(status: Int?, connected: Boolean, error: String?, body: String? = null): Probe = when {
        status == 200 && healthOk(body) -> Probe.UP
        // The status came and the body did not within the look's time: busy, as a slow status is.
        status == 200 && body == null && connected && error != null && TIMED_OUT.any { error.contains(it, ignoreCase = true) } -> Probe.SLOW
        status != null -> Probe.REFUSED
        error != null && ANSWERED.any { error.contains(it, ignoreCase = true) } -> Probe.REFUSED
        // Connected, then the answer did not come in time: busy, not down.
        connected && error != null && TIMED_OUT.any { error.contains(it, ignoreCase = true) } -> Probe.SLOW
        connected -> Probe.REFUSED
        else -> Probe.SILENT
    }

    /** How much of a health answer is read: Core's is a dozen characters, `{"ok":true}`. */
    const val HEALTH_BODY_MAX = 512

    /**
     * Is [body] CineHarbor's health answer: a small flat JSON object whose `ok` is true (Core answers exactly
     * `{"ok":true}`)? Read without a JSON parser (none may be used here): no nested object, and `"ok": true`
     * as one of its own fields.
     */
    fun healthOk(body: String?): Boolean {
        // The length as read, before the spaces go: a longer body is not Core's small answer.
        if (body == null || body.length > HEALTH_BODY_MAX) return false
        val b = body.trim()
        if (!b.startsWith("{") || !b.endsWith("}")) return false
        if (b.substring(1, b.length - 1).any { it == '{' || it == '}' }) return false
        return Regex("""[{,]\s*"ok"\s*:\s*true\s*[,}]""").containsMatchIn(b)
    }

    /** A read that ran out of time ("timeout" from Android's HTTP code, "Read timed out" from Java's socket). */
    private val TIMED_OUT = listOf("SocketTimeoutException", "timed out", "timeout")

    /**
     * Failures that only a machine at that address can give: it refused the port, or cut the connection. A
     * timeout, no route or an unknown name stay silent (one failed look used to mean "outside" whatever it
     * was, so a restart of CineHarbor at home sent the app to Cloudflare's error page or to a browser sign-in).
     */
    private val ANSWERED = listOf("ECONNREFUSED", "Connection refused", "ECONNRESET", "Connection reset")

    /** Nothing saved yet: the start shows the address form. */
    fun setupFirst(lan: String?, remote: String?): Boolean = lan.isNullOrBlank() && remote.isNullOrBlank()

    /** Where a start opens the page. */
    enum class Start {
        LAN,
        REMOTE,
        /** CineHarbor does not answer at either address: the waiting screen, which tries again by itself. */
        WAIT,
    }

    /**
     * Must a start also look at the outside address before it chooses? When home refused (is CineHarbor down,
     * or is this another network with some device at that address?) or was slow (busy, or such a device that
     * hangs), and on the waiting screen's retries when home did not answer (is the Mac off?). A plain start
     * outside does not: it costs no extra time.
     */
    fun askRemote(lan: Probe?, hasRemote: Boolean, waiting: Boolean): Boolean =
        hasRemote && lan != Probe.UP && (lan == Probe.REFUSED || lan == Probe.SLOW || waiting)

    /**
     * The address a start opens. [lan]: the look at the home address, null when none is saved. [remoteStatus]:
     * the status of the look at the outside address (with the sign-in cookie, redirects not followed), null
     * when it was not asked or got no answer. [waiting]: the start is a retry of the waiting screen.
     */
    fun startChoice(lan: Probe?, remoteStatus: Int?, hasRemote: Boolean, waiting: Boolean): Start = when {
        lan == Probe.UP -> Start.LAN
        // Only home is saved: CineHarbor restarting there is waited for, and so is a home still slow or silent at a retry
        // of the waiting screen (the page is opened only when a look finds CineHarbor there); a plain start opens it, as
        // before (a quick load error then shows "not answering", otherwise its limit brings the waiting screen). A retry
        // on a silent home used to open it again: an empty page (20 s) and the waiting screen took turns for two minutes.
        !hasRemote -> if (lan == Probe.REFUSED || (waiting && (lan == Probe.SLOW || lan == Probe.SILENT))) Start.WAIT else Start.LAN
        // Home slow: the Mac is on this network and busy, unless CineHarbor answers outside, which proves this
        // home address belongs to some other device. A plain start opens home's page, with a limit of its own
        // (Rules.slowLoadLimited). A retry of the waiting screen keeps waiting: opening home there ended the
        // waiting's two minutes, and a home that never answers left an empty page for good.
        lan == Probe.SLOW -> when {
            remoteStatus == 200 -> Start.REMOTE
            waiting -> Start.WAIT
            else -> Start.LAN
        }
        // Home refused: only CineHarbor answering outside proves that this is another network. Anything else
        // (Cloudflare's error page, its sign-in, no answer) is what home looks like while CineHarbor restarts.
        lan == Probe.REFUSED -> if (remoteStatus == 200) Start.REMOTE else Start.WAIT
        // Home silent: outside, or the Mac is off. A retry of the waiting screen stays there while Cloudflare
        // says the Mac is down, rather than opening the page only to get the same error page.
        waiting && remoteStatus != null && originDown(remoteStatus) -> Start.WAIT
        else -> Start.REMOTE
    }

    /**
     * What a re-check of the address does. [WAIT]: the waiting screen instead of the page (home has refused the
     * page on it for a minute, Rules.recheck).
     */
    enum class Recheck { TO_LAN, TO_REMOTE, STAY, WAIT }

    /**
     * Home refusing (or slow to answer) a page on it for this long, with no 200 outside, is no restart: the waiting
     * screen comes.
     */
    const val REFUSING_WAIT_MS = 60_000L

    /**
     * A refusing look this long after the last one starts the minute anew. A restart at home often ends with no
     * re-check to see home answer (the page recovers by itself and stops asking), so the time noted then would
     * otherwise still be there at the next restart, and send that one to the waiting screen at once. A second
     * restart a minute after the first (an update, then another restart) got no minute of its own with a lapse of
     * two minutes: the page was replaced at its first look, and "not answering" could come 40 s later. The page
     * asks every 30 s while its looks fail, so a gap of more than 45 s means its looks answered in between, or an
     * ask was lost; starting the minute anew then errs on the side of leaving the page in place.
     */
    const val REFUSING_LAPSE_MS = 45_000L

    /** A re-check's answer, and the refusing it notes: since when ([refusingSince], 0: none), last seen when. */
    data class Rechecked(val move: Recheck, val refusingSince: Long, val refusingLast: Long)

    /**
     * A re-check over time. On another network a device can sit at the home address and refuse, and with the
     * outside sign-in ended the outside address redirects to the sign-in: one look cannot tell that from
     * CineHarbor restarting at home with the sign-in ended, so a page left on home stayed there for good. Time
     * tells them apart: the first look that finds home refusing a page on it, with no 200 outside, notes the
     * time ([refusingSince] 0 before; [refusingLast] the last such look, a clock that never goes back). Under a
     * minute the page stays (a restart takes seconds, and the page recovers by itself); from a minute on, the
     * answer is the waiting screen ([Recheck.WAIT]), whose two minutes count from the noted time. A home slow to
     * answer is noted the same way, and counts toward the same minute: a device that takes the connection and
     * hangs (with the sign-in ended outside) left the page on home for good, as a refusing one did, and a Core busy
     * for seconds leaves it in place. Any other answer forgets the time (the caller also forgets it when the page
     * moves or a page is opened anew). [homeAgain]: a second look at home, made only when Rules.recheckLooksHomeAgain
     * asks for one (null: none). Home up at it means CineHarbor came back while the outside look was on its way, and
     * the 200 there was home's own answer: the page stays where it is and the time is forgotten. Anything else moves the
     * page outside, as it did before.
     */
    fun recheck(lan: Probe, onLan: Boolean, remoteStatus: Int?, homeAgain: Probe?, refusingSince: Long, refusingLast: Long, now: Long): Rechecked {
        if (homeAgain == Probe.UP && recheckLooksHomeAgain(lan, onLan, remoteStatus)) return Rechecked(Recheck.STAY, 0L, 0L)
        val move = recheckChoice(lan, onLan, remoteStatus)
        if ((lan != Probe.REFUSED && lan != Probe.SLOW) || !onLan || move != Recheck.STAY) return Rechecked(move, 0L, 0L)
        val since = if (refusingSince == 0L || now - refusingLast > REFUSING_LAPSE_MS) now else refusingSince
        return Rechecked(if (now - since >= REFUSING_WAIT_MS) Recheck.WAIT else Recheck.STAY, since, now)
    }

    /**
     * Must a re-check look at home once more before it moves the page outside? Only when the page is on home, home
     * refused (or was slow), and the outside address answered 200 (Rules.recheckChoice: [Recheck.TO_REMOTE]). When
     * CineHarbor at home came back while that outside look was on its way, the 200 was home's own answer through the
     * outside address, and the page in use was reloaded outside, lost what was open in it, and stayed there until a
     * return or a change of network (the app's own looks gave that race more chances). The second look tells the two
     * apart: CineHarbor up at home, or another network (home refusing or silent again, or slow again).
     */
    fun recheckLooksHomeAgain(lan: Probe, onLan: Boolean, remoteStatus: Int?): Boolean =
        onLan && (lan == Probe.REFUSED || lan == Probe.SLOW) && recheckChoice(lan, onLan, remoteStatus) == Recheck.TO_REMOTE

    /** After a look that noted home refusing or slow for the page on it, the app looks again by itself this long after it ended. */
    const val SELF_LOOK_MS = 10_000L

    /**
     * Is a look of the app's own owed after a look whose answer is [r], and in how long (null: none)? While a look has
     * noted home refusing or slow for the page on it (the page stays, with a time noted), and the page is the screen
     * ([screen]) of an app on the screen ([visible]): ten seconds after that look ended. The minute was counted only
     * from looks somebody else started (a return, a change of network, the page's ask every 30 s). A restart that ended
     * was seen by nobody, because the page recovers by itself and stops asking, so a second restart soon after inherited
     * the first one's minute: the page was thrown away although CineHarbor came back within a minute, and "not
     * answering" could come before it was back. Now a look finds CineHarbor up within seconds of a restart's end and
     * forgets the time, and the next restart gets a minute of its own. A look that found anything else, the waiting
     * screen's look ([Recheck.WAIT]), another screen and an app away owe none.
     */
    fun selfLookAfter(r: Rechecked, screen: Screen, visible: Boolean): Long? =
        if (r.move == Recheck.STAY && selfLookNow(r.refusingSince, screen, visible)) SELF_LOOK_MS else null

    /**
     * The app's own look is due: does it run? Only while the time is still noted ([refusingSince] not 0: a move or a page
     * opened anew forgot it), the page is the screen, and the app is on the screen (its return looks anyway).
     */
    fun selfLookNow(refusingSince: Long, screen: Screen, visible: Boolean): Boolean = refusingSince != 0L && screen == Screen.WEB && visible

    /**
     * The app comes back on the screen (onStart, after onStop removed its own look): is its own look owed again, and in
     * how long (null: none)? While the time is still noted and the page is the screen: ten seconds, as after a look. The
     * return looks (onResume), but not within 3 s of the last look, and then nothing looked again until the page asked,
     * so a restart that ended in the meantime was seen by nobody once more. A look the return does run replaces this one
     * at its end (Rules.selfLookAfter), as every look's end does.
     */
    fun selfLookAtReturn(refusingSince: Long, screen: Screen, visible: Boolean): Long? =
        if (selfLookNow(refusingSince, screen, visible)) SELF_LOOK_MS else null

    /**
     * Does a re-check's [Recheck.WAIT] put the waiting screen up now? Only in place of the page: another screen
     * has its own way on (the waiting screen already, "not answering", the sign-in, the address form), and a
     * start that is choosing ([connecting]) opens what it chooses.
     */
    fun recheckWaitNow(screen: Screen, connecting: Boolean): Boolean = !connecting && screen == Screen.WEB

    /**
     * The waiting screen's second button, "Sign in": shown only while the last look at the outside address said
     * the sign-in has ended ([lastOutside], Rules.authCheck). It does at once what the give-up would do
     * (Rules.waitingGivesUp), so a start on another network with the sign-in ended no longer means two minutes of
     * "starting again" before the sign-in can be reached.
     */
    fun signInButton(lastOutside: Auth?): Boolean = lastOutside == Auth.SIGNED_OUT

    const val SIGN_IN_OUTSIDE = "התחבר מבחוץ · Sign in"

    /**
     * Does the waiting screen's "Sign in" act now? Only from the waiting screen, and not while a look runs
     * ([connecting]), as Retry does nothing then (Rules.waitingStep): a tap during a retry's look opened the outside
     * address, and the look's end put the waiting screen back over it, also over the sign-in screen while the owner
     * was in the browser.
     */
    fun waitingSignInNow(screen: Screen, connecting: Boolean): Boolean = screen == Screen.WAITING && !connecting

    /**
     * A look ends with nothing to open: does it put the waiting screen up? Only in place of the screen the look left up
     * ([screen] is the one shown now): the waiting screen, which a retry keeps up while it looks, or the look's own
     * "CineHarbor…" message. Something that took its place meanwhile (a sign-in that came back, "not answering", the
     * sign-in screen) stays. It used to ask whether a waiting ran instead of what is shown: a look that was no retry
     * while a waiting's two minutes still ran (a page a retry opened, still loading, and a yes to the setup question)
     * left its own message up for good, with no button; and a plain start's end put the waiting screen over a page a
     * sign-in had opened while it looked.
     */
    fun lookEndWaits(screen: Screen): Boolean = screen == Screen.WAITING || screen == Screen.MESSAGE

    /**
     * Must a re-check also look at the outside address? Only when home refused or was slow while the page is on
     * home: that is CineHarbor restarting (or busy) at home, or another network with some device at the home
     * address (one that refuses, or one that takes the connection and hangs, or a slow proxy), and only the
     * outside address tells the two apart (as at a start).
     */
    fun recheckAsksRemote(lan: Probe, onLan: Boolean): Boolean = onLan && (lan == Probe.REFUSED || lan == Probe.SLOW)

    /**
     * [onLan]: the page is on the home address now. [remoteStatus]: the status of the look at the outside
     * address (Rules.recheckAsksRemote), null when it was not asked or got no answer. Home answering moves the
     * page home; home silent moves it outside. Home refusing or slow moves the page outside only when CineHarbor
     * answers there (some other device holds the home address on this network: the page left on it used to
     * stay for good); anything else is CineHarbor restarting or busy at home, and the page stays where it is.
     */
    fun recheckChoice(lan: Probe, onLan: Boolean, remoteStatus: Int?): Recheck = when (lan) {
        Probe.UP -> if (onLan) Recheck.STAY else Recheck.TO_LAN
        Probe.SILENT -> if (onLan) Recheck.TO_REMOTE else Recheck.STAY
        Probe.REFUSED, Probe.SLOW -> if (onLan && remoteStatus == 200) Recheck.TO_REMOTE else Recheck.STAY
    }

    /** What a failed load of the page (a network error, no HTTP answer) does. */
    enum class LoadError { WAIT, TO_REMOTE, OFFLINE }

    /**
     * [onBase]: the page that failed is on the address in use; [baseIsRemote]: that address is the outside
     * one; [description]: the WebView's text for the error (such as `net::ERR_CONNECTION_REFUSED`).
     */
    fun loadError(onBase: Boolean, baseIsRemote: Boolean, hasRemote: Boolean, description: String?): LoadError = when {
        !onBase || baseIsRemote -> LoadError.OFFLINE
        // The Mac refused or cut the load: CineHarbor is restarting at home, not "left home".
        description != null && REFUSED_LOADS.any { description.contains(it) } -> LoadError.WAIT
        hasRemote -> LoadError.TO_REMOTE
        else -> LoadError.OFFLINE
    }

    private val REFUSED_LOADS = listOf("ERR_CONNECTION_REFUSED", "ERR_CONNECTION_RESET", "ERR_EMPTY_RESPONSE")

    /** Does an HTTP error of the page's own load (its main frame on the address in use) show the waiting screen? */
    fun httpErrorWaits(status: Int, mainFrameOfBase: Boolean, screen: Screen): Boolean =
        mainFrameOfBase && screen == Screen.WEB && originDown(status)

    /**
     * Cloudflare's answers when it cannot reach CineHarbor on the Mac (502 to 504, and its own 520 to 530).
     * They used to stay on the screen as Cloudflare's error page, which never tries again.
     */
    fun originDown(status: Int): Boolean = status in 502..504 || status in 520..530

    /** The waiting screen tries again this often, and gives up after this long. */
    const val WAITING_RETRY_MS = 5_000L
    const val WAITING_LIMIT_MS = 2 * 60_000L

    /** When the waiting began: [since] when it already runs (0: it does not), else [now]. */
    fun waitingSince(since: Long, now: Long): Long = if (since == 0L) now else since

    /** Has the waiting lasted two minutes? [since] 0: no waiting runs. */
    fun waitingOver(since: Long, now: Long): Boolean = since != 0L && now - since >= WAITING_LIMIT_MS

    /** The waiting screen's next step. */
    enum class WaitStep {
        /** Nothing now: the app is away (its return takes the step), or a look already runs (it ends in one). */
        LATER,
        /** Two minutes are over: Rules.waitingGivesUp. */
        GIVE_UP,
        /** Look again (connect), and wait again if CineHarbor still does not answer. */
        RETRY,
    }

    /**
     * The waiting screen kept trying, and gave up after two minutes, also while the app was in the background;
     * the give-up can open the outside address, whose sign-in then brought the browser in front of whatever the
     * owner was using. Now it acts only while the app is in front ([inFront]); away, nothing is pending, and
     * the return takes the step. [connecting]: a look already runs (Retry was tapped). [over]: Rules.waitingOver.
     */
    fun waitingStep(inFront: Boolean, connecting: Boolean, over: Boolean): WaitStep = when {
        !inFront || connecting -> WaitStep.LATER
        over -> WaitStep.GIVE_UP
        else -> WaitStep.RETRY
    }

    /** What the waiting screen does when its two minutes are over. */
    enum class GiveUp {
        /** The "not answering" screen (Retry, Change address). */
        OFFLINE,
        /** The outside address, which brings Cloudflare's sign-in up. */
        SIGN_IN,
    }

    /**
     * [lastOutside]: what the last look at the outside address during the waiting said about the sign-in
     * (Rules.authCheck), null when it was not asked.
     */
    fun waitingGivesUp(lastOutside: Auth?): GiveUp = if (lastOutside == Auth.SIGNED_OUT) GiveUp.SIGN_IN else GiveUp.OFFLINE

    /** A page opened on a slow home gets this long to finish loading before the waiting screen comes. */
    const val SLOW_LOAD_MS = 20_000L

    /**
     * Does a page opened on [address] get the twenty-second limit? Every page opened on the home address ([lan]),
     * unless the opening was decided by a look that had just found CineHarbor up there ([homeAnswered]). A home
     * that takes the connection and never answers leaves an empty page for good (no load error, no page finished,
     * and the page's own script never runs to ask the app to look again). Only a start was limited, and only when
     * home was slow: a page opened again with no look (after Android ended the process or recreated the screen,
     * or after its renderer was lost) had none.
     */
    fun slowLoadLimited(address: String, lan: String?, homeAnswered: Boolean): Boolean =
        !homeAnswered && lan != null && lan.isNotBlank() && same(address.lowercase(), lan.trim().lowercase())

    /** A start's look found CineHarbor at home, and the start opens home: its page needs no limit. */
    fun startFoundHome(choice: Start, lan: Probe?): Boolean = choice == Start.LAN && lan == Probe.UP

    /**
     * The limit is due: the waiting screen replaces the page. [armedAt]: when the page was opened (0: no limit,
     * or the page finished loading on its address). [samePage]: the WebView is still the one the limit was for.
     * Only while the page is the screen: a load error, the sign-in or the address form already took over.
     */
    fun slowLoadWaits(armedAt: Long, now: Long, screen: Screen, samePage: Boolean): Boolean =
        armedAt != 0L && samePage && screen == Screen.WEB && now - armedAt >= SLOW_LOAD_MS

    /**
     * Why the waiting screen is up: CineHarbor restarting (home refuses, Cloudflare cannot reach it), or home has not
     * answered yet ([WaitReason.SLOW]: slow to answer, or not answering at all).
     */
    enum class WaitReason { RESTARTING, SLOW }

    /**
     * The reason, by the last look at home ([lan]): a slow home, and a silent one with only home saved ([hasRemote]
     * false: nothing outside said anything), have not answered yet; anything else keeps the old words (with an outside
     * address saved, a silent home at a retry is Cloudflare saying the Mac is down).
     */
    fun waitReason(lan: Probe?, hasRemote: Boolean): WaitReason =
        if (lan == Probe.SLOW || (lan == Probe.SILENT && !hasRemote)) WaitReason.SLOW else WaitReason.RESTARTING

    fun waitingTitle(reason: WaitReason): String = if (reason == WaitReason.SLOW) WAITING_SLOW_TITLE else WAITING_TITLE

    fun waitingText(reason: WaitReason): String = if (reason == WaitReason.SLOW) WAITING_SLOW_TEXT else WAITING_TEXT

    // The words of the waiting screen and of the "not answering" title. Android lays a line out by its first
    // strong letter, so every Hebrew line begins with a Hebrew word, or with a right-to-left mark (U+200F).
    const val WAITING_TITLE = "רגע, CineHarbor מופעל מחדש…"
    const val WAITING_TEXT = "זה לוקח כמה שניות, והאפליקציה חוזרת לבד.\nCineHarbor is starting again. This takes a few seconds."
    // One text for a home slow to answer and one that has not answered at all: "home is slow" was untrue for the second.
    const val WAITING_SLOW_TITLE = "רגע, הבית עדיין לא עונה…"
    const val WAITING_SLOW_TEXT = "האפליקציה מנסה שוב כל כמה שניות.\nHome has not answered yet. The app tries again every few seconds."
    const val RETRY = "נסה שוב · Retry"
    const val OFFLINE_TITLE = "\u200FCineHarbor לא עונה"

    // ---------- a move between home and outside, and a shared link ----------

    /** What a move to the other address does, by the screen that is up. */
    enum class Move {
        /** The page is shown: load the same path on the new address, in place. */
        LOAD_HERE,
        /** A screen that says the page is not there: open the page again, on the new address. */
        OPEN_PAGE,
        /** Only remember the new address; the screen stays. */
        BASE_ONLY,
        /** Nothing: a start is choosing an address, or the owner is answering a question. */
        NOTHING,
    }

    /**
     * A move used to load the new address into the WebView whatever the screen, also into the one hidden
     * behind "not answering" or the sign-in screen: the screen stayed, and nothing showed the page. Now the
     * page comes back where it was not there. The sign-in screen gives way only to a move home ([toLan]),
     * where no sign-in is needed; outside, the sign-in is still wanted. While a start is choosing
     * ([connecting]: also a retry of the waiting screen, which keeps that screen up while it looks) or the
     * owner types an address (or answers a question), the move is left to them: the start opens what it
     * chooses, so a move now would only be undone by it.
     */
    fun onMove(screen: Screen, toLan: Boolean, connecting: Boolean): Move = if (connecting) Move.NOTHING else when (screen) {
        Screen.WEB -> Move.LOAD_HERE
        Screen.OFFLINE, Screen.WAITING -> Move.OPEN_PAGE
        Screen.SIGNIN -> if (toLan) Move.OPEN_PAGE else Move.BASE_ONLY
        Screen.BLANK, Screen.MESSAGE, Screen.SETUP -> Move.NOTHING
    }

    /**
     * May a shared link open its search now? Only while the page is the screen. Behind a native screen it
     * would load into the hidden WebView and be used up unseen; it waits instead for the next page that opens.
     */
    fun shareNow(screen: Screen): Boolean = screen == Screen.WEB

    /** A shared text (`ACTION_SEND`), as read. */
    sealed class Shared {
        /** No text, or only spaces: nothing to search for. */
        object None : Shared()
        /** The text, trimmed. */
        data class Text(val text: String) : Shared()
        /** The read threw ([why]: the failure's class): ignored, one log line. */
        data class Unreadable(val why: String) : Shared()
    }

    /**
     * Reads a shared text through [read] (the activity's `getStringExtra(EXTRA_TEXT)`), inside a try. The activity takes
     * shares from any app, and one whose extras hold a class the app does not have throws at that read (on Android 12
     * and older the first read of an extra opens the whole Bundle); outside a try that stopped the app, the door the
     * install answer's read closed for its own extras. Such a share is [Shared.Unreadable]: one log line, ignored.
     */
    fun readShared(read: () -> String?): Shared = try {
        val t = read()?.trim().orEmpty()
        if (t.isEmpty()) Shared.None else Shared.Text(t)
    } catch (e: Exception) {
        Shared.Unreadable(e.javaClass.simpleName)
    }

    // ---------- the "playing on TV" notification ----------

    /** One poll's answer: an item plays, Core said nothing plays, or no answer that could be read. */
    enum class Poll { ITEM, EMPTY, FAILED }

    /** What the notification does after a poll. */
    enum class PollStep {
        /** Show the item (the real state). */
        SHOW,
        /** Nothing plays for now: the last item, as "loading" (between two titles). */
        WAITING_CARD,
        /** Leave the card as it is. */
        KEEP,
        /** No answer from home for a while: the last item, paused, with "No answer from home". */
        STALE,
        /** The end: the notification goes away. */
        END,
    }

    /** Failed polls in a row, and for how long, before the card says "No answer from home" (both needed). */
    const val STALE_AFTER_FAILS = 2
    const val STALE_AFTER_MS = 20_000L
    /** Nothing but failed polls for this long ends the notification. */
    const val FAILING_END_MS = 5 * 60_000L
    /** Failed polls in a row before the other saved address is tried. */
    const val OTHER_AFTER_FAILS = 2
    /** The poll's period, and how long nothing may play before the end (between two episodes: longer). */
    const val POLL_SECONDS = 5
    const val EMPTY_END_SECONDS = 60
    const val EMPTY_END_BETWEEN_EPISODES_SECONDS = 180

    /**
     * Counts the notification's poll answers and says what to do after each. Failed polls used to count for
     * nothing: the card stayed "playing" for as long as home did not answer (left home still on the home
     * address, a sign-in that ended, Core down). Now they count, by number and by time ([now] is the time of
     * the answer, on a clock that never goes back): two in a row that have lasted 20 s turn the card stale (a
     * restart of CineHarbor on the Mac, refused for a few seconds, does not), and 5 minutes of nothing but
     * failures end it. Any readable answer, an empty one too, ends the failing streak. Poll thread only.
     */
    class PollTracker {
        var emptyInRow = 0
            private set
        var failedInRow = 0
            private set
        /** When the current streak of failed polls began, or null when the last answer was readable. */
        var failingSince: Long? = null
            private set
        /** The card shows "No answer from home" now. */
        var stale = false
            private set

        fun answer(a: Poll, now: Long, betweenEpisodes: Boolean): PollStep {
            if (a == Poll.FAILED) {
                failedInRow++
                val since = failingSince ?: now.also { failingSince = it }
                return when {
                    now - since >= FAILING_END_MS -> PollStep.END
                    failedInRow >= STALE_AFTER_FAILS && now - since >= STALE_AFTER_MS -> {
                        stale = true
                        PollStep.STALE
                    }
                    else -> PollStep.KEEP
                }
            }
            // Home answered: the failing streak is over, and a stale card shows the real state again.
            failedInRow = 0
            failingSince = null
            val wasStale = stale
            stale = false
            if (a == Poll.ITEM) {
                emptyInRow = 0
                return PollStep.SHOW
            }
            emptyInRow++
            val limit = if (betweenEpisodes) EMPTY_END_BETWEEN_EPISODES_SECONDS else EMPTY_END_SECONDS
            return when {
                emptyInRow * POLL_SECONDS >= limit -> PollStep.END
                emptyInRow == 2 || wasStale -> PollStep.WAITING_CARD
                else -> PollStep.KEEP
            }
        }
    }

    /**
     * The saved address that is not [base], or null when there is no other one. A [base] that is neither
     * saved address (the addresses changed since) gets the outside one, which works from anywhere. A blank value
     * counts as not saved, as in every other address check of the app (an old setup link could save one).
     */
    fun otherBase(base: String, lan: String?, remote: String?): String? {
        val b = base.trimEnd('/')
        val l = lan?.trimEnd('/')?.takeIf { it.isNotBlank() }
        val r = remote?.trimEnd('/')?.takeIf { it.isNotBlank() }
        val other = when (b) {
            l -> r
            r -> l
            else -> r ?: l
        }
        return other?.takeIf { it != b }
    }

    /**
     * Where the next poll goes. After two failures in a row, the other saved address and [base] in turn: the
     * phone may have left home (or come back) while the app was closed, and nobody told the notification; or
     * CineHarbor is only restarting, and [base] answers again. The caller keeps the other one when it answers.
     */
    fun pollAddress(base: String, lan: String?, remote: String?, failedInRow: Int): String =
        if (failedInRow >= OTHER_AFTER_FAILS && failedInRow % 2 == 0) otherBase(base, lan, remote) ?: base else base

    private fun same(a: String?, b: String?): Boolean = a != null && b != null && a.trimEnd('/') == b.trimEnd('/')

    /**
     * The page tells the app that something plays: start the notification? Only when none runs, or one runs
     * on another address. The page may call often (it says so again while something plays); a running card on
     * the same address costs nothing then.
     */
    fun startNeeded(alive: Boolean, aliveBase: String?, base: String?): Boolean = !alive || !same(aliveBase, base)

    /** The request code of Android's "allow notifications?" question (Android 13+). */
    const val NOTIFICATION_REQUEST = 7

    /**
     * Android's answer to that question. A yes used to start nothing: the page tells the app only when its
     * list of TVs changes, so the card stayed away for the whole film. Now a yes starts it at once. A
     * question dismissed (no answer at all) or a no starts nothing.
     */
    fun startAfterAnswer(requestCode: Int, granted: List<Boolean>): Boolean =
        requestCode == NOTIFICATION_REQUEST && granted.isNotEmpty() && granted.all { it }

    /** What a start of the notification service asks. */
    enum class StartKind {
        /** Show the card (the page says something plays, or the owner just allowed notifications). */
        SHOW,
        /** Only a new address for the running poll (ACTION_BASE). */
        ADDRESS,
        /** A button of the card (ACTION_CONTROL). */
        BUTTON,
    }

    /**
     * A start that finds no poll running (no card, or the card just ended): does it end the service, with its own
     * start id? Only a start that shows the card begins a poll; an address or a button has nothing to act on.
     * The end of a card stops the service only with the newest start it has seen, so a start the page sent as
     * the card ended (it was lost: the card ended while the TV played) runs on the same service and the card
     * goes on; an address or a button that comes in that moment must then end the service itself, or it would
     * stay with no card and no poll.
     */
    fun startEndsWithoutPoll(kind: StartKind): Boolean = kind != StartKind.SHOW

    /** What a start that shows the card does, once it has asked Android for the foreground. */
    enum class CardStart {
        /** No poll runs, or the one that runs decided to end: a new one (the older one's end then does nothing). */
        NEW_POLL,
        /** The poll that runs goes on: the page said again that something plays. */
        SAME_POLL,
        /** Android refused the foreground: the service ends, poll and all, with no crash. */
        END,
    }

    /**
     * [foreground]: Android put the card in the foreground (on Android 12 and later a start that arrives while the
     * app is away may be refused; the refusal used to stop the app). [running]: a poll runs; [pollEnded]: it has
     * decided to end, and its end is posted. A refused card ends: the page tells the app again every 30 s while
     * something plays, so the card comes back when Android allows it.
     */
    fun cardStart(foreground: Boolean, running: Boolean, pollEnded: Boolean): CardStart = when {
        !foreground -> CardStart.END
        !running || pollEnded -> CardStart.NEW_POLL
        else -> CardStart.SAME_POLL
    }

    /** The page moved to [base]: tell a running notification, when it polls another address. */
    fun tellNeeded(alive: Boolean, aliveBase: String?, base: String?): Boolean = alive && base != null && !same(aliveBase, base)

    // ---------- the sign-in outside home ----------

    /** What one plain request to the outside address says about the Cloudflare sign-in. */
    enum class Auth {
        /** CineHarbor answered: the sign-in is good. */
        OK,
        /** Cloudflare sends the request to its sign-in: the sign-in has ended. */
        SIGNED_OUT,
        /** Anything else (an error page while CineHarbor restarts, no answer at all): it says nothing. */
        UNKNOWN,
    }

    /**
     * Reads the answer to `GET <remote>/api/health`, asked with the app's cookie and without following
     * redirects. [status] is null when no answer came. Only a redirect to Cloudflare's sign-in site, or a 401,
     * means signed out; an answer that did not come, or an error page, has told us nothing (a sign-in screen
     * opened on a guess would send the owner to the browser for nothing).
     */
    fun authCheck(status: Int?, location: String?): Auth = when {
        status == 200 -> Auth.OK
        status == 401 -> Auth.SIGNED_OUT
        status != null && status in 300..399 && isSignInSite(looseHost(location)) -> Auth.SIGNED_OUT
        else -> Auth.UNKNOWN
    }

    /** Cloudflare's sign-in site for a team: `<team>.cloudflareaccess.com`. */
    private fun isSignInSite(host: String?): Boolean = host != null && host.lowercase().endsWith(".cloudflareaccess.com")

    /**
     * The host of an address that may not be strictly well-formed (a redirect address can carry characters
     * java.net.URI refuses): URI first, then the text between "://" and the next "/", "?", "#" or ":".
     */
    private fun looseHost(url: String?): String? {
        if (url.isNullOrEmpty()) return null
        hostOf(url)?.let { return it }
        return Regex("^[A-Za-z][A-Za-z0-9+.-]*://(?:[^/?#@]*@)?([^/?#:]+)").find(url)?.groupValues?.get(1)
    }

    /** What a signed-out check does. */
    enum class SignIn {
        NOTHING,
        /** The sign-in screen, and the sign-in in the browser (as for a page that reaches Cloudflare's sign-in). */
        BROWSER,
        /** The owner chose "Sign in here": the page again, so that Cloudflare's sign-in shows inside the app. */
        IN_APP,
    }

    /** When the browser sign-in opens, once the sign-in screen is up. */
    enum class BrowserSignIn {
        OPEN,
        /** The app is in the background: at its next return. */
        AT_RETURN,
    }

    /**
     * A move or a retry made behind the app's back can reach Cloudflare's sign-in. Opening the browser then
     * brought it in front of whatever the owner was using (Android 7 to 9), or was refused (10 and newer) and
     * left a sign-in screen whose browser never came. Only an app in front opens it.
     */
    fun browserSignIn(inFront: Boolean): BrowserSignIn = if (inFront) BrowserSignIn.OPEN else BrowserSignIn.AT_RETURN

    /**
     * At the return: open the browser sign-in that was asked for while away ([asked]), only while the sign-in
     * screen is still up (the page may have come back meanwhile: a move home, a sign-in that came back).
     */
    fun browserAtReturn(asked: Boolean, screen: Screen): Boolean = asked && screen == Screen.SIGNIN

    /** For this long after a sign-in came back from the browser, Cloudflare's answers do not send the owner back. */
    const val LOGIN_GRACE_MS = 60_000L

    /**
     * A signed-out check came back (on the main thread, [now] and [loginAt] on the same clock). Act only while
     * the app is in front ([inFront]: the browser cannot be brought up from the background, and the check runs
     * again at the next resume), the page is the screen and still on the outside address ([onRemote]: it may
     * have moved home while the check ran), and not within a minute of a sign-in coming back. While the
     * sign-in screen is up nothing happens: the owner has its buttons, and coming back from the browser
     * without signing in must not open the browser again at every resume. Only CineHarbor's own page
     * ([pageOnBase]) is acted on: with "Sign in here" the WebView shows Cloudflare's sign-in itself, and the
     * owner, back from his mail with the code, was in the middle of it; it used to be loaded again under his
     * fingers at every return.
     */
    fun openSignIn(inFront: Boolean, auth: Auth, screen: Screen, onRemote: Boolean, pageOnBase: Boolean, loginHere: Boolean, now: Long, loginAt: Long): SignIn = when {
        !inFront || auth != Auth.SIGNED_OUT || screen != Screen.WEB || !onRemote || !pageOnBase -> SignIn.NOTHING
        now - loginAt <= LOGIN_GRACE_MS -> SignIn.NOTHING
        loginHere -> SignIn.IN_APP
        else -> SignIn.BROWSER
    }

    /** No browser sign-in waits for its link (the saved mark is cleared, or was never set). */
    const val SIGN_IN_NOT_ASKED = 0L

    /** How long after the browser was opened for a sign-in its link (cineharbor://auth) is taken. */
    const val AUTH_LINK_WINDOW_MS = 15 * 60_000L

    /**
     * Is a cineharbor://auth link taken now? Any page or chat can send one, and it replaced the owner's good
     * sign-in at once. Now only within 15 minutes after the app opened the browser to sign in ([askedAt], kept in
     * the saved settings so that it survives the app being ended while the browser is in front; on the clock
     * since the phone started, [now] on the same clock), and once: taking it clears the mark
     * ([SIGN_IN_NOT_ASKED]). A mark that lies ahead of [now] counts for nothing: a mark left from before the phone
     * restarted, while the new clock is shorter than it. Once the new clock reaches such a mark, it counts again for
     * fifteen minutes; the clock alone cannot tell (it needs a browser opened with no link back, then a restart).
     */
    fun authLinkAccepted(askedAt: Long, now: Long): Boolean =
        askedAt != SIGN_IN_NOT_ASKED && now >= askedAt && now - askedAt <= AUTH_LINK_WINDOW_MS

    /**
     * The page's "look again" (its requests keep failing) runs a check at most this often. The page paces itself: it
     * asks every 30 s by its own clock while its looks fail. The app took an ask on its main thread a few milliseconds
     * later or sooner each time, and with a limit of 30 s an ask that came a moment short of it was dropped; the next
     * one it took then came a minute after the last, more than the 45 s after which home's refusing minute starts anew
     * (Rules.REFUSING_LAPSE_MS), so the waiting screen could fail to come while only the page asked. This limit sits
     * below the page's own 30 s and only stops a page that asks far more often than it should.
     */
    const val PAGE_RECHECK_MS = 25_000L

    /** [last]: when the page's last "look again" ran, 0 for never; times on a clock that never goes back. */
    fun pageRecheckDue(last: Long, now: Long): Boolean = last == 0L || now - last >= PAGE_RECHECK_MS

    // ---------- the WebView's life ----------

    /** What to do when a WebView's renderer process crashed or was killed by Android. */
    enum class RendererGone {
        /** A WebView that was already replaced, or one hidden behind a native screen: only throw it away. */
        DROP_OLD,
        /** The page on screen: a new WebView on the same page. */
        RELOAD,
        /** The page on screen, with the app out of sight: the same page again when the app comes back. */
        RELOAD_AT_RETURN,
        /** The page on screen keeps crashing: stop on the "not answering" screen (its Retry starts again). */
        SHOW_OFFLINE,
    }

    /** Crashes of the shown page counted together, and how many of them stop the reloading. */
    const val CRASH_WINDOW_MS = 5 * 60_000L
    const val CRASHES_TO_STOP = 3

    /**
     * [isCurrent]: the crashed WebView is the activity's current one; [screen]: what is shown now (the current
     * WebView can be hidden behind a native screen, such as the sign-in one while the browser is in front,
     * which is when Android kills renderers most). [visible]: the app is on the screen (between onStart and
     * onStop). [didCrash]: the renderer crashed, rather than being ended by Android to free memory.
     * [earlierCrashes]: the times of the shown page's earlier real crashes. A page that crashes on every load
     * would otherwise reload for ever.
     */
    fun rendererGone(isCurrent: Boolean, screen: Screen, visible: Boolean, didCrash: Boolean, earlierCrashes: List<Long>, now: Long): RendererGone = when {
        !isCurrent || screen != Screen.WEB -> RendererGone.DROP_OLD
        // Out of sight ([visible] false): Android ends renderers then to free memory, and a new one made at once
        // was ended again, three times ending on "not answering" while home was fine. The page waits for the
        // return instead (Rules.reopenAtReturn), so nothing loads in the background and no loop can run there.
        !visible -> RendererGone.RELOAD_AT_RETURN
        // Only real crashes ([didCrash]) make a page that keeps crashing: Rules.countsAsCrash.
        didCrash && recentCrashes(earlierCrashes, now).size + 1 >= CRASHES_TO_STOP -> RendererGone.SHOW_OFFLINE
        else -> RendererGone.RELOAD
    }

    /**
     * Does this loss count toward the three-in-five-minutes stop? Only a real crash of the shown page; a renderer
     * Android ended to free memory says nothing about the page.
     */
    fun countsAsCrash(what: RendererGone, didCrash: Boolean): Boolean = didCrash && what != RendererGone.DROP_OLD

    /**
     * The app comes back: the path of the page thrown away while it was away, to open again, or null. Only while
     * the page is still the screen and no page is there: a start that chose meanwhile (a share, a setup link)
     * has put up its own screen, or its own page.
     */
    fun reopenAtReturn(screen: Screen, hasPage: Boolean, path: String?): String? =
        if (screen == Screen.WEB && !hasPage) path else null

    /**
     * The page's address to keep across a recreation of the activity: the page shown ([pageUrl]), or the one
     * thrown away while the app was away ([reopenPath] on [base]), which has no WebView to ask. Nothing behind
     * a native screen.
     */
    fun pageToSave(screen: Screen, pageUrl: String?, base: String?, reopenPath: String?): String? = when {
        screen != Screen.WEB -> null
        pageUrl != null -> pageUrl
        base != null && reopenPath != null -> base.trimEnd('/') + reopenPath
        else -> null
    }

    /** The crash times still inside the window, to keep for the next crash. */
    fun recentCrashes(times: List<Long>, now: Long): List<Long> = times.filter { now - it < CRASH_WINDOW_MS }

    /**
     * May a call through the bridge act? Only from the page on screen ([fromShownPage]: the call came from
     * the WebView the activity shows now, not one it replaced) and only while that page is on one of the
     * home addresses ([pageIsOurs]).
     */
    fun bridgeAllowed(fromShownPage: Boolean, pageIsOurs: Boolean): Boolean = fromShownPage && pageIsOurs

    /**
     * Is the page at [url] on one of the saved addresses, by scheme, host and port (a port left out is the
     * scheme's own)? Only such a page gets the bridge. It used to be the host alone, with Cloudflare's hosts:
     * a page on another port of the Mac, on the same host over http, or on Cloudflare's pages could read the
     * app's log, start its install and change its saved addresses. Those pages still open inside the app. The
     * saved values are read as they are, as every other reader reads them: an outside address saved with http://
     * on a public name with no port of its own (or port 80 or 443) is written back as https:// once, at start, and one
     * with another port of its own stays http (Rules.savedRemoteFixed); every saved plain address is kept in the
     * app's one form (Rules.savedAddressFixed).
     */
    fun onSavedAddress(url: String?, lan: String?, remote: String?): Boolean {
        val page = parse(url) ?: return false
        return listOfNotNull(lan, remote).any { saved -> parse(saved.trim().trimEnd('/'))?.let { sameOrigin(page, it) } == true }
    }

    private fun sameOrigin(a: URI, b: URI): Boolean {
        val sa = a.scheme?.lowercase() ?: return false
        val ha = a.host ?: return false
        return sa == b.scheme?.lowercase() && ha.equals(b.host ?: return false, ignoreCase = true) && portOf(a, sa) == portOf(b, sa)
    }

    private fun portOf(u: URI, scheme: String): Int = when {
        u.port != -1 -> u.port
        scheme == "https" -> 443
        scheme == "http" -> 80
        else -> -1
    }

    /**
     * After Android recreated the activity (font or display size, language, process death): the path to
     * open again on [savedBase], or null to start as usual (connect). Only when that address is still one
     * of the saved ones and the saved page is on it, so a page is never reopened on an address the owner
     * has since changed, or on the sign-in site.
     */
    fun restorePage(savedBase: String?, savedUrl: String?, lan: String?, remote: String?): String? {
        val b = savedBase?.trimEnd('/') ?: return null
        if (b != lan?.trimEnd('/') && b != remote?.trimEnd('/')) return null
        val page = parse(savedUrl) ?: return null
        val home = parse(b) ?: return null
        val same = page.host != null &&
            page.scheme.equals(home.scheme, ignoreCase = true) &&
            page.host.equals(home.host, ignoreCase = true) &&
            page.port == home.port
        return if (same) pathOf(savedUrl, b) else null
    }

    // ---------- the app's own update ----------

    /** What the page's Update button does now. */
    enum class UpdateTap {
        /** The checked file is on the phone: install it. */
        INSTALL,
        /** The quiet download is running: remember the tap, and install when it ends. */
        AFTER_DOWNLOAD,
        /** A newer app is known but not downloaded: download it, then install. */
        DOWNLOAD_THEN_INSTALL,
        /** Nothing known yet: look for a newer app (it downloads quietly). */
        CHECK,
    }

    /**
     * A tap while the quiet download runs used to start a second download, which returned at once, and then
     * an install that found no file: the tap was lost. [downloading] is read before [hasReady] by the
     * caller, so a download that ends between the two reads is still seen as one of the two.
     */
    fun updateTap(hasReady: Boolean, downloading: Boolean, hasLatest: Boolean): UpdateTap = when {
        hasReady -> UpdateTap.INSTALL
        downloading -> UpdateTap.AFTER_DOWNLOAD
        hasLatest -> UpdateTap.DOWNLOAD_THEN_INSTALL
        else -> UpdateTap.CHECK
    }

    /** What happens to a waiting Update tap when a download ends. */
    enum class DownloadEnd {
        /** No tap waits, or another download still runs (its own end decides). */
        NOTHING,
        /** The checked file is there: install it, as the tap asked. */
        INSTALL,
        /** The download failed: the tap is dropped (logged), the next tap starts again. */
        FORGET,
    }

    fun downloadEnded(tapWaiting: Boolean, downloading: Boolean, hasReady: Boolean): DownloadEnd = when {
        !tapWaiting || downloading -> DownloadEnd.NOTHING
        hasReady -> DownloadEnd.INSTALL
        else -> DownloadEnd.FORGET
    }

    /**
     * A new file of its own in [dir] for one download of the app [code] (made empty here). After a recreation
     * the old activity's download can still run while the new one starts its own: with one shared
     * `download.tmp`, one could rename a checked file that the other was still writing into.
     */
    fun downloadFile(dir: java.io.File, code: Long): java.io.File = java.io.File.createTempFile("cineharbor-$code-", ".tmp", dir)

    /** How long a started install may wait for Android's answer before another one may start. */
    const val INSTALL_ANSWER_WAIT_MS = 2 * 60_000L

    /**
     * Is an install still waiting for Android's answer? [startedAt] is 0 when none was started (or its answer
     * came), else the time it started on a clock that never goes back (time since the phone started). The
     * answer can be lost for good (on Android 14+ an answer that would open the app from the background can
     * be blocked): it then blocks the Update button for two minutes, not for the life of the screen.
     */
    fun installBusy(startedAt: Long, now: Long): Boolean =
        startedAt != 0L && now >= startedAt && now - startedAt < INSTALL_ANSWER_WAIT_MS

    /**
     * Android asks "install this update?": show its question now? Only for an install the owner tapped
     * ([tapped]) on this same screen. An answer that arrives at a new activity no longer knows whether the
     * install was tapped or automatic, and an automatic install never pops the question up by itself.
     */
    fun popConfirm(tapped: Boolean, answerInNewActivity: Boolean): Boolean = tapped && !answerInNewActivity


    /**
     * Is this "install status" the answer to the install the app committed? The activity is exported, so any
     * app on the phone can send it one, with an Intent of its own choosing to start. Only an answer for the
     * session the app committed ([pendingSession], 0 while none is made) while that install still waits
     * ([startedAt] not 0) is acted on. A late answer counts while no other install started (the session is the
     * same). A new screen committed nothing (its session and start time are 0), so it acts on none: a separate
     * "new screen" input could never decide anything, and was dropped.
     */
    fun installAnswerOurs(pendingSession: Int, startedAt: Long, answerSession: Int): Boolean =
        startedAt != 0L && pendingSession != 0 && answerSession == pendingSession

    /**
     * Is this the final answer of the install Android asked the owner about? Android's question ends the install's
     * waiting (a tap after it starts a new install, Rules.installBusy), so the session's own final answer (the
     * owner's Cancel, or a failure) was not taken by Rules.installAnswerOurs and was logged as another app's,
     * without Android's message. The app remembers the session asked about ([askedSession], 0: none, or its final
     * answer already came) and takes a final answer for it ([final]: anything but "Android wants a tap") once, to
     * log it with Android's message. It changes nothing else.
     */
    fun finalAfterQuestion(askedSession: Int, answerSession: Int, final: Boolean): Boolean =
        final && askedSession != 0 && answerSession == askedSession

    /** An activity that takes an Intent: its component's name, and whether it belongs to the phone's system. */
    data class Handler(val name: String, val system: Boolean)

    /**
     * Android's own "install this update?" question: the action of its Intent (CONFIRM_INSTALL from Android 10,
     * CONFIRM_PERMISSIONS before). No app may declare a system app's place, so only a system one is started.
     */
    private val CONFIRM_ACTIONS = setOf("android.content.pm.action.CONFIRM_INSTALL", "android.content.pm.action.CONFIRM_PERMISSIONS")

    /**
     * The Intent an install answer hands back: the component to start, or null to start nothing. Only the
     * system's install question ([action]) and only a system app among the activities that take it ([handlers]),
     * started by its name: an app that also declares that action is never started, nor offered in a chooser.
     * Among several system apps, the one in the package Android's answer named ([named], only read): the first one
     * listed used to be started, and on a phone with two (a maker's installer next to Android's own) it may not be the
     * one Android meant, so a tapped update could never show the question. When the answer names none, or names an
     * app that is not a system app or does not take the action, the first system app, as before.
     */
    fun confirmTarget(action: String?, handlers: List<Handler>, named: String?): String? {
        if (action !in CONFIRM_ACTIONS) return null
        val system = handlers.filter { it.system }
        val chosen = named?.takeIf { it.isNotEmpty() }?.let { n -> system.firstOrNull { it.name.substringBefore('/') == n } }
        return (chosen ?: system.firstOrNull())?.name
    }

    /**
     * Android's install question, started clean: the package of the system app to start it in, or null to start
     * nothing. The answer's Intent used to be started as it came, with whatever component, selector, data, extras
     * and flags it carried: a forged answer with the right session could start any exported system activity, as
     * the app. Now that Intent is only read. It must have the question's action ([action]), no component
     * ([hasComponent]) and no selector ([hasSelector]), both of which Android follows in place of the action; and
     * the session it names ([confirmSession]) must be the one the app committed ([committedSession], 0: none).
     * The caller then starts an Intent of its own: that action, this package, that session and the new-task flag an
     * activity needs to start another app's screen, nothing else (which is all Android's own question carries).
     * [handlers]: the activities that take the action (Rules.confirmTarget; a [Handler.name] is `package/class`).
     * [named]: the package the question's Intent names, the installer Android means (null: none).
     */
    fun confirmPackage(action: String?, hasComponent: Boolean, hasSelector: Boolean, confirmSession: Int, committedSession: Int, handlers: List<Handler>, named: String?): String? = when {
        hasComponent || hasSelector -> null
        committedSession == 0 || confirmSession != committedSession -> null
        else -> confirmTarget(action, handlers, named)?.substringBefore('/')
    }

    /**
     * What the app reads of Android's question, the Intent an answer hands back for a tap (it is never started): its
     * action, whether it names a component or a selector, the session it names, and the package it names ([named]).
     */
    data class Question(val action: String?, val hasComponent: Boolean, val hasSelector: Boolean, val session: Int, val named: String?)

    /**
     * The reads of one install answer, as the activity makes them from the Intent that reached it: the install's mark
     * (Rules.newInstallToken), Android's status, the session (the app's own extra, else Android's), Android's message,
     * and Android's question (null when the answer carries none).
     */
    interface AnswerReads {
        fun token(): String?
        fun status(): Int
        fun session(): Int
        fun message(): String?
        fun question(): Question?
    }

    /** An install answer, as read. */
    sealed class InstallAnswer {
        /** It does not carry the mark of the install waiting here: not the app's, and nothing else of it was read. */
        object NotOurs : InstallAnswer()
        /**
         * No install waits here (a recreated screen, a new process: the mark lived in the activity that installed), so
         * nothing of it was read: an honest answer that arrives there is not mistaken for one without the mark.
         */
        object NoneWaiting : InstallAnswer()
        /** The app's own answer: what Android said. The rules of the install (Rules.installAnswerOurs and on) then decide. */
        data class Read(val status: Int, val session: Int, val message: String?, val question: Question?) : InstallAnswer()
        /** A read threw ([why]: the failure's class): ignored as a whole, nothing of it is used. */
        data class Unreadable(val why: String) : InstallAnswer()
    }

    /**
     * A new install's mark: 128 random bits from a strong source, as 32 hex digits. It is kept in memory only, and
     * never logged: it is what makes an answer the app's own.
     */
    fun newInstallToken(): String {
        val b = ByteArray(16)
        java.security.SecureRandom().nextBytes(b)
        return b.joinToString("") { "%02x".format(it) }
    }

    /**
     * Does the answer carry exactly the mark of the install waiting here ([expected], null or empty: none waits)?
     * Compared in a time that does not depend on where the two differ.
     */
    fun installTokenOk(expected: String?, carried: String?): Boolean =
        !expected.isNullOrEmpty() && carried != null &&
            java.security.MessageDigest.isEqual(expected.toByteArray(Charsets.UTF_8), carried.toByteArray(Charsets.UTF_8))

    /**
     * Reads an install answer, the mark first. The checks so far looked at an answer's shape, and an app on the phone
     * that learned the session's number could make one of the right shape: a failure that ended the waiting, or a clean
     * question that ended it before Android's own came, so the owner's tap did nothing. Each install now puts a random
     * mark ([expected], made by the install) into the Intent of the PendingIntent it gives Android, next to its session.
     * Android fills its own extras into that Intent and keeps the app's; nobody else can read them. An answer without
     * exactly that mark is not the app's, and nothing else of it is read; with no install waiting here (a new screen,
     * a new process: [expected] null) nothing of it is read at all, and it is [InstallAnswer.NoneWaiting].
     *
     * Every read, the mark first, is inside one try. Any app can send an answer whose extras hold a class the app does
     * not have, or an EXTRA_INTENT that is not an Intent: reading it throws (on Android 12 and older the whole Bundle is
     * read at the first look into it), and a throw there stopped the app. Such an answer is [InstallAnswer.Unreadable]:
     * one log line, and nothing of it is used, so a throw half way through changes nothing either.
     */
    fun readInstallAnswer(expected: String?, reads: AnswerReads): InstallAnswer {
        if (expected.isNullOrEmpty()) return InstallAnswer.NoneWaiting
        return try {
            if (!installTokenOk(expected, reads.token())) InstallAnswer.NotOurs
            else InstallAnswer.Read(reads.status(), reads.session(), reads.message(), reads.question())
        } catch (e: Exception) {
            InstallAnswer.Unreadable(e.javaClass.simpleName)
        }
    }

    /**
     * The one log line of an answer that is ignored ([InstallAnswer.Read], which is acted on: null). Each case says what
     * it is: "without the mark" only when a mark was expected and the answer did not carry it. That line is the one to
     * read first when Update does nothing (it is also what a phone that dropped the app's extras would give); it used to
     * be given also to every honest answer that reached a screen with no install waiting (a silent update's success in
     * the new process, an answer after a recreation), which hid the case that matters among harmless ones.
     */
    fun installAnswerIgnored(a: InstallAnswer): String? = when (a) {
        is InstallAnswer.Read -> null
        InstallAnswer.NotOurs -> "an install answer without the mark of an install waiting here — ignored"
        InstallAnswer.NoneWaiting -> "an install answer reached a screen with no install waiting — ignored"
        is InstallAnswer.Unreadable -> "an install answer that could not be read (${a.why}) — ignored"
    }

    // ---------- the setup link (cineharbor://setup?lan=…&remote=…) ----------

    /** What a setup link asks for, against the saved addresses. Null: nothing to ask (nothing changes). */
    sealed class SetupChange {
        /** Not a plain web address: the link is not used at all, and nothing is asked. */
        object Refused : SetupChange()

        /** Ask the owner first. [lan] / [remote]: the new address, or null when that one stays as it is. */
        data class Ask(val lan: String?, val remote: String?, val firstTime: Boolean) : SetupChange()
    }

    /**
     * Any web page, any browser and any chat can open a setup link, and the app then trusts the addresses in
     * it (the page there gets the bridge: the app's log and its install button). So a link only offers: each
     * value must be a plain address, a blank one keeps the saved value, and one equal to the saved value is
     * left out. Whatever is left is asked ([SetupChange.Ask]); [SetupChange.Ask.firstTime] when nothing was
     * saved before. One value that is not a plain address refuses the whole link.
     */
    fun setupChange(savedLan: String?, savedRemote: String?, linkLan: String?, linkRemote: String?): SetupChange? {
        val newLan = linkLan?.takeIf { it.isNotBlank() }?.let { address(it) ?: return SetupChange.Refused }
        val newRemote = linkRemote?.takeIf { it.isNotBlank() }?.let { address(it) ?: return SetupChange.Refused }
        val lan = newLan?.takeIf { it != sameForm(savedLan) }
        val remote = newRemote?.takeIf { it != sameForm(savedRemote) }
        if (lan == null && remote == null) return null
        return SetupChange.Ask(lan, remote, firstTime = savedLan.isNullOrBlank() && savedRemote.isNullOrBlank())
    }

    /**
     * A home address in the one form the app keeps: `http://` or `https://`, the host and an optional port,
     * in small letters, with no slash at the end. Null for anything else: another scheme, no host, a user
     * name, a path, a query or a fragment, or a port that cannot be.
     */
    fun address(s: String): String? {
        // What cannot be a real address (java.net.URI checks no length): a host has at most 253 characters, each
        // of its labels at most 63. A wall of characters pushed the other address out of the setup question.
        if (s.length > ADDRESS_MAX) return null
        val u = parse(s.trim().trimEnd('/')) ?: return null
        val scheme = u.scheme?.lowercase() ?: return null
        if (scheme != "http" && scheme != "https") return null
        val host = u.host?.lowercase()?.takeIf { it.isNotEmpty() } ?: return null
        if (host.length > HOST_MAX || host.split('.').any { it.length > LABEL_MAX }) return null
        if (u.rawUserInfo != null || !u.rawPath.isNullOrEmpty() || u.rawQuery != null || u.rawFragment != null) return null
        if (u.port != -1 && u.port !in 1..65535) return null
        return "$scheme://$host" + (if (u.port != -1) ":${u.port}" else "")
    }

    /** What a box of the address form holds, read as the app keeps addresses. */
    sealed class FormEntry {
        /** Nothing typed: nothing is saved, nothing is said. */
        object Empty : FormEntry()
        /** Not a plain web address (Rules.address): said on the form, and nothing is saved. */
        object NotAddress : FormEntry()
        /** The address to save, in the one form a setup link saves too; [home]: the Mac's own (`lan`), else `remote`. */
        data class Ok(val address: String, val home: Boolean) : FormEntry()
        /** The box holds what the form put in it: nothing is written, and Continue goes on as it does (a start). */
        object Unchanged : FormEntry()
    }

    /**
     * What Continue saves: [shown] is what the form put in the box (Rules.formShown), [typed] what the box holds now. A
     * box nobody edited (the same after trimming) writes nothing ([FormEntry.Unchanged]): the box was read again as if
     * typed, and the text decided the slot, so a private address saved as the outside one (the released 1.6.1 form saved
     * what was typed there) was written over the home address, and a home address the rule does not call private (an
     * IPv6 address, 100.64.0.0/10, from a hand-made setup link) became an https outside address that cannot open. Only
     * an edited box is read (Rules.formAddress); an empty box saves nothing, as before.
     */
    fun formSave(shown: String, typed: String): FormEntry {
        val t = typed.trim()
        return if (t.isNotEmpty() && t == shown.trim()) FormEntry.Unchanged else formAddress(typed)
    }

    /**
     * The address form's one box: the outside address or the Mac's own, and what is typed decides. It saved exactly
     * what was typed: an outside address typed with http:// then never matched the page Cloudflare redirects to
     * (https://), and the owner's own page got no bridge (no Update button, no TV card); a name beginning with
     * "http" was saved with no scheme at all. Then every value was made https, also the Mac's own http address,
     * which cannot open over https. Now the box goes through Rules.address like a setup link, and:
     * - a host on a private network (Rules.privateHost) is the Mac's own address ([FormEntry.Ok.home]): it keeps the
     *   scheme typed (http:// when none was) and its port;
     * - any other name is the outside address: https:// (typed with no scheme, or with http:// and no port), and a
     *   port 80 that came with http:// (or with no scheme, which means the same plain web port) is dropped: https on
     *   port 80 cannot open. An address typed with http:// and a port of its own (not 80, not 443) stays as typed: a
     *   port speaks one protocol, so nothing redirects it to https (a public name on a port a router forwards, no
     *   Cloudflare), and the released form saved it so. Port 443 speaks https: `http://name:443` is saved as
     *   `https://name`.
     */
    fun formAddress(typed: String): FormEntry {
        val v = typed.trim()
        if (v.isEmpty()) return FormEntry.Empty
        // Read with http when no scheme was typed: the Mac's own address keeps it, an outside one becomes https.
        val schemeTyped = SCHEME.containsMatchIn(v)
        val a = address(if (schemeTyped) v else "http://$v") ?: return FormEntry.NotAddress
        val host = hostOf(a) ?: return FormEntry.NotAddress
        return if (privateHost(host)) FormEntry.Ok(a, home = true) else FormEntry.Ok(outsideForm(a, httpTyped = schemeTyped), home = false)
    }

    private val SCHEME = Regex("^[A-Za-z][A-Za-z0-9+.-]*://")

    /**
     * An outside address ([a] as Rules.address gives it) in the one form the app uses: https, without http's port 80;
     * an http address with a port of its own (not 80, not 443) is kept as it is when http was typed or saved
     * ([httpTyped]). Port 443 speaks https, so `http://name:443` is `https://name`, like port 80: kept as plain http on
     * it, every look got an error for plain http on the https port.
     */
    private fun outsideForm(a: String, httpTyped: Boolean): String {
        val u = URI(a)
        if (u.scheme == "http" && httpTyped && u.port != -1 && u.port != 80 && u.port != 443) return a
        val port = if (u.scheme == "http" && (u.port == 80 || (httpTyped && u.port == 443))) -1 else u.port
        return "https://${u.host}" + (if (port != -1) ":$port" else "")
    }

    /**
     * Is [host] on a private network, so the Mac's own address at home? An address in 10.0.0.0/8, 172.16.0.0/12,
     * 192.168.0.0/16, 169.254.0.0/16 or 127.0.0.0/8, `localhost`, a name ending in `.local`, or a name with no dot.
     * Anything else (a public name or address, an IPv6 address in brackets) is an outside address.
     */
    fun privateHost(host: String): Boolean {
        val h = host.lowercase().trimEnd('.')
        if (h.startsWith("[")) return false
        if (h == "localhost" || h.endsWith(".local") || !h.contains('.')) return true
        val parts = h.split('.')
        if (parts.size != 4 || parts.any { p -> p.isEmpty() || p.length > 3 || !p.all { it in '0'..'9' } }) return false
        val n = parts.map { it.toInt() }
        if (n.any { it > 255 }) return false
        return n[0] == 10 || n[0] == 127 || (n[0] == 172 && n[1] in 16..31) || (n[0] == 192 && n[1] == 168) || (n[0] == 169 && n[1] == 254)
    }

    /**
     * What the form's box is filled with: the saved address (the outside one when both are saved), as it is. Its
     * ordinary scheme is left out (https for an outside address, http for the Mac's own) only when the box then
     * gives back the very same address (Rules.formAddress), so what the box shows reads as what is saved; any other
     * scheme, and a port, are shown. Continue on a box nobody edited writes nothing at all (Rules.formSave). It used to
     * show the outside host alone: its port and scheme were lost, and with only the Mac's address saved the box was
     * empty.
     */
    fun formShown(lan: String?, remote: String?): String {
        val saved = remote?.takeIf { it.isNotBlank() } ?: lan?.takeIf { it.isNotBlank() } ?: return ""
        val a = address(saved) ?: return saved.trim()
        val bare = a.substringAfter("://")
        val back = formAddress(bare)
        return if (back is FormEntry.Ok && back.address == a) bare else a
    }

    /**
     * The saved outside address to write back once, at start, before anything reads it, or null to leave it as it
     * is. An outside address on a public name that was saved with http:// and no port of its own (the released 1.6.1
     * form saved what was typed, and so did this round's first builds) becomes https://, in the form the address form
     * saves now (http's port 80 dropped). The probes, the sign-in check and the card read it as saved, and Cloudflare's
     * redirect to https made each of them read "not 200", while only the bridge read it as https. Now every reader
     * reads the same value. Port 443 speaks https, so an http address on it is written back as https without the port,
     * as port 80 is. An http address with another port of its own is left as it is: a port speaks one protocol, so
     * nothing redirects it to https, and written back as https it stopped working. The Mac's own address
     * saved there (a private network, Rules.privateHost) keeps its http, and a value that is not a plain address is
     * left alone (nothing could tell what it should be).
     */
    fun savedRemoteFixed(remote: String?): String? {
        val r = remote?.trim()?.takeIf { it.startsWith("http://", ignoreCase = true) } ?: return null
        val a = address(r) ?: return null
        val host = hostOf(a) ?: return null
        if (privateHost(host)) return null
        return outsideForm(a, httpTyped = true).takeIf { it != a }
    }

    /**
     * A saved address ([outside]: the `remote` slot, else `lan`) to write back once, at start, before anything reads it,
     * or null to leave it as it is. A plain address (Rules.address) is kept in the app's one form: host in small letters,
     * no slash at the end, its scheme and its port as they are, apart from what Rules.savedRemoteFixed decides for the
     * outside address (http with no port of its own, or port 80 or 443, becomes https). The released form saved what was
     * typed, capitals and a slash at the end included, and the app compares the hosts the WebView reports, in small
     * letters, letter by letter: a waiting that never ended, a share never opened, in-page links sent to the browser. A
     * value that is not a plain address is left alone (nothing could tell what it should be).
     */
    fun savedAddressFixed(saved: String?, outside: Boolean): String? {
        val s = saved ?: return null
        val fixed = (if (outside) savedRemoteFixed(s) else null) ?: address(s) ?: return null
        return fixed.takeIf { it != s }
    }

    const val FORM_NOT_ADDRESS = "הכתובת הזו לא נראית תקינה. בדוק ונסה שוב.\nThis address does not look right. Check it and try again."

    /** What the page's own word on the home's addresses (Bridge.setServers) does. */
    sealed class PageServers {
        /** The addresses are the saved ones (or blank): nothing changes, nothing is asked. */
        object Same : PageServers()
        /** A value that is not a plain address: not used at all (logged). */
        object NotAddress : PageServers()
        /** The owner answered Cancel to these very addresses since the app started: not asked again. */
        object CancelledBefore : PageServers()
        /** The question for these very addresses is up already. */
        object AskingAlready : PageServers()
        /** Ask the owner, with the setup link's question. */
        data class Ask(val change: SetupChange.Ask) : PageServers()
    }

    /**
     * The page tells the app the home's addresses (Core's /api/app/setup), at every page load. It used to save
     * them as they came, with no check and no question: a page that got the bridge could make any address home.
     * Now they go through the setup link's rules (Rules.setupChange): a value equal to the saved one changes
     * nothing, and anything that would add or change a saved address asks the owner with the same question.
     * Addresses the owner answered Cancel to ([cancelled], kept until the app starts again) are not asked again,
     * nor are those of the question up now ([asking]). Nothing is saved without a yes.
     */
    fun pageServers(savedLan: String?, savedRemote: String?, pageLan: String?, pageRemote: String?, cancelled: Set<SetupChange.Ask>, asking: SetupChange.Ask?): PageServers =
        when (val change = setupChange(savedLan, savedRemote, pageLan, pageRemote)) {
            null -> PageServers.Same
            SetupChange.Refused -> PageServers.NotAddress
            is SetupChange.Ask -> when {
                cancelled.any { sameAsk(it, change) } -> PageServers.CancelledBefore
                asking != null && sameAsk(asking, change) -> PageServers.AskingAlready
                else -> PageServers.Ask(change)
            }
        }

    /** The same addresses offered (whether the phone had none saved does not matter). */
    fun sameAsk(a: SetupChange.Ask, b: SetupChange.Ask): Boolean = a.lan == b.lan && a.remote == b.remote

    /** The longest whole value, host and host label an address may have (Rules.address). */
    const val ADDRESS_MAX = 300
    const val HOST_MAX = 253
    const val LABEL_MAX = 63

    /** A saved address in the form [address] gives, so that only a real difference counts as a change. */
    private fun sameForm(saved: String?): String? = saved?.let { address(it) ?: it.trimEnd('/') }

    /** The setup link's question, as the activity shows it. */
    data class SetupQuestion(val title: String, val message: String, val yes: String)

    const val SETUP_CANCEL = "ביטול · Cancel"

    /**
     * Two titles: "set" when nothing was saved yet, "change" otherwise. One line per address that changes,
     * each line beginning with a Hebrew word (Android lays a line out by its first strong letter), and the
     * address in a left-to-right isolate (U+2066 … U+2069) so its punctuation stays in place. Each English half
     * ends its own punctuation with a left-to-right mark (U+200E): a "?" or ":" between English and the end of a
     * right-to-left line took the line's direction, and was drawn "?Change the home address" and ":At home".
     */
    fun setupQuestion(ask: SetupChange.Ask): SetupQuestion = SetupQuestion(
        if (ask.firstTime) "להגדיר את כתובת הבית? · Set the home address?\u200E" else "לשנות את כתובת הבית? · Change the home address?\u200E",
        listOfNotNull(
            ask.lan?.let { "כתובת בבית · At home:\u200E ⁦$it⁩" },
            ask.remote?.let { "כתובת מבחוץ · Outside:\u200E ⁦$it⁩" },
        ).joinToString("\n"),
        if (ask.firstTime) "הגדר · Set" else "שנה · Change",
    )
}
