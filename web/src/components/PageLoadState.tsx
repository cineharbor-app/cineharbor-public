import { useTranslation } from 'react-i18next';
import { ApiError } from '../api.ts';
import { BackButton } from './Hero.tsx';
import { diskMissingOf } from '../diskguards.ts';

/**
 * What a movie or show page shows while it has nothing to show: still loading, the title is gone, the
 * engines are stopped (for example by "Stop everything"), or anything else. Always with Back, so the
 * owner is never stuck on a grey line (after eight seconds "Loading…" becomes words: `late`); the page keeps asking by itself and replaces this when an answer comes.
 */
export default function PageLoadState({ error, backTo, onRetry, late = false }: { error: unknown; backTo: string; onRetry: () => void; late?: boolean }) {
  const { t } = useTranslation();
  const code = error instanceof ApiError ? error.code : null;
  const gone = error instanceof ApiError && (error.status === 404 || code === 'not_found');
  // The engines are stopped because a library disk is not connected: that one line, by its name.
  const away = diskMissingOf(error);
  return (
    <section className="max-w-xl space-y-4">
      <BackButton backTo={backTo} />
      {!error ? (
        // After eight seconds without an answer the line says so (the page goes on asking by itself).
        <p className="text-muted" {...(late ? { 'data-slow': true } : {})}>{t(late ? 'common.slow' : 'common.loading')}</p>
      ) : gone ? (
        <p>{t('page.notFound')}</p>
      ) : away ? (
        <p className="text-amber-300">{t(away.key, { name: away.name })}</p>
      ) : code === 'address_refused' ? (
        // Core's address check (core/src/system/hostguard.ts): retrying on this address cannot help.
        <p className="text-amber-300">{t('page.addressRefused')}</p>
      ) : code === 'engines_unavailable' ? (
        <p className="text-amber-300">{t('page.enginesStopped')}</p>
      ) : (
        <div className="space-y-2">
          <p className="text-red-300">{t('page.failed')}</p>
          <button className="border-line rounded-lg border px-4 py-1.5 text-sm" onClick={onRetry}>
            {t('page.tryNow')}
          </button>
        </div>
      )}
    </section>
  );
}
