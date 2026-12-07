// Weekly website check for Apollo Music and Encore School of Music.
// Runs in GitHub Actions with a real (headless) Chromium browser, so the
// Encore site (a JavaScript/Lovable app) renders properly.
//
// It only LOOKS at the sites: it never submits forms, logs in, books or pays.
// Results go to results/ (report.json + screenshots), which the weekly Claude
// task reads, judges and turns into the emailed report.

import { chromium, devices } from "playwright";
import fs from "node:fs/promises";
import path from "node:path";

const SITES = process.env.SITES_JSON ? JSON.parse(process.env.SITES_JSON) : [
  { key: "apollo", name: "Apollo Music", origin: "https://apollomusic.co.nz" },
  { key: "encore", name: "Encore School of Music", origin: "https://encoreschoolofmusic.co.nz" },
];
const MAX_PAGES_PER_SITE = 60;
const OUT = "results";
const SHOTS = path.join(OUT, "screenshots");

const report = {
  startedAt: new Date().toISOString(),
  sites: {},
  hostVariants: [],
  oldLinks: [],
  externalLinks: [],
  notes: [],
};

// A normal desktop Chrome user agent: some hosts block "HeadlessChrome".
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function normalise(href, base) {
  try {
    const u = new URL(href, base);
    if (!["http:", "https:"].includes(u.protocol)) return null;
    u.hash = "";
    // Treat www and non-www, http and https as the same page for crawling.
    u.host = u.host.replace(/^www\./, "");
    if (String(base).startsWith("https:")) u.protocol = "https:";
    return u.toString();
  } catch {
    return null;
  }
}

function slug(url) {
  const u = new URL(url);
  const p = (u.pathname.replace(/\/+$/, "") || "/home").replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "");
  return (p || "home").slice(0, 80);
}

async function settle(page) {
  // Let JS apps render: wait for network to go quiet, then a little longer.
  try { await page.waitForLoadState("networkidle", { timeout: 15000 }); } catch {}
  await sleep(1500);
}

async function inspectPage(page) {
  return page.evaluate(() => {
    const text = (document.body?.innerText || "").replace(/\n{3,}/g, "\n\n").trim();
    const imgs = [...document.images].filter((i) => i.offsetParent !== null || i.getClientRects().length);
    const brokenImages = imgs
      .filter((i) => i.complete && i.naturalWidth === 0 && (i.currentSrc || i.src))
      .map((i) => i.currentSrc || i.src);
    const links = [...document.querySelectorAll("a[href]")].map((a) => ({
      href: a.href,
      text: (a.innerText || a.getAttribute("aria-label") || "").trim().slice(0, 80),
      inNav: !!a.closest("nav, header"),
      inFooter: !!a.closest("footer"),
    }));
    const iframes = [...document.querySelectorAll("iframe")].map((f) => ({
      src: f.src,
      id: f.id || null,
      width: f.clientWidth,
      height: f.clientHeight,
    }));
    const forms = [...document.querySelectorAll("form")].map((f, idx) => {
      const fields = [...f.querySelectorAll("input, select, textarea")]
        .filter((el) => el.type !== "hidden")
        .map((el) => {
          const id = el.id;
          const label =
            (id && document.querySelector(`label[for="${CSS.escape(id)}"]`)?.innerText) ||
            el.closest("label")?.innerText ||
            el.getAttribute("aria-label") ||
            el.placeholder ||
            el.name ||
            "";
          return {
            tag: el.tagName.toLowerCase(),
            type: el.type || null,
            name: el.name || null,
            label: label.trim().replace(/\s+/g, " ").slice(0, 80),
            required: el.required || el.getAttribute("aria-required") === "true",
            visible: el.offsetParent !== null,
            disabled: el.disabled,
            options: el.tagName === "SELECT" ? [...el.options].map((o) => o.text.trim()).slice(0, 15) : undefined,
          };
        });
      const submit = [...f.querySelectorAll("button, input[type=submit]")].map((b) => ({
        text: (b.innerText || b.value || "").trim().slice(0, 60),
        disabled: b.disabled,
      }));
      const html = f.outerHTML;
      return {
        index: idx,
        id: f.id || null,
        action: f.getAttribute("action"),
        fieldCount: fields.length,
        fields,
        submit,
        spamCheck: {
          turnstileInForm: /cf-turnstile|challenges\.cloudflare\.com/.test(html),
          recaptchaInForm: /g-recaptcha|recaptcha/.test(html),
        },
      };
    });
    const spamWidgets = {
      turnstileFrames: [...document.querySelectorAll("iframe")].filter((f) => /challenges\.cloudflare\.com/.test(f.src)).length,
      turnstileContainers: document.querySelectorAll(".cf-turnstile, [id^='cf-chl-widget'], div[class*='turnstile']").length,
      // Turnstile draws its box inside a closed shadow root, so measure the container instead.
      turnstileRendered: [...document.querySelectorAll(".cf-turnstile, [id^='cf-chl-widget'], div[class*='turnstile']")]
        .some((el) => el.getBoundingClientRect().height >= 40),
      recaptchaElements: document.querySelectorAll(".g-recaptcha, [data-sitekey]").length,
      recaptchaFrames: [...document.querySelectorAll("iframe")].filter((f) => /recaptcha/.test(f.src)).length,
      recaptchaBadge: !!document.querySelector(".grecaptcha-badge"),
      grecaptchaLoaded: typeof window.grecaptcha !== "undefined",
    };
    const h1 = [...document.querySelectorAll("h1")].map((h) => h.innerText.trim()).slice(0, 3);
    const overflowX = document.documentElement.scrollWidth > window.innerWidth + 2;
    return {
      title: document.title,
      h1,
      textLength: text.length,
      text: text.slice(0, 15000),
      brokenImages,
      links,
      iframes,
      forms,
      spamWidgets,
      overflowX,
      scrollWidth: document.documentElement.scrollWidth,
      viewportWidth: window.innerWidth,
    };
  });
}

