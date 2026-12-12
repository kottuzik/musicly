import { createClient } from "@supabase/supabase-js";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Browser, type TestInfo } from "@playwright/test";
import { loadTestUsers, type TestUser } from "../test-users";
import { login } from "./session";

// Milestone 14: the summary e-mail section of the admin's profile. Test addresses (".test") are
// never on the Development recipient list, so "send now" is refused there and nothing is e-mailed.
const users = loadTestUsers();
test.skip(!users, "Run `npm run seed-test-users` first (needs .env for Development).");

const FULL_FLOW_PROJECTS = ["desktop", "mobile"];

function service() {
  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SECRET_KEY!, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

async function asUser(browser: Browser, testInfo: TestInfo, user: TestUser) {
  const { baseURL, viewport, userAgent, deviceScaleFactor, isMobile, hasTouch, locale, timezoneId } = testInfo.project.use;
  const context = await browser.newContext({ baseURL, viewport, userAgent, deviceScaleFactor, isMobile, hasTouch, locale, timezoneId });
  const page = await context.newPage();
  await login(page, user);
  return page;
}

// Desktop and mobile run side by side, so each uses its own admin.
const adminFor = (testInfo: TestInfo) => (testInfo.project.name === "mobile" ? users!.admin2 : users!.admin);

test.describe("summary e-mails in the profile", () => {
  test.afterEach(async ({}, testInfo) => {
    if (!FULL_FLOW_PROJECTS.includes(testInfo.project.name)) return;
    const id = adminFor(testInfo).id;
    await service().from("summary_sends").delete().eq("user_id", id);
    await service().from("summary_preferences").delete().eq("user_id", id);
  });

  test("an admin turns on a monthly summary and asks for one now", async ({ browser }, testInfo) => {
    test.skip(!FULL_FLOW_PROJECTS.includes(testInfo.project.name), "Full flows run on desktop and mobile.");
    test.setTimeout(90_000);
    const admin = adminFor(testInfo);
    await service().from("summary_preferences").delete().eq("user_id", admin.id);
    await service().from("summary_sends").delete().eq("user_id", admin.id);

    const page = await asUser(browser, testInfo, admin);
    await page.goto("/profile?tab=preferences");
    await expect(page.getByRole("heading", { name: "סיכום אוטומטי באימייל", level: 2 })).toBeVisible();

    // Off by default; the choices cannot be changed while it is off.
    const toggle = page.getByLabel("לשלוח לי סיכום אוטומטי באימייל");
    await expect(toggle).not.toBeChecked();
    await expect(page.getByRole("radio", { name: "כל חודש" })).toBeDisabled();
    await expect(page.getByText("הסיכום האוטומטי כבוי.")).toBeVisible();

    await toggle.check();
    await page.getByRole("radio", { name: "כל חודש" }).check();
    await page.getByRole("combobox", { name: "יום בחודש" }).click();
    await page.getByRole("option", { name: "31 בחודש" }).click();
    await page.getByRole("combobox", { name: "שעה" }).click();
    await page.getByRole("option", { name: "07:00" }).click();
    await expect(page.getByText("ב־31 בכל חודש ב־07:00: סיכום של החודש הקודם.")).toBeVisible();
    await expect(page.getByText("בחודש קצר יותר, הסיכום יישלח ביום האחרון של החודש.")).toBeVisible();

    const scheduleCard = page.locator("form").filter({ has: toggle });
    await scheduleCard.getByRole("button", { name: "שמירה" }).click();
    await expect(page.getByText("ההעדפה נשמרה. הסיכום האוטומטי מופעל.")).toBeVisible({ timeout: 15_000 });

    const saved = await service().from("summary_preferences").select("*").eq("user_id", admin.id).single();
    expect(saved.data).toMatchObject({ enabled: true, frequency: "monthly", month_day: 31, hour: 7, weekday: 0 });

    await page.reload();
    await expect(toggle).toBeChecked();
    await expect(page.getByRole("radio", { name: "כל חודש" })).toBeChecked();
    await expect(page.getByRole("combobox", { name: "יום בחודש" })).toContainText("31 בחודש");
    // Switching to weekly shows the weekday again, kept from before.
    await page.getByRole("radio", { name: "כל שבוע" }).check();
    await expect(page.getByRole("combobox", { name: "יום בשבוע" })).toContainText("יום ראשון");

    // "Send now": the period is shown before sending; a bad number of days is caught.
    await page.getByRole("radio", { name: "מספר ימים" }).check();
    await page.getByLabel("מספר ימים (1–365)").fill("400");
    await expect(page.getByText("יש להזין מספר ימים בין 1 ל־365.")).toBeVisible();
    await page.getByRole("button", { name: "שליחת סיכום עכשיו" }).click();
    await expect(page.getByText("יש להזין מספר ימים בין 1 ל־365").last()).toBeVisible({ timeout: 15_000 });

    await page.getByRole("radio", { name: "החודש הקודם" }).check();
    await expect(page.getByText(/התקופה: .+ \(עד אתמול, כולל\)/)).toBeVisible();
    await page.getByRole("button", { name: "שליחת סיכום עכשיו" }).click();
    await expect(page.getByText(/בסביבת הבדיקה נשלחים אימיילים רק לכתובות הבדיקה|שליחת הסיכום עדיין לא הוגדרה/)).toBeVisible({ timeout: 15_000 });
    const sends = await service().from("summary_sends").select("id").eq("user_id", admin.id);
    expect(sends.data).toEqual([]);

    const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    expect(results.violations).toEqual([]);
    await page.context().close();
  });

  test("a teacher does not see the summary section", async ({ browser }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop", "Once is enough.");
    const page = await asUser(browser, testInfo, users!.teacher);
    await page.goto("/profile?tab=preferences");
    await expect(page.getByRole("heading", { name: "התראות", level: 2 })).toBeVisible();
    await expect(page.getByText("סיכום אוטומטי באימייל")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "שליחת סיכום עכשיו" })).toHaveCount(0);
    await page.context().close();
  });
});
