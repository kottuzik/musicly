# n8n — אוטומציות חיצוניות

התיקייה הזו שומרת את ה־Workflows של n8n כקובצי JSON, כדי שיהיו גרסתיים וניתנים לשחזור (PRD §4.11).
**אין כאן סודות:** טוקן הבוט, מפתחות ה־API והסודות המשותפים נשמרים רק ב־Credentials בתוך n8n, ובנוסף ב־Supabase Vault (התראות וסיכום) או ב־`.env` / Vercel (עוזר ה־AI).

## `admin-telegram-alerts.json` — התראות מיידיות למנהלים בטלגרם (אבן דרך 13)

מסד הנתונים של האפליקציה שולח לכאן אירוע כל דקה (ADR-23). ה־Workflow בודק את הסוד ושולח הודעה קצרה לקבוצת המנהלים בטלגרם.

| שלב | מה הוא עושה |
|---|---|
| **Webhook** | מקבל `POST`. בודק את הכותרת `X-Musicly-Secret` (Header Auth). בלי הסוד הנכון — נדחה. עונה רק אחרי שההודעה נשלחה, כך ששגיאה בטלגרם חוזרת לאפליקציה ותנוסה שוב. |
| **Settings** | `APP_URL` — כתובת האפליקציה לקישורים (ב־Development: `http://localhost:3000`). `CHAT_ID` — מזהה קבוצת המנהלים בטלגרם. אלה אינם סודות. |
| **Telegram** | שולח את ההודעה: כותרת, פרטים, מורה, מועד וקישור. בלי שם תלמיד ובלי פרטי קשר. |

ה־Workflow לא שומר נתונים של הפעלות שהצליחו (כדי שהכותרת עם הסוד לא תישמר בהיסטוריה של n8n); הפעלות שנכשלו נשמרות לבירור.

### הגדרה (פעם אחת)
1. ב־n8n: **Workflows ▸ Import from File** ← לבחור את `admin-telegram-alerts.json`.
2. בנוד **Webhook**: Credential for Header Auth ← Create new: Name = `X-Musicly-Secret`, Value = הסוד המשותף (מחרוזת ארוכה ואקראית שאת ממציאה).
3. בנוד **Telegram**: Credential ← Create new ← טוקן הבוט מ־BotFather.
4. בנוד **Settings**: למלא `CHAT_ID` (ולשנות את `APP_URL` אם צריך).
5. לשמור ולהפעיל (Active / Publish). להעתיק את ה־**Production URL** של ה־Webhook.
6. ב־Supabase (הפרויקט המתאים) ▸ SQL Editor — לשמור את הכתובת והסוד ב־Vault:
   ```sql
   select vault.create_secret('<Production URL של ה־Webhook>', 'n8n_events_url');
   select vault.create_secret('<הסוד המשותף>', 'n8n_events_secret');
   ```
7. ב־`.env` המקומי: `N8N_EVENTS_URL=<אותה כתובת>`, ואז `npm run check-n8n` — שתי הקריאות צריכות להידחות.

### עדכון הקובץ במאגר
אחרי שינוי ב־n8n: **Download** של ה־Workflow, ולפני שמירה כאן לוודא שאין בקובץ טוקן, סוד או מזהה צ'אט אמיתי (`CHAT_ID` נשאר `REPLACE_WITH_GROUP_CHAT_ID`, `APP_URL` נשאר `http://localhost:3000`).

## `admin-summary.json` — סיכום תקופתי למנהלים באימייל (אבן דרך 14)

מסד הנתונים של האפליקציה בודק כל 5 דקות למי מגיע סיכום (שבועי או חודשי, ביום ובשעה שכל מנהל בחר במסך הפרופיל), ושולח לכאן רק כשיש למי לשלוח. גם הכפתור „שליחת סיכום עכשיו” בפרופיל שולח לכאן. ה־Workflow לא קורא שום דבר מהאפליקציה: הוא מקבל את המספרים, בונה אימייל בעברית ושולח אותו דרך Resend.

