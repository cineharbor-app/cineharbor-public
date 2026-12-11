import { Component, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

/**
 * A page that fails while it is drawn (an answer in a shape it does not read: one from before CineHarbor restarted,
 * say) never blanks the app: one quiet line in its place, and the page is drawn again a moment later, which asks
 * CineHarbor again. Keyed by the page's address in Layout, so another page starts clean.
 */
export default function PageBoundary({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  return <Boundary text={t('pageError')}>{children}</Boundary>;
}

/** How long before the page is drawn again: two seconds, then longer while it keeps failing (ten at most). */
const againMs = (tries: number) => Math.min(2_000 * 2 ** tries, 10_000);

class Boundary extends Component<{ text: string; children: ReactNode }, { failed: boolean; tries: number }> {
  state = { failed: false, tries: 0 };
  private timer: ReturnType<typeof setTimeout> | undefined;

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.setState((s) => ({ failed: false, tries: s.tries + 1 })), againMs(this.state.tries));
  }

  componentWillUnmount() {
    clearTimeout(this.timer);
  }

  render() {
    if (this.state.failed) {
      return (
        <p className="text-muted text-sm" role="status" data-page-error="">
          {this.props.text}
        </p>
      );
    }
    return this.props.children;
  }
}
