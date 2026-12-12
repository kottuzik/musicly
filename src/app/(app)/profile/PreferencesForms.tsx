"use client";

import { useActionState, useState } from "react";
import { ReminderOffsetsFields } from "@/components/notifications/ReminderOffsetsFields";
import { Alert } from "@/components/ui/Alert";
import { ChoiceGroup } from "@/components/ui/ChoiceGroup";
import { Field } from "@/components/ui/Field";
import { SelectField } from "@/components/ui/SelectField";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { submitWithoutReset } from "@/components/ui/submitWithoutReset";
import type { ActionState } from "@/lib/actions";
import { saveNotificationChannel, saveReminderPreferences, saveSummaryPreferences, sendSummaryNow } from "@/lib/notifications/actions";
import { schoolToday } from "@/lib/students/age";
import { WEEKDAY_LABELS } from "@/lib/time/weekdays";
import {
  MAX_SUMMARY_DAYS,
  SUMMARY_HOURS,
  hourLabel,
  scheduleSentence,
  summaryPeriod,
  type SummaryFrequency,
  type SummaryPeriodKind,
  type SummaryPreferences,
} from "@/lib/time/summary";
import notifications from "@/components/notifications/Notifications.module.css";
import stack from "@/components/ui/Stack.module.css";
import { useFocusFirstError } from "@/components/ui/useFocusFirstError";
import summary from "./Summary.module.css";

export function ChannelForm({ channel, email, readOnly }: { channel: "in_app" | "in_app_email"; email: string; readOnly: boolean }) {
  const [state, formAction, pending] = useActionState<ActionState, FormData>(saveNotificationChannel, {});
  const formRef = useFocusFirstError(state);
  return (
    <form ref={formRef} onSubmit={submitWithoutReset(formAction)} className={stack.formNarrow} noValidate>
      {state.error && <Alert tone="error">{state.error}</Alert>}
      {state.success && <Alert tone="success">{state.success}</Alert>}
      <ChoiceGroup
        legend="איך לקבל התראות?"
        name="channel"
        type="radio"
        defaultValue={[channel]}
        options={[
          { value: "in_app", label: "בתוך המערכת בלבד" },
          { value: "in_app_email", label: "בתוך המערכת וגם באימייל" },
        ]}
        error={state.fieldErrors?.channel}
      />
      <p className="text-secondary">
        אימיילים יישלחו לכתובת <bdi dir="ltr">{email}</bdi>. ההתראה תמיד נשמרת גם בתוך המערכת.
      </p>
      {!readOnly && (
        <div>
          <SubmitButton pending={pending} fullWidth={false} pendingText="שומרים...">
            שמירה
          </SubmitButton>
        </div>
      )}
    </form>
  );
}

export function ReminderForm({ enabled, offsets }: { enabled: boolean; offsets: number[] }) {
  const [state, formAction, pending] = useActionState<ActionState, FormData>(saveReminderPreferences, {});
  const formRef = useFocusFirstError(state);
  return (
    <form ref={formRef} onSubmit={submitWithoutReset(formAction)} className={stack.formNarrow} noValidate>
      {state.error && <Alert tone="error">{state.error}</Alert>}
      {state.success && <Alert tone="success">{state.success}</Alert>}
      <label className={notifications.checkboxLine}>
        <input type="checkbox" name="enabled" defaultChecked={enabled} />
        <span>לשלוח לי תזכורות לפני שיעורים</span>
      </label>
      <p className="text-secondary">
        התזכורות כבויות כברירת מחדל. אפשר לבחור כמה מועדים, ולשנות אותם לשיעור מסוים מתוך פרטי השיעור בלוח השנה.
      </p>
      <ReminderOffsetsFields offsets={offsets} errors={state.fieldErrors} />
      <div>
        <SubmitButton pending={pending} fullWidth={false} pendingText="שומרים...">
          שמירה
        </SubmitButton>
      </div>
    </form>
  );
}

const WEEKDAY_OPTIONS = WEEKDAY_LABELS.map((label, i) => ({ value: String(i), label: `יום ${label}` }));
const MONTH_DAY_OPTIONS = Array.from({ length: 31 }, (_, i) => ({ value: String(i + 1), label: `${i + 1} בחודש` }));
const HOUR_OPTIONS = SUMMARY_HOURS.map((h) => ({ value: String(h), label: hourLabel(h) }));

