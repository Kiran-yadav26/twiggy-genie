import { expect, test } from "@playwright/test";

const USER = {
  email: "e2e-kiran@example.com",
  password: "strong-e2e-password",
  name: "Kiran E2E",
  address: "42 MG Road",
  city: "Chennai",
  diet: "veg",
};

test.describe("Twiggy Genie end-to-end journeys", () => {
  test("signup, browse, cart, checkout (with high-value confirm), orders, chat, voice, and responsive layout", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    const unexpectedResponses: string[] = [];

    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("response", (res) => {
      if (res.status() < 400) return;
      const url = new URL(res.url()).pathname;
      const expected =
        (res.status() === 401 && (url === "/api/me" || url === "/api/auth/login")) ||
        (res.status() === 400 && url === "/api/cart/items");
      if (!expected) unexpectedResponses.push(`${res.status()} ${url}`);
    });

    await page.goto("/");
    await expect(page.locator("#authtitle")).toHaveText("Log in");

    // Switch to Sign up and create an account.
    await page.getByRole("button", { name: "New here? Sign up" }).click();
    await expect(page.locator("#authtitle")).toHaveText("Sign up");
    await expect(page.locator('#authform input[name="password"]')).toHaveAttribute("autocomplete", "new-password");

    await page.locator('#authform input[name="email"]').fill(USER.email);
    await page.locator('#authform input[name="password"]').fill(USER.password);
    await page.locator('#authform input[name="name"]').fill(USER.name);
    await page.locator('#authform input[name="address"]').fill(USER.address);
    await page.locator('#authform select[name="city"]').selectOption(USER.city);
    await page.locator('#authform select[name="diet"]').selectOption(USER.diet);
    await page.getByRole("button", { name: "Continue" }).click();

    await expect(page.locator("#app")).toBeVisible();
    await expect(page.locator("#who")).toContainText(USER.name);

    // Voice controls exist with EN / Hindi selector and don't break text chat.
    await expect(page.locator("#voice-lang")).toBeVisible();
    await page.locator("#voice-lang").selectOption("hi-IN");
    await expect(page.locator("#voice-lang")).toHaveValue("hi-IN");
    await page.locator("#voice-lang").selectOption("en-IN");

    // Genie chat: send a message, verify tool call trace and live cart update.
    await page.locator("#message").fill("masala dosa");
    await page.getByRole("button", { name: "Send" }).click();
    await expect(page.locator("#log .trace").first()).toBeVisible();
    await expect(page.locator("#log")).toContainText('Reply "yes"');
    await expect(page.locator("#cart")).toContainText("Total");

    // New chat resets conversation.
    await page.getByRole("button", { name: "New chat" }).click();
    await expect(page.locator("#log")).toContainText("Fresh start.");

    // Browse restaurants, search, open full menu, and add to cart.
    await page.getByRole("button", { name: "Restaurants" }).click();
    await expect(page.locator("#results article.card").first()).toBeVisible();
    await page.locator('#filters input[name="query"]').fill("paneer biryani");
    await page.locator('#filters input[type="checkbox"][name="veg_only"]').check();
    await page.getByRole("button", { name: "Search" }).click();
    await expect(page.locator("#results article.card").first()).toBeVisible();

    await page.locator("#results").getByRole("button", { name: "See full menu" }).first().click();
    await expect(page.getByRole("button", { name: "← All restaurants" })).toBeVisible();

    // Wait for the switch-restaurant confirm dialog: dismiss first, then accept.
    const cartBeforeSwitch = (await page.locator("#cart .line").first().textContent()) ?? "";
    await Promise.all([
      page.waitForEvent("dialog").then((d) => d.dismiss()),
      page.locator("#results .dish").first().getByRole("button", { name: "Add" }).click(),
    ]);
    await expect(page.locator("#cart .line").first()).toHaveText(cartBeforeSwitch);

    await Promise.all([
      page.waitForEvent("dialog").then((d) => d.accept()),
      page.locator("#results .dish").first().getByRole("button", { name: "Add" }).click(),
    ]);
    await expect(page.locator("#cart .line").first()).not.toHaveText(cartBeforeSwitch);

    // Quantity stepper increases and updates total.
    await page.locator("#cart .stepper button").nth(1).click();
    await expect(page.locator("#cart .stepper > span")).toHaveText("2");

    // Decrement back down works.
    await page.locator("#cart .stepper button").nth(0).click();
    await expect(page.locator("#cart .stepper > span")).toHaveText("1");

    // Clear cart works.
    await page.getByRole("button", { name: "Clear" }).click();
    await expect(page.locator("#cart")).toContainText("Nothing here yet.");

    // Add via Genie chat and place order via Checkout modal.
    await page.getByRole("button", { name: "Ask Genie" }).click();
    await page.locator("#message").fill("10 paneer biryani");
    await page.getByRole("button", { name: "Send" }).click();
    await expect(page.locator("#cart")).toContainText("above ₹2000");

    await page.getByRole("button", { name: "Checkout" }).click();
    await expect(page.locator("#checkout")).toBeVisible();
    await page.locator("#place").click();
    await expect(page.locator("#place")).toContainText("Yes, I confirm");
    await page.locator("#place").click();

    // Redirected to Orders tab with new order.
    await expect(page.locator("#view-orders")).toBeVisible();
    await expect(page.locator("#orders article.card").first()).toContainText("₹");
    await expect(page.locator("#orders .steps li.done").first()).toHaveText("placed");

    // Cancel the order.
    await page.getByRole("button", { name: "Cancel order" }).first().click();
    await expect(page.locator("#orders .badge").first()).toHaveText("cancelled");

    // Reorder restores items to cart.
    await page.getByRole("button", { name: "Order again" }).first().click();
    await expect(page.locator("#cart .line").first()).toBeVisible();

    // Responsive overflow checks: desktop, tablet, mobile.
    for (const vp of [
      { width: 1280, height: 800 },
      { width: 768, height: 1024 },
      { width: 390, height: 844 },
    ]) {
      await page.setViewportSize(vp);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
      expect(overflow, `horizontal overflow at ${vp.width}x${vp.height}`).toBe(false);
    }

    // Log out and verify login error + valid login.
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.getByRole("button", { name: "Log out" }).click();
    await expect(page.locator("#auth")).toBeVisible();

    await page.locator('#authform input[name="email"]').fill(USER.email);
    await page.locator('#authform input[name="password"]').fill("wrong-password-123");
    await page.getByRole("button", { name: "Continue" }).click();
    await expect(page.locator("#autherror")).toContainText("Wrong email or password");

    await page.locator('#authform input[name="password"]').fill(USER.password);
    await page.getByRole("button", { name: "Continue" }).click();
    await expect(page.locator("#app")).toBeVisible();

    // Ignore expected browser console entries for the intentional 401/400 checks verified above.
    const unexpectedErrors = consoleErrors.filter(
      (e) => !/401 \(Unauthorized\)|400 \(Bad Request\)/.test(e),
    );
    expect(unexpectedErrors, `console errors: ${unexpectedErrors.join(" | ")}`).toEqual([]);
    expect(unexpectedResponses, `unexpected HTTP errors: ${unexpectedResponses.join(" | ")}`).toEqual([]);
  });
});
