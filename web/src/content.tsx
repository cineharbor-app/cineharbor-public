import { createContext, useContext } from 'react';

/** Language for movie/show titles and summaries — separate from the interface language. */
export const ContentLang = createContext<'he' | 'en'>('he');
export const useHebrewContent = () => useContext(ContentLang) === 'he';
