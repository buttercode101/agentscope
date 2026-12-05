import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "playwright";

const html = await readFile(resolve("public/index.html"), "utf8");
const server = createServer((req, res) => {
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "x-frame-options": "DENY",
    "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
  });
  res.end(html);
});
await new Promise(resolveListen => server.listen(0, "127.0.0.1", resolveListen));
const address = server.address();
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 375, height: 812 } });
const pageErrors = [];
const ownerHeaders = [];
const calls = [];
page.on("pageerror", error => pageErrors.push(error.message));
await page.route("**/v1/**", async route => {
  const request = route.request();
  const url = new URL(request.url());
  const headers = request.headers();
  calls.push({ method: request.method(), path: url.pathname });
  if (url.pathname === "/v1/events") return route.fulfill({ json: { events: [] } });
  if (url.pathname === "/v1/proofs") return route.fulfill({ json: { proofs: [] } });
  if (url.pathname === "/v1/devices/enroll") {
    if (headers["x-workspace-owner"]) ownerHeaders.push(headers["x-workspace-owner"]);
    return route.fulfill({ status: 201, json: {
      tenant_id: "tn_" + "a".repeat(32),
      device_id: "dv_" + "b".repeat(32),
      access_token: "d".repeat(64),
      owner_token: "c".repeat(64),
      warning: "shown only once"
    } });
  }
  if (url.pathname.endsWith("/owner/rotate")) {
    ownerHeaders.push(headers["x-workspace-owner"] || "");
    return route.fulfill({ json: { tenant_id: "tn_" + "a".repeat(32), owner_token: "e".repeat(64), warning: "shown once" } });
  }
  if (url.pathname.endsWith("/devices")) {
    ownerHeaders.push(headers["x-workspace-owner"] || "");
    return route.fulfill({ json: { devices: [
      { device_id: "dv_" + "b".repeat(32), label: "Test host", created_at: "2026-12-05T09:00:00.000Z", revoked_at: null }
    ] } });
  }
  if (url.pathname.endsWith("/revoke")) {
    ownerHeaders.push(headers["x-workspace-owner"] || "");
    return route.fulfill({ json: { revoked: true, device_id: "dv_" + "b".repeat(32) } });
  }
  return route.fulfill({ status: 404, json: { error: { message: "Unexpected test request" } } });
});

