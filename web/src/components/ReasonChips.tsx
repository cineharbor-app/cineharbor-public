import { useTranslation } from 'react-i18next';
import type { Reason } from '../api.ts';
import { genreName } from '../genres.ts';
import { originalLanguageName } from '../languages.ts';

export default function ReasonChips({ reasons }: { reasons: Reason[] }) {
  const { t, i18n } = useTranslation();
  const text = (r: Reason) => {
    switch (r.code) {
      case 'genre_excluded':
        return t('skipped.reasons.genre_excluded', { genre: genreName(r.genreId, r.genre, i18n.language) });
      case 'language_excluded':
        return t('skipped.reasons.language_excluded', { language: originalLanguageName(r.language, i18n.language) });
      case 'rating_below':
        return t('skipped.reasons.rating_below', { rating: r.rating.toFixed(1), min: r.min });
      case 'votes_below':
        return t('skipped.reasons.votes_below', { votes: r.votes.toLocaleString(), min: r.min.toLocaleString() });
      case 'network_not_followed': {
        // Japanese and other shows list dozens of regional stations: name a few. Each name, and the count of
        // the rest, is isolated: their punctuation ("Canal+", "+5") stays on its side inside Hebrew.
        const names = r.networks.slice(0, 3).map((n) => `\u2068${n}\u2069`);
        const more = r.networks.length > 3 ? ` \u2066+${r.networks.length - 3}\u2069` : '';
        return t('skipped.reasons.network_not_followed', { networks: names.length ? `${names.join(', ')}${more}` : '—' });
      }
      default:
        return t(`skipped.reasons.${r.code}`);
    }
  };
  return (
    <div className="flex flex-wrap gap-1">
      {reasons.map((r, i) => (
        <span key={i} className="rounded bg-white/10 px-1.5 py-0.5 text-[11px] leading-tight">
          {text(r)}
        </span>
      ))}
    </div>
  );
}
