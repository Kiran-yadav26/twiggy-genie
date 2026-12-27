import { expect, test, type Page } from "@playwright/test";

const unique = () => `u${Date.now()}${Math.floor(Math.random() * 1e6)}@example.com`;

async function signUp(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "New here? Sign up" }).click();
  const form = page.locator("#authform");
  await form.locator('input[name="email"]').fill(unique());
  await form.locator('input[name="password"]').fill("correct-horse-9");
  await form.locator('input[name="name"]').fill("Asha");
  await form.locator('input[name="address"]').fill("12 MG Road");
  await form.locator('select[name="city"]').selectOption("Bengaluru");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.locator("#app")).toBeVisible();
}

async function say(page: Page, text: string) {
  await page.locator("#message").fill(text);
  await page.locator("#message").press("Enter");
  await expect(page.locator("#send")).toBeEnabled();
}

test("chat: preview, yes, then live status updates", async ({ page }) => {
  await signUp(page);
  await say(page, "masala dosa");
  await expect(page.locator("#log")).toContainText('Reply "yes"');
  await say(page, "yes");
  await expect(page.locator("#log")).toContainText("Order placed!");
  await expect(page.locator("#cart")).toContainText("Nothing here yet");
  await expect(page.locator("#log")).toContainText("is now accepted", { timeout: 25_000 });
});

test("a server error in chat is shown and the box stays usable", async ({ page }) => {
  await signUp(page);
  await page.route("**/api/chat", (route) => route.fulfill({ status: 502, contentType: "text/html", body: "<h1>Bad gateway</h1>" }));
  await say(page, "dosa");
  await expect(page.locator("#log")).toContainText("502");
});

test("logging out clears the previous account's chat and cart", async ({ page }) => {
  await signUp(page);
  await say(page, "masala dosa");
  await expect(page.locator("#cart")).toContainText("Total");
  await page.getByRole("button", { name: "Log out" }).click();
  await expect(page.locator("#auth")).toBeVisible();
  await expect(page.locator("#cart")).toBeEmpty();
  await expect(page.locator("#log")).toBeEmpty();
});

test("voice: a blocked microphone explains itself", async ({ page }) => {
  // Headless browsers have no microphone, so the recognition engine is stood in for here.
  await page.addInitScript(() => {
    class Fake {
      onerror?: (e: unknown) => void;
      start() {
        setTimeout(() => this.onerror?.({ error: "not-allowed" }), 50);
      }
      stop() {}
    }
    Object.assign(window, { SpeechRecognition: Fake, webkitSpeechRecognition: Fake });
  });
  await signUp(page);
  await page.getByRole("button", { name: "Start voice input" }).click();
  await expect(page.locator("#voice-status")).toContainText("Microphone permission denied");
});