async function crawlSite(browser, site) {
  const result = { name: site.name, origin: site.origin, pages: [] };
  report.sites[site.key] = result;
  const host = new URL(site.origin).host;
  const queue = [normalise(site.origin + "/", site.origin)];
  const seen = new Set(queue);
  const externals = new Map();

  const desktop = await browser.newContext({ viewport: { width: 1366, height: 900 }, userAgent: UA, locale: "en-NZ", timezoneId: "Pacific/Auckland" });
  const mobile = await browser.newContext({ ...devices["iPhone 13"], locale: "en-NZ", timezoneId: "Pacific/Auckland" });
  const page = await desktop.newPage();
  const mpage = await mobile.newPage();

  const consoleErrors = [];
  const failedRequests = [];
  page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text().slice(0, 300)); });
  page.on("pageerror", (e) => consoleErrors.push("pageerror: " + String(e).slice(0, 300)));
  page.on("response", (r) => {
    if (r.status() >= 400) failedRequests.push(`${r.status()} ${r.url().slice(0, 200)}`);
  });
  page.on("requestfailed", (r) => {
    const u = r.url();
    // Ignore analytics/tracking noise.
    if (/google-analytics|googletagmanager|facebook\.net|doubleclick|hotjar|clarity/.test(u)) return;
    failedRequests.push(`FAILED ${r.failure()?.errorText || ""} ${u.slice(0, 200)}`);
  });

  while (queue.length && result.pages.length < MAX_PAGES_PER_SITE) {
    const url = queue.shift();
    consoleErrors.length = 0;
    failedRequests.length = 0;
    const entry = { url, slug: slug(url) };
    const t0 = Date.now();
    try {
      const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
      entry.status = resp?.status() ?? null;
      await settle(page);
      entry.loadMs = Date.now() - t0;
      entry.finalUrl = page.url();
      const info = await inspectPage(page);
      Object.assign(entry, info);
      entry.consoleErrors = [...new Set(consoleErrors)].slice(0, 10);
      entry.failedRequests = [...new Set(failedRequests)].slice(0, 15);
      entry.looksBlank = info.textLength < 200;
      entry.looksLikeNotFound = /\b404\b|page not found|not found|doesn.t exist/i.test(info.title + " " + info.h1.join(" ") + " " + info.text.slice(0, 600));
      const shot = path.join(SHOTS, `${site.key}-${entry.slug}-desktop.jpg`);
      await page.screenshot({ path: shot, type: "jpeg", quality: 55 });
      entry.desktopScreenshot = shot;

      // Phone-sized view of the same page.
      try {
        await mpage.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
        await settle(mpage);
        const m = await mpage.evaluate(() => ({
          overflowX: document.documentElement.scrollWidth > window.innerWidth + 2,
          scrollWidth: document.documentElement.scrollWidth,
          viewportWidth: window.innerWidth,
          textLength: (document.body?.innerText || "").trim().length,
        }));
        entry.mobile = m;
        const mshot = path.join(SHOTS, `${site.key}-${entry.slug}-mobile.jpg`);
        await mpage.screenshot({ path: mshot, type: "jpeg", quality: 50 });
        entry.mobileScreenshot = mshot;
      } catch (e) {
        entry.mobile = { error: String(e).slice(0, 300) };
      }

      // Queue more pages on the same site; collect external links.
      for (const l of info.links) {
        const n = normalise(l.href, url);
        if (!n) continue;
        const h = new URL(n).host;
        if (h === host.replace(/^www\./, "")) {
          if (/\.(pdf|jpe?g|png|gif|zip|docx?|xlsx?)$/i.test(new URL(n).pathname)) {
            if (!externals.has(n)) externals.set(n, { url: n, text: l.text, foundOn: url, kind: "file" });
            continue;
          }
          if (/wp-admin|wp-login|\/feed\/?$|\?/.test(n)) continue;
          if (!seen.has(n)) { seen.add(n); queue.push(n); }
        } else if (!externals.has(l.href)) {
          externals.set(l.href, { url: l.href, text: l.text, foundOn: url, kind: "external" });
        }
      }
      for (const f of info.iframes) {
        if (f.src && !externals.has(f.src)) externals.set(f.src, { url: f.src, text: "(iframe)", foundOn: url, kind: "iframe" });
      }
    } catch (e) {
      entry.error = String(e).slice(0, 500);
      entry.loadMs = Date.now() - t0;
    }
    // Keep the report small: drop the full link list once used.
    if (entry.links) entry.linkCount = entry.links.length, delete entry.links;
    result.pages.push(entry);
    console.log(`[${site.key}] ${entry.status ?? "ERR"} ${url}`);
  }
  if (queue.length) report.notes.push(`${site.name}: stopped after ${MAX_PAGES_PER_SITE} pages; ${queue.length} more not checked.`);

  await desktop.close();
  await mobile.close();
  return [...externals.values()];
}

