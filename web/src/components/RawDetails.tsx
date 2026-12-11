import { useTranslation } from 'react-i18next';

/** The engine's own words, folded under "Details": out of the way, but there when someone needs them. */
export default function RawDetails({ text }: { text: string | null | undefined }) {
  const { t } = useTranslation();
  if (!text) return null;
  return (
    <details className="text-muted mt-0.5 text-xs">
      <summary className="cursor-pointer">{t('failure.details')}</summary>
      <div dir="ltr" className="text-start [overflow-wrap:anywhere]">
        {text}
      </div>
    </details>
  );
}