| שלב | מה הוא עושה |
|---|---|
| **Webhook** | מקבל `POST`. בודק את הכותרת `X-Musicly-Secret` (Header Auth). בלי הסוד הנכון — נדחה. עונה רק אחרי שהאימייל נשלח, כך ששגיאה חוזרת לאפליקציה ותנוסה שוב. |
| **Settings** | `APP_URL` — כתובת האפליקציה לקישור באימייל (ב־Development: `http://localhost:3000`). `FROM` — כתובת השולח, אותה כתובת כמו `EMAIL_FROM` באפליקציה. אלה אינם סודות. |
| **Build email** | בונה את הנושא, את האימייל (RTL, מתאים לטלפון) ואת גרסת הטקסט. בלי שמות תלמידים ובלי פרטי קשר. |
| **Send with Resend** | שולח דרך Resend עם `Idempotency-Key`, כך שאותו סיכום לא יישלח פעמיים. מנסה שוב אם נכשל. |

גם כאן לא נשמרים נתונים של הפעלות שהצליחו.

### הגדרה (פעם אחת)
1. ב־n8n: **Workflows ▸ Import from File** ← לבחור את `admin-summary.json`.
2. בנוד **Webhook**: Credential for Header Auth ← Create new: Name = `X-Musicly-Secret`, Value = **סוד משותף חדש** (מחרוזת ארוכה ואקראית, שונה מהסוד של הטלגרם).
3. בנוד **Send with Resend**: Credential for Header Auth ← Create new: Name = `Authorization`, Value = `Bearer ` ואחריו מפתח Resend.
4. בנוד **Settings**: למלא `FROM` (ולשנות את `APP_URL` אם צריך).
5. לשמור ולהפעיל (Active / Publish). להעתיק את ה־**Production URL** של ה־Webhook.
6. ב־Supabase (הפרויקט המתאים) ▸ SQL Editor — לשמור ב־Vault את הכתובת, הסוד, ומי מותר לקבל:
   ```sql
   select vault.create_secret('<Production URL של ה־Webhook>', 'n8n_summary_url');
   select vault.create_secret('<הסוד המשותף>', 'n8n_summary_secret');
   -- Development: כתובות הבדיקה, מופרדות בפסיקים. Production: '*' (כולם), רק כשמחליטים להפעיל.
   select vault.create_secret('<כתובות הבדיקה>', 'summary_allowed_recipients');
   ```
7. ב־`.env` המקומי: `N8N_SUMMARY_URL=<אותה כתובת>`, ואז `npm run check-n8n-summary` — שתי הקריאות צריכות להידחות.

### בדיקה
במסך **פרופיל ▸ העדפות ▸ סיכום עכשיו**: לבחור תקופה וללחוץ „שליחת סיכום עכשיו”. האימייל מגיע תוך דקה או שתיים, רק אם הכתובת שלך ב־`summary_allowed_recipients`. שליחות שנכשלו נרשמות ב־`job_runs` (job = `dispatch_scheduled_summaries`).

### עדכון הקובץ במאגר
אחרי שינוי ב־n8n: **Download** של ה־Workflow, ולפני שמירה כאן לוודא שאין בקובץ מפתח, סוד או כתובת אמיתית (`FROM` נשאר `REPLACE_WITH_EMAIL_FROM`, `APP_URL` נשאר `http://localhost:3000`).

## `admin-assistant.json` — עוזר ה־AI למנהלים (אבן דרך 16)

כשמנהל שואל שאלה בעוזר ה־AI, האפליקציה בודקת שזה מנהל פעיל ושלא עבר את מגבלת הבקשות. אחר כך היא מנפיקה „כרטיס” זמני לשאלה הזו (תקף 2 דקות) ושולחת לכאן את השיחה. ה־Workflow מפעיל את מודל ה־AI. לכל חיפוש הוא קורא לפונקציה `assistant_tool` במסד, עם הכרטיס ועם המפתח הציבורי (Publishable) בלבד, ומחזיר תשובה. הפונקציה מחזירה רק שמות, תחומים, תאריכים, שעות, מיקום וסטטוס, ואינה יכולה לשנות נתונים (ADR-25).