try {
  await page.goto("http://127.0.0.1:" + address.port);
  await page.getByRole("button", { name: /Connect a device/ }).click();
  await page.locator("#tokenInput").fill("d".repeat(64));
  await page.locator("#ownerCredential").fill("c".repeat(64));
  await page.locator("#workspaceId").fill("tn_" + "a".repeat(32));
  await page.locator("#saveConnect").click();
  await page.locator("#manageDevices").waitFor({ state: "visible" });
  await page.locator("#manageDevices").click();
  await page.locator("#ownerSection").waitFor({ state: "visible" });
  if (!(await page.getByText("Test host").isVisible())) throw new Error("Owner device list did not render.");
  page.once("dialog", dialog => dialog.accept());
  await page.locator('[data-revoke-device="dv_' + "b".repeat(32) + '"]').click();
  if (!ownerHeaders.length || ownerHeaders.some(value => value !== "c".repeat(64))) throw new Error("Owner credential was not attached to owner API calls.");
  page.once("dialog", dialog => dialog.accept());
  await page.locator("#rotateOwner").click();
  await page.locator("#rotatedOwnerWrap").waitFor({ state: "visible" });
  if ((await page.locator("#rotatedOwnerToken").inputValue()) !== "e".repeat(64)) throw new Error("Replacement owner credential was not surfaced.");
  if (await page.locator("#ownerCredential").inputValue()) throw new Error("The superseded owner credential remained in the connection form.");
  if (ownerHeaders.at(-2) !== "c".repeat(64) || ownerHeaders.at(-1) !== "e".repeat(64)) throw new Error("Owner rotation did not switch subsequent requests to the replacement credential.");

  await page.locator("#connectBtn").click();
  await page.locator("#enrollmentSecret").fill("operator-test-secret");
  await page.locator("#workspaceId").fill("");
  await page.locator("#deviceLabel").fill("New test workspace");
  await page.locator("#enrollDevice").click();
  await page.locator("#issuedOwnerWrap").waitFor({ state: "visible" });
  if ((await page.locator("#issuedOwnerToken").inputValue()) !== "c".repeat(64)) throw new Error("One-time owner credential was not surfaced.");
  await page.locator("#cancelConnect").click();
  await page.locator("#disconnect").click();
  const cleared = await page.evaluate(() => ({
    ownerInput: document.querySelector("#ownerCredential").value,
    ownerOutput: document.querySelector("#issuedOwnerToken").value,
    ownerOutputHidden: document.querySelector("#issuedOwnerWrap").classList.contains("hidden"),
    rotatedOwner: document.querySelector("#rotatedOwnerToken").value,
    rotatedOwnerHidden: document.querySelector("#rotatedOwnerWrap").classList.contains("hidden"),
    deviceToken: sessionStorage.getItem("agentscope_device_token")
  }));
  if (cleared.ownerInput || cleared.ownerOutput || !cleared.ownerOutputHidden || cleared.rotatedOwner || !cleared.rotatedOwnerHidden || cleared.deviceToken) throw new Error("Disconnect did not clear credential material.");
  if (pageErrors.length) throw new Error("Browser page errors: " + pageErrors.join("; "));
  if (!calls.some(call => call.path === "/v1/devices/enroll")) throw new Error("Enrollment path was not exercised.");
  const persistedOwner = await page.evaluate(() => ({
    local: Object.keys(localStorage).some(key => key.toLowerCase().includes("owner")),
    session: Object.keys(sessionStorage).some(key => key.toLowerCase().includes("owner"))
  }));
  if (persistedOwner.local || persistedOwner.session) throw new Error("Owner credential was persisted in browser storage.");
  for (const width of [320, 375, 768, 1120]) {
    await page.setViewportSize({ width, height: 812 });
    const overflow = await page.evaluate(() => {
      const offenders = [...document.querySelectorAll("body *")].map(el => {
        const rect = el.getBoundingClientRect();
        return { tag: el.tagName, id: el.id, className: typeof el.className === "string" ? el.className : "", left: Math.round(rect.left), right: Math.round(rect.right), width: Math.round(rect.width), display: getComputedStyle(el).display };
      }).filter(x => x.display !== "none" && (x.left < -1 || x.right > window.innerWidth + 1)).sort((a,b) => b.right - a.right).slice(0, 12);
      const wrap = document.querySelector(".table-wrap");
      const chain = [];
      for (let el = wrap; el && chain.length < 6; el = el.parentElement) {
        const r = el.getBoundingClientRect(), style = getComputedStyle(el);
        chain.push({ tag: el.tagName, className: el.className, left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width), clientWidth: el.clientWidth, scrollWidth: el.scrollWidth, scrollLeft: el.scrollLeft, overflowX: style.overflowX, minWidth: style.minWidth });
      }
      return { overflow: document.documentElement.scrollWidth > window.innerWidth, scrollWidth: document.documentElement.scrollWidth, scrollX: window.scrollX, chain, offenders };
    });
    if (overflow.overflow) throw new Error("Horizontal overflow at " + width + "px: " + JSON.stringify(overflow));
  }
  await page.setViewportSize({ width: 320, height: 812 });
  await page.locator("#mobileMenu").click();
  if (await page.locator("#mobileMenu").getAttribute("aria-expanded") !== "true") throw new Error("Mobile navigation did not open.");
  await page.locator("#mobileMenu").click();
  if (await page.locator("#mobileMenu").getAttribute("aria-expanded") !== "false") throw new Error("Mobile navigation did not close.");
  await page.locator("#themeToggle").click();
  if (await page.locator("html").getAttribute("data-theme") !== "dark") throw new Error("Dark theme did not activate.");
  await page.locator("#themeToggle").click();
  if (await page.locator("html").getAttribute("data-theme") !== "light") throw new Error("Light theme did not restore.");
  console.log(JSON.stringify({ ok: true, viewports: [320, 375, 768, 1120], ownerDeviceList: true, ownerRevocation: true, ownerCredentialRotation: true, oneTimeOwnerCredential: true, ownerCredentialNotPersisted: true, disconnectCleanup: true, mobileNavigation: true, themeToggle: true, requests: calls.length }));
} finally {
  await browser.close();
  await new Promise(resolveClose => server.close(resolveClose));
}
