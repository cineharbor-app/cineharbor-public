/**
 * The newest answer wins, among status requests that can come back out of order (a slow one overtaken by
 * the next poll) and answers the page got another way (a save that answers with the new status). No React,
 * so a test can run it (core/test/answerorder.test.ts).
 */
export function answerOrder() {
  let sent = 0;
  let applied = 0;
  return {
    /** A request goes out. The function it gives says, when its answer comes, whether to show it. */
    send() {
      const n = ++sent;
      return () => n > applied && ((applied = n), true);
    },
    /**
     * An answer from elsewhere was shown: every request already out was sent before it, and its answer may
     * carry the state from before (the old choice in a box), so it is dropped.
     */
    applied() {
      applied = sent;
    },
  };
}
