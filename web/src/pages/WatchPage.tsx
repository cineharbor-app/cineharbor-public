import { Link, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { usePoll } from '../hooks.ts';
import TvButtons, { loadTvs } from '../components/TvButtons.tsx';

type Item = { title: string; year: number | null; episode: string | null };

/** Core answered, but could not say what the item is (Plex restarting, not connected…): `code` is its reason. */
class NotKnownYet extends Error {
  constructor(public code: string) {
    super(code);
  }
}

/** Opened from the Telegram "Watch on TV" button: pick a TV to play this item on. */
export default function WatchPage() {
  const { t } = useTranslation();
  const { key = '' } = useParams();
  // 'gone' only when Plex itself says it has no such item (an old link). Anything else (Plex restarting, the
  // Mac busy) is "not known yet": the buttons stay, and the page asks again every 30 s until Plex answers.
  const { data, error } = usePoll(
    () =>
      fetch(`/api/tvs/item/${key}`).then(async (r) => {
        if (r.ok) return (await r.json()) as Item;
        const b = (await r.json().catch(() => ({}))) as { error?: string };
        if (r.status === 404 && b.error === 'not_in_plex') return 'gone' as const;
        throw new NotKnownYet(b.error ?? 'plex_unreachable');
      }),
    30_000,
    [key],
  );
  // Only Core's own reason is shown; with no answer at all, the app's "cannot reach home" screen speaks.
  const why = !data && error instanceof NotKnownYet ? error.code : null;
  // The same cached list the buttons use: to say why there is no button, instead of an empty page.
  const { data: tvs } = usePoll(() => loadTvs(), 30_000);
  const noTv = !!tvs && !tvs.some((tv) => tv.open || tv.paired);
  if (data === 'gone')
    return (
      <section className="mx-auto max-w-xl space-y-4">
        <h1 className="text-2xl font-semibold">📺 {t('tvs.watchTitle')}</h1>
        <p>{t('tvs.gone')}</p>
        <Link to="/watched" className="text-accent inline-block underline">
          {t('nav.watched')}
        </Link>
      </section>
    );
  return (
    <section className="mx-auto max-w-xl space-y-4">
      <h1 className="text-2xl font-semibold">📺 {t('tvs.watchTitle')}</h1>
      {data && (
        <p className="text-lg">
          <bdi>{data.title}</bdi>
          {data.year ? ` (${data.year})` : ''}
          {data.episode && <span className="text-muted block text-sm"><bdi>{data.episode}</bdi></span>}
        </p>
      )}
      {why && <p className="text-amber-300">{t(`tvs.err.${why}`, { defaultValue: t('tvs.err.plex_unreachable') })}</p>}
      {noTv ? (
        <div className="space-y-2">
          <p className="text-amber-300">{t('tvs.noneAvailable')}</p>
          <Link to="/settings" className="text-accent inline-block underline">
            {t('tvs.openSettings')}
          </Link>
        </div>
      ) : (
        <>
          <div className="flex flex-col items-start gap-3">
            <TvButtons itemKey={key} cls="rounded-lg border px-4 py-2 text-base" check from="telegramPage" />
          </div>
          <p className="text-muted text-xs">{t('tvs.watchHelp')}</p>
        </>
      )}
    </section>
  );
}
