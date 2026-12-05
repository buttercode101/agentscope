import { chromium } from "playwright";

const base = process.env.AGENTSCOPE_BASE_URL || "https://agentscope-evidence-api.buttercoder-dev.workers.dev";
const failures = [];
const check = (condition, message) => { if (!condition) failures.push(message); };

const health = await fetch(base + "/healthz");
check(health.status === 200, "health endpoint should return 200");
const healthBody = await health.json();
check(healthBody.status === "ok" && healthBody.service === "agentscope-evidence", "health response should identify the service");
check(health.headers.get("x-content-type-options") === "nosniff", "API should set nosniff security header");
const shell = await fetch(base);
const shellHtml = await shell.text();
check(shell.status === 200 && shellHtml.includes("Your agents, in context."), "deployed workspace shell should be served from the Worker");
check(shellHtml.includes('id="revokeDevice"'), "workspace should expose the device revocation control");
check(shell.headers.get("content-security-policy")?.includes("frame-ancestors 'none'"), "workspace should send a restrictive content security policy");
check(shell.headers.get("content-security-policy")?.includes("connect-src 'self'"), "workspace network access should be same-origin only");

const unauthorized = await fetch(base + "/v1/events");
check(unauthorized.status === 401, "event API must reject requests without device credentials");
const proofUnauthorized = await fetch(base + "/v1/proofs");
check(proofUnauthorized.status === 401, "proof API must reject requests without device credentials");

const deniedOrigin = await fetch(base + "/healthz", { headers: { Origin: "https://untrusted.example" } });
check(deniedOrigin.status === 403, "API must reject unapproved cross-origin requests");

const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage();
  const pageErrors = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  for (const width of [320, 360, 375, 390, 430, 640, 768, 1024, 1280, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const response = await page.goto(base, { waitUntil: "networkidle" });
    check(response?.status() === 200, "workspace should return 200 at " + width + "px");
    check((await page.title()).includes("AgentScope"), "page title missing at " + width + "px");
    check(await page.locator("h1").count() === 1, "primary heading missing at " + width + "px");
    const dimensions = await page.evaluate(() => ({ viewport: document.documentElement.clientWidth, content: document.documentElement.scrollWidth }));
    check(dimensions.content <= dimensions.viewport + 1, "horizontal page overflow at " + width + "px: " + dimensions.content + " > " + dimensions.viewport);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(base, { waitUntil: "networkidle" });
  const initialTheme = await page.locator("html").getAttribute("data-theme");
  await page.getByRole("button", { name: "Switch color theme" }).click();
  const changedTheme = await page.locator("html").getAttribute("data-theme");
  check(initialTheme !== changedTheme, "theme toggle should switch between light and dark");
  await page.getByRole("button", { name: /connect device/i }).first().click();
  check(await page.getByRole("dialog").isVisible(), "connect dialog should open");
  check(await page.getByLabel("Operator enrollment secret").isVisible(), "operator enrollment field should be available");
  check(await page.getByRole("button", { name: "Enroll device" }).isVisible(), "enrollment action should be available");
  await page.locator("#connectModal .modal").evaluate(el => { el.scrollTop = el.scrollHeight; });
  await page.locator("#cancelConnect").scrollIntoViewIfNeeded();
  await page.locator("#cancelConnect").click();
  await page.locator("#mobileMenu").click();
  check(await page.getByRole("menuitem", { name: "Activity" }).isVisible(), "mobile navigation menu should open");
  await page.getByRole("menuitem", { name: "Activity" }).click();
  check(await page.getByText("A record of every event.").isVisible(), "mobile activity navigation should update the view");
  await page.locator("#mobileMenu").click();
  await page.getByRole("menuitem", { name: "Proof library" }).click();
  check(await page.getByText("Proofs you can verify.").isVisible(), "mobile proof navigation should update the view");
  let revokeCalled = false;
  await page.route("**/v1/events*", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ events: [] }) }));
  await page.route("**/v1/proofs", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ proofs: [] }) }));
  await page.route("**/v1/devices/revoke", route => { revokeCalled = true; return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ revoked: true }) }); });
  await page.evaluate(() => sessionStorage.setItem("agentscope_device_token", "a".repeat(64)));
  await page.reload({ waitUntil: "networkidle" });
  check(await page.locator("#revokeDevice").isVisible(), "connected device should expose its revoke action");
  page.once("dialog", dialog => dialog.accept());
  await page.locator("#revokeDevice").click();
  await page.waitForFunction(() => !sessionStorage.getItem("agentscope_device_token"));
  check(revokeCalled, "revoke action should call the authenticated revoke endpoint");
  check(await page.locator("#revokeDevice").isHidden(), "revoked device action should disappear after disconnect");
  check((await page.locator("#connection").innerText()).includes("Not connected"), "revocation should return the UI to a disconnected state");
  check(pageErrors.length === 0, "browser runtime errors: " + pageErrors.join("; "));
} finally {
  await browser.close();
}
if (failures.length) {
  console.error("LIVE ACCEPTANCE FAILED");
  for (const failure of failures) console.error("- " + failure);
  process.exit(1);
}
console.log("LIVE ACCEPTANCE PASSED: health, auth boundary, CORS, 10 responsive widths, enrollment UI, navigation, and zero browser runtime errors.");
