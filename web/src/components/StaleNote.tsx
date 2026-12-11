import { useTranslation } from 'react-i18next';
import { staleLine, staleTime } from '../stale.ts';

/**
 * The quiet line of an answer Core gave from memory (stale.ts): "Updating…", or "Could not update — showing what was
 * known at 14:05"; from before CineHarbor restarted, the time it was known and that. Nothing for a fresh answer. Small and on one line, placed where it pushes no row down.
 */
export default function StaleNote({ of, className = '' }: { of: unknown; className?: string }) {
  const { t, i18n } = useTranslation();
  const line = staleLine(of);
  if (!line) return null;
  const time = 'at' in line && line.at ? staleTime(line.at, new Date(), i18n.language) : '';
  const failed = line.key === 'stale.failed' || line.key === 'stale.restartedFailed';
  return (
    <span className={`text-muted text-xs ${className}`} data-stale={failed ? 'failed' : 'updating'} {...(line.key.startsWith('stale.restarted') ? { 'data-restarted': '' } : {})} role="status">
      {line.key === 'stale.updating' ? t('stale.updating') : t(line.key, { time })}
    </span>
  );
}
