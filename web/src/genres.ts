/** TMDB genre ids (movies + TV) with Hebrew names; English comes from TMDB itself. */
export const GENRES: Record<number, { en: string; he: string; kinds: ('movie' | 'tv')[] }> = {
  28: { en: 'Action', he: 'אקשן', kinds: ['movie'] },
  12: { en: 'Adventure', he: 'הרפתקאות', kinds: ['movie'] },
  16: { en: 'Animation', he: 'אנימציה', kinds: ['movie', 'tv'] },
  35: { en: 'Comedy', he: 'קומדיה', kinds: ['movie', 'tv'] },
  80: { en: 'Crime', he: 'פשע', kinds: ['movie', 'tv'] },
  99: { en: 'Documentary', he: 'דוקומנטרי', kinds: ['movie', 'tv'] },
  18: { en: 'Drama', he: 'דרמה', kinds: ['movie', 'tv'] },
  10751: { en: 'Family', he: 'משפחה', kinds: ['movie', 'tv'] },
  14: { en: 'Fantasy', he: 'פנטזיה', kinds: ['movie'] },
  36: { en: 'History', he: 'היסטוריה', kinds: ['movie'] },
  27: { en: 'Horror', he: 'אימה', kinds: ['movie'] },
  10402: { en: 'Music', he: 'מוזיקה', kinds: ['movie'] },
  9648: { en: 'Mystery', he: 'מסתורין', kinds: ['movie', 'tv'] },
  10749: { en: 'Romance', he: 'רומנטיקה', kinds: ['movie'] },
  878: { en: 'Science Fiction', he: 'מדע בדיוני', kinds: ['movie'] },
  10770: { en: 'TV Movie', he: 'סרט טלוויזיה', kinds: ['movie'] },
  53: { en: 'Thriller', he: 'מותחן', kinds: ['movie'] },
  10752: { en: 'War', he: 'מלחמה', kinds: ['movie'] },
  37: { en: 'Western', he: 'מערבון', kinds: ['movie', 'tv'] },
  10759: { en: 'Action & Adventure', he: 'אקשן והרפתקאות', kinds: ['tv'] },
  10762: { en: 'Kids', he: 'ילדים', kinds: ['tv'] },
  10763: { en: 'News', he: 'חדשות', kinds: ['tv'] },
  10764: { en: 'Reality', he: 'ריאליטי', kinds: ['tv'] },
  10765: { en: 'Sci-Fi & Fantasy', he: 'מדע בדיוני ופנטזיה', kinds: ['tv'] },
  10766: { en: 'Soap', he: 'אופרת סבון', kinds: ['tv'] },
  10767: { en: 'Talk', he: 'טוק שואו', kinds: ['tv'] },
  10768: { en: 'War & Politics', he: 'מלחמה ופוליטיקה', kinds: ['tv'] },
};

export const NETWORKS: Record<number, string> = {
  49: 'HBO', 3186: 'Max', 213: 'Netflix', 2552: 'Apple TV+', 2739: 'Disney+', 1024: 'Prime Video', 453: 'Hulu',
  88: 'FX', 174: 'AMC', 67: 'Showtime', 4330: 'Paramount+', 3353: 'Peacock', 4: 'BBC One', 332: 'BBC Two', 318: 'Starz',
};

export const genreName = (id: number, fallback: string, lang: string) => GENRES[id]?.[lang === 'he' ? 'he' : 'en'] ?? fallback;