// The automatic summary e-mail (Milestone 14): off by default; weekly or monthly, on a chosen day
// and hour. While it is off the choices are kept but cannot be changed. The submitted values live in
// hidden inputs outside the disabled fieldset, so they are saved either way.
export function SummaryScheduleForm({ prefs }: { prefs: SummaryPreferences }) {
  const [state, formAction, pending] = useActionState<ActionState, FormData>(saveSummaryPreferences, {});
  const formRef = useFocusFirstError(state);
  const [enabled, setEnabled] = useState(prefs.enabled);
  const [frequency, setFrequency] = useState<SummaryFrequency>(prefs.frequency);
  const [weekday, setWeekday] = useState(String(prefs.weekday));
  const [monthDay, setMonthDay] = useState(String(prefs.monthDay));
  const [hour, setHour] = useState(String(prefs.hour));
  const sentence = scheduleSentence({ frequency, weekday: Number(weekday), monthDay: Number(monthDay), hour: Number(hour) });

  return (
    <form ref={formRef} onSubmit={submitWithoutReset(formAction)} className={stack.formNarrow} noValidate>
      {state.error && <Alert tone="error">{state.error}</Alert>}
      {state.success && <Alert tone="success">{state.success}</Alert>}
      <label className={notifications.checkboxLine}>
        <input type="checkbox" name="enabled" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
        <span>לשלוח לי סיכום אוטומטי באימייל</span>
      </label>
      <input type="hidden" name="frequency" value={frequency} />
      <fieldset className={summary.plain} disabled={!enabled}>
        <ChoiceGroup
          legend="תדירות"
          name="frequencyChoice"
          type="radio"
          value={[frequency]}
          onChange={(v) => setFrequency(v[0] === "monthly" ? "monthly" : "weekly")}
          options={[
            { value: "weekly", label: "כל שבוע" },
            { value: "monthly", label: "כל חודש" },
          ]}
          error={state.fieldErrors?.frequency}
        />
      </fieldset>
      <div className={summary.row}>
        {frequency === "weekly" ? (
          <SelectField
            label="יום בשבוע"
            name="weekday"
            options={WEEKDAY_OPTIONS}
            value={weekday}
            onValueChange={setWeekday}
            disabled={!enabled}
            error={state.fieldErrors?.weekday}
          />
        ) : (
          <SelectField
            label="יום בחודש"
            name="monthDay"
            options={MONTH_DAY_OPTIONS}
            value={monthDay}
            onValueChange={setMonthDay}
            disabled={!enabled}
            error={state.fieldErrors?.monthDay}
          />
        )}
        <SelectField
          label="שעה"
          name="hour"
          options={HOUR_OPTIONS}
          value={hour}
          onValueChange={setHour}
          disabled={!enabled}
          error={state.fieldErrors?.hour}
        />
      </div>
      {/* The day not shown is kept, so switching back does not lose it. */}
      {frequency === "weekly" ? <input type="hidden" name="monthDay" value={monthDay} /> : <input type="hidden" name="weekday" value={weekday} />}
      {enabled ? (
        <p className={summary.preview}>
          {sentence}
          {frequency === "monthly" && Number(monthDay) >= 29 && <> בחודש קצר יותר, הסיכום יישלח ביום האחרון של החודש.</>}
        </p>
      ) : (
        <p className="text-secondary">הסיכום האוטומטי כבוי. אפשר להפעיל אותו ולבחור מתי לקבל אותו.</p>
      )}
      <div>
        <SubmitButton pending={pending} fullWidth={false} pendingText="שומרים...">
          שמירה
        </SubmitButton>
      </div>
    </form>
  );
}

// "Send me a summary now": a chosen period, sent right away to the signed-in admin only.
export function SummaryNowForm({ email }: { email: string }) {
  const [state, formAction, pending] = useActionState<ActionState, FormData>(sendSummaryNow, {});
  const formRef = useFocusFirstError(state);
  const [period, setPeriod] = useState<SummaryPeriodKind>("week");
  const [days, setDays] = useState("30");
  const daysValid = /^\d+$/.test(days.trim()) && Number(days) >= 1 && Number(days) <= MAX_SUMMARY_DAYS;
  const range = period === "days" && !daysValid ? null : summaryPeriod(period, schoolToday(), Number(days));

  return (
    <form ref={formRef} onSubmit={submitWithoutReset(formAction)} className={stack.formNarrow} noValidate>
      {state.error && <Alert tone="error">{state.error}</Alert>}
      {state.success && <Alert tone="success">{state.success}</Alert>}
      <ChoiceGroup
        legend="על איזו תקופה?"
        name="period"
        type="radio"
        value={[period]}
        onChange={(v) => setPeriod((v[0] as SummaryPeriodKind) ?? "week")}
        options={[
          { value: "month", label: "החודש הקודם" },
          { value: "week", label: "השבוע האחרון" },
          { value: "days", label: "מספר ימים" },
        ]}
        error={state.fieldErrors?.period}
      />
      {period === "days" && (
        <div className={summary.daysField}>
          <Field
            label="מספר ימים (1–365)"
            name="days"
            type="text"
            inputMode="numeric"
            value={days}
            onChange={(e) => setDays(e.target.value)}
            error={state.fieldErrors?.days}
          />
        </div>
      )}
      <p className={summary.preview} aria-live="polite">
        {range ? (
          <>
            התקופה: <bdi dir="ltr">{range.label}</bdi> (עד אתמול, כולל)
          </>
        ) : (
          "יש להזין מספר ימים בין 1 ל־365."
        )}
      </p>
      <p className="text-secondary">
        הסיכום יישלח רק אליך, לכתובת <bdi dir="ltr">{email}</bdi>. אפשר לשלוח עד 20 סיכומים בשעה.
      </p>
      <div>
        <SubmitButton pending={pending} fullWidth={false} pendingText="שולחים...">
          שליחת סיכום עכשיו
        </SubmitButton>
      </div>
    </form>
  );
}