async function checkUrlInBrowser(browser, url) {
  // Follows redirects like a real visitor and reports where it ends up.
  const ctx = await browser.newContext({ userAgent: UA, locale: "en-NZ" });
  const page = await ctx.newPage();
  const chain = [];
  page.on("response", (r) => {
    if (r.request().isNavigationRequest() && r.request().frame() === page.mainFrame()) chain.push(`${r.status()} ${r.url()}`);
  });
  const out = { url };
  try {
    const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
    await settle(page);
    out.status = resp?.status() ?? null;
    out.finalUrl = page.url();
    out.redirectChain = chain;
    const info = await page.evaluate(() => ({
      title: document.title,
      h1: [...document.querySelectorAll("h1")].map((h) => h.innerText.trim()).slice(0, 2),
      snippet: (document.body?.innerText || "").trim().slice(0, 400),
    }));
    Object.assign(out, info);
    out.looksLikeNotFound = /\b404\b|page not found|not found|doesn.t exist/i.test(info.title + " " + info.h1.join(" ") + " " + info.snippet);
  } catch (e) {
    out.error = String(e).slice(0, 300);
    out.redirectChain = chain;
  }
  await ctx.close();
  return out;
}

async function checkExternal(request, item) {
  const out = { ...item };
  try {
    const r = await request.get(item.url, { timeout: 25000, maxRedirects: 10, failOnStatusCode: false });
    out.status = r.status();
    out.finalUrl = r.url();
  } catch (e) {
    out.error = String(e).slice(0, 200);
  }
  return out;
}

async function main() {
  await fs.rm(OUT, { recursive: true, force: true });
  await fs.mkdir(SHOTS, { recursive: true });
  const browser = await chromium.launch({ args: ["--disable-http2", "--disable-blink-features=AutomationControlled"], ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });

  const externals = [];
  for (const site of SITES) externals.push(...(await crawlSite(browser, site)));

  // www / non-www / http variants of both homepages.
  for (const site of SITES) {
    const host = new URL(site.origin).host.replace(/^www\./, "");
    for (const v of [`https://${host}/`, `https://www.${host}/`, `http://${host}/`, `http://www.${host}/`]) {
      report.hostVariants.push(await checkUrlInBrowser(browser, v));
    }
  }

  // Old links still listed by Google (old-links.txt, one URL per line).
  let old = [];
  try {
    old = (await fs.readFile("old-links.txt", "utf8"))
      .split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  } catch {}
  for (const u of [...new Set(old)]) report.oldLinks.push(await checkUrlInBrowser(browser, u));

  // External links and embeds: only check that they load.
  const ctx = await browser.newContext({ userAgent: UA, locale: "en-NZ" });
  const seen = new Set();
  for (const e of externals) {
    if (seen.has(e.url)) continue;
    seen.add(e.url);
    if (/^mailto:|^tel:/.test(e.url)) continue;
    report.externalLinks.push(await checkExternal(ctx.request, e));
  }
  await ctx.close();
  await browser.close();

  report.finishedAt = new Date().toISOString();
  await fs.writeFile(path.join(OUT, "report.json"), JSON.stringify(report, null, 1));
  console.log("Done.");
}

main().catch(async (e) => {
  console.error(e);
  report.fatalError = String(e);
  await fs.mkdir(OUT, { recursive: true });
  await fs.writeFile(path.join(OUT, "report.json"), JSON.stringify(report, null, 1));
  process.exit(0); // still commit what we have
});
