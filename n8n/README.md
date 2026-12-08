# n8n — אוטומציות חיצוניות

התיקייה הזו שומרת את ה־Workflows של n8n כקובצי JSON, כדי שיהיו גרסתיים וניתנים לשחזור (PRD §4.11).
**אין כאן סודות:** טוקן הבוט והסוד המשותף נשמרים רק ב־Credentials בתוך n8n, והסוד וכתובת ה־Webhook נשמרים גם ב־Supabase Vault.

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