| שלב | מה הוא עושה |
|---|---|
| **Webhook** | מקבל `POST`. בודק את הכותרת `X-Musicly-Secret` (Header Auth). בלי הסוד הנכון — נדחה. |
| **Settings** | `SUPABASE_URL` ו־`SUPABASE_PUBLISHABLE_KEY` של הפרויקט (ב־Development: אותם ערכים כמו `NEXT_PUBLIC_SUPABASE_URL` ו־`NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` ב־`.env`). אלה אינם סודות: הם גלויים ממילא בדפדפן. |
| **Prepare** | מכין את ההנחיות (מגיעות מהאפליקציה) ואת השאלה, עם השיחה עד עכשיו. |
| **AI Agent + OpenAI Chat Model** | המודל (ברירת מחדל `gpt-4o-mini`), דרך ה־Responses API, עד 8 צעדים. בלי זיכרון: השיחה נשמרת רק בדפדפן של המנהל. אפשר לבחור מודל אחר, אבל המתג **Use Responses API** חייב להישאר דלוק: מודלים חדשים לא מפעילים כלים בלעדיו. |
| **5 כלים** | `find_people`, `find_available_teachers`, `find_lessons`, `suggest_alternative_slots`, `school_summary`. כל אחד הוא קריאה ל־`assistant_tool` עם הכרטיס. כל פרט שהמודל ממלא הוא שדה נפרד (`$fromAI`), ושדה ריק נחשב כ„לא צוין”. |
| **Respond / Respond error** | מחזיר `{ answer }`, או קוד 500 כשמשהו נכשל. האפליקציה מציגה אז „העוזר אינו זמין כרגע”. |

ה־Workflow לא שומר נתונים של הפעלות בכלל, גם לא של הפעלות שנכשלו, כי השיחות כוללות שמות תלמידים.

### הגדרה (פעם אחת)
1. ב־n8n: **Workflows ▸ Import from File** ← לבחור את `admin-assistant.json`.
2. בנוד **Webhook**: Credential for Header Auth ← Create new: Name = `X-Musicly-Secret`, Value = **סוד משותף חדש** (מחרוזת ארוכה ואקראית, שונה מהסודות האחרים).
3. בנוד **OpenAI Chat Model**: Credential ← Create new ← מפתח OpenAI.
4. בנוד **Settings**: למלא `SUPABASE_URL` ו־`SUPABASE_PUBLISHABLE_KEY`.
5. **⋯ ▸ Settings** של ה־Workflow: Save successful / failed production executions = **Do not save**, ו־Save manual executions = כבוי. הייבוא לא תמיד שומר את ההגדרות האלה.
6. לשמור וללחוץ **Publish**. גם אחרי כל שינוי צריך ללחוץ Publish שוב, אחרת הגרסה הקודמת ממשיכה לרוץ. להעתיק את ה־**Production URL** של ה־Webhook.
7. ב־`.env` המקומי: `N8N_ASSISTANT_URL=<אותה כתובת>` ו־`N8N_ASSISTANT_SECRET=<אותו סוד>`, בלי מרכאות. אחר כך להריץ `npm run check-n8n-assistant`: שתי הקריאות צריכות להידחות.

### חזרה לגרסה הקודמת (בטא)
`ASSISTANT_ENGINE=beta` ב־`.env` (או ב־Vercel) מחזיר את העוזר של אבן דרך 10, שפונה ל־OpenAI ישירות מהשרת. כשהערך ריק, העוזר עובד דרך n8n.

### עדכון הקובץ במאגר
אחרי שינוי ב־n8n: **Download** של ה־Workflow. לפני ששומרים אותו כאן, לוודא שאין בו מפתח, סוד או כתובת אמיתית: `SUPABASE_URL` נשאר `https://REPLACE_WITH_PROJECT_REF.supabase.co`, ו־`SUPABASE_PUBLISHABLE_KEY` נשאר `REPLACE_WITH_PUBLISHABLE_KEY`.
