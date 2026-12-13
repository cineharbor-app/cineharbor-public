# CineHarbor

CineHarbor is a media manager you run yourself, on one Mac at home. Search for a movie or a show, press Download
or Follow, and it does the rest: it picks a good release, downloads it through your VPN, adds subtitles and files it
the way Plex expects. You watch in Plex, on a TV or a phone, and run CineHarbor from a browser, in Hebrew or English.

It is made for one home: one Mac, one library, the people who live there. Everything runs on that Mac, and there is no
account with us: we keep nothing about you. (It does use services of others, each with its own account or key: Plex,
TMDB for the posters and summaries, and a VPN if you have one.)

[עברית למטה](#בעברית)

## What it does

- Search for movies and shows, with posters, summaries and ratings.
- Downloads go through a VPN, so people who share the same file do not see your home address.
- New episodes arrive by themselves; whole seasons too, if you want.
- Hebrew and English subtitles arrive by themselves.
- Plex is told right after every download.
- While someone watches, downloads slow down and heavy work waits, so the movie does not stutter.
- Several library disks, safe unplugging, a weekly backup and automatic updates.

## What you need

- A Mac with Apple silicon that stays on and does not sleep.
- Docker Desktop, which runs the download engines (free for personal use): install it from
  [docker.com](https://www.docker.com/products/docker-desktop) and open it once before you install CineHarbor.
- Plex Media Server on the same Mac, and a Plex account (free).
- A disk macOS can write to (not NTFS), a free TMDB key, and a VPN subscription if downloads should go through one
  (recommended).

## Install

In Terminal on the Mac:

```bash
curl -fsSL https://updates.cineharbor.app/install.sh | bash
```

The installer checks the package's signature before it installs anything, and that Docker Desktop runs (it opens it
if it is closed), then starts CineHarbor at http://localhost:8480. The full guide, step by step, is in Hebrew: [docs/MAC-SETUP-HE.md](docs/MAC-SETUP-HE.md).

## Good to know before you install

- **No password.** CineHarbor listens on your home network, and anyone on that network can open it and use it. Do not
  put its address on the internet without a sign-in in front of it; the setup guide shows one way.
- **It downloads by itself.** Automatic downloading of new films and new episodes is on from the start, without
  asking each time; you can turn it off in Settings. A VPN is strongly recommended: without one, the people who share
  the same file see your home address.
- **It updates by itself.** New versions come, signed, from the maintainer's update server, and are installed
  automatically.

## Help

Questions, problems and ideas: open an issue at
[github.com/cineharbor-app/cineharbor-public/issues](https://github.com/cineharbor-app/cineharbor-public/issues), with the
system log attached (Settings → System log → Download system log; look it over first for anything you would rather not share).

## Licence

MIT: see [LICENSE](LICENSE). The sample files under `core/test/fixtures/pgs/` are third-party test samples (from
FFmpeg's public sample collection; see the note in that folder). They are there only for the tests, are not part of
CineHarbor and are not covered by its licence.

<div dir="rtl">

## בעברית

‏CineHarbor הוא מנהל מדיה שמפעילים לבד, על Mac אחד בבית. מחפשים סרט או סדרה, לוחצים "הורד" או "עקוב", והוא עושה את השאר: מוצא גרסה טובה, מוריד דרך ה-VPN, מוסיף כתוביות ומסדר בתיקיות ש-Plex מבין. צופים ב-Plex, בטלוויזיה או בטלפון, ומפעילים אותו מהדפדפן, בעברית או באנגלית.

הוא נועד לבית אחד: Mac אחד, ספרייה אחת, והאנשים שגרים בבית. הכול רץ על ה-Mac הזה, ואין חשבון אצלנו: אנחנו לא שומרים עליכם שום דבר. (הוא כן משתמש בשירותים של אחרים, כל אחד עם חשבון או מפתח משלו: Plex,‏ TMDB בשביל הפוסטרים והתקצירים, ו-VPN אם יש לכם.)

### מה הוא עושה

- חיפוש סרטים וסדרות, עם פוסטרים, תקצירים וציונים.
- הורדה דרך VPN, כך שמי שמשתף את אותו קובץ לא רואה את כתובת הבית.
- פרקים חדשים מגיעים לבד, וגם עונות שלמות אם רוצים.
- כתוביות בעברית ובאנגלית מגיעות לבד.
- עדכון של Plex מיד אחרי כל הורדה.
- כשמישהו צופה, ההורדות מואטות ועבודות כבדות מחכות, כדי שהסרט לא ייתקע.
- כמה דיסקים לספרייה, ניתוק בטוח, גיבוי שבועי ועדכונים אוטומטיים.

### מה צריך

- מחשב Mac עם שבב של Apple, שנשאר דלוק ולא נרדם.
- התוכנה Docker Desktop, שמריצה את מנועי ההורדה (חינמית לשימוש אישי). מתקינים אותה מ-[docker.com](https://www.docker.com/products/docker-desktop) ופותחים אותה פעם אחת, לפני ההתקנה של CineHarbor.
- התוכנה Plex Media Server על אותו Mac, וחשבון Plex (חינמי).
- דיסק ש-macOS יכול לכתוב אליו (לא NTFS), מפתח TMDB חינמי, ומינוי VPN אם רוצים שההורדות יעברו דרכו (מומלץ).

### התקנה

פותחים את Terminal ב-Mac ומדביקים:

```bash
curl -fsSL https://updates.cineharbor.app/install.sh | bash
```

ההתקנה בודקת את החתימה של החבילה לפני שהיא מתקינה משהו, ובודקת ש-Docker Desktop פועל (אם הוא סגור, היא פותחת אותו), ואז מפעילה את CineHarbor בכתובת <span dir="ltr">http://localhost:8480</span>. המדריך המלא, צעד אחרי צעד: [docs/MAC-SETUP-HE.md](docs/MAC-SETUP-HE.md)

### כדאי לדעת לפני ההתקנה

- **אין סיסמה.** ‏CineHarbor מקשיב ברשת הביתית, וכל מי שמחובר לרשת הזאת יכול לפתוח אותו ולהשתמש בו. לא חושפים את הכתובת שלו לאינטרנט בלי כניסה עם זיהוי לפניה. במדריך ההתקנה יש דרך אחת לעשות את זה.
- **הוא מוריד לבד.** הורדה אוטומטית של סרטים חדשים ושל פרקים חדשים פועלת מההתחלה, בלי לשאול בכל פעם, ואפשר לכבות אותה בהגדרות. מומלץ מאוד להשתמש ב-VPN: בלעדיו, מי שמשתף את אותו קובץ רואה את כתובת הבית.
- **הוא מתעדכן לבד.** גרסאות חדשות מגיעות, חתומות, משרת העדכונים של המתחזק, ומותקנות אוטומטית.

### עזרה

שאלות, תקלות והצעות: פותחים דיווח (Issue) ב-[github.com/cineharbor-app/cineharbor-public/issues](https://github.com/cineharbor-app/cineharbor-public/issues), ומצרפים את יומן המערכת (הגדרות ← יומן מערכת ← הורד יומן מערכת). כדאי לעבור עליו קודם ולבדוק שאין בו משהו שלא רוצים לשתף.

### רישיון

‏MIT: ראו [LICENSE](LICENSE). קובצי הדוגמה בתיקייה <span dir="ltr">`core/test/fixtures/pgs/`</span> הם דוגמאות בדיקה של צד שלישי (מאוסף הדוגמאות הציבורי של FFmpeg, ראו את ההערה באותה תיקייה). הם שם רק בשביל הבדיקות, הם לא חלק מ-CineHarbor והרישיון שלו לא חל עליהם.

</div>
